// Públicos personalizados (Custom & Lookalike Audiences) via Marketing API.
// Criação não gasta dinheiro; ainda assim, toda criação vai para ad_change_log e suporta simular=true.
const { adsGetAll, adsPost } = require("./adsClient");
const { guard } = require("./adsService");
const { WriteError, withLock, log } = require("./adsWriteService");
const { getAccount } = require("./accountRepository");

const ID = /^\d{5,30}$/;
const COUNTRY = /^[A-Z]{2}$/;

const IG_EVENTS = new Set([
  "ig_business_profile_engaged",
  "ig_business_profile_all",
  "ig_business_profile_visit",
  "ig_business_profile_ad_saved",
  "ig_user_messaged_business",
]);

const PAGE_EVENTS = new Set([
  "page_engaged",
  "page_visited",
  "page_liked",
  "page_messaged",
  "page_post_interaction",
  "page_cta_clicked",
]);

const VIDEO_EVENTS = new Set([
  "video_watched_3s",
  "video_watched_10s",
  "video_watched_25_percent",
  "video_watched_50_percent",
  "video_watched_75_percent",
  "video_watched_95_percent",
]);

function requireToken(account) {
  if (!account.token) throw new WriteError(409, `Token ${account.tokenLabel} inválido; gere outro.`);
}

const validNome = (nome) => {
  const n = String(nome || "").trim();
  if (!n || n.length > 200) throw new WriteError(400, "nome é obrigatório (até 200 caracteres)");
  return n;
};

const metaErro = (e) => ({
  mensagem: e.message,
  codigo: e.code ?? null,
  subcodigo: e.subcode ?? null,
  tipo: e.type ?? null,
});

function logEntry(account, source, { objectId, objectName, newValue, result, message }) {
  return {
    adAccountId: account.adAccountId,
    alias: account.alias,
    source,
    objectType: "audience",
    objectId: String(objectId || "novo"),
    objectName,
    field: "create_audience",
    oldValue: null,
    newValue,
    dailyBefore: null,
    dailyAfter: null,
    result,
    message: message ?? null,
  };
}

async function resolveInstagramId(account, igUserIdArg) {
  if (igUserIdArg) {
    if (!ID.test(String(igUserIdArg))) throw new WriteError(400, "ig_user_id inválido");
    return String(igUserIdArg);
  }
  const ig = await getAccount(account.alias);
  if (!ig?.userId) {
    throw new WriteError(400, `Perfil ${account.alias} sem conta do Instagram vinculada; informe ig_user_id.`);
  }
  return String(ig.userId);
}

async function resolvePageId(account, pageIdArg) {
  if (pageIdArg) {
    if (!ID.test(String(pageIdArg))) throw new WriteError(400, "pagina_id inválido");
    return String(pageIdArg);
  }
  const pages = await guard(account, () =>
    adsGetAll(`${account.adAccountId}/promote_pages`, { fields: "id,name", limit: 50 }, account.token),
  );
  if (pages.length === 1) return String(pages[0].id);
  throw new WriteError(
    400,
    pages.length
      ? `Não deu para descobrir a página automaticamente. Informe pagina_id, uma destas: ${pages.map((p) => `${p.id} (${p.name})`).join(", ")}`
      : "A conta de anúncios não tem página para promover: atribua a página do Facebook ao usuário do sistema ou informe pagina_id.",
  );
}

function buildRule(sources, retentionDays, filterField, filterValue) {
  return {
    inclusions: {
      operator: "or",
      rules: [
        {
          event_sources: sources,
          retention_seconds: retentionDays * 86400,
          filter: {
            operator: "and",
            filters: [{ field: filterField, operator: "eq", value: filterValue }],
          },
        },
      ],
    },
  };
}

/**
 * Lista os públicos personalizados da conta de anúncios.
 */
async function listCustomAudiences(account) {
  requireToken(account);
  const rows = await guard(account, () =>
    adsGetAll(
      `${account.adAccountId}/customaudiences`,
      {
        fields: "id,name,subtype,rule,description,retention_days,approximate_count_lower_bound,approximate_count_upper_bound,delivery_status",
        limit: 100,
      },
      account.token,
    ),
  );
  const parseRule = (raw) => {
    if (!raw) return null;
    if (typeof raw === "object") return raw;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  };
  return {
    publicos: rows.map((r) => ({
      id: r.id,
      nome: r.name,
      subtipo: r.subtype,
      descricao: r.description ?? null,
      dias_retencao: r.retention_days ?? null,
      tamanho_min: r.approximate_count_lower_bound ?? null,
      tamanho_max: r.approximate_count_upper_bound ?? null,
      status_entrega: r.delivery_status?.description ?? r.delivery_status?.code ?? null,
      regra: parseRule(r.rule),
    })),
  };
}

/**
 * Cria um público personalizado ou semelhante (lookalike).
 * req: {
 *   nome, tipo: 'instagram_engajamento'|'pagina_engajamento'|'video_views'|'site'|'lookalike',
 *   descricao?, dias?, evento?,
 *   ig_user_id?, pagina_id?, video_ids?, pixel_id?,
 *   publico_origem_id?, percentual?, pais?,
 *   preencher?, simular?, origem?
 * }
 */
async function createCustomAudience(account, req) {
  requireToken(account);
  const nome = validNome(req.nome);
  const tipo = String(req.tipo || "");
  const descricao = typeof req.descricao === "string" && req.descricao.trim() ? req.descricao.trim().slice(0, 500) : undefined;
  const prefill = req.preencher !== false;
  const prefillVal = prefill ? 1 : 0;

  let payload;
  let resumo;

  if (tipo === "instagram_engajamento") {
    const dias = req.dias === undefined ? 365 : Number(req.dias);
    if (!Number.isInteger(dias) || dias < 1 || dias > 365)
      throw new WriteError(400, "dias deve ser um inteiro entre 1 e 365 para engajamento no Instagram");
    const evento = req.evento || "ig_business_profile_all";
    if (!IG_EVENTS.has(evento))
      throw new WriteError(400, `evento inválido para instagram_engajamento; use um de: ${[...IG_EVENTS].join(", ")}`);
    const igId = await resolveInstagramId(account, req.ig_user_id);
    // Públicos baseados em rule NÃO devem enviar subtype explícito (a Meta infere IG_BUSINESS/ENGAGEMENT pela rule)
    payload = {
      name: nome,
      ...(descricao ? { description: descricao } : {}),
      prefill: prefillVal,
      rule: buildRule([{ id: igId, type: "ig_business" }], dias, "event", evento),
    };
    resumo = { tipo, evento, dias, ig_user_id: igId, preencher: prefill };
  } else if (tipo === "pagina_engajamento") {
    const dias = req.dias === undefined ? 365 : Number(req.dias);
    if (!Number.isInteger(dias) || dias < 1 || dias > 365)
      throw new WriteError(400, "dias deve ser um inteiro entre 1 e 365 para engajamento na Página");
    const evento = req.evento || "page_engaged";
    if (!PAGE_EVENTS.has(evento))
      throw new WriteError(400, `evento inválido para pagina_engajamento; use um de: ${[...PAGE_EVENTS].join(", ")}`);
    const pageId = await resolvePageId(account, req.pagina_id);
    payload = {
      name: nome,
      ...(descricao ? { description: descricao } : {}),
      prefill: prefillVal,
      rule: buildRule([{ id: pageId, type: "page" }], dias, "event", evento),
    };
    resumo = { tipo, evento, dias, pagina_id: pageId, preencher: prefill };
  } else if (tipo === "video_views") {
    const dias = req.dias === undefined ? 365 : Number(req.dias);
    if (!Number.isInteger(dias) || dias < 1 || dias > 365)
      throw new WriteError(400, "dias deve ser um inteiro entre 1 e 365 para visualização de vídeo");
    const evento = req.evento || "video_watched_50_percent";
    if (!VIDEO_EVENTS.has(evento))
      throw new WriteError(400, `evento inválido para video_views; use um de: ${[...VIDEO_EVENTS].join(", ")}`);
    const videoIds = Array.isArray(req.video_ids) ? req.video_ids.map(String) : [];
    if (!videoIds.length || videoIds.some((id) => !ID.test(id)))
      throw new WriteError(400, "video_ids é obrigatório (lista com ao menos 1 id numérico de vídeo)");
    payload = {
      name: nome,
      ...(descricao ? { description: descricao } : {}),
      prefill: prefillVal,
      rule: buildRule(videoIds.map((id) => ({ id, type: "video" })), dias, "event", evento),
    };
    resumo = { tipo, evento, dias, video_ids: videoIds, preencher: prefill };
  } else if (tipo === "site") {
    const dias = req.dias === undefined ? 180 : Number(req.dias);
    if (!Number.isInteger(dias) || dias < 1 || dias > 180)
      throw new WriteError(400, "dias deve ser um inteiro entre 1 e 180 para visitantes do site");
    const pixelId = String(req.pixel_id || "");
    if (!ID.test(pixelId)) throw new WriteError(400, "pixel_id inválido (obrigatório para tipo=site)");
    const evento = String(req.evento || "PageView").trim();
    if (!evento || evento.length > 100) throw new WriteError(400, "evento inválido");
    payload = {
      name: nome,
      ...(descricao ? { description: descricao } : {}),
      prefill: prefillVal,
      rule: buildRule([{ id: pixelId, type: "pixel" }], dias, "event", evento),
    };
    resumo = { tipo, evento, dias, pixel_id: pixelId, preencher: prefill };
  } else if (tipo === "lookalike") {
    const origemId = String(req.publico_origem_id || "");
    if (!ID.test(origemId)) throw new WriteError(400, "publico_origem_id inválido (obrigatório para lookalike)");
    const percentual = req.percentual === undefined ? 1 : Number(req.percentual);
    if (!Number.isInteger(percentual) || percentual < 1 || percentual > 20)
      throw new WriteError(400, "percentual deve ser um inteiro entre 1 e 20 (ex.: 1 = 1%)");
    const pais = String(req.pais || "BR").trim().toUpperCase();
    if (!COUNTRY.test(pais)) throw new WriteError(400, "pais deve ser um código ISO de 2 letras (ex.: BR)");
    payload = {
      name: nome,
      ...(descricao ? { description: descricao } : {}),
      subtype: "LOOKALIKE",
      origin_audience_id: origemId,
      lookalike_spec: {
        type: "similarity",
        country: pais,
        ratio: percentual / 100,
      },
    };
    resumo = { tipo, publico_origem_id: origemId, percentual: `${percentual}%`, pais };
  } else {
    throw new WriteError(
      400,
      "tipo inválido; use um de: instagram_engajamento, pagina_engajamento, video_views, site, lookalike",
    );
  }

  const plano = {
    apelido: account.alias,
    ad_account_id: account.adAccountId,
    nome,
    ...resumo,
  };
  if (req.simular) return { ...plano, executado: false, simulacao: true, mensagem: "Simulação: nada foi criado." };

  const source = req.origem || "api";
  return withLock(account.adAccountId, async () => {
    let created;
    try {
      created = await guard(account, () => adsPost(`${account.adAccountId}/customaudiences`, payload, account.token));
    } catch (e) {
      await log(logEntry(account, source, { objectName: nome, newValue: tipo, result: "erro", message: e.message }));
      throw new WriteError(422, "A Meta recusou criar o público. Nada foi criado.", {
        detalhe: { ...plano, erro_meta: metaErro(e) },
      });
    }
    await log(logEntry(account, source, { objectId: created.id, objectName: nome, newValue: tipo, result: "ok" }));
    return {
      ...plano,
      executado: true,
      publico_id: created.id,
      mensagem: "Público personalizado criado. Use o publico_id em criar_conjunto (incluir_publicos/excluir_publicos).",
    };
  });
}

module.exports = { listCustomAudiences, createCustomAudience };
