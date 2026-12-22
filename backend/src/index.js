const express = require("express");
const bodyParser = require("body-parser");
const cors = require("cors");
require("dotenv").config();

const { analyzeMetrics } = require("./services/geminiService");
const { getPageInsights } = require("./services/metaService");
const instagramRoutes = require("./routes/instagramRoutes");
const adsRoutes = require("./routes/adsRoutes");
const postsRoutes = require("./routes/postsRoutes");
const { pruneInsightCache } = require("./services/adsService");
const cron = require("node-cron");
const prisma = require("./services/db");
const { refreshTokens } = require("./jobs/refreshTokens");
const { warmMediaInsights } = require("./jobs/warmMediaInsights");
const { publishScheduledPosts } = require("./jobs/publishScheduledPosts");
const {
  verifyMetaWebhookSignature,
  handleInstagramWebhookPayload,
  pollRecentCommentsForAutoDm,
} = require("./services/autoDmService");

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());

// Publicação e agendamento orgânico (montado antes do bodyParser global de 100KB; usa limit 15mb próprio)
app.use("/api", postsRoutes);

app.use(
  bodyParser.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

// Anúncios (Marketing API) — montado antes das rotas do Instagram, que usam o middleware de cache delas
app.use("/api", adsRoutes);

// Novas rotas de Insights
app.use("/api", instagramRoutes);

// Rota de verificação do Webhook da Meta
// ... existing code ...
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode && token) {
    if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) {
      console.log("WEBHOOK_VERIFIED");
      res.status(200).send(challenge);
    } else {
      res.sendStatus(403);
    }
  }
});

// Rota para receber eventos do Webhook da Meta (Comentários -> Auto-DM + Resposta Pública)
app.post("/webhook", async (req, res) => {
  const sig = req.headers["x-hub-signature-256"];
  if (!verifyMetaWebhookSignature(req.rawBody, sig)) {
    return res.sendStatus(403);
  }
  const body = req.body;
  if (body && body.object === "instagram") {
    res.status(200).send("EVENT_RECEIVED");
    handleInstagramWebhookPayload(body).catch((err) =>
      console.error("[Webhook Auto-DM] Erro:", err.message),
    );
  } else {
    res.sendStatus(404);
  }
});

// Rota para IA analisar métricas (Agente #1)
app.post("/api/analyze-metrics", async (req, res) => {
  const { query, pageId } = req.body;
  const accessToken = process.env.META_ACCESS_TOKEN;

  try {
    const metrics = await getPageInsights(pageId, accessToken);
    const analysis = await analyzeMetrics(metrics, query);
    res.json({ analysis });
  } catch (error) {
    res.status(500).json({ error: "Erro ao processar análise" });
  }
});

app.get("/health", async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: "ok", db: "ok" });
  } catch (error) {
    res.status(503).json({ status: "error", db: "down" });
  }
});

app.get("/", (req, res) => {
  res.send("Instagram Automation API Running");
});

cron.schedule("17 3 * * *", () => refreshTokens().catch(console.error), {
  timezone: "America/Sao_Paulo",
});

// aquece o cache de insights dos posts (horário diferente do refresh de tokens)
cron.schedule("7 4 * * *", () => warmMediaInsights().catch(console.error), {
  timezone: "America/Sao_Paulo",
});

// limpa o cache de insights de anúncios vencido há mais de 7 dias
cron.schedule("37 4 * * *", () => pruneInsightCache().catch(console.error), {
  timezone: "America/Sao_Paulo",
});

// processa posts agendados no Instagram a cada 2 minutos
cron.schedule("*/2 * * * *", () => publishScheduledPosts().catch(console.error), {
  timezone: "America/Sao_Paulo",
});

// varredura ativa de Comentário -> Direct (Auto-DM) a cada 5 minutos (fallback automático do Webhook)
cron.schedule("*/5 * * * *", () => pollRecentCommentsForAutoDm().catch(console.error), {
  timezone: "America/Sao_Paulo",
});

app.listen(PORT, () => {
  console.log(`Servidor rodando na porta ${PORT}`);
});
