const prisma = require("../services/db");
const {
  getActiveAccount,
  createPostContainer,
  createCarouselParentContainer,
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
        const ageMs = Date.now() - new Date(post.updatedAt).getTime();

        // Fase 1b (CAROUSEL assíncrono): aguarda todos os containers filhos ficarem FINISHED antes de criar o pai
        if (String(post.igContainerId).startsWith("children:")) {
          const childIds = String(post.igContainerId).slice("children:".length).split(",").filter(Boolean);
          const statuses = await Promise.all(childIds.map((id) => checkContainerStatus(id, account.token)));
          const failedChild = statuses.find((s) => s.statusCode === "ERROR" || s.statusCode === "EXPIRED");

          if (failedChild) {
            await markFailed(post, `Item do carrossel falhou na Meta: ${failedChild.status}`);
          } else if (statuses.every((s) => s.statusCode === "FINISHED")) {
            const parentId = await createCarouselParentContainer(
              account.userId,
              childIds,
              post.caption,
              account.token,
            );
            await prisma.scheduledPost.update({
              where: { id: post.id },
              data: { igContainerId: parentId },
            });
            const parentSt = await checkContainerStatus(parentId, account.token);
            if (parentSt.statusCode === "FINISHED") {
              const mediaId = await publishContainer(account.userId, parentId, account.token);
              await markPublished(post, parentId, mediaId);
            }
          } else if (ageMs > MAX_PUBLISHING_MS) {
            await markFailed(post, `Timeout aguardando itens do carrossel após 30 min`);
          }
          continue;
        }

        const { statusCode, status } = await checkContainerStatus(post.igContainerId, account.token);

        if (statusCode === "FINISHED") {
          const mediaId = await publishContainer(account.userId, post.igContainerId, account.token);
          await markPublished(post, post.igContainerId, mediaId);
        } else if (statusCode === "ERROR" || statusCode === "EXPIRED") {
          await markFailed(post, `Container ${post.igContainerId} falhou: ${status}`);
        } else if (ageMs > MAX_PUBLISHING_MS) {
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
          allowAsyncCarouselChildren: true,
        });

        await prisma.scheduledPost.update({
          where: { id: post.id },
          data: { igContainerId: containerId },
        });

        if (String(containerId).startsWith("children:")) {
          console.log(`Carrossel ${post.id} (${post.alias}) aguardando itens filhos (${containerId}) em background.`);
          continue;
        }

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
