/**
 * Webhook Whapi Cloud (2º provider). Normaliza eventos Whapi para o MESMO formato interno
 * "zapi-like" consumido pelo pipeline ATIVO (webhookZapiController — nome legado) e DELEGA
 * a receberZapi / statusZapi. NÃO importa nada do webhookUltramsgController.
 *
 * Whapi envia arrays por POST: `messages` (inbound e from_me) e `statuses` (ACK).
 * Cada item é normalizado e despachado ao handler certo; respondemos UMA vez ao final.
 *
 * Fase B: texto + ACK + mídia por `link` + reação `action`.
 * Contrato Whapi CONFIRMADO via MCP health/schema + OpenAPI (2026-09-04). Ver doc 25 §3.
 */

const { normalizePhoneBR } = require('../helpers/phoneHelper')
const webhookCoreController = require('./webhookZapiController')
const supabase = require('../config/supabase')
const { dimsFromWhapiMedia } = require('../helpers/mediaDims')
const {
  buildEditadaDbUpdates,
  isMissingEditadaColumnError,
  buildMensagemEditadaSocketPayload,
} = require('../helpers/mensagemEditHelper')
const {
  looksLikePollOptionHash,
  resolvePollVoteLabels,
  buildPollOptionIdMap,
} = require('../helpers/pollVoteResolve')
const { emitirEventoEmpresaConversa } = require('../services/chat/realtime/chatRealtimeGateway')
const { TEXTO_MENSAGEM_INDISPONIVEL } = require('../helpers/inboundPlaceholderTexts')

/**
 * Guarda anti-histórico do Whapi.
 *
 * No (re)connect e, sobretudo, com o "webhook persistente" ligado, o Whapi RE-ENTREGA
 * mensagens antigas (backlog de atendimentos já feitos) com o timestamp ORIGINAL. Sem
 * filtro, cada uma vira uma conversa/contato novo ("Contato" sem nome) — e como o webhook
 * persistente reenvia, elas voltam a aparecer mesmo depois de apagadas no banco.
 *
 * Ignoramos qualquer item de `messages[]` (inbound ou from_me) mais velho que o teto.
 * Mensagem ao vivo do Whapi chega em segundos; só o backlog é antigo, então o corte separa
 * um do outro sem depender de um flag de "history" (que o Whapi não envia por item).
 *
 * Tunável por env `WHAPI_INBOUND_MAX_AGE_MINUTES`. DESATIVADO por padrão (`0`/ausente) para
 * não mudar o comportamento de quem não optou nem descartar mensagem em outage. Ligue com, ex.,
 * `WHAPI_INBOUND_MAX_AGE_MINUTES=10`. Resolvido em runtime (não em load) para ser testável.
 */
function getWhapiInboundMaxAgeMs() {
  const min = Number(process.env.WHAPI_INBOUND_MAX_AGE_MINUTES)
  if (!Number.isFinite(min) || min <= 0) return 0
  return min * 60 * 1000
}

/** Epoch ms da mensagem Whapi (timestamp em segundos; aceita ms se vier com 13 dígitos). */
function whapiMessageEpochMs(m) {
  const raw = Number(m?.timestamp)
  if (!Number.isFinite(raw) || raw <= 0) return null
  return raw > 1e12 ? raw : raw * 1000
}

/**
 * Máximo de idade efetivo POR CANAL, vindo da config de sincronização (metadata jsonb da instância):
 *  - sync_historico = 'off' → 2 min (só ao vivo; NÃO puxa histórico ao (re)conectar)
 *  - sync_historico = 'on'  → min(sync_historico_dias || 30, 30) dias (puxa no máx. ~1 mês)
 *  - sem config             → env global WHAPI_INBOUND_MAX_AGE_MINUTES (compatibilidade)
 */
function effectiveWhapiMaxAgeMs(ctx) {
  const mode = String(ctx?.sync_historico || '').trim().toLowerCase()
  if (mode === 'off') return 2 * 60 * 1000
  if (mode === 'on') {
    const dias = Math.min(Math.max(Number(ctx?.sync_historico_dias) || 30, 1), 30)
    return dias * 24 * 60 * 60 * 1000
  }
  return getWhapiInboundMaxAgeMs()
}

/** true se o item é backlog antigo (mais velho que o teto) e deve ser ignorado. */
function whapiInboundIsHistorical(m, nowMs, maxAgeMs = getWhapiInboundMaxAgeMs()) {
  if (!(Number(maxAgeMs) > 0)) return false
  const epochMs = whapiMessageEpochMs(m)
  if (epochMs == null) return false // sem timestamp confiável → trata como ao vivo (não descarta)
  return (nowMs - epochMs) > maxAgeMs
}

/**
 * Janela de RECUPERAÇÃO dentro da guarda anti-histórico (anti-perda).
 * Problema real: com `sync_historico='off'` o teto é 2 min — a reentrega pós-500 ou após
 * queda/restart do backend chega com o timestamp ORIGINAL (>2 min) e era descartada EM
 * SILÊNCIO: mensagem do cliente perdida. Agora, item "histórico" mas recente (≤ janela) e
 * INBOUND cuja whatsapp_id ainda NÃO existe no banco é processado normalmente (idempotência
 * cobre o resto). Backlog verdadeiro (reconexão reentregando atendimentos antigos) continua
 * descartado — agora com log. Tunável por WHAPI_HISTORICAL_RECOVERY_MAX_AGE_MINUTES (default 60).
 */
function getWhapiHistoricalRecoveryMaxAgeMs() {
  const min = Number(process.env.WHAPI_HISTORICAL_RECOVERY_MAX_AGE_MINUTES)
  if (Number.isFinite(min) && min >= 0) return min * 60 * 1000
  return 60 * 60 * 1000
}

async function shouldRecoverHistoricalInbound(ctxSrc, m, nowMs) {
  try {
    if (m?.from_me === true || m?.fromMe === true) return false // só mensagem DO CLIENTE
    const recoveryMs = getWhapiHistoricalRecoveryMaxAgeMs()
    if (!(recoveryMs > 0)) return false
    const epochMs = whapiMessageEpochMs(m)
    if (epochMs == null || (nowMs - epochMs) > recoveryMs) return false
    const waId = String(m?.id || '').trim()
    if (!waId) return false
    const { selectSingleMensagemByWhatsappId } = require('./webhookInbound/whatsappIdLookup')
    const { data: existente } = await selectSingleMensagemByWhatsappId(supabase, {
      company_id: ctxSrc.company_id,
      whatsapp_id: waId,
      whatsapp_instance_id: ctxSrc.whatsapp_instance_id || null,
      select: 'id',
      context: 'whapi.historical.recovery',
    })
    if (existente?.id) return false // já persistida — reentrega legítima, pode descartar
    console.warn('[WHAPI] 🛟 Recuperando inbound marcado como histórico (não estava no banco):', {
      company_id: ctxSrc.company_id,
      whatsapp_id_tail: waId.slice(-12),
      idade_min: Math.round((nowMs - epochMs) / 60000),
    })
    return true
  } catch (e) {
    // Dúvida (erro ao consultar) → NÃO descartar: priorizar não perder mensagem do cliente.
    console.warn('[WHAPI] recovery histórica: erro ao checar banco — processando por segurança:', e?.message || e)
    return true
  }
}

function isWhapiEditedMessage(m) {
  if (!m || typeof m !== 'object') return false
  if (m.edited === true || m.is_edited === true || m.isEdit === true) return true
  const type = String(m.type || '').toLowerCase()
  // Whapi mobile: type "edit"; ou action.type "edit" (changelog Whapi).
  if (type === 'edit') return true
  return String(m.action?.type || '').toLowerCase() === 'edit'
}

/** Id da mensagem original editada (Whapi pode mandar action.target / edit.id). */
function resolveWhapiEditTargetId(m) {
  if (!m || typeof m !== 'object') return ''
  const type = String(m.type || '').toLowerCase()
  const actionType = String(m.action?.type || '').toLowerCase()
  if (type === 'edit' || actionType === 'edit') {
    const target =
      m.action?.target
      ?? m.action?.message_id
      ?? m.edit?.id
      ?? m.edit?.message_id
      ?? m.context?.quoted_id
      ?? m.id
    if (target != null && String(target).trim()) return String(target).trim()
  }
  return String(m.id || '').trim()
}

function extractWhapiEditedTexto(m) {
  if (!m || typeof m !== 'object') return ''
  const type = String(m.type ?? 'text').toLowerCase()
  const typed = m[type]
  const editObj = (m.edit && typeof m.edit === 'object') ? m.edit : null
  const actionObj = (m.action && typeof m.action === 'object') ? m.action : null
  return String(
    (m.text && (m.text.body ?? m.text))
    || (editObj && (editObj.body ?? editObj.text ?? editObj.caption))
    || (actionObj && ((actionObj.body ?? actionObj.text ?? actionObj.caption)
      || (actionObj.text && (actionObj.text.body ?? actionObj.text))))
    || m.body
    || m.caption
    || (typed && typeof typed === 'object' ? (typed.caption ?? typed.body ?? typed.text) : '')
    || ''
  ).trim()
}

async function applyWhapiEditedMessage(ctxSrc, m, io) {
  const id = resolveWhapiEditTargetId(m)
  if (!id || ctxSrc?.company_id == null) return false
  const texto = extractWhapiEditedTexto(m)
  // Sem texto novo não atualiza (evita apagar bolha com webhook incompleto).
  if (!texto) return false
  const updates = buildEditadaDbUpdates(texto)
  const runUpdate = async (payload, select, { withInstance } = { withInstance: true }) => {
    let query = supabase
      .from('mensagens')
      .update(payload)
      .eq('company_id', ctxSrc.company_id)
      .eq('whatsapp_id', id)
    if (withInstance && ctxSrc.whatsapp_instance_id) {
      query = query.eq('whatsapp_instance_id', ctxSrc.whatsapp_instance_id)
    }
    return query.select(select).maybeSingle()
  }
  let { data, error } = await runUpdate(updates, 'id, conversa_id, texto, tipo, editada_em', { withInstance: true })
  if (error && isMissingEditadaColumnError(error)) {
    ;({ data, error } = await runUpdate({ texto }, 'id, conversa_id, texto, tipo', { withInstance: true }))
  }
  // Fallback: linha legada sem whatsapp_instance_id / divergência de instância
  if ((!data?.id || error) && ctxSrc.whatsapp_instance_id) {
    ;({ data, error } = await runUpdate(updates, 'id, conversa_id, texto, tipo, editada_em', { withInstance: false }))
    if (error && isMissingEditadaColumnError(error)) {
      ;({ data, error } = await runUpdate({ texto }, 'id, conversa_id, texto, tipo', { withInstance: false }))
    }
  }
  if (error || !data?.id) return false
  if (io) {
    let ultima_mensagem = null
    try {
      const { data: ultima } = await supabase
        .from('mensagens')
        .select('id, texto, tipo, criado_em, direcao')
        .eq('company_id', ctxSrc.company_id)
        .eq('conversa_id', data.conversa_id)
        .order('criado_em', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (ultima && String(ultima.id) === String(data.id)) {
        ultima_mensagem = {
          id: ultima.id,
          texto,
          tipo: data.tipo || ultima.tipo,
          criado_em: ultima.criado_em,
          direcao: ultima.direcao,
          editada: true,
          editado: true,
        }
      }
    } catch (_) {}
    emitirEventoEmpresaConversa(
      io,
      ctxSrc.company_id,
      data.conversa_id,
      io.EVENTS?.MENSAGEM_EDITADA || 'mensagem_editada',
      buildMensagemEditadaSocketPayload({
        id: data.id,
        conversa_id: data.conversa_id,
        company_id: ctxSrc.company_id,
        texto,
        editada_em: data.editada_em || updates.editada_em,
        tipo: data.tipo || null,
        ultima_mensagem,
      })
    )
  }
  return true
}

/**
 * Detecta o evento de revogação ("apagar para todos") vindo do Whapi. Chega em formatos
 * variados: type 'deleted'/'revoke'/'revoked'/'trash', flag `m.deleted`, ou action.type 'delete'.
 */
function isWhapiDeletedMessage(m) {
  if (!m || typeof m !== 'object') return false
  if (m.deleted === true) return true
  const type = String(m.type || '').toLowerCase()
  if (type === 'deleted' || type === 'revoke' || type === 'revoked' || type === 'trash') return true
  const actionType = String(m.action?.type || '').toLowerCase()
  if (actionType === 'delete' || actionType === 'revoke' || actionType === 'revoked' || actionType === 'deleted') return true
  return false
}

/** Id da mensagem-alvo da revogação. Em action.type=delete o alvo vem em action.target. */
function extractWhapiDeletedTargetId(m) {
  const cands = [
    m?.action?.target,
    m?.action?.target_id,
    m?.action?.message_id,
    m?.referenced_message?.id,
    m?.context?.quoted_id,
    m?.context?.quotedId,
    m?.target,
    m?.id,
  ]
  for (const c of cands) {
    const s = c != null ? String(c).trim() : ''
    if (s) return s
  }
  return null
}

/**
 * Cliente apagou "para todos": NÃO removemos nem escondemos o conteúdo. Marcamos
 * `apagada_pelo_cliente` para o painel exibir um aviso discreto mantendo a mensagem original.
 * Só trata revogação do contato (from_me=false) — revogação nossa passa pelo endpoint próprio.
 */
async function applyWhapiDeletedMessage(ctxSrc, m, io) {
  if (ctxSrc?.company_id == null) return false
  const fromMe = Boolean(m.from_me ?? m.fromMe)
  if (fromMe) return false // apagada do nosso número: fluxo próprio (excluirMensagem), não é "cliente apagou"
  const targetId = extractWhapiDeletedTargetId(m)
  if (!targetId) return false

  const findRow = async ({ withInstance }) => {
    let query = supabase
      .from('mensagens')
      .select('id, conversa_id, apagada_pelo_cliente, apagada_para_todos')
      .eq('company_id', ctxSrc.company_id)
      .eq('whatsapp_id', targetId)
    if (withInstance && ctxSrc.whatsapp_instance_id) {
      query = query.eq('whatsapp_instance_id', ctxSrc.whatsapp_instance_id)
    }
    return query.order('id', { ascending: false }).limit(1).maybeSingle()
  }

  let { data: row, error } = await findRow({ withInstance: true })
  if ((!row?.id || error) && ctxSrc.whatsapp_instance_id) {
    // Fallback: linha legada sem whatsapp_instance_id / divergência de instância.
    ;({ data: row, error } = await findRow({ withInstance: false }))
  }
  if (error || !row?.id) return false
  // Já revogada por nós (apagada_para_todos oculta o texto) ou já marcada: não sobrescreve.
  if (row.apagada_para_todos === true || row.apagada_pelo_cliente === true) return true

  const apagadaEm = new Date().toISOString()
  const { error: errUpd } = await supabase
    .from('mensagens')
    .update({ apagada_pelo_cliente: true, apagada_pelo_cliente_em: apagadaEm })
    .eq('company_id', ctxSrc.company_id)
    .eq('id', row.id)
  if (errUpd) {
    const msg = String(errUpd.message || '')
    if (msg.includes('apagada_pelo_cliente') || msg.includes('does not exist')) {
      console.warn('[WHAPI] coluna apagada_pelo_cliente ausente — rode a migration 20260921120000.')
    } else {
      console.warn('[WHAPI] marcar apagada_pelo_cliente falhou:', errUpd.message)
    }
    return false
  }

  if (io) {
    emitirEventoEmpresaConversa(
      io,
      ctxSrc.company_id,
      row.conversa_id,
      'mensagem_apagada_cliente',
      {
        conversa_id: row.conversa_id,
        mensagem_id: row.id,
        company_id: ctxSrc.company_id,
        apagada_pelo_cliente_em: apagadaEm,
      }
    )
  }
  return true
}

/** Extrai dígitos de um JID (5534999@s.whatsapp.net → 5534999; 120363@g.us → 120363).
 * @lid NÃO é telefone — devolve vazio para o caller usar a chave lid:… */
function isLidJid(jid) {
  const s = String(jid || '').trim().toLowerCase()
  return s.endsWith('@lid') || s.endsWith('@broadcast')
}

function jidToDigits(jid) {
  if (!jid || typeof jid !== 'string') return ''
  if (isLidJid(jid)) return ''
  return String(jid).replace(/@[^@]+$/, '').replace(/\D/g, '')
}

function isGroupJid(v) {
  return typeof v === 'string' && v.trim().toLowerCase().endsWith('@g.us')
}

/** Sentinela de revogação: não é status de entrega e NUNCA pode chegar ao banco. */
const STATUS_REVOGADA = 'revogada'

/** `statuses[].code` → status interno. Escala = índice do enum de `status` da Whapi
 * (0 failed, 1 pending, 2 sent, 3 delivered, 4 read, 5 played, 6 deleted); o único ponto
 * confirmado na doc oficial é `code: 4` junto com `status: "read"`. ATENÇÃO: não é a escala
 * numérica do UltraMSG/WhatsApp (lá 1=sent, 2=delivered, 3=read) — ver `normalizeRawAckStatus`.
 * Devolve null para code ausente ou fora da escala conhecida. */
function mapWhapiCodeToStatus(code) {
  const n = code == null || code === '' ? NaN : Number(code)
  if (!Number.isFinite(n)) return null
  if (n === 0) return 'erro'
  if (n === 1) return 'pending'
  if (n === 2) return 'sent'
  if (n === 3) return 'delivered'
  if (n === 4) return 'read'
  if (n === 5) return 'played'
  if (n === 6) return STATUS_REVOGADA // deleted — revogação, não falha (F5)
  return null
}

/** `statuses[].status` → status interno. String oficial: failed|pending|sent|delivered|read|
 * played|deleted. Devolve null quando não reconhece (o chamador decide o fallback). */
function mapWhapiStatusStringToStatus(ack) {
  const s = String(ack ?? '').trim().toLowerCase()
  if (!s) return null
  // `deleted` NÃO é falha de envio: a mensagem saiu e depois foi revogada (F5 do doc 33).
  // Sentinela própria — quem trata é applyWhapiRevokedOutbound, nunca o statusZapi.
  if (s === 'deleted' || s === 'revoked') return STATUS_REVOGADA
  if (s === 'failed' || s === 'error') return 'erro'
  if (s === 'sent' || s === 'server') return 'sent'
  if (s === 'delivered' || s === 'received' || s === 'device') return 'delivered'
  if (s === 'read' || s === 'seen') return 'read'
  if (s === 'played') return 'played'
  if (s === 'pending') return 'pending'
  return null
}

/** Aviso de divergência string×code: 1x por combinação, no máximo a cada 10 min. */
const DIVERGENCIA_WARN_INTERVAL_MS = 10 * 60_000
const _divergenciasVistas = new Map()
function _avisarDivergencia(ack, code, porString, porCode) {
  const chave = `${String(ack).toLowerCase()}|${code}`
  const agora = Date.now()
  const ultimo = _divergenciasVistas.get(chave) || 0
  if (agora - ultimo < DIVERGENCIA_WARN_INTERVAL_MS) return
  if (_divergenciasVistas.size > 50) _divergenciasVistas.clear()
  _divergenciasVistas.set(chave, agora)
  console.warn('[WHAPI] ACK com status e code DIVERGENTES — valendo a string (contrato pode ter mudado)', {
    status: String(ack).slice(0, 24),
    code,
    por_string: porString,
    por_code: porCode,
  })
}

/**
 * Whapi ack/status → status interno (mesma escala do UltraMSG).
 *
 * A STRING manda; o `code` é só fallback (F2 do doc 33). Antes era o contrário, e o número
 * descartava em silêncio o campo documentado: `{status:'read', code:3}` virava `delivered`
 * (perdia o azul) e `{status:'failed', code:4}` virava `read`. `status` é a fonte
 * autoexplicativa do contrato; `code` é índice de enum, que o provedor pode renumerar numa
 * versão nova sem avisar. Divergência entre os dois agora vira aviso em log — é o sinal de que
 * o contrato mudou.
 */
function mapWhapiAckToStatus(ack, code) {
  const porString = mapWhapiStatusStringToStatus(ack)
  const porCode = mapWhapiCodeToStatus(code)
  if (porString) {
    if (porCode && porCode !== porString) _avisarDivergencia(ack, code, porString, porCode)
    return porString
  }
  if (porCode) return porCode
  // Número DENTRO do campo `status` é código da Whapi, não ACK do UltraMSG (F10 do doc 33):
  // lido na escala errada, '3' viraria `read` em vez de `delivered` — azul falso.
  const s = String(ack ?? '').trim().toLowerCase()
  if (/^\d+$/.test(s)) {
    const porNumeroNaString = mapWhapiCodeToStatus(s)
    if (porNumeroNaString) return porNumeroNaString
  }
  // String desconhecida e sem código utilizável: devolve o cru (statusZapi ignora o que não
  // canoniza, em vez de gravar lixo na coluna).
  return s || 'pending'
}

/** URL de mídia de um sub-objeto Whapi ({ link } | string). */
function mediaLink(obj) {
  if (!obj) return null
  if (typeof obj === 'string') return obj.trim().startsWith('http') ? obj.trim() : null
  if (typeof obj === 'object') {
    const v = obj.link ?? obj.url ?? obj.file
    return typeof v === 'string' && v.trim().startsWith('http') ? v.trim() : null
  }
  return null
}

/**
 * Converte um item de `messages[]` do Whapi para o formato interno esperado por receberZapi.
 * @param {object} m item de messages[]
 * @param {object} ctx { channelId, connectedPhone }
 */
/**
 * Extrai a resposta de uma mensagem interativa inbound (toque em botão / item de lista).
 * Whapi entrega em `m.reply` (buttons_reply|list_reply) ou `m.interactive` (button_reply|list_reply).
 * Retorna { id, title, description } ou null. CONFIRMAR shape exato em homologação live (doc 25).
 */
function extractInteractiveReply(m) {
  if (!m || typeof m !== 'object') return null
  const src = m.reply || m.interactive || null
  if (!src || typeof src !== 'object') return null
  const r = src.buttons_reply || src.button_reply || src.list_reply || src.selected_button || src
  // Mensagem interativa de EMPRESA (robô/modelo: `interactive: { id: 'jpeg-…', body, buttons }`)
  // não é resposta: sem sub-objeto de resposta e com `body`, o `id` é o da MÍDIA do cabeçalho.
  // Antes isso virava o texto da bolha ("jpeg-6c6d-696869-…"). O corpo é lido por
  // extractBusinessMessageText.
  if (r === src && src.body != null && r.title == null && r.selected_display_text == null && r.text == null) {
    return null
  }
  const id = r?.id ?? r?.selected_id ?? r?.selectedRowId ?? src.id ?? null
  const title = r?.title ?? r?.selected_display_text ?? r?.text ?? null
  const description = r?.description ?? null
  if (id == null && title == null) return null
  return {
    id: id != null ? String(id) : null,
    title: title != null ? String(title) : null,
    description: description != null ? String(description) : null,
  }
}

/**
 * Texto do corpo de uma mensagem interativa ENVIADA por nós (menu de lista/botões) que volta
 * como eco `from_me`. O eco traz `interactive: { header, body: { text }, footer, action }` —
 * sem `reply`/id/título, então `extractInteractiveReply` devolve null e o eco ficava sem texto
 * → '(mídia)' → '(mensagem)'. Se o eco chegar antes da triagem gravar a própria bolha, era
 * esse placeholder que aparecia no chat. Só usado para from_me (inbound segue intocado).
 */
function extractSentInteractiveBodyText(m) {
  const src = m?.interactive
  if (!src || typeof src !== 'object') return ''
  const pick = (part) => {
    if (part == null) return ''
    if (typeof part === 'string') return part.trim()
    if (typeof part === 'object' && typeof part.text === 'string') return part.text.trim()
    return ''
  }
  return pick(src.body) || pick(src.header) || ''
}

/**
 * Texto de mensagem RECEBIDA de uma empresa (robô / modelo aprovado — `source: business_api`):
 * lista (`list`), botões (`buttons`), modelo (`hsm`) e interativa com corpo (`interactive`).
 * O texto vem em `list.body` / `buttons.text` / `hsm.body` / `interactive.body`, que o
 * normalizador não lia: virava '(mídia)' e era DESCARTADA. Ex.: atendente operando o robô
 * da Energisa pelo ZapERP via os próprios cliques ("Baixar arquivo da fatura") mas nunca o
 * menu que o robô mandou; corretora não via "Seu pagamento foi confirmado" da Mapfre.
 * As opções viram linhas "• Opção" para o atendente saber o que o robô ofereceu.
 * Só inbound (o eco from_me dos NOSSOS menus segue pelo caminho de sempre).
 */
function extractBusinessMessageText(m, type) {
  if (!m || typeof m !== 'object') return ''
  const src = m[type]
  if (!src || typeof src !== 'object') return ''
  const pick = (part) => {
    if (part == null) return ''
    if (typeof part === 'string') return part.trim()
    if (typeof part === 'object' && typeof part.text === 'string') return part.text.trim()
    return ''
  }
  let corpo = ''
  const opcoes = []
  if (type === 'list') {
    corpo = pick(src.body)
    for (const sec of Array.isArray(src.sections) ? src.sections : []) {
      for (const row of Array.isArray(sec?.rows) ? sec.rows : []) {
        const t = pick(row?.title)
        if (t) opcoes.push(t)
      }
    }
  } else if (type === 'buttons') {
    corpo = pick(src.text) || pick(src.body)
  } else if (type === 'hsm' || type === 'interactive') {
    corpo = pick(src.body)
  } else {
    return ''
  }
  if (type !== 'list') {
    for (const b of Array.isArray(src.buttons) ? src.buttons : []) {
      const t = pick(b?.text) || pick(b?.title)
      if (t) opcoes.push(t)
    }
  }
  const header = (src.header && typeof src.header === 'object' && String(src.header.type || '') === 'text')
    ? pick(src.header.text)
    : (typeof src.header === 'string' ? src.header.trim() : '')
  const partes = []
  if (header) partes.push(`*${header}*`)
  if (corpo) partes.push(corpo)
  const linhas = [...new Set(opcoes)].slice(0, 12).map((o) => `• ${o}`)
  if (linhas.length) partes.push(linhas.join('\n'))
  return partes.join('\n\n').trim()
}

/**
 * Extrai o voto de uma enquete inbound. Whapi (INFERÊNCIA — confirmar live): `m.action`
 * (type 'vote') com `votes`/`selected_options` e `target` = id da mensagem da enquete.
 * As opções podem vir como texto (ideal) ou hash/índice. Retorna { target, options: string[] }.
 */
function extractPollVote(m) {
  if (!m || typeof m !== 'object') return { target: null, options: [] }
  const a = m.action || m.poll || m
  const target = a.target ?? a.poll_id ?? a.message_id ?? m.context?.quoted_id ?? null
  let raw = a.votes ?? a.selected_options ?? a.options ?? m.votes ?? []
  if (!Array.isArray(raw)) raw = raw != null ? [raw] : []
  const options = raw
    .map((v) => {
      if (v == null) return ''
      if (typeof v === 'string') return v.trim()
      if (typeof v === 'object') {
        // Whapi manda { id: '<sha256-base64>' } — o id É o voto a resolver.
        return String(v.name ?? v.title ?? v.text ?? v.option ?? v.id ?? '').trim()
      }
      return String(v).trim()
    })
    .filter(Boolean)
  return { target: target != null ? String(target) : null, options }
}

/** Metadados da mensagem de enquete (type=poll). */
function extractPollMessage(m) {
  if (!m || typeof m !== 'object') return null
  const p = (m.poll && typeof m.poll === 'object') ? m.poll : m
  const title = String(p.title ?? p.name ?? m.title ?? '').trim()
  let raw = p.options ?? m.options ?? []
  if (!Array.isArray(raw)) raw = []
  const options = [...new Set(raw.map((v) => {
    if (v == null) return ''
    if (typeof v === 'string') return v.trim()
    if (typeof v === 'object') return String(v.name ?? v.title ?? v.text ?? '').trim()
    return String(v).trim()
  }).filter(Boolean))].slice(0, 12)
  if (!title && !options.length) return null
  const count = p.count === 0 || p.count === '0' ? 0 : 1
  return { title: title || 'Enquete', options, count }
}

function pollPreviewText(poll) {
  if (!poll) return ''
  const lines = [`📊 ${poll.title || 'Enquete'}`]
  for (const opt of poll.options || []) lines.push(`• ${opt}`)
  return lines.join('\n')
}

/**
 * Busca a enquete original no banco e resolve hashes de voto → texto da opção.
 * Atualiza reply_meta.poll (last_vote + results) e emite patch em tempo real.
 */
async function enrichNormalizedPollVote(normalized, ctxSrc, io) {
  if (!normalized?.pollVoteTarget || ctxSrc?.company_id == null) return normalized
  const target = String(normalized.pollVoteTarget).trim()
  if (!target) return normalized

  async function findPollRow() {
    let query = supabase
      .from('mensagens')
      .select('id, conversa_id, texto, tipo, reply_meta, whatsapp_id')
      .eq('company_id', ctxSrc.company_id)
      .eq('whatsapp_id', target)
      .eq('tipo', 'poll')
    if (ctxSrc.whatsapp_instance_id) {
      query = query.eq('whatsapp_instance_id', ctxSrc.whatsapp_instance_id)
    }
    const { data } = await query.maybeSingle()
    if (data) return data

    // Sem filtro de instância (legado / divergência null vs id)
    const { data: loose } = await supabase
      .from('mensagens')
      .select('id, conversa_id, texto, tipo, reply_meta, whatsapp_id')
      .eq('company_id', ctxSrc.company_id)
      .eq('whatsapp_id', target)
      .eq('tipo', 'poll')
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (loose) return loose

    // Fallback: última enquete da conversa (quando o target não bate o whatsapp_id gravado)
    const conversaId = normalized.conversa_id || normalized.chatId || null
    if (conversaId) {
      const { data: byConv } = await supabase
        .from('mensagens')
        .select('id, conversa_id, texto, tipo, reply_meta, whatsapp_id')
        .eq('company_id', ctxSrc.company_id)
        .eq('conversa_id', Number(conversaId))
        .eq('tipo', 'poll')
        .order('criado_em', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (byConv) return byConv
    }
    return null
  }

  const pollRow = await findPollRow()
  if (!pollRow) {
    // Nunca persistir hash cru
    const rawVotes = Array.isArray(normalized.pollVoteOptions) ? normalized.pollVoteOptions : []
    if (rawVotes.some((v) => looksLikePollOptionHash(v))) {
      normalized.body = '(voto na enquete)'
      normalized.texto = normalized.body
      normalized.message = normalized.body
    }
    return normalized
  }

  const pollMeta = (pollRow.reply_meta && typeof pollRow.reply_meta === 'object' && pollRow.reply_meta.poll)
    ? { ...pollRow.reply_meta.poll }
    : {}
  let options = Array.isArray(pollMeta.options) ? pollMeta.options : []
  // Enquete antiga/sem reply_meta: recupera opções do preview "📊 Título\n• A\n• B"
  if (!options.length && pollRow.texto) {
    const lines = String(pollRow.texto).split('\n').map((l) => l.trim()).filter(Boolean)
    options = lines
      .filter((l) => l.startsWith('•') || l.startsWith('-'))
      .map((l) => l.replace(/^[•\-]\s*/, '').trim())
      .filter(Boolean)
  }
  const optionIds = Array.isArray(pollMeta.option_ids) && pollMeta.option_ids.length
    ? pollMeta.option_ids
    : buildPollOptionIdMap(options)
  const resultsForMap = Array.isArray(pollMeta.results) && pollMeta.results.length
    ? pollMeta.results
    : optionIds

  const rawVotes = Array.isArray(normalized.pollVoteOptions) ? normalized.pollVoteOptions : []
  // Tenta results/option_ids e, se vazio, as opções em texto puro
  let labels = resolvePollVoteLabels(rawVotes, resultsForMap.length ? resultsForMap : options)
  if (!labels.length && options.length) {
    labels = resolvePollVoteLabels(rawVotes, options)
  }
  const resolved = labels.length
    ? labels
    : rawVotes.filter((v) => v && !looksLikePollOptionHash(v))

  if (resolved.length) {
    normalized.pollVoteOptions = resolved
    normalized.body = resolved.join(', ')
    normalized.texto = normalized.body
    normalized.message = normalized.body
    if (normalized.text && typeof normalized.text === 'object') {
      normalized.text = { ...normalized.text, message: normalized.body }
    }
  } else if (rawVotes.some((v) => looksLikePollOptionHash(v))) {
    normalized.body = '(voto na enquete)'
    normalized.texto = normalized.body
    normalized.message = normalized.body
  }

  const nextPoll = {
    ...pollMeta,
    options: options.length ? options : pollMeta.options,
    option_ids: optionIds,
    last_vote: {
      options: resolved.length ? resolved : (rawVotes.filter((v) => !looksLikePollOptionHash(v))),
      at: new Date().toISOString(),
      voter_whatsapp_id: normalized.id || null,
    },
  }
  if (!nextPoll.last_vote.options.length && resolved.length) {
    nextPoll.last_vote.options = resolved
  }
  const nextReplyMeta = {
    ...(pollRow.reply_meta && typeof pollRow.reply_meta === 'object' ? pollRow.reply_meta : {}),
    poll: nextPoll,
  }

  try {
    const { data: updated } = await supabase
      .from('mensagens')
      .update({ reply_meta: nextReplyMeta })
      .eq('company_id', ctxSrc.company_id)
      .eq('id', pollRow.id)
      .select('id, conversa_id, tipo, reply_meta, texto')
      .maybeSingle()

    if (updated && io) {
      emitirEventoEmpresaConversa(
        io,
        ctxSrc.company_id,
        updated.conversa_id,
        io.EVENTS?.MENSAGEM_EDITADA || 'mensagem_editada',
        {
          id: Number(updated.id),
          conversa_id: Number(updated.conversa_id),
          company_id: Number(ctxSrc.company_id),
          texto: updated.texto,
          conteudo: updated.texto,
          tipo: updated.tipo || 'poll',
          reply_meta: updated.reply_meta || nextReplyMeta,
          editada: false,
          editado: false,
          poll_vote: true,
        }
      )
    }
  } catch (e) {
    console.warn('[WHAPI] falha ao atualizar reply_meta da enquete:', e?.message || e)
  }

  return normalized
}

/**
 * messages.patch (messages_updates): atualiza contagem/resultados da enquete e
 * resolve o voto do trigger quando vier com hashes.
 */
async function applyWhapiPollMessageUpdate(ctxSrc, update, io) {
  if (!update || typeof update !== 'object' || ctxSrc?.company_id == null) return null
  const after = update.after_update || update.after || null
  if (!after || String(after.type || '').toLowerCase() !== 'poll') return null
  const pollId = String(update.id || after.id || '').trim()
  if (!pollId) return null

  const poll = after.poll && typeof after.poll === 'object' ? after.poll : null
  if (!poll) return null

  const title = String(poll.title || '').trim()
  const options = Array.isArray(poll.options)
    ? poll.options.map((o) => String(o ?? '').trim()).filter(Boolean)
    : []
  const results = Array.isArray(poll.results)
    ? poll.results.map((r) => ({
      name: String(r?.name ?? '').trim(),
      id: r?.id != null ? String(r.id) : undefined,
      count: Number(r?.count) || 0,
      voters: Array.isArray(r?.voters) ? r.voters : [],
    })).filter((r) => r.name || r.id)
    : []

  let query = supabase
    .from('mensagens')
    .select('id, conversa_id, texto, tipo, reply_meta')
    .eq('company_id', ctxSrc.company_id)
    .eq('whatsapp_id', pollId)
  if (ctxSrc.whatsapp_instance_id) {
    query = query.eq('whatsapp_instance_id', ctxSrc.whatsapp_instance_id)
  }
  const { data: pollRow } = await query.maybeSingle()
  if (!pollRow) return null

  const prev = (pollRow.reply_meta && typeof pollRow.reply_meta === 'object' && pollRow.reply_meta.poll)
    ? pollRow.reply_meta.poll
    : {}

  const trigger = update.trigger || null
  const triggerVote = (trigger && String(trigger.action?.type || '').toLowerCase() === 'vote')
    ? extractPollVote(trigger)
    : null
  let lastVoteOptions = null
  if (triggerVote?.options?.length) {
    lastVoteOptions = resolvePollVoteLabels(triggerVote.options, results.length ? results : (prev.options || options))
    if (!lastVoteOptions.length) lastVoteOptions = triggerVote.options.filter((v) => !looksLikePollOptionHash(v))
  }

  const nextPoll = {
    ...prev,
    title: title || prev.title,
    options: options.length ? options : prev.options,
    option_ids: buildPollOptionIdMap(options.length ? options : prev.options),
    count: poll.vote_limit === 0 || poll.count === 0 ? 0 : (prev.count ?? 1),
    total: poll.total != null ? Number(poll.total) : prev.total,
    results,
    ...(lastVoteOptions?.length
      ? { last_vote: { options: lastVoteOptions, at: new Date().toISOString() } }
      : {}),
  }
  const nextReplyMeta = {
    ...(pollRow.reply_meta && typeof pollRow.reply_meta === 'object' ? pollRow.reply_meta : {}),
    poll: nextPoll,
  }

  const { data: updated } = await supabase
    .from('mensagens')
    .update({ reply_meta: nextReplyMeta })
    .eq('company_id', ctxSrc.company_id)
    .eq('id', pollRow.id)
    .select('id, conversa_id, tipo, reply_meta, texto')
    .maybeSingle()

  if (updated && io) {
    emitirEventoEmpresaConversa(
      io,
      ctxSrc.company_id,
      updated.conversa_id,
      io.EVENTS?.MENSAGEM_EDITADA || 'mensagem_editada',
      {
        id: Number(updated.id),
        conversa_id: Number(updated.conversa_id),
        company_id: Number(ctxSrc.company_id),
        texto: updated.texto,
        conteudo: updated.texto,
        tipo: updated.tipo || 'poll',
        reply_meta: updated.reply_meta || nextReplyMeta,
        editada: false,
        editado: false,
        poll_vote: true,
      }
    )
  }

  return { pollRow: updated, lastVoteOptions, trigger }
}

/** Formata um valor monetário cheio (não centavos) para o resumo de pedido/produto inbound. */
function formatWhapiMoney(value, currency) {
  const n = Number(value)
  if (!Number.isFinite(n)) return ''
  const code = String(currency || '').trim().toUpperCase()
  try {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: code || 'BRL' }).format(n)
  } catch {
    return `${n.toFixed(2)}${code ? ` ${code}` : ''}`
  }
}

/**
 * Resumo legível de um pedido recebido (type 'order'). A API Whapi entrega só o agregado
 * (item_count, total_price, currency) — sem os itens individuais —, então mostramos uma linha
 * em vez de um cartão por produto.
 */
function buildWhapiOrderSummary(order) {
  if (!order || typeof order !== 'object') return ''
  const partes = ['🛒 Pedido recebido']
  const itemCount = Number(order.item_count)
  if (Number.isFinite(itemCount) && itemCount > 0) {
    partes.push(`${itemCount} ${itemCount > 1 ? 'itens' : 'item'}`)
  }
  const preco = formatWhapiMoney(order.total_price, order.currency)
  if (preco) partes.push(preco)
  return partes.join(' • ')
}

/**
 * Produto recebido do cliente (type 'product'): a mensagem só traz product_id + catalog_id.
 * Resolve nome/preço/moeda/imagem no catálogo Whapi (best-effort, espelha enrichNormalizedPollVote)
 * para a bolha mostrar o cartão. Falha de rede nunca derruba o inbound — fica o cartão mínimo.
 */
async function enrichNormalizedProduct(normalized, ctxSrc) {
  const ref = normalized?.productRef
  if (!ref || ctxSrc?.company_id == null) return normalized
  const productId = String(ref.product_id || '').trim()
  const meta = { id: productId || null, catalog_id: ref.catalog_id || null, name: null, price: null, currency: null, image: null }
  if (productId) {
    try {
      const whapiCatalog = require('../services/providers/whapi/catalog')
      const res = await whapiCatalog.getProduct(productId, {
        companyId: ctxSrc.company_id,
        whatsappInstanceId: ctxSrc.whatsapp_instance_id || undefined,
      })
      const p = res && res.ok ? res.product : null
      if (p) {
        meta.name = p.name || null
        meta.price = p.price != null ? p.price : (p.sale_price != null ? p.sale_price : null)
        meta.currency = p.currency || null
        meta.image = p.image || (Array.isArray(p.images) ? p.images[0] : null) || null
      }
    } catch (e) {
      console.warn('[WHAPI] getProduct inbound falhou:', e?.message || e)
    }
  }
  normalized.productMeta = meta
  const nome = meta.name ? String(meta.name).trim() : ''
  const preco = meta.price != null ? formatWhapiMoney(meta.price, meta.currency) : ''
  const body = nome ? ['🛍️ ' + nome, preco].filter(Boolean).join('\n') : '🛍️ Produto'
  normalized.body = body
  normalized.message = body
  normalized.text = { message: body }
  normalized.texto = body
  return normalized
}

/**
 * Produto CITADO numa pergunta do cliente (product_inquiry): a mensagem é um texto que referencia
 * um produto do catálogo. Resolve nome/preço/moeda/imagem (best-effort, espelha enrichNormalizedProduct)
 * e anexa `normalized.quotedProduct` para buildWebhookReplyMeta montar a citação com o cartão do produto
 * (foto + nome + preço) em vez do rótulo solto "Mensagem". Falha de rede nunca derruba o inbound.
 */
async function enrichQuotedProduct(normalized, ctxSrc) {
  const ref = normalized?.quotedProductRef
  if (!ref) return normalized
  const productId = String(ref.product_id || '').trim()
  const meta = { id: productId || null, catalog_id: ref.catalog_id || null, name: null, price: null, currency: null, image: null }
  if (productId && ctxSrc?.company_id != null) {
    try {
      const whapiCatalog = require('../services/providers/whapi/catalog')
      const res = await whapiCatalog.getProduct(productId, {
        companyId: ctxSrc.company_id,
        whatsappInstanceId: ctxSrc.whatsapp_instance_id || undefined,
      })
      const p = res && res.ok ? res.product : null
      if (p) {
        meta.name = p.name || null
        meta.price = p.price != null ? p.price : (p.sale_price != null ? p.sale_price : null)
        meta.currency = p.currency || null
        meta.image = p.image || (Array.isArray(p.images) ? p.images[0] : null) || null
      }
    } catch (e) {
      console.warn('[WHAPI] getProduct (produto citado) inbound falhou:', e?.message || e)
    }
  }
  normalized.quotedProduct = meta
  // Pergunta sem texto (cliente só tocou no produto, sem digitar): evita bolha vazia / drop pelo
  // guard de placeholder — usa o resumo do produto como corpo. Se já houver texto, preserva.
  const hadText = String(normalized.body ?? normalized.texto ?? '').trim()
  if (!hadText) {
    const nome = meta.name ? String(meta.name).trim() : ''
    const preco = meta.price != null ? formatWhapiMoney(meta.price, meta.currency) : ''
    const body = nome ? ['🛍️ ' + nome, preco].filter(Boolean).join('\n') : '🛍️ Produto do catálogo'
    normalized.body = body
    normalized.message = body
    normalized.text = { message: body }
    normalized.texto = body
  }
  return normalized
}

/**
 * Pedido recebido do cliente (type 'order'): busca os ITENS do pedido (GET /business/orders) e monta
 * `normalized.orderMeta` { order_id, item_count, total_price, currency, title, preview, items[] } para a
 * bolha OrderMessage mostrar foto + nome + qtd + preço de cada item e o total. Best-effort: se a busca
 * falhar (sem token, conta comum, rede), fica o resumo + o preview (miniatura do webhook) e nunca
 * derruba o inbound. Espelha enrichNormalizedProduct.
 */
async function enrichNormalizedOrder(normalized, ctxSrc) {
  const ref = normalized?.orderRef
  if (!ref) return normalized
  const meta = {
    order_id: ref.order_id || null,
    item_count: ref.item_count != null ? ref.item_count : null,
    total_price: ref.total_price != null ? ref.total_price : null,
    currency: ref.currency || null,
    title: ref.title || null,
    preview: ref.preview || null,
    items: [],
  }
  if (ref.order_id && ctxSrc?.company_id != null) {
    try {
      const whapiOrders = require('../services/providers/whapi/orders')
      const res = await whapiOrders.getOrder(ref.order_id, {
        orderToken: ref.token || undefined,
        companyId: ctxSrc.company_id,
        whatsappInstanceId: ctxSrc.whatsapp_instance_id || undefined,
      })
      if (res && res.ok && Array.isArray(res.items)) meta.items = res.items
    } catch (e) {
      console.warn('[WHAPI] getOrder inbound falhou:', e?.message || e)
    }
  }
  normalized.orderMeta = meta
  // Corpo: resumo (🛒 • N itens • total) + nomes dos itens quando houver. Nunca vazio → não é
  // descartado pelo guard de placeholder e vira o preview do card na lista de conversas.
  const base = buildWhapiOrderSummary({ item_count: meta.item_count, total_price: meta.total_price, currency: meta.currency }) || '🛒 Pedido recebido'
  const nomes = meta.items.map((i) => (i && i.name ? String(i.name).trim() : '')).filter(Boolean)
  const body = nomes.length ? `${base}\n${nomes.map((n) => `• ${n}`).join('\n')}` : base
  normalized.body = body
  normalized.message = body
  normalized.text = { message: body }
  normalized.texto = body
  return normalized
}

/**
 * Mensagem que veio de um ANÚNCIO "clique para WhatsApp" (Instagram/Facebook Ads). O WhatsApp
 * mostra acima do texto o cartão do anúncio (criativo + título + texto + origem); a Whapi entrega
 * esses dados em `context.ad` (doc Whapi "Incoming message from Facebook Ads"):
 *   { title, body, media_type, preview_url, media_url, source:{ id, type, url }, attrib, ctwa }
 * O texto do cliente segue em `text.body`. Aceita também os nomes do objeto `referral` da Cloud
 * API da Meta e do `externalAdReply` (Baileys) — mesmo dado, outro dialeto. Devolve null quando
 * não há nada exibível. Puro (testável).
 */
function extractWhapiAdMeta(m) {
  if (!m || typeof m !== 'object') return null
  const ctxObj = (m.context && typeof m.context === 'object') ? m.context : null
  const raw = [ctxObj?.ad, m.ad, m.referral, ctxObj?.referral, ctxObj?.external_ad_reply, ctxObj?.externalAdReply]
    .find((v) => v && typeof v === 'object' && !Array.isArray(v))
  if (!raw) return null
  const str = (v) => (v != null && String(v).trim() ? String(v).trim() : null)
  const src = (raw.source && typeof raw.source === 'object') ? raw.source : {}
  const meta = {
    title: str(raw.title ?? raw.headline),
    body: str(raw.body ?? raw.description),
    media_type: str(raw.media_type ?? raw.mediaType),
    image: str(raw.preview_url ?? raw.thumbnail_url ?? raw.thumbnailUrl ?? raw.image_url ?? raw.thumbnail),
    media_url: str(raw.media_url ?? raw.video_url ?? raw.mediaUrl),
    source_url: str(src.url ?? raw.source_url ?? raw.sourceUrl),
    source_type: str(src.type ?? raw.source_type ?? raw.sourceType),
    source_id: str(src.id ?? raw.source_id ?? raw.sourceId),
    ctwa: str(raw.ctwa ?? raw.ctwa_clid),
  }
  // A miniatura precisa ser URL/data URI renderizável; senão some (o cartão cai no fundo de marca).
  if (meta.image && !/^(https?:\/\/|data:image\/)/i.test(meta.image)) meta.image = null
  // Os links viram window.open no front: só http(s) — nada de javascript:/data: vindo do payload.
  if (meta.source_url && !/^https?:\/\//i.test(meta.source_url)) meta.source_url = null
  if (meta.media_url && !/^https?:\/\//i.test(meta.media_url)) meta.media_url = null
  if (!meta.title && !meta.body && !meta.image && !meta.source_url) return null
  return meta
}

function normalizeWhapiMessageToInternal(m, ctx = {}) {
  if (!m || typeof m !== 'object') return null
  const channelId = ctx.channelId
  const fromMe = Boolean(m.from_me ?? m.fromMe)
  const chatJid = String(m.chat_id ?? m.chatId ?? m.chat?.id ?? '').trim()
  const fromJid = String(m.from ?? '').trim()
  const isGroup = isGroupJid(chatJid) || isGroupJid(fromJid)
  const type = String(m.type ?? 'text').toLowerCase()
  const actionType = String(m.action?.type || '').toLowerCase()
  const isReaction = type === 'reaction' || (type === 'action' && actionType === 'reaction')
  // Voto em enquete: type 'action' + action.type 'vote' (ou type poll_vote/vote).
  // Vira inbound de texto (opção escolhida) p/ a URA tratar como resposta. CONFIRMAR shape live (doc 25 §29).
  const isPollVote = (type === 'action' && actionType === 'vote') || type === 'poll_vote' || type === 'vote'
  const isEdit = Boolean(
    m.edited || m.is_edited || m.isEdit
    || type === 'edit'
    || actionType === 'edit'
  )
  // Produto compartilhado pelo cliente (type 'product'): só vem product_id + catalog_id;
  // nome/preço/imagem são resolvidos depois por enrichNormalizedProduct (catálogo Whapi).
  const productRef = (type === 'product' && m.product && typeof m.product === 'object')
    ? {
        product_id: String(m.product.product_id ?? m.product.id ?? '').trim() || null,
        catalog_id: String(m.product.catalog_id ?? '').trim() || null,
      }
    : null
  // Pergunta do cliente SOBRE um produto do catálogo ("product_inquiry"): o cliente toca num produto
  // e manda uma mensagem — chega como type:'text' com context.quoted_type:'product' +
  // context.quoted_content:{catalog_id,product_id}. NÃO é um type:'product' (esse só vem from_me).
  // Guarda só a referência; nome/preço/imagem são resolvidos depois por enrichQuotedProduct.
  const quotedCtx = (m.context && typeof m.context === 'object') ? m.context : null
  const quotedContent = (quotedCtx && typeof quotedCtx.quoted_content === 'object') ? quotedCtx.quoted_content : null
  const quotedProductRef = (quotedContent
    && (String(quotedCtx.quoted_type || '').toLowerCase() === 'product' || quotedContent.product_id))
    ? {
        product_id: String(quotedContent.product_id ?? '').trim() || null,
        catalog_id: String(quotedContent.catalog_id ?? '').trim() || null,
      }
    : null
  // Pedido (carrinho) do cliente (type 'order'): o webhook traz só o agregado + token; os ITENS
  // (nome/preço/imagem) são buscados depois por enrichNormalizedOrder via GET /business/orders.
  const orderSummary = type === 'order' ? buildWhapiOrderSummary(m.order) : ''
  const orderRef = (type === 'order' && m.order && typeof m.order === 'object')
    ? {
        order_id: String(m.order.order_id ?? m.order.id ?? '').trim() || null,
        token: m.order.token != null ? String(m.order.token) : null,
        item_count: Number.isFinite(Number(m.order.item_count)) ? Number(m.order.item_count) : null,
        total_price: m.order.total_price != null ? Number(m.order.total_price) : null,
        currency: m.order.currency != null ? String(m.order.currency) : null,
        title: m.order.title != null ? String(m.order.title) : null,
        preview: typeof m.order.preview === 'string' ? m.order.preview : null,
      }
    : null
  // Pré-visualização de link (type 'link_preview'): o cliente manda uma URL e o WhatsApp monta o
  // cartão (foto + título + descrição + domínio). Tudo já vem no webhook (sem API extra). O texto
  // fica no body; aqui guardamos o meta do cartão para a bolha LinkPreviewMessage renderizar.
  const linkPreviewMeta = (type === 'link_preview' && m.link_preview && typeof m.link_preview === 'object')
    ? {
        url: m.link_preview.url != null ? String(m.link_preview.url)
          : (m.link_preview.canonical_url != null ? String(m.link_preview.canonical_url) : null),
        title: m.link_preview.title != null ? String(m.link_preview.title) : null,
        description: m.link_preview.description != null ? String(m.link_preview.description) : null,
        preview: typeof m.link_preview.preview === 'string' ? m.link_preview.preview : null,
      }
    : null
  // Anúncio "clique para WhatsApp": cartão do anúncio acima do texto (bolha AdReferralMessage).
  // Se o cliente não digitou nada, o corpo vira um rótulo sintético (senão o inbound sem texto
  // seria descartado como placeholder) — marcado p/ o front não repetir o título embaixo do cartão.
  const adMeta = fromMe ? null : extractWhapiAdMeta(m)
  // Só mensagem de TEXTO ganha o rótulo: numa foto/vídeo sem legenda ele viraria legenda da mídia.
  const adFallback = (adMeta && (type === 'text' || type === 'link_preview'))
    ? `📣 Anúncio${adMeta.title ? `: ${adMeta.title}` : ''}`
    : ''
  // Outros `action` (ex. media_notify) não são mensagem de atendimento — edit/vote/reaction passam.
  if (type === 'action' && !isReaction && !isPollVote && !isEdit) return null
  if (type === 'deleted' || type === 'revoke' || type === 'revoked' || m.deleted === true) return null

  let phone = ''
  let remoteJid = ''
  let participantPhone = ''
  if (isGroup) {
    remoteJid = isGroupJid(chatJid) ? chatJid : (isGroupJid(fromJid) ? fromJid : chatJid)
    phone = remoteJid
    const fromCandidate = [m.from, m.author, m.participant]
      .map((v) => String(v || '').trim())
      .find((s) => s && !isGroupJid(s))
    participantPhone = jidToDigits(fromCandidate || '')
  } else {
    remoteJid = chatJid || fromJid
    const digits = jidToDigits(remoteJid) || jidToDigits(chatJid) || jidToDigits(fromJid)
    if (digits) {
      phone = normalizePhoneBR(digits) || digits
    } else {
      const lidJid = [chatJid, fromJid, remoteJid].find(isLidJid) || ''
      // Preserva o JID @lid para o pipeline (resolveConversationKeyFromZapi → lid:…).
      phone = lidJid || remoteJid
    }
  }

  const messageId = resolveWhapiEditTargetId(m) || ((m.id && String(m.id).trim()) ? String(m.id).trim() : null)

  // Resposta interativa (toque em botão/lista): o título vira o texto do inbound para a URA
  // tratar como uma resposta digitada; o id fica disponível p/ casamento exato futuro.
  const interactiveReply = (type === 'reply' || type === 'interactive')
    ? extractInteractiveReply(m)
    : null
  const pollVote = isPollVote ? extractPollVote(m) : null
  const pollMsg = (type === 'poll' && !isPollVote) ? extractPollMessage(m) : null

  // Voto: nunca colocar hash SHA-256 no body — enrich resolve para o texto da opção.
  // Até lá usamos placeholder (evita bolha com "a4ayc/80/…=" no chat).
  const pollVotePreview = pollVote
    ? (pollVote.options.some((o) => !looksLikePollOptionHash(o))
      ? pollVote.options.filter((o) => !looksLikePollOptionHash(o)).join(', ')
      : '') || '(voto na enquete)'
    : null

  // Texto: { text: { body } }; link_preview; resposta interativa; voto de enquete; caption em mídia.
  // Edição: prioriza extractWhapiEditedTexto (type=edit / action.edit / edited:true).
  let textBody = String(
    (isEdit && extractWhapiEditedTexto(m))
    || (m.text && (m.text.body ?? m.text))
    || (type === 'link_preview' && (m.link_preview?.body || m.link_preview?.title))
    || (interactiveReply && (interactiveReply.title || interactiveReply.id))
    || (fromMe && type === 'interactive' && extractSentInteractiveBodyText(m))
    || pollVotePreview
    || (pollMsg && pollPreviewText(pollMsg))
    || orderSummary
    || (productRef ? '🛍️ Produto' : '')
    || m.body
    || m.caption
    || m[type]?.caption
    || adFallback
    || ''
  )
  if (adMeta && adFallback && textBody === adFallback) adMeta.texto_sintetico = true

  // Inbound que chegava SEM texto e era descartado como '(mídia)' (ver extractBusinessMessageText
  // e TEXTO_MENSAGEM_INDISPONIVEL). Só preenche quando nada acima produziu texto.
  let inboundFallbackText = ''
  // Mensagem AUTOMÁTICA de empresa (robô/modelo/OTP) resgatada aqui: o receberZapi grava e mostra,
  // mas não reabre conversa encerrada nem dispara triagem/ausência (antes era descartada, então
  // nada disso acontecia — e responder robô com robô só gera ping-pong). Ver inboundRoboEmpresa.
  let inboundRoboEmpresa = false
  if (!fromMe && !textBody) {
    if (type === 'list' || type === 'buttons' || type === 'hsm' || type === 'interactive') {
      inboundFallbackText = extractBusinessMessageText(m, type)
      inboundRoboEmpresa = Boolean(inboundFallbackText)
    } else if (type === 'unknown') {
      // Cliente REAL cuja mensagem não foi decifrada: segue como mensagem comum (reabre/triagem).
      inboundFallbackText = TEXTO_MENSAGEM_INDISPONIVEL
    } else if (type === 'system' && String(m.subtype || '') === 'biz_content_placeholder') {
      // "Você recebeu um código de uso único… só no aparelho principal" (OTP de empresa).
      const sysBody = String(m.system?.body || '').trim()
      inboundFallbackText = /one-time passcode/i.test(sysBody)
        ? '🔒 Você recebeu um código de uso único. Por segurança, ele só aparece no WhatsApp do celular principal.'
        : (sysBody ? `🔒 ${sysBody}` : '')
      inboundRoboEmpresa = Boolean(inboundFallbackText)
    }
  }
  if (inboundFallbackText) textBody = inboundFallbackText

  // Mídia por tipo (Fase B faz o download; aqui já mapeamos a URL para não perder o link).
  // GIF (`type: gif`) e vídeo-recado circular (`type: short`, PTV) são MP4 no Whapi: sem este
  // mapeamento chegavam como "(mídia)" sem arquivo. Entram no pipeline como vídeo.
  const isVideoLike = type === 'video' || type === 'gif' || type === 'short'
  const imageUrl = type === 'image' ? mediaLink(m.image) : null
  const audioUrl = (type === 'audio' || type === 'voice' || type === 'ptt') ? mediaLink(m.audio ?? m.voice) : null
  const videoUrl = isVideoLike ? mediaLink(m[type] ?? m.video) : null
  const documentUrl = (type === 'document' || type === 'file') ? mediaLink(m.document ?? m.file) : null
  const stickerUrl = type === 'sticker' ? mediaLink(m.sticker) : null
  const captionText = m[type]?.caption ?? m.caption ?? null
  // Largura × altura que o Whapi manda na mídia: a bolha nasce na forma certa ao abrir a conversa
  // (sem isto a moldura nascia quadrada e mudava de altura à vista — "pulo" ao entrar).
  const mediaDims = (type === 'image' || isVideoLike || type === 'sticker')
    ? dimsFromWhapiMedia(m[type] ?? (isVideoLike ? m.video : null))
    : null
  const fileName = m.document?.file_name ?? m.document?.filename ?? m.file?.filename ?? null

  // Reação: emoji + alvo.
  const reactionPayload = isReaction
    ? {
        value: m.action?.emoji ?? m.reaction?.emoji ?? m.emoji ?? '',
        emoji: m.action?.emoji ?? m.reaction?.emoji ?? m.emoji ?? '',
        time: m.timestamp ?? null,
        messageId: m.action?.target ?? m.reaction?.message_id ?? m.reaction?.target ?? m.context?.quoted_id ?? null,
      }
    : null

  // Citação / reply.
  const quotedId = m.context?.quoted_id ?? m.context?.quotedId ?? m.quoted_id ?? null
  const quotedMsg = m.context?.quoted_content ?? m.quotedMsg ?? (quotedId ? { id: quotedId } : null)

  // Localização.
  const locSrc = (type === 'location' && m.location)
    || (type === 'live_location' && (m.live_location || m.location))
    || null
  const loc = (locSrc && typeof locSrc === 'object') ? locSrc : null
  const locationPayload = loc ? {
    latitude: Number(loc.latitude ?? loc.lat) || 0,
    longitude: Number(loc.longitude ?? loc.lng) || 0,
    address: String(loc.address ?? loc.caption ?? '').trim(),
    name: String(loc.name ?? '').trim(),
  } : undefined

  const contactPayload = (type === 'contact' && m.contact && typeof m.contact === 'object')
    ? {
        displayName: m.contact.name || null,
        formattedName: m.contact.name || null,
        vCard: m.contact.vcard || m.contact.vCard || null,
      }
    : undefined
  // Vários contatos de uma vez: Whapi envia type "contact_list" com contact_list.list [{ name, vcard }].
  // Fallbacks: type "contacts" / m.contacts / contact.contacts (formatos antigos ou de outros provedores).
  const contactListRaw = Array.isArray(m.contact_list?.list) ? m.contact_list.list
    : (Array.isArray(m.contact_list) ? m.contact_list : null)
  const contactsArraySrc = (contactListRaw && contactListRaw.length) ? contactListRaw
    : ((Array.isArray(m.contacts) && m.contacts.length) ? m.contacts
      : ((type === 'contact' && Array.isArray(m.contact?.contacts)) ? m.contact.contacts : null))
  const contactsArray = contactsArraySrc
    ? contactsArraySrc
        .map((cc) => (cc && typeof cc === 'object')
          ? { displayName: cc.name || cc.displayName || null, formattedName: cc.name || null, vCard: cc.vcard || cc.vCard || null }
          : null)
        .filter((cc) => cc && (cc.vCard || cc.displayName))
    : null

  const senderNameRaw = fromMe ? null : (m.from_name ?? m.notify ?? m.pushname ?? null)
  const senderName = senderNameRaw ? String(senderNameRaw).trim() : null

  const connectedPhone = ctx.connectedPhone
    ? (normalizePhoneBR(String(ctx.connectedPhone).replace(/\D/g, '')) || String(ctx.connectedPhone).replace(/\D/g, ''))
    : undefined

  // type interno: ptt→audio; reaction; senão o tipo Whapi (text vira 'chat' p/ compat com o pipeline).
  const internalType = isReaction ? 'reaction'
    : (type === 'ptt' || type === 'voice') ? 'audio'
    : (type === 'text' || type === 'link_preview' || type === 'edit' || isEdit) ? 'chat'
    : (type === 'reply' || type === 'interactive') ? 'chat'
    : inboundFallbackText ? 'chat'
    : isPollVote ? 'chat'
    : (type === 'poll') ? 'poll'
    : (type === 'live_location') ? 'location'
    : (type === 'gif' || type === 'short') ? 'video'
    : (type === 'contacts' || type === 'contact_list' || (contactsArray && contactsArray.length > 1)) ? 'contact'
    // Produto → cartão (bolha product). Pedido → cartão de pedido (bolha order, itens + total).
    : (type === 'product') ? 'product'
    : (type === 'order') ? 'order'
    : type

  return {
    instanceId: channelId,
    instance_id: channelId,
    event_type: 'message_received',
    fromMe,
    phone,
    remoteJid,
    isGroup,
    messageId,
    zaapId: messageId,
    id: messageId,
    body: textBody,
    message: textBody,
    text: { message: textBody },
    type: internalType,
    participantPhone: participantPhone || undefined,
    participant: participantPhone ? `${participantPhone}@c.us` : undefined,
    key: {
      remoteJid: remoteJid || phone,
      fromMe,
      id: messageId,
      participant: isGroup && fromJid ? fromJid : undefined,
    },
    chatId: remoteJid,
    chat: { id: remoteJid, remoteJid },
    timestamp: m.timestamp ? Number(m.timestamp) * 1000 : Date.now(),
    t: m.timestamp,
    ack: 'pending',
    // Eco de mensagem NOSSA (from_me) prova que ela saiu, não que foi entregue. Com 'RECEIVED'
    // fixo o eco marcava ✓✓ com o cliente offline, e 'delivered' fica fora da varredura — nada
    // corrigia depois. Usa o status que o próprio Whapi informa, senão 'sent'.
    status: fromMe ? String(m.status || 'sent') : 'RECEIVED',
    imageUrl: imageUrl || null,
    audioUrl: audioUrl || null,
    videoUrl: videoUrl || null,
    documentUrl: documentUrl || null,
    stickerUrl: stickerUrl || null,
    fileName: fileName || undefined,
    caption: captionText || undefined,
    interactiveReplyId: interactiveReply?.id || undefined,
    interactiveReplyTitle: interactiveReply?.title || undefined,
    pollVoteTarget: pollVote?.target || undefined,
    pollVoteOptions: pollVote?.options?.length ? pollVote.options : undefined,
    pollMeta: pollMsg || undefined,
    senderName,
    name: senderName,
    notifyName: senderName,
    pushName: senderName,
    connectedPhone,
    ownerPhone: connectedPhone,
    quotedMsg: quotedMsg || undefined,
    referenceMessageId: quotedId || undefined,
    ...(locationPayload ? { location: locationPayload } : {}),
    ...(reactionPayload ? { reaction: reactionPayload } : {}),
    ...(contactPayload ? { contact: contactPayload } : {}),
    ...(contactsArray && contactsArray.length ? { contacts: contactsArray } : {}),
    ...(productRef ? { productRef } : {}),
    ...(quotedProductRef ? { quotedProductRef } : {}),
    ...(orderRef ? { orderRef } : {}),
    ...(linkPreviewMeta ? { linkPreviewMeta } : {}),
    ...(adMeta ? { adMeta } : {}),
    ...(mediaDims ? { mediaDims } : {}),
    ...(inboundRoboEmpresa ? { inboundRoboEmpresa: true } : {}),
    isEdit,
  }
}

/** O item de `statuses[]` é uma REVOGAÇÃO (`deleted` / code 6), não um ACK de entrega? */
function isWhapiRevokedStatus(s) {
  if (!s || typeof s !== 'object') return false
  return mapWhapiAckToStatus(s.status ?? s.ack, s.code) === STATUS_REVOGADA
}

/**
 * Mensagem NOSSA revogada ("apagar para todos") — inclusive quando quem apagou foi o atendente
 * pelo celular, caso em que este webhook é o único sinal (F5 do doc 33).
 *
 * Antes isto virava `status: 'erro'`: a bolha dizia "não foi possível enviar" + botão Reenviar
 * numa mensagem que o cliente recebeu e alguém apagou de propósito (só não aparecia quando a
 * linha já estava em sent+, porque a guarda de rank engolia o erro). Agora grava o MESMO estado
 * de `excluirMensagem` (`apagada_para_todos` + `apagada_em`) e emite `mensagem_excluida`.
 * Sem `apagada_por_usuario_id`: não sabemos quem apagou pelo aparelho — o front cai em
 * "Um atendente". Sem `ultima_mensagem` no payload: a revogação não muda o preview do card
 * (a linha continua lá, só marcada).
 */
async function applyWhapiRevokedOutbound(ctxSrc, s, io) {
  if (ctxSrc?.company_id == null) return false
  const targetId = s?.id ?? s?.message_id ?? s?.messageId ?? null
  const waId = targetId != null ? String(targetId).trim() : ''
  if (!waId) return false

  const buscar = async ({ comInstancia }) => {
    let q = supabase
      .from('mensagens')
      .select('id, conversa_id, apagada_para_todos, apagada_pelo_cliente')
      .eq('company_id', ctxSrc.company_id)
      .eq('whatsapp_id', waId)
      // SÓ outbound: `statuses[]` fala de mensagem NOSSA. Se um `deleted` chegar com id de
      // mensagem recebida, marcar `apagada_para_todos` diria "nós apagamos" — revogação do
      // cliente é outro estado (`apagada_pelo_cliente`) e tem handler próprio em `messages[]`.
      .eq('direcao', 'out')
    if (comInstancia && ctxSrc.whatsapp_instance_id) q = q.eq('whatsapp_instance_id', ctxSrc.whatsapp_instance_id)
    return q.order('id', { ascending: false }).limit(1).maybeSingle()
  }

  let { data: row, error } = await buscar({ comInstancia: true })
  if ((!row?.id || error) && ctxSrc.whatsapp_instance_id) {
    ;({ data: row, error } = await buscar({ comInstancia: false }))
  }
  if (error || !row?.id) return false
  if (row.apagada_para_todos === true || row.apagada_pelo_cliente === true) return true

  const apagadaEm = new Date().toISOString()
  const { error: errUpd } = await supabase
    .from('mensagens')
    .update({ apagada_para_todos: true, apagada_em: apagadaEm })
    .eq('company_id', ctxSrc.company_id)
    .eq('id', row.id)
  if (errUpd) {
    const msg = String(errUpd.message || '')
    if (msg.includes('apagada_para_todos') || msg.includes('apagada_em') || msg.includes('does not exist')) {
      console.warn('[WHAPI] coluna apagada_para_todos ausente — rode a migration 20260525120000.')
    } else {
      console.warn('[WHAPI] marcar apagada_para_todos (revogação via statuses) falhou:', errUpd.message)
    }
    return false
  }

  if (io) {
    emitirEventoEmpresaConversa(
      io,
      ctxSrc.company_id,
      row.conversa_id,
      io.EVENTS?.MENSAGEM_EXCLUIDA || 'mensagem_excluida',
      {
        conversa_id: row.conversa_id,
        mensagem_id: row.id,
        company_id: ctxSrc.company_id,
        apagada_em: apagadaEm,
      }
    )
  }
  return true
}

/** Converte um item de `statuses[]` do Whapi para o formato interno de ACK (statusZapi). */
function normalizeWhapiStatusToInternal(s, ctx = {}) {
  if (!s || typeof s !== 'object') return null
  const msgId = s.id ?? s.message_id ?? s.messageId ?? null
  if (!msgId) return null
  // Revogação não é ACK: sai do pipeline de status para não gravar nada na coluna (F5).
  if (isWhapiRevokedStatus(s)) return null
  const ids = [String(msgId).trim()]
  return {
    instanceId: ctx.channelId,
    instance_id: ctx.channelId,
    type: 'MessageStatusCallback',
    messageId: msgId,
    zaapId: msgId,
    id: msgId,
    ids,
    ack: s.status ?? s.ack ?? 'pending',
    status: mapWhapiAckToStatus(s.status ?? s.ack, s.code),
    // Whapi não tem referenceId no envio; reconciliação por whatsapp_id (doc 25 §4).
    referenceId: null,
  }
}

/** res "capturado": registra status/body sem tocar o socket real (permite despachar item a item). */
function makeCaptureRes() {
  const captured = { statusCode: 200, body: null }
  const res = {
    statusCode: 200,
    status(code) { captured.statusCode = code; this.statusCode = code; return this },
    json(obj) { captured.body = obj; return this },
    send(obj) { captured.body = obj; return this },
    end() { return this },
    set() { return this },
    setHeader() { return this },
    get() { return undefined },
  }
  return { res, captured }
}

/** Despacha 1 payload normalizado ao handler do pipeline, capturando o status HTTP resultante. */
async function dispatchOne(handler, req, normalizedBody) {
  req.body = normalizedBody
  const { res: captureRes, captured } = makeCaptureRes()
  try {
    await handler(req, captureRes)
  } catch (e) {
    console.error('[WEBHOOK_WHAPI] handler lançou:', e?.message || e)
    return 500
  }
  return captured.statusCode || 200
}

/**
 * Chats removidos no WhatsApp (evento `chats` método `delete` — contrato oficial Whapi):
 *   { chats_removed: ["919984351847@s.whatsapp.net"], event: { type:'chats', event:'delete' }, channel_id }
 * Só aceita quando o descritor `event`, se vier, é de fato chats/delete — `chats.post` (chat NOVO)
 * e `chats.patch` (pin/mute/label) jamais podem virar exclusão.
 */
function extractChatsRemoved(body) {
  const ev = body?.event
  if (ev && typeof ev === 'object') {
    const tipo = String(ev.type || '').toLowerCase()
    const acao = String(ev.event || ev.method || '').toLowerCase()
    if (tipo && tipo !== 'chats') return []
    if (acao && acao !== 'delete') return []
  }
  const bruto = Array.isArray(body?.chats_removed) ? body.chats_removed
    : (typeof body?.chats_removed === 'string' ? [body.chats_removed] : [])
  return bruto.filter((v) => v != null && String(v).trim() !== '')
}

/** Extrai arrays de eventos do corpo Whapi (tolerante a formatos). */
function extractEvents(body) {
  const messages = Array.isArray(body?.messages) ? body.messages
    : (body?.message ? [body.message] : [])
  const statuses = Array.isArray(body?.statuses) ? body.statuses
    : (body?.status && typeof body.status === 'object' ? [body.status] : [])
  const presences = Array.isArray(body?.presences) ? body.presences
    : (body?.presence && typeof body.presence === 'object' ? [body.presence] : [])
  const messagesUpdates = Array.isArray(body?.messages_updates) ? body.messages_updates
    : (body?.message_update ? [body.message_update] : [])
  const chatsRemoved = extractChatsRemoved(body)
  return { messages, statuses, presences, messagesUpdates, chatsRemoved }
}

/**
 * Conversa apagada no WhatsApp → apaga no ZapERP e avisa todos os atendentes.
 *
 * Nunca chama o provedor de volta (o chat já não existe lá) e a guarda de eco do
 * chatDeletionSyncService ignora o aviso quando a exclusão partiu do próprio ZapERP —
 * é o que impede o ciclo "ZapERP apaga → WhatsApp avisa → ZapERP apaga de novo".
 * Tenant e instância vêm SEMPRE do contexto do canal, nunca do corpo do webhook.
 */
async function applyWhapiRemovedChats(ctxSrc, chatsRemoved, io) {
  if (!Array.isArray(chatsRemoved) || !chatsRemoved.length) return { aplicadas: [], ignorados: {} }
  const { aplicarExclusaoRemotaEmLote } = require('../services/chat/sync/chatDeletionSyncService')
  return aplicarExclusaoRemotaEmLote({
    company_id: ctxSrc.company_id,
    whatsapp_instance_id: ctxSrc.whatsapp_instance_id ?? null,
    chats: chatsRemoved,
    io,
    origem: 'whatsapp',
  })
}

/**
 * Normaliza um item de `presences[]` do Whapi → payload de socket para o header da conversa.
 * Não toca o pipeline de mensagens; presença é efêmera (não persiste). Emite `presenca_contato`.
 */
function normalizeWhapiPresence(p, ctx = {}) {
  if (!p || typeof p !== 'object') return null
  const entry = p.contact_id ?? p.chat_id ?? p.id ?? p.entry_id ?? null
  if (!entry) return null
  const lastSeenRaw = p.last_seen ?? p.lastSeen
  const lastSeen = Number.isFinite(Number(lastSeenRaw)) ? Number(lastSeenRaw) : null
  return {
    channel_id: ctx.channelId,
    chat_id: String(entry),
    telefone: jidToDigits(String(entry)) || null,
    status: p.status ?? p.presence ?? null,
    last_seen: lastSeen,
  }
}

async function handleWebhookWhapi(req, res) {
  try {
    const body = req.body
    if (!body || typeof body !== 'object') {
      req.webhookLogData = { status: 'ignored', error: 'payload_invalido' }
      return res.status(200).json({ ok: true })
    }
    const ctxSrc = req.webhookContext || req.zapiContext
    if (!ctxSrc || ctxSrc.company_id == null) {
      return res.status(200).json({ ok: true })
    }
    const ctx = {
      channelId: ctxSrc.provider_instance_id || ctxSrc.instanceId,
      connectedPhone: ctxSrc.connected_phone || ctxSrc.telefone_conectado || null,
    }

    const { messages, statuses, presences, messagesUpdates, chatsRemoved } = extractEvents(body)
    req.webhookLogData = {
      status: 'processed',
      company_id: ctxSrc.company_id,
      instance_id: ctx.channelId,
      event_type: 'whapi',
      counts: {
        messages: messages.length,
        statuses: statuses.length,
        presences: presences.length,
        messages_updates: messagesUpdates.length,
        chats_removed: chatsRemoved.length,
      },
    }

    let anyServerError = false
    let skippedHistorical = 0
    const nowMs = Date.now()
    const whapiMaxAgeMs = effectiveWhapiMaxAgeMs(ctxSrc) // teto de idade por canal (config de sync)
    const io = req.app?.get?.('io')

    for (const upd of messagesUpdates) {
      try {
        await applyWhapiPollMessageUpdate(ctxSrc, upd, io)
        const trigger = upd?.trigger
        if (trigger && isWhapiEditedMessage(trigger)) {
          await applyWhapiEditedMessage(ctxSrc, trigger, io)
        }
        // messages.patch com after_update editado (texto/legenda do cliente)
        const after = upd?.after_update || upd?.after || null
        if (after && isWhapiEditedMessage(after)) {
          await applyWhapiEditedMessage(ctxSrc, after, io)
        } else if (after && (upd?.before_update || upd?.before) && String(after.type || '').toLowerCase() !== 'poll') {
          // Diff de texto/caption sem flag edited explícita — trata como edição se o id existir.
          const before = upd.before_update || upd.before
          const afterText = extractWhapiEditedTexto(after)
          const beforeText = extractWhapiEditedTexto(before)
          if (afterText && afterText !== beforeText && after.id) {
            await applyWhapiEditedMessage(ctxSrc, { ...after, edited: true }, io)
          }
        }
      } catch (e) {
        console.warn('[WHAPI] messages_updates falhou:', e?.message || e)
      }
    }

    for (const m of messages) {
      // Cliente apagou "para todos": marca a linha existente (aviso discreto) sem recriar
      // conversa/contato. Roda ANTES da guarda de histórico — a revogação deve refletir
      // mesmo em mensagem antiga — e antes do normalize, que descartaria o evento.
      if (isWhapiDeletedMessage(m)) {
        try { await applyWhapiDeletedMessage(ctxSrc, m, io) } catch (e) {
          console.warn('[WHAPI] applyWhapiDeletedMessage falhou:', e?.message || e)
        }
        continue
      }
      // Guarda anti-histórico: no (re)connect / webhook persistente o Whapi reentrega backlog
      // antigo com o timestamp original. Descartamos antes de criar conversa/contato/mensagem.
      // EXCEÇÃO anti-perda: inbound recente (≤ janela de recuperação) ainda não persistido —
      // típico de reentrega pós-500 ou pós-queda — segue o fluxo normal em vez de sumir.
      if (whapiInboundIsHistorical(m, nowMs, whapiMaxAgeMs)) {
        const recover = await shouldRecoverHistoricalInbound(ctxSrc, m, nowMs)
        if (!recover) {
          skippedHistorical++
          const epochMs = whapiMessageEpochMs(m)
          console.log('[WHAPI] ⏭️ Descartando item histórico:', {
            whatsapp_id_tail: String(m?.id || '').slice(-12) || null,
            from_me: m?.from_me === true,
            idade_min: epochMs != null ? Math.round((nowMs - epochMs) / 60000) : null,
          })
          continue
        }
      }
      if (isWhapiEditedMessage(m)) {
        const applied = await applyWhapiEditedMessage(ctxSrc, m, io)
        if (applied) continue
      }
      let normalized = normalizeWhapiMessageToInternal(m, ctx)
      if (!normalized) continue
      if (normalized.pollVoteTarget) {
        try {
          normalized = await enrichNormalizedPollVote(normalized, ctxSrc, io)
        } catch (e) {
          console.warn('[WHAPI] enrich poll vote falhou:', e?.message || e)
        }
      }
      if (normalized.productRef) {
        try {
          normalized = await enrichNormalizedProduct(normalized, ctxSrc)
        } catch (e) {
          console.warn('[WHAPI] enrich produto falhou:', e?.message || e)
        }
      }
      if (normalized.quotedProductRef) {
        try {
          normalized = await enrichQuotedProduct(normalized, ctxSrc)
        } catch (e) {
          console.warn('[WHAPI] enrich produto citado falhou:', e?.message || e)
        }
      }
      if (normalized.orderRef) {
        try {
          normalized = await enrichNormalizedOrder(normalized, ctxSrc)
        } catch (e) {
          console.warn('[WHAPI] enrich pedido falhou:', e?.message || e)
        }
      }
      // Evento Z-API = ReceivedCallback; o tipo de conteúdo (chat/image/poll/…) fica em msgType
      // para extractMessage não achatar enquete/mídia em texto.
      normalized.msgType = normalized.type
      normalized.type = 'ReceivedCallback'
      normalized.instanceId = ctx.channelId
      normalized.instance_id = ctx.channelId
      const code = await dispatchOne(webhookCoreController.receberZapi, req, normalized)
      if (Number(code) >= 500) anyServerError = true
    }

    if (skippedHistorical > 0 && req.webhookLogData?.counts) {
      req.webhookLogData.counts.skipped_historical = skippedHistorical
    }

    let statusComFalha = 0
    let revogacoes = 0
    for (const s of statuses) {
      // Revogação ("deleted"): estado próprio, não ACK de entrega (F5 do doc 33).
      if (isWhapiRevokedStatus(s)) {
        revogacoes++
        try {
          await applyWhapiRevokedOutbound(ctxSrc, s, io)
        } catch (e) {
          console.warn('[WHAPI] applyWhapiRevokedOutbound falhou:', e?.message || e)
        }
        continue
      }
      const normalized = normalizeWhapiStatusToInternal(s, ctx)
      if (!normalized) continue
      // 500 do statusZapi = falha de INFRA (banco), não "mensagem não encontrada": pede
      // reentrega como já fazemos no inbound. Reaplicar ACK é idempotente — a gravação é
      // condicional pela guarda de não-regressão (F3/F4 do doc 33).
      const code = await dispatchOne(webhookCoreController.statusZapi, req, normalized)
      if (Number(code) >= 500) {
        statusComFalha++
        anyServerError = true
      }
    }
    if (req.webhookLogData?.counts) {
      if (statusComFalha > 0) req.webhookLogData.counts.status_com_falha = statusComFalha
      if (revogacoes > 0) req.webhookLogData.counts.revogacoes = revogacoes
    }

    if (presences.length && io) {
      for (const p of presences) {
        const payload = normalizeWhapiPresence(p, ctx)
        if (!payload) continue
        try {
          io.to(`empresa_${ctxSrc.company_id}`).emit('presenca_contato', { ...payload, company_id: ctxSrc.company_id })
        } catch (e) {
          console.warn('[WEBHOOK_WHAPI] emit presenca_contato falhou:', e?.message || e)
        }
      }
    }

    // Conversa apagada no WhatsApp (chats.delete) → espelha a exclusão aqui.
    if (chatsRemoved.length) {
      try {
        const r = await applyWhapiRemovedChats(ctxSrc, chatsRemoved, io)
        if (req.webhookLogData?.counts) {
          req.webhookLogData.counts.chats_apagados = r.aplicadas?.length || 0
          if (r.ignorados && Object.keys(r.ignorados).length) {
            req.webhookLogData.chats_removed_ignorados = r.ignorados
          }
        }
        // Falha de INFRA (banco) ao procurar a conversa: 500 para o Whapi reentregar o evento.
        // Com 200 a exclusão se perderia para sempre. Reaplicar é idempotente (a 2ª vez não acha).
        if (r.erroDeBanco) anyServerError = true
      } catch (e) {
        console.warn('[WHAPI] applyWhapiRemovedChats falhou:', e?.message || e)
        anyServerError = true
      }
    }

    // Erro interno persistente no inbound → 500 para o provider reentregar (idempotência protege duplicata).
    if (anyServerError) return res.status(500).json({ ok: false, error: 'inbound_processing_error' })
    return res.status(200).json({ ok: true })
  } catch (e) {
    console.error('[handleWebhookWhapi]', e?.message || e)
    req.webhookLogData = { status: 'error', error_message: e?.message || String(e) }
    // 500: exceção = mensagens possivelmente NÃO persistidas; Whapi reentrega e a idempotência
    // por whatsapp_id protege duplicata. 200 aqui descartava o lote inteiro para sempre.
    return res.status(500).json({ ok: false, error: 'webhook_processing_error' })
  }
}

exports.healthWhapi = (req, res) => res.status(200).json({ ok: true, provider: 'whapi' })

exports.testarWhapi = (req, res) => {
  const base = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '')
  return res.status(200).json({
    ok: true,
    provider: 'whapi',
    message: 'Configure o webhook do canal no painel Whapi (Settings → Webhooks) apontando para esta URL com header X-Webhook-Token',
    webhook_url: `${base}/webhooks/whapi`,
  })
}

exports.handleWebhookWhapi = handleWebhookWhapi
exports._test = {
  normalizeWhapiMessageToInternal,
  normalizeWhapiStatusToInternal,
  mapWhapiAckToStatus,
  mapWhapiCodeToStatus,
  mapWhapiStatusStringToStatus,
  resetDivergenciasWhapiAck: () => _divergenciasVistas.clear(),
  isWhapiRevokedStatus,
  applyWhapiRevokedOutbound,
  STATUS_REVOGADA,
  extractEvents,
  jidToDigits,
  isLidJid,
  isWhapiEditedMessage,
  resolveWhapiEditTargetId,
  extractWhapiEditedTexto,
  extractInteractiveReply,
  extractSentInteractiveBodyText,
  extractBusinessMessageText,
  extractPollVote,
  normalizeWhapiPresence,
  resolvePollVoteLabels,
  enrichNormalizedPollVote,
  enrichNormalizedProduct,
  enrichQuotedProduct,
  enrichNormalizedOrder,
  extractWhapiAdMeta,
  buildWhapiOrderSummary,
  whapiMessageEpochMs,
  whapiInboundIsHistorical,
  getWhapiInboundMaxAgeMs,
  getWhapiHistoricalRecoveryMaxAgeMs,
  shouldRecoverHistoricalInbound,
  isWhapiDeletedMessage,
  extractWhapiDeletedTargetId,
  applyWhapiDeletedMessage,
  extractChatsRemoved,
  applyWhapiRemovedChats,
}
