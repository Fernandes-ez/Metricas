const fs = require("node:fs");
const path = require("node:path");
const { igGet, igPost } = require("./igClient");
const { getAccount } = require("./accountRepository");

const MEDIA_DIR = process.env.MEDIA_DIR || path.join(process.cwd(), "scheduled-media");

/**
 * Aguarda o container da Instagram Graph API ficar pronto (status_code === "FINISHED").
 */
async function waitForContainer(containerId, token, maxAttempts = 60, delayMs = 3000) {
  let lastStatus = null;
  for (let i = 0; i < maxAttempts; i++) {
    const info = await igGet(containerId, { fields: "status_code,status" }, token);
    lastStatus = info.status_code || info.status || null;
    if (info.status_code === "FINISHED") return;
    if (info.status_code === "ERROR" || info.status_code === "EXPIRED") {
      throw new Error(`Container ${containerId} falhou: ${info.status || info.status_code}`);
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`Timeout aguardando container ${containerId} (status: ${lastStatus || "desconhecido"})`);
}

/**
 * Publica post único (IMAGE) ou carrossel (CAROUSEL) na Instagram Graph API.
 */
async function publishPost({ alias, mediaType = "IMAGE", imageUrls, caption = "" }) {
  const account = await getAccount(alias);
  if (!account) throw new Error(`Conta ${alias} não encontrada`);
  if (account.status !== "active" || !account.token) {
    throw new Error(`Conta ${alias} precisa ser reconectada`);
  }
  if (!Array.isArray(imageUrls) || imageUrls.length === 0) {
    throw new Error("imageUrls deve ter ao menos 1 URL");
  }

  const { userId, token } = account;
  let creationId;

  if (mediaType === "REELS") {
    const container = await igPost(
      `${userId}/media`,
      {
        media_type: "REELS",
        video_url: imageUrls[0],
        caption,
        share_to_feed: "true",
      },
      token,
    );
    creationId = container.id;
  } else if (mediaType === "CAROUSEL" || imageUrls.length > 1) {
    const childIds = [];
    for (const url of imageUrls) {
      const child = await igPost(
        `${userId}/media`,
        { image_url: url, is_carousel_item: "true" },
        token,
      );
      await waitForContainer(child.id, token);
      childIds.push(child.id);
    }
    const parent = await igPost(
      `${userId}/media`,
      {
        media_type: "CAROUSEL",
        children: childIds.join(","),
        caption,
      },
      token,
    );
    creationId = parent.id;
  } else {
    const container = await igPost(
      `${userId}/media`,
      { image_url: imageUrls[0], caption },
      token,
    );
    creationId = container.id;
  }

  await waitForContainer(
    creationId,
    token,
    mediaType === "REELS" ? 120 : 60,
    mediaType === "REELS" ? 4000 : 3000,
  );
  const published = await igPost(
    `${userId}/media_publish`,
    { creation_id: creationId },
    token,
  );

  return { containerId: creationId, mediaId: published.id };
}

/**
 * Remove arquivos temporários locais após publicação bem-sucedida.
 */
function cleanupLocalMediaFiles(imageUrls) {
  if (!Array.isArray(imageUrls)) return;
  for (const url of imageUrls) {
    try {
      const idx = String(url).indexOf("/media/scheduled/");
      if (idx === -1) continue;
      const filename = path.basename(String(url).slice(idx + "/media/scheduled/".length));
      if (!filename || filename.includes("..")) continue;
      const fullPath = path.join(MEDIA_DIR, filename);
      if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
    } catch (err) {
      console.error("Erro ao limpar mídia temporária:", err.message);
    }
  }
}

module.exports = { publishPost, cleanupLocalMediaFiles, MEDIA_DIR };
