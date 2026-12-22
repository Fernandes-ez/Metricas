const prisma = require("../services/db");
const {
  getActiveAccount,
  createPostContainer,
  checkContainerStatus,
  publishContainer,
  cleanupLocalMediaFiles,
} = require("../services/igPublisher");

let isRunning = false;
const MAX_PUBLISHING_MS = 30 * 60 * 1000;

async function markPublished(post, containerId, mediaId) {
  await prisma.scheduledPost.update({
    where: { id: post.id },
    data: {
      status: "published",
      igContainerId: containerId,
      igMediaId: mediaId,
      publishedAt: new Date(),
      errorMessage: null,
    },
  });
  cleanupLocalMediaFiles(post.imageUrls, post.coverUrl);
}

async function markFailed(post, errorMessage) {
  console.error(`Falha ao publicar post ${post.id} (${post.alias}):`, errorMessage);
  await prisma.scheduledPost.update({
    where: { id: post.id },
    data: { status: "failed", errorMessage },
  });
}

/**
 * Verifica containers em andamento e inicia novos posts agendados com scheduledFor <= agora.
 */
async function publishScheduledPosts() {
  if (isRunning) return;
  isRunning = true;

  try {
    // 1. Retoma posts cujo container já foi criado e ficou IN_PROGRESS
    const inFlight = await prisma.scheduledPost.findMany({
      where: {
        status: "publishing",
        igContainerId: { not: null },
      },
      orderBy: { scheduledFor: "asc" },
      take: 10,
    });

    for (const post of inFlight) {
      try {
        const account = await getActiveAccount(post.alias);
        const { statusCode, status } = await checkContainerStatus(post.igContainerId, account.token);

        if (statusCode === "FINISHED") {
          const mediaId = await publishContainer(account.userId, post.igContainerId, account.token);
          await markPublished(post, post.igContainerId, mediaId);
        } else if (statusCode === "ERROR" || statusCode === "EXPIRED") {
          await markFailed(post, `Container ${post.igContainerId} falhou: ${status}`);
        } else if (Date.now() - new Date(post.updatedAt).getTime() > MAX_PUBLISHING_MS) {
          await markFailed(
            post,
            `Timeout aguardando container ${post.igContainerId} (status: ${status || "desconhecido"} após 30 min)`,
          );
        }
      } catch (err) {
        await markFailed(post, err.message);
      }
    }

    // 2. Inicia novos posts pendentes vencidos
    const due = await prisma.scheduledPost.findMany({
      where: {
        status: "pending",
        scheduledFor: { lte: new Date() },
      },
      orderBy: { scheduledFor: "asc" },
      take: 5,
    });

    for (const post of due) {
      // Lock otimista para evitar publicação duplicada entre execuções
      const claimed = await prisma.scheduledPost.updateMany({
        where: { id: post.id, status: "pending" },
        data: { status: "publishing", igContainerId: null },
      });
      if (claimed.count === 0) continue;

      try {
        const { userId, token, containerId } = await createPostContainer({
          alias: post.alias,
          mediaType: post.mediaType,
          imageUrls: post.imageUrls,
          coverUrl: post.coverUrl || null,
          caption: post.caption,
        });

        await prisma.scheduledPost.update({
          where: { id: post.id },
          data: { igContainerId: containerId },
        });

        // Poll rápido (até 15s) para publicar na hora imagens simples; Reels/Carrosséis lentos seguem no passo 1
        let published = false;
        for (let i = 0; i < 5; i++) {
          const { statusCode, status } = await checkContainerStatus(containerId, token);
          if (statusCode === "FINISHED") {
            const mediaId = await publishContainer(userId, containerId, token);
            await markPublished(post, containerId, mediaId);
            published = true;
            break;
          }
          if (statusCode === "ERROR" || statusCode === "EXPIRED") {
            throw new Error(`Container ${containerId} falhou: ${status}`);
          }
          await new Promise((r) => setTimeout(r, 3000));
        }

        if (!published) {
          console.log(`Post ${post.id} (${post.alias}) aguardando container ${containerId} em background.`);
        }
      } catch (err) {
        await markFailed(post, err.message);
      }
    }
  } finally {
    isRunning = false;
  }
}

module.exports = { publishScheduledPosts };
