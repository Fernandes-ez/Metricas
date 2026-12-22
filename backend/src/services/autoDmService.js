const crypto = require("node:crypto");
const prisma = require("./db");
const { listActiveAccounts } = require("./accountRepository");
const { igGet, igPost } = require("./igClient");

const IG_BASE_URL = "https://graph.instagram.com/v26.0";

/**
 * Regras oficiais Comentário -> Direct (Auto-DM) + Resposta pública curta por conta.
 */
const AUTO_DM_RULES = {
  TABUA: [
    {
      keywords: ["CARDAPIO", "CARDÁPIO", "TABUA", "TÁBUA", "TESTE", "GRATIS", "GRÁTIS", "PRECO", "PREÇO", "SISTEMA", "QUERO"],
      label: "CARDAPIO",
      publicReplies: [
        "Te mandei o link dos 14 dias grátis agora mesmo no seu Direct! Dá uma olhada lá 👇",
        "Acabei de enviar os detalhes e o teste grátis de 14 dias na sua caixa de entrada!",
        "Enviado no seu Direct! Qualquer dúvida pra subir seu cardápio é só chamar por lá.",
      ],
      dmMessage:
        "Fala! Aqui é da Tábua 👋\n\n" +
        "Como você comentou no nosso post, aqui está o link direto pra testar a Tábua por 14 dias grátis (pedido direto na tela + zero comissão por venda, planos fixos a partir de R$ 79,90/mês):\n\n" +
        "👉 https://tabua.app.br/?utm_source=instagram&utm_medium=autodm&utm_campaign=comentario\n\n" +
        "Se quiser ver um cardápio real rodando agora: https://tabua.app.br/luma-doces",
    },
  ],
  EZF: [
    {
      keywords: ["SITE", "DIAGNOSTICO", "DIAGNÓSTICO", "SISTEMA", "AUTOMACAO", "AUTOMAÇÃO", "ORCAMENTO", "ORÇAMENTO", "GOOGLE", "QUERO"],
      label: "DIAGNOSTICO",
      publicReplies: [
        "Acabei de te chamar no Direct com o link direto pra gente olhar a estrutura da sua empresa! 👇",
        "Te enviei uma mensagem no Direct agora mesmo!",
        "Confira seu Direct — já te mandei o contato direto comigo por lá.",
      ],
      dmMessage:
        "Olá! Aqui é o Enzo Fernandes, desenvolvedor da EZF Tech 👋\n\n" +
        "Vi seu comentário! Comigo você fala direto com quem programa — sem agência no meio.\n\n" +
        "• Página / Agendamento a partir de R$ 790 (ou 12x de R$ 66)\n" +
        "• Site completo a partir de R$ 1.490 · Catálogo / Sistemas sob medida\n\n" +
        "Me manda aqui o nome da sua empresa (ou me chama direto no WhatsApp abaixo) que eu olho como ela aparece hoje no Google:\n" +
        "👉 https://wa.me/5511991084238?text=Oi%20Enzo!%20Vim%20pelo%20Instagram%20da%20EZF%20Tech%20e%20quero%20avaliar%20a%20estrutura%20da%20minha%20empresa\n\n" +
        "Portfólio e tabela aberta: https://ezf-tech.com/?utm_source=instagram&utm_medium=autodm",
    },
  ],
};

function normalizeText(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();
}

function matchAutoDmRule(alias, text) {
  const rules = AUTO_DM_RULES[alias];
  if (!rules || !text) return null;
  const norm = normalizeText(text);
  for (const rule of rules) {
    for (const kw of rule.keywords) {
      const normKw = normalizeText(kw);
      const re = new RegExp(`(^|[^A-Z0-9])${normKw}([^A-Z0-9]|$)`);
      if (re.test(norm)) {
        return { rule, keyword: normKw };
      }
    }
  }
  return null;
}

/**
 * Envia Private Reply oficial da Meta vinculada a um comment_id (JSON POST /{ig-user-id}/messages).
 */
async function sendPrivateReplyByComment({ igUserId, commentId, text, token }) {
  const url = new URL(`${IG_BASE_URL}/${igUserId}/messages`);
  url.searchParams.set("access_token", token);
  const resp = await fetch(url.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      recipient: { comment_id: String(commentId) },
      message: { text },
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data?.error?.message || `Private Reply HTTP ${resp.status}`);
  }
  return data;
}

/**
 * Processa um comentário de forma 100% idempotente (garantido por AutoDmLog.commentId).
 */
async function processCommentCandidate({ account, commentId, mediaId = null, username = null, text = "" }) {
  if (!commentId || !text) return null;
  // Ignora comentários feitos pela própria conta para evitar auto-resposta infinita
  if (username && account.username && username.toLowerCase() === account.username.toLowerCase()) {
    return null;
  }

  const matched = matchAutoDmRule(account.alias, text);
  if (!matched) return null;

  const existing = await prisma.autoDmLog.findUnique({ where: { commentId: String(commentId) } });
  if (existing) return existing;

  // Reserva idempotente imediata
  try {
    await prisma.autoDmLog.create({
      data: {
        commentId: String(commentId),
        alias: account.alias,
        mediaId: mediaId ? String(mediaId) : null,
        username: username ? String(username) : null,
        commentText: String(text).slice(0, 500),
        keyword: matched.keyword,
        dmSent: false,
        publicReplied: false,
      },
    });
  } catch {
    // Outra execução concorrente (webhook + poller) já reservou este commentId
    return null;
  }

  let dmSent = false;
  let publicReplied = false;
  const errors = [];

  try {
    await sendPrivateReplyByComment({
      igUserId: account.userId,
      commentId,
      text: matched.rule.dmMessage,
      token: account.token,
    });
    dmSent = true;
  } catch (dmErr) {
    errors.push(`DM: ${dmErr.message}`);
  }

  try {
    const replies = matched.rule.publicReplies;
    const pickIdx = Math.abs(String(commentId).split("").reduce((a, c) => a + c.charCodeAt(0), 0)) % replies.length;
    const replyMsg = username ? `@${username} ${replies[pickIdx]}` : replies[pickIdx];
    await igPost(`${commentId}/replies`, { message: replyMsg }, account.token);
    publicReplied = true;
  } catch (repErr) {
    errors.push(`Reply: ${repErr.message}`);
  }

  return prisma.autoDmLog.update({
    where: { commentId: String(commentId) },
    data: {
      dmSent,
      publicReplied,
      errorMessage: errors.length ? errors.join(" | ").slice(0, 500) : null,
    },
  });
}

/**
 * Valida assinatura HMAC X-Hub-Signature-256 da Meta quando META_APP_SECRET estiver definido.
 */
function verifyMetaWebhookSignature(rawBodyBuf, signatureHeader) {
  const secret = process.env.META_APP_SECRET;
  if (!secret) return true; // se não configurado, não bloqueia
  if (!signatureHeader || !rawBodyBuf) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(rawBodyBuf).digest("hex");
  const a = Buffer.from(String(signatureHeader));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Trata payload instantâneo do Webhook da Meta (`object: "instagram"`, `field: "comments"`).
 */
async function handleInstagramWebhookPayload(body) {
  if (!body || body.object !== "instagram" || !Array.isArray(body.entry)) return 0;
  const accounts = await listActiveAccounts();
  const byUserId = new Map(accounts.map((a) => [String(a.userId), a]));
  const rows = await prisma.igAccount.findMany({ select: { alias: true, username: true } });
  const userMap = new Map(rows.map((r) => [r.alias, r.username]));

  let processed = 0;
  for (const entry of body.entry) {
    const account = byUserId.get(String(entry.id || ""));
    if (!account) continue;
    account.username = userMap.get(account.alias) || "";

    for (const change of entry.changes || []) {
      if (change.field !== "comments" || !change.value) continue;
      const val = change.value;
      const res = await processCommentCandidate({
        account,
        commentId: val.id,
        mediaId: val.media?.id || null,
        username: val.from?.username || null,
        text: val.text || "",
      });
      if (res) processed++;
    }
  }
  return processed;
}

let pollRunning = false;
/**
 * Varredura ativa a cada 5 min nos posts recentes de TABUA e EZF:
 * garante que Auto-DM funcione mesmo se o Webhook de comentários do painel da Meta não estiver assinado.
 */
async function pollRecentCommentsForAutoDm() {
  if (pollRunning) return;
  pollRunning = true;
  try {
    const accounts = (await listActiveAccounts()).filter((a) => Boolean(AUTO_DM_RULES[a.alias]));
    if (!accounts.length) return;

    const rows = await prisma.igAccount.findMany({ select: { alias: true, username: true } });
    const userMap = new Map(rows.map((r) => [r.alias, r.username]));

    for (const account of accounts) {
      account.username = userMap.get(account.alias) || "";
      try {
        const mediaResp = await igGet(
          `${account.userId}/media`,
          { fields: "id,comments_count,timestamp", limit: "6" },
          account.token,
        );
        const medias = (mediaResp?.data || []).filter((m) => Number(m.comments_count || 0) > 0);
        for (const m of medias) {
          const commResp = await igGet(
            `${m.id}/comments`,
            { fields: "id,text,username,timestamp", limit: "15" },
            account.token,
          );
          for (const c of commResp?.data || []) {
            // Apenas comentários dos últimos 7 dias
            if (c.timestamp && Date.now() - new Date(c.timestamp).getTime() > 7 * 86400 * 1000) continue;
            await processCommentCandidate({
              account,
              commentId: c.id,
              mediaId: m.id,
              username: c.username || null,
              text: c.text || "",
            });
          }
        }
      } catch (err) {
        console.error(`[Auto-DM Poll] Erro em ${account.alias}:`, err.message);
      }
    }
  } finally {
    pollRunning = false;
  }
}

module.exports = {
  AUTO_DM_RULES,
  verifyMetaWebhookSignature,
  handleInstagramWebhookPayload,
  pollRecentCommentsForAutoDm,
};
