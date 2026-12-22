const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const prisma = require("../services/db");
const { getAccount } = require("../services/accountRepository");
const { publishPost, cleanupLocalMediaFiles, MEDIA_DIR } = require("../services/igPublisher");

const router = express.Router();
router.use("/posts", express.json({ limit: "60mb" }));

/**
 * Exige Bearer token configurado em POSTS_API_TOKEN (fail-closed).
 */
function requirePostsAuth(req, res, next) {
  const expected = process.env.POSTS_API_TOKEN || "";
  if (!expected) {
    return res.status(503).json({ error: "POSTS_API_TOKEN não configurado no servidor" });
  }
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "Não autorizado" });
  }
  next();
}

router.use("/posts", requirePostsAuth);

function resolvePublicBaseUrl(req) {
  if (process.env.PUBLIC_MEDIA_BASE_URL) {
    return process.env.PUBLIC_MEDIA_BASE_URL.replace(/\/$/, "");
  }
  const host = req.headers["x-forwarded-host"] || req.headers.host || "metricas.ezf-tech.com";
  const proto = req.headers["x-forwarded-proto"] || "https";
  return `${proto}://${host}/media/scheduled`;
}

function saveBase64Media(mediaBase64, ext = "png") {
  const lower = String(ext || "png").toLowerCase();
  const cleanExt = lower === "mp4" ? "mp4" : lower === "jpg" || lower === "jpeg" ? "jpg" : "png";
  const stripped = String(mediaBase64).replace(/^data:(?:image|video)\/[a-z0-9.+-]+;base64,/i, "");
  const buf = Buffer.from(stripped, "base64");
  if (buf.length === 0) throw new Error("Mídia vazia");

  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const filename = `${crypto.randomUUID()}.${cleanExt}`;
  fs.writeFileSync(path.join(MEDIA_DIR, filename), buf);
  return filename;
}

// Upload de 1 ou mais imagens (PNG/JPG) ou vídeo MP4 em base64 -> retorna URLs públicas no Caddy
router.post("/posts/:alias/upload", async (req, res) => {
  try {
    const { alias } = req.params;
    const account = await getAccount(alias);
    if (!account) return res.status(404).json({ error: "Apelido não encontrado" });

    const baseUrl = resolvePublicBaseUrl(req);
    const items = Array.isArray(req.body.images)
      ? req.body.images
      : req.body.videoBase64
        ? [{ imageBase64: req.body.videoBase64, ext: "mp4" }]
        : [{ imageBase64: req.body.imageBase64, ext: req.body.ext }];

    if (!items.length || !items[0]?.imageBase64) {
      return res.status(400).json({ error: "Envie imageBase64, videoBase64 ou images[]" });
    }

    const urls = items.map((item) => {
      const filename = saveBase64Media(item.imageBase64, item.ext || "png");
      return `${baseUrl}/${filename}`;
    });

    res.status(201).json({ alias, url: urls[0], urls });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Agenda ou publica imediatamente um post/carrossel
router.post("/posts/:alias/schedule", async (req, res) => {
  try {
    const { alias } = req.params;
    const account = await getAccount(alias);
    if (!account) return res.status(404).json({ error: "Apelido não encontrado" });
    if (account.status !== "active") {
      return res.status(409).json({ error: "Conta precisa ser reconectada" });
    }

    const {
      imageUrls,
      videoUrl,
      coverUrl = null,
      mediaType: requestedMediaType,
      caption = "",
      scheduledFor,
      templateId,
      tema,
      titulo,
      source = "n8n",
      publishNow = false,
    } = req.body;
    const finalUrls = Array.isArray(imageUrls) && imageUrls.length > 0
      ? imageUrls
      : videoUrl
        ? [videoUrl]
        : [];
    if (finalUrls.length === 0) {
      return res.status(400).json({ error: "imageUrls ou videoUrl deve ser informado" });
    }

    const isMp4 = /\.mp4(\?|$)/i.test(String(finalUrls[0]));
    const upperReq = String(requestedMediaType || "").toUpperCase();
    const mediaType =
      upperReq === "STORIES"
        ? "STORIES"
        : upperReq === "REELS" || isMp4
          ? "REELS"
          : finalUrls.length > 1
            ? "CAROUSEL"
            : "IMAGE";
    const targetDate = publishNow || !scheduledFor ? new Date() : new Date(scheduledFor);
    if (Number.isNaN(targetDate.getTime())) {
      return res.status(400).json({ error: "scheduledFor inválido" });
    }

    const created = await prisma.scheduledPost.create({
      data: {
        alias,
        status: publishNow ? "publishing" : "pending",
        mediaType,
        imageUrls: finalUrls,
        coverUrl: coverUrl || null,
        caption: mediaType === "STORIES" ? "" : caption,
        scheduledFor: targetDate,
        templateId: templateId || null,
        tema: tema || null,
        titulo: titulo || null,
        source,
      },
    });

    if (!publishNow) {
      return res.status(201).json(created);
    }

    try {
      const { containerId, mediaId } = await publishPost({
        alias,
        mediaType,
        imageUrls: finalUrls,
        coverUrl: coverUrl || null,
        caption: mediaType === "STORIES" ? "" : caption,
      });
      const updated = await prisma.scheduledPost.update({
        where: { id: created.id },
        data: { status: "published", igContainerId: containerId, igMediaId: mediaId, publishedAt: new Date() },
      });
      cleanupLocalMediaFiles(finalUrls, coverUrl);
      return res.status(201).json(updated);
    } catch (pubErr) {
      const failed = await prisma.scheduledPost.update({
        where: { id: created.id },
        data: { status: "failed", errorMessage: pubErr.message },
      });
      return res.status(502).json({ error: pubErr.message, post: failed });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Histórico anti-repetição + desempenho cruzado com media_insights
router.get("/posts/:alias/performance", async (req, res) => {
  try {
    const { alias } = req.params;
    const recent = await prisma.scheduledPost.findMany({
      where: { alias, status: { in: ["pending", "publishing", "published"] } },
      orderBy: { createdAt: "desc" },
      take: 25,
    });

    const mediaIds = recent.map((p) => p.igMediaId).filter(Boolean);
    const insights = mediaIds.length
      ? await prisma.mediaInsight.findMany({
          where: { alias, mediaId: { in: mediaIds } },
        })
      : [];

    const insightMap = new Map(insights.map((i) => [i.mediaId, i]));

    const postsWithMetrics = recent.map((p) => {
      const m = p.igMediaId ? insightMap.get(p.igMediaId) : null;
      const reach = m?.reach ?? null;
      const totalInteractions = m?.totalInteractions ?? null;
      const interactionRate = reach && totalInteractions !== null ? Number((totalInteractions / reach).toFixed(4)) : null;
      return {
        id: p.id,
        status: p.status,
        mediaType: p.mediaType,
        templateId: p.templateId,
        tema: p.tema,
        titulo: p.titulo,
        scheduledFor: p.scheduledFor,
        publishedAt: p.publishedAt,
        igMediaId: p.igMediaId,
        metrics: m
          ? {
              reach: m.reach,
              views: m.views,
              likes: m.likes,
              comments: m.comments,
              shares: m.shares,
              saved: m.saved,
              totalInteractions: m.totalInteractions,
              interactionRate,
            }
          : null,
      };
    });

    const scorePost = (m) => (m.saved || 0) * 3 + (m.shares || 0) * 2 + (m.totalInteractions || 0);
    const measured = postsWithMetrics.filter((p) => p.metrics && (p.metrics.reach || 0) > 0);
    const topPosts = [...measured]
      .sort((a, b) => scorePost(b.metrics) - scorePost(a.metrics))
      .slice(0, 5);

    // Diagnóstico de CTA (#4): posts com salvamentos mas 0 comentários
    const highSaveNoComment = measured.filter((p) => (p.metrics.saved || 0) >= 1 && (p.metrics.comments || 0) === 0);
    const ctaDiagnostics = highSaveNoComment.length
      ? `Posts salvos mas com 0 comentários (${highSaveNoComment.slice(0, 2).map((p) => `"${p.titulo || p.tema}"`).join(", ")}): conteúdo útil, mas o CTA final não gerou resposta. Priorize pergunta direta ou palavra-chave única para Direct.`
      : null;

    // Regras aprendidas por formato (#3)
    const byTemplate = new Map();
    for (const p of measured) {
      const k = p.templateId || "OUTRO";
      const prev = byTemplate.get(k) || { count: 0, score: 0, saves: 0 };
      prev.count += 1;
      prev.score += scorePost(p.metrics);
      prev.saves += p.metrics.saved || 0;
      byTemplate.set(k, prev);
    }
    const bestTpl = [...byTemplate.entries()]
      .map(([tpl, s]) => ({ tpl, avg: s.score / s.count, saves: s.saves }))
      .sort((a, b) => b.avg - a.avg)[0];
    const learnedRules = [
      bestTpl ? `Formato com maior retenção (salvos/compartilhamentos): ${bestTpl.tpl} (${bestTpl.saves} salvos).` : null,
      topPosts[0] ? `Gancho vencedor recente: "${topPosts[0].titulo || topPosts[0].tema}" (alcance ${topPosts[0].metrics.reach}, salvos ${topPosts[0].metrics.saved}).` : null,
      ctaDiagnostics,
    ].filter(Boolean);

    // Reciclagem Post -> Reel (#5): melhor post estático ainda não transformado em Reel
    const recentReelsText = recent
      .filter((p) => p.mediaType === "REELS")
      .map((p) => `${p.tema || ""} ${p.titulo || ""}`.toLowerCase())
      .join(" ");
    const winnerForReel = measured.find(
      (p) =>
        p.mediaType !== "REELS" &&
        (p.tema || p.titulo) &&
        !recentReelsText.includes(String(p.tema || p.titulo).toLowerCase().slice(0, 18)),
    ) || null;

    res.json({
      alias,
      recentTemplates: recent.map((p) => p.templateId).filter(Boolean).slice(0, 5),
      recentThemes: recent
        .filter((p) => p.tema || p.titulo)
        .slice(0, 15)
        .map((p) => ({ templateId: p.templateId, tema: p.tema, titulo: p.titulo })),
      topPosts,
      learnedRules,
      ctaDiagnostics,
      winnerForReel,
      totalTracked: recent.length,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Lista agendamentos de uma conta
router.get("/posts/:alias", async (req, res) => {
  try {
    const { alias } = req.params;
    const { status, limit = 30 } = req.query;
    const posts = await prisma.scheduledPost.findMany({
      where: { alias, ...(status ? { status: String(status) } : {}) },
      orderBy: { scheduledFor: "desc" },
      take: Math.min(Number(limit) || 30, 100),
    });
    res.json(posts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Reagenda ou edita legenda de um post pendente ou com falha
router.patch("/posts/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { scheduledFor, caption } = req.body;
    const existing = await prisma.scheduledPost.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "Agendamento não encontrado" });
    if (!["pending", "failed"].includes(existing.status)) {
      return res.status(409).json({ error: `Não é possível editar post em status ${existing.status}` });
    }

    const updated = await prisma.scheduledPost.update({
      where: { id },
      data: {
        ...(scheduledFor ? { scheduledFor: new Date(scheduledFor) } : {}),
        ...(caption !== undefined ? { caption } : {}),
        ...(existing.status === "failed" ? { status: "pending", errorMessage: null, igContainerId: null } : {}),
      },
    });
    res.json(updated);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Cancela um agendamento pendente ou com falha
router.delete("/posts/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await prisma.scheduledPost.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "Agendamento não encontrado" });
    if (!["pending", "failed"].includes(existing.status)) {
      return res.status(409).json({ error: `Não é possível cancelar post em status ${existing.status}` });
    }

    const cancelled = await prisma.scheduledPost.update({
      where: { id },
      data: { status: "cancelled" },
    });
    cleanupLocalMediaFiles(existing.imageUrls, existing.coverUrl);
    res.json(cancelled);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Lista histórico recente de Auto-DM (Comentário -> Direct) da conta
router.get("/posts/:alias/autodm", async (req, res) => {
  try {
    const { alias } = req.params;
    const logs = await prisma.autoDmLog.findMany({
      where: { alias },
      orderBy: { createdAt: "desc" },
      take: 40,
    });
    res.json({ alias, total: logs.length, logs });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
