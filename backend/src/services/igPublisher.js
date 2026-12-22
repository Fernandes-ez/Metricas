const fs = require("node:fs");
const path = require("node:path");
const { igGet, igPost } = require("./igClient");
const { getAccount } = require("./accountRepository");

const MEDIA_DIR = process.env.MEDIA_DIR || path.join(process.cwd(), "scheduled-media");

/**
 * Consulta o status atual de um container na Instagram Graph API (1 chamada).
 */
async function checkContainerStatus(containerId, token) {
  const info = await igGet(containerId, { fields: "status_code,status" }, token);
  return {
    statusCode: info.status_code || null,
    status: info.status || info.status_code || null,
  };
}

/**
 * Aguarda o container da Instagram Graph API ficar pronto (status_code === "FINISHED").
 */
async function waitForContainer(containerId, token, maxAttempts = 60, delayMs = 3000) {
  let lastStatus = null;
  for (let i = 0; i < maxAttempts; i++) {
    const { statusCode, status } = await checkContainerStatus(containerId, token);
    lastStatus = status;
    if (statusCode === "FINISHED") return "FINISHED";
    if (statusCode === "ERROR" || statusCode === "EXPIRED") {
      throw new Error(`Container ${containerId} falhou: ${status}`);
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`Timeout aguardando container ${containerId} (status: ${lastStatus || "desconhecido"})`);
}

async function getActiveAccount(alias) {
  const account = await getAccount(alias);
  if (!account) throw new Error(`Conta ${alias} não encontrada`);
  if (account.status !== "active" || !account.token) {
    throw new Error(`Conta ${alias} precisa ser reconectada`);
  }
  return account;
}

/**
 * Cria os containers filhos de um CAROUSEL em paralelo na Graph API.
 */
async function createCarouselChildContainers(userId, imageUrls, token) {
  const children = await Promise.all(
    imageUrls.map((url) =>
      igPost(`${userId}/media`, { image_url: url, is_carousel_item: "true" }, token),
    ),
  );
  return children.map((c) => c.id);
}

/**
 * Cria o container pai de um CAROUSEL a partir de childIds já FINISHED.
 */
async function createCarouselParentContainer(userId, childIds, caption, token) {
  const parent = await igPost(
    `${userId}/media`,
    {
      media_type: "CAROUSEL",
      children: childIds.join(","),
      caption,
    },
    token,
  );
  return parent.id;
}

/**
 * Cria o container (IMAGE, CAROUSEL, REELS ou STORIES) na Instagram Graph API sem publicar ainda.
 * Quando `allowAsyncCarouselChildren = true` (usado pelo agendador em background), se algum filho do
 * carrossel continuar IN_PROGRESS após 15s, retorna `containerId = "children:id1,id2,..."` para que
 * o job `publishScheduledPosts` acompanhe por até 30 min sem estourar timeout de 3 min.
 */
async function createPostContainer({
  alias,
  mediaType = "IMAGE",
  imageUrls,
  coverUrl = null,
  caption = "",
  allowAsyncCarouselChildren = false,
}) {
  const account = await getActiveAccount(alias);
  if (!Array.isArray(imageUrls) || imageUrls.length === 0) {
    throw new Error("imageUrls deve ter ao menos 1 URL");
  }

  const { userId, token } = account;
  let creationId;

  if (mediaType === "STORIES") {
    const isVideo = /\.mp4(\?|$)/i.test(String(imageUrls[0]));
    const container = await igPost(
      `${userId}/media`,
      {
        media_type: "STORIES",
        ...(isVideo ? { video_url: imageUrls[0] } : { image_url: imageUrls[0] }),
      },
      token,
    );
    creationId = container.id;
  } else if (mediaType === "REELS") {
    const container = await igPost(
      `${userId}/media`,
      {
        media_type: "REELS",
        video_url: imageUrls[0],
        caption,
        share_to_feed: "true",
        ...(coverUrl ? { cover_url: coverUrl } : {}),
      },
      token,
    );
    creationId = container.id;
  } else if (mediaType === "CAROUSEL" || imageUrls.length > 1) {
    const childIds = await createCarouselChildContainers(userId, imageUrls, token);

    if (allowAsyncCarouselChildren) {
      // Tenta finalizar rápido (até 15s) em paralelo; se a Meta demorar mais, delega ao poller de 30 min
      let allFinished = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const statuses = await Promise.all(childIds.map((id) => checkContainerStatus(id, token)));
        const failedChild = statuses.find((s) => s.statusCode === "ERROR" || s.statusCode === "EXPIRED");
        if (failedChild) {
          throw new Error(`Item do carrossel falhou na Meta: ${failedChild.status}`);
        }
        if (statuses.every((s) => s.statusCode === "FINISHED")) {
          allFinished = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      if (!allFinished) {
        return { userId, token, containerId: `children:${childIds.join(",")}` };
      }
    } else {
      // Modo síncrono (publishNow): aguarda todos os filhos em paralelo por até 10 min (200 * 3s)
      await Promise.all(childIds.map((id) => waitForContainer(id, token, 200, 3000)));
    }

    creationId = await createCarouselParentContainer(userId, childIds, caption, token);
  } else {
    const container = await igPost(
      `${userId}/media`,
      { image_url: imageUrls[0], caption },
      token,
    );
    creationId = container.id;
  }

  return { userId, token, containerId: creationId };
}

/**
 * Publica um container já com status FINISHED.
 */
async function publishContainer(userId, containerId, token) {
  const published = await igPost(
    `${userId}/media_publish`,
    { creation_id: containerId },
    token,
  );
  return published.id;
}

/**
 * Publica post único (IMAGE), carrossel (CAROUSEL), Reel (REELS) ou Story (STORIES) de forma síncrona.
 */
async function publishPost({ alias, mediaType = "IMAGE", imageUrls, coverUrl = null, caption = "" }) {
  const { userId, token, containerId } = await createPostContainer({
    alias,
    mediaType,
    imageUrls,
    coverUrl,
    caption,
  });

  await waitForContainer(
    containerId,
    token,
    mediaType === "REELS" || mediaType === "STORIES" || mediaType === "CAROUSEL" ? 200 : 100,
    mediaType === "REELS" ? 4000 : 3000,
  );
  const mediaId = await publishContainer(userId, containerId, token);

  return { containerId, mediaId };
}

/**
 * Remove arquivos temporários locais após publicação bem-sucedida.
 */
function cleanupLocalMediaFiles(imageUrls, coverUrl = null) {
  const all = [...(Array.isArray(imageUrls) ? imageUrls : []), ...(coverUrl ? [coverUrl] : [])];
  if (!all.length) return;
  for (const url of all) {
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

module.exports = {
  publishPost,
  getActiveAccount,
  createPostContainer,
  createCarouselParentContainer,
  checkContainerStatus,
  publishContainer,
  cleanupLocalMediaFiles,
  MEDIA_DIR,
};
