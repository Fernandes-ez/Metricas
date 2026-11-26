const prisma = require("../services/db");
const { publishPost, cleanupLocalMediaFiles } = require("../services/igPublisher");

let isRunning = false;

/**
 * Processa posts agendados com scheduledFor <= agora.
 */
async function publishScheduledPosts() {
  if (isRunning) return;
  isRunning = true;

  try {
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
        data: { status: "publishing" },
      });
      if (claimed.count === 0) continue;

      try {
        const { containerId, mediaId } = await publishPost({
          alias: post.alias,
          mediaType: post.mediaType,
          imageUrls: post.imageUrls,
          caption: post.caption,
        });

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
        cleanupLocalMediaFiles(post.imageUrls);
      } catch (err) {
        console.error(`Falha ao publicar post ${post.id} (${post.alias}):`, err.message);
        await prisma.scheduledPost.update({
          where: { id: post.id },
          data: { status: "failed", errorMessage: err.message },
        });
      }
    }
  } finally {
    isRunning = false;
  }
}

module.exports = { publishScheduledPosts };
