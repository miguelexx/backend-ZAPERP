/**
 * Chatbot de Triagem Profissional — ZapERP
 *
 * Roteador de atendimento automático: envia menu de setores, captura escolha do cliente,
 * vincula conversa ao departamento e transfere para usuários do setor.
 *
 * Configuração em ia_config.config.chatbot_triage (JSON estruturado).
 * Integrado ao webhook UltraMSG (pipeline principal de mensagens).
 *
 * RESTRIÇÃO: Atualiza apenas conversas (departamento, atendente), mensagens (respostas
 * do bot) e bot_logs. Nunca atualiza clientes.nome — nomes vêm só de sync e webhook.
 */

const supabase = require('../config/supabase')
const { ehRespostaAusencia } = require('../helpers/respostaAusenciaMarcador')
const { ehFollowup } = require('../helpers/followupMarcador')
const { blocksTriage, createTriageSendGuard } = require('./triageConversationGuard')
const { isUltramsgNumericQueueId, isRealWhatsAppId } = require('../helpers/whatsappMessageIdHelper')
const { mapProviderSendResult } = require('./chat/outbound/providerResultMapper')
const { REAL_MESSAGE_DIRECOES, isInternalNoteRow } = require('../helpers/internalNote')
const { resolveTimezone, resolveTimezoneForUf, normalizeUf, DEFAULT_TIMEZONE } = require('../helpers/brazilTimezones')
const { whatsappDebugAtivo } = require('../helpers/whatsappDebug')
const { telefoneParaLog, textoParaLog } = require('../helpers/redactLogPII')

/**
 * Corrige mojibake típico: texto UTF-8 foi gravado/lido como Latin-1 (ex.: "OpÃ§Ã£o" → "Opção").
 * Só altera quando há padrão clássico (Ã/Â + byte de continuação); texto já correto em português não muda.
 * Até 3 passos para casos de dupla/tripla codificação acidental.
 */
function repairChatbotTriageUtf8(s) {
  if (typeof s !== 'string' || !s) return s
  let cur = s
  const mojibakeHint = /\u00C3[\u00A0-\u00BF]|\u00C2[\u0080-\u00BF]/
  for (let i = 0; i < 3; i++) {
    if (!mojibakeHint.test(cur)) break
    try {
      const out = Buffer.from(cur, 'latin1').toString('utf8')
      if (out.includes('\uFFFD') || out === cur) break
      cur = out
    } catch {
      break
    }
  }
  return cur
}

/** Último envio por company_id — throttling para respeitar intervalo configurável. */
const lastChatbotSendPerCompany = new Map()

// Cache em memória para config do chatbot (dados raramente mudam)
const _chatbotConfigCache = new Map()
const _CHATBOT_CONFIG_CACHE_TTL = 5 * 60 * 1000 // 5 minutos

function invalidateChatbotConfigCache(company_id) {
  if (company_id == null || company_id === '') return
  const key = Number(company_id)
  if (!Number.isFinite(key)) return
  _chatbotConfigCache.delete(key)
}

/**
 * Cache do último envio de "opção inválida" por conversa_id — debounce em memória.
 * Evita múltiplos envios em rajada quando o cliente manda várias mensagens em sequência.
 */
const lastOpcaoInvalidaSentAt = new Map()
/** Janela de debounce: 60 segundos entre envios de "opção inválida" por conversa. */
const OPCAO_INVALIDA_DEBOUNCE_MS = 60_000

/**
 * Cache do último envio de boas-vindas/menu por conversa (proteção contra rajada).
 * Evita menu duplicado quando chegam múltiplas mensagens quase ao mesmo tempo.
 */
const lastWelcomeSentAt = new Map()
/** Janela de debounce para boas-vindas/menu por conversa. */
const WELCOME_DEBOUNCE_MS = 15_000
/** Debounce em memória para fora do horário por conversa. */
const lastForaHorarioSentAt = new Map()
/** Lock local por conversa para evitar envio concorrente quase simultâneo. */
const foraHorarioInFlight = new Set()
/** Janela curta de idempotência (eventos duplicados em rajada). */
const FORA_HORARIO_IDEMPOTENCIA_MS = 10_000

/**
 * Lock específico da seleção de setor (claim antes de transferir/confirmar).
 * Evita race de webhooks paralelos confirmando setores diferentes.
 */
const optionSelectInFlight = new Set()

/**
 * Instant em que o menu (boas-vindas ou reenvio) foi efetivamente persistido/enviado no servidor.
 * Usado para não disparar "opção inválida" em rajadas de "oi" logo após o menu, quando o timestamp
 * do WhatsApp não bate com bot_logs ou cai em Date.now() por payload incompleto.
 */
const lastMenuEnviadoServerAt = new Map()
/** Após este ms desde o envio do menu, volta a valer "opção inválida" para texto não numérico. */
const POS_MENU_OPCAO_INVALIDA_GRACE_MS = 8_000

/**
 * Retenção dos mapas de debounce por conversa (doc 29 §3 item 14).
 *
 * Estes mapas só eram limpos no fim do fluxo (`limparEstadoTriagem`): conversa que nunca
 * chega lá deixava a entrada para SEMPRE — leak lento, estimado em 0,3–1 MB/dia.
 *
 * 10 min é 10× a MAIOR janela de leitura (`OPCAO_INVALIDA_DEBOUNCE_MS`, 60 s), e os quatro
 * sítios de leitura usam `|| 0` ("nunca enviado") — exatamente a conclusão a que a janela
 * expirada já chegaria. Logo, podar aqui não muda decisão nenhuma.
 *
 * `lastChatbotSendPerCompany` fica DE FORA de propósito: a chave é o `company_id`, então é
 * limitado pelo número de empresas e não cresce com o tempo.
 */
const DEBOUNCE_MAPS_RETENCAO_MS = 10 * 60 * 1000

/** Mapas chaveados por conversa, todos com `Date.now()` como valor. */
function mapasDebouncePorConversa() {
  return [lastWelcomeSentAt, lastOpcaoInvalidaSentAt, lastForaHorarioSentAt, lastMenuEnviadoServerAt]
}

/** Remove entradas vencidas. Devolve quantas saíram (usado em teste). */
function pruneDebounceMapsPorConversa(agora = Date.now()) {
  let removidas = 0
  for (const mapa of mapasDebouncePorConversa()) {
    for (const [chave, ts] of [...mapa.entries()]) {
      if (!Number.isFinite(ts) || agora - ts > DEBOUNCE_MAPS_RETENCAO_MS) {
        mapa.delete(chave)
        removidas++
      }
    }
  }
  return removidas
}

// Mesmo padrão do `conversationVisibilityService` (doc 29 item 9): varredura periódica com
// `unref()`, para não manter o processo vivo nem atrapalhar os testes.
const _debouncePruneTimer = setInterval(pruneDebounceMapsPorConversa, 60_000)
if (typeof _debouncePruneTimer.unref === 'function') _debouncePruneTimer.unref()

/** Normaliza conversa_id para chave de Map/Set (evita "123" vs 123 furarem debounce/lock). */
function conversaLockKey(conversa_id) {
  const n = Number(conversa_id)
  return Number.isFinite(n) && n > 0 ? n : String(conversa_id || '')
}

/** Texto só com dígitos = tentativa de escolher opção do menu (válida ou não). Saudações em rajada não casam. */
function pareceTentativaOpcaoSoNumeros(texto) {
  return /^\s*\d{1,4}\s*$/.test(String(texto || ''))
}

/**
 * Idade máxima (ms) do inbound para ainda disparar boas-vindas/menu.
 * Defesa contra reentrega/re-sync de mensagem antiga (timestamp do WhatsApp de horas/dias atrás):
 * o menu de triagem só deve iniciar para uma mensagem recente do cliente, nunca para um replay.
 * Configurável via CHATBOT_WELCOME_MAX_INBOUND_AGE_MINUTES; <= 0 desativa a guarda. Default: 6 h.
 */
function getWelcomeMaxInboundAgeMs() {
  const raw = Number(process.env.CHATBOT_WELCOME_MAX_INBOUND_AGE_MINUTES)
  const minutes = Number.isFinite(raw) ? raw : 360
  if (minutes <= 0) return 0
  return Math.min(60 * 24 * 30, minutes) * 60 * 1000
}

/**
 * Decide se o inbound é antigo demais para iniciar boas-vindas (reentrega/re-sync).
 * true = suprimir welcome. Timestamp inválido/ausente ou guarda desativada → false (não bloqueia).
 * @param {string} mensagemClienteCriadoEm - ISO do instante WhatsApp do inbound
 * @param {number} [nowMs] - agora (injeção p/ teste)
 */
function isInboundTooOldForWelcome(mensagemClienteCriadoEm, nowMs = Date.now()) {
  const maxAgeMs = getWelcomeMaxInboundAgeMs()
  if (maxAgeMs <= 0 || !mensagemClienteCriadoEm) return false
  const inboundMs = Date.parse(String(mensagemClienteCriadoEm).trim())
  if (!Number.isFinite(inboundMs)) return false
  return nowMs - inboundMs > maxAgeMs
}

/**
 * Chatbot só com mensagem de boas-vindas (menu de setores desligado ou sem opções ativas).
 */
function isWelcomeOnlyConfig(config) {
  if (!config) return false
  if (config.usarMenuSetores === false) return true
  const active = (config.options || []).filter((o) => o && o.active !== false && o.departamento_id != null)
  return active.length === 0
}

/**
 * Trecho estável da mensagem de boas-vindas para achar se ela já foi enviada nesta conversa.
 */
function welcomeTextNeedle(config) {
  const welcome = String(config?.welcomeMessage || '').trim()
  if (!welcome) return ''
  const firstLine = welcome
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length >= 8)
  const raw = firstLine || welcome
  return raw.slice(0, Math.min(80, raw.length))
}

function isFailedOutbound(row) {
  return [row?.status, row?.status_mensagem].some((s) => ['erro', 'error', 'failed'].includes(String(s || '').toLowerCase()))
}

function botSendAccepted(result) {
  return result === true || result?.ok === true
}

function outboundContainsNeedle(rows, needle) {
  const n = String(needle || '').trim()
  if (!n || n.length < 4) return false
  return (rows || []).some((r) => !isFailedOutbound(r) && String(r?.texto || '').includes(n))
}

/**
 * Decide se deve disparar boas-vindas nesta inbound.
 * sendOnlyFirstTime = única: envia uma vez por conversa, se o texto atual ainda não foi enviado
 * e o cliente que iniciou (sem outbound humano no meio).
 */
function decideShouldSendTriageWelcome({
  inboundAntigoParaWelcome = false,
  conversaReabertaAposFinalizacao = false,
  welcomeAlreadySent = false,
  clientStartedConversation = true,
  hasHumanOutbound = false,
} = {}) {
  if (inboundAntigoParaWelcome) return false
  if (conversaReabertaAposFinalizacao) return true
  if (welcomeAlreadySent) return false
  if (!clientStartedConversation) return false
  if (hasHumanOutbound) return false
  return true
}

/**
 * Aguarda o intervalo configurado desde o último envio do chatbot (por empresa).
 * @param {number} company_id
 * @param {number} intervaloSegundos - Configurado pelo usuário (0 = sem delay)
 */
async function throttleChatbotSend(company_id, intervaloSegundos) {
  const delayMs = Math.max(0, Number(intervaloSegundos) || 0) * 1000
  if (delayMs <= 0) return
  const key = company_id ?? 'default'
  const last = lastChatbotSendPerCompany.get(key) || 0
  const elapsed = Date.now() - last
  if (elapsed < delayMs) {
    await new Promise((r) => setTimeout(r, delayMs - elapsed))
  }
}

/**
 * Retorna hora e dia no fuso da empresa (evita erro quando VPS em UTC e empresa em BRT).
 * @param {Date} date - Momento a converter
 * @param {string} timezone - IANA timezone (ex: "America/Sao_Paulo")
 * @returns {{ getHours: () => number, getMinutes: () => number, getDay: () => number }}
 */
function getLocalTimeInTimezone(date, timezone = 'America/Sao_Paulo') {
  const tz = timezone && String(timezone).trim() ? String(timezone).trim() : 'America/Sao_Paulo'
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  })
  const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' })
  const parts = fmt.formatToParts(date)
  const get = (type) => parseInt(parts.find((p) => p.type === type)?.value || '0', 10)
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const dayStr = dayFmt.format(date)
  return {
    getHours: () => get('hour'),
    getMinutes: () => get('minute'),
    getDay: () => dayNames.indexOf(dayStr)
  }
}

/**
 * Verifica se o horário atual está dentro do horário comercial configurado.
 * Usa timezone da empresa — essencial quando VPS está em UTC (ex: 15:05 BRT = 18:05 UTC).
 * Suporta janelas que atravessam meia-noite (ex: 22:00 a 06:00).
 * Suporta múltiplas janelas (ex: manhã 07:40-11:00 e tarde 12:30-18:00).
 * @param {string} horarioInicio - "HH:mm" (ex: "09:00")
 * @param {string} horarioFim - "HH:mm" (ex: "18:00")
 * @param {Date} [now] - Data/hora a verificar (default: agora)
 * @param {string} [timezone] - IANA timezone (default: America/Sao_Paulo)
 * @param {Array<{inicio:string,fim:string}>} [janelas] - Múltiplas janelas (usa em vez de inicio/fim único)
 * @returns {boolean}
 */
function isWithinBusinessHours(horarioInicio, horarioFim, now = new Date(), timezone = 'America/Sao_Paulo', janelas = null) {
  const local = getLocalTimeInTimezone(now, timezone)
  const minutosAgora = local.getHours() * 60 + local.getMinutes()

  const checkWindow = (ini, fim) => {
    if (!ini || !fim) return true
    const [hIni, mIni] = String(ini).split(':').map(Number)
    const [hFim, mFim] = String(fim).split(':').map(Number)
    const minutosIni = (hIni || 0) * 60 + (mIni || 0)
    const minutosFim = (hFim || 0) * 60 + (mFim || 0)
    if (minutosIni <= minutosFim) return minutosAgora >= minutosIni && minutosAgora <= minutosFim
    return minutosAgora >= minutosIni || minutosAgora <= minutosFim
  }

  if (Array.isArray(janelas) && janelas.length > 0) {
    return janelas.some((j) => j && j.inicio && j.fim && checkWindow(j.inicio, j.fim))
  }
  return checkWindow(horarioInicio, horarioFim)
}

/**
 * Verifica se a data/hora atual está fora do atendimento (dia da semana desativado ou data específica fechada).
 * Usa timezone da empresa para dia da semana e data local.
 * @param {number[]} diasSemanaDesativados - Dias que não trabalha: 0=dom, 1=seg, ..., 6=sáb
 * @param {string[]} datasEspecificasFechadas - Datas YYYY-MM-DD (feriados, recesso)
 * @param {Date} [now] - Data/hora a verificar
 * @param {string} [timezone] - IANA timezone (default: America/Sao_Paulo)
 * @returns {boolean} true se está fora (dia desativado ou data fechada)
 */
function isOutsideBusinessDays(diasSemanaDesativados, datasEspecificasFechadas, now = new Date(), timezone = 'America/Sao_Paulo') {
  const tz = timezone && String(timezone).trim() ? String(timezone).trim() : 'America/Sao_Paulo'
  const local = getLocalTimeInTimezone(now, tz)
  const diaSemana = local.getDay()
  const diasOff = Array.isArray(diasSemanaDesativados) ? diasSemanaDesativados : [0, 6]
  if (diasOff.includes(diaSemana)) return true
  const dp = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
  const getPart = (t) => dp.find((p) => p.type === t)?.value || '0'
  const hoje = `${getPart('year')}-${getPart('month')}-${getPart('day')}`
  const datasFechadas = Array.isArray(datasEspecificasFechadas) ? datasEspecificasFechadas : []
  return datasFechadas.some((dStr) => String(dStr).trim() === hoje)
}

/**
 * Verifica se o horário atual está dentro da pausa de almoço configurada.
 * Durante a pausa, o cliente é tratado como fora do expediente e recebe a mensagem de almoço
 * (ou, se não houver mensagem específica, a mensagem padrão de fora do horário).
 * Usa timezone da empresa (VPS em UTC, empresa em BRT → America/Sao_Paulo).
 * Início inclusivo, fim exclusivo: às 14:00 o atendimento já voltou.
 * Suporta pausa que atravessa meia-noite (consistente com as janelas do expediente).
 * @param {string} almocoInicio - "HH:mm" (ex: "12:00")
 * @param {string} almocoFim - "HH:mm" (ex: "14:00")
 * @param {Date} [now] - Data/hora a verificar
 * @param {string} [timezone] - IANA timezone (default: America/Sao_Paulo)
 * @returns {boolean} true se agora está dentro de [almocoInicio, almocoFim)
 */
function isWithinLunchBreak(almocoInicio, almocoFim, now = new Date(), timezone = 'America/Sao_Paulo') {
  const ini = String(almocoInicio || '').trim()
  const fim = String(almocoFim || '').trim()
  if (!/^\d{1,2}:\d{2}$/.test(ini) || !/^\d{1,2}:\d{2}$/.test(fim)) return false
  const [hIni, mIni] = ini.split(':').map(Number)
  const [hFim, mFim] = fim.split(':').map(Number)
  const minutosIni = (hIni || 0) * 60 + (mIni || 0)
  const minutosFim = (hFim || 0) * 60 + (mFim || 0)
  if (minutosIni === minutosFim) return false // pausa de duração zero = desligada
  const local = getLocalTimeInTimezone(now, timezone)
  const minutosAgora = local.getHours() * 60 + local.getMinutes()
  if (minutosIni < minutosFim) return minutosAgora >= minutosIni && minutosAgora < minutosFim
  // Pausa atravessa meia-noite (ex.: 23:30–00:30)
  return minutosAgora >= minutosIni || minutosAgora < minutosFim
}

/**
 * Envia mensagem pelo chatbot com throttle (intervalo configurável por empresa).
 */
async function sendWithThrottle(sendMessage, telefone, msg, opts, company_id, intervaloSegundos, behavior = {}) {
  const { bypassChatbotInterval = false, sendOptions = {} } = behavior || {}
  if (!bypassChatbotInterval) {
    await throttleChatbotSend(company_id, intervaloSegundos)
  }
  try {
    return await sendMessage(telefone, msg, {
      sendOrigin: 'chatbot_triage',
      ...(opts || {}),
      ...(sendOptions || {}),
    })
  } finally {
    lastChatbotSendPerCompany.set(company_id ?? 'default', Date.now())
  }
}

/** Estrutura padrão do chatbot_triage em ia_config.config */
/** Aceita ID real do WhatsApp (hex / jid) — NÃO aceita fila numérica UltraMSG. */
function isTraceableWhatsappMessageId(value) {
  return isRealWhatsAppId(value)
}

function buildBotOutboundPayload({ conversa_id, texto, company_id, sendResult, opts = {} }) {
  const mapped = mapProviderSendResult(sendResult, { failedStatusMensagem: 'failed' })
  const { waMessageId: messageId, hasValidId: hasTraceableId, hasQueueId } = mapped
  const whatsappInstanceId = opts?.whatsappInstanceId ?? opts?.whatsapp_instance_id ?? null
  // Aceito pelo UltraMSG (ok) com queue id: pending/sending + provider_queue_id (igual chatController).
  // Sem isso o reconciliador de 5 min reenvia menu/confirmação e o cliente recebe duplicata.
  const status = mapped.nextStatus
  const statusMensagem = mapped.nextStatusMensagem
  const payload = {
    conversa_id,
    texto,
    direcao: 'out',
    company_id,
    status,
    status_mensagem: statusMensagem,
  }
  if (hasTraceableId) payload.whatsapp_id = messageId
  if (hasQueueId) payload.provider_queue_id = messageId
  if (whatsappInstanceId) payload.whatsapp_instance_id = whatsappInstanceId
  return payload
}

function logBotSendResult(context, sendResult, opts = {}) {
  const ok = typeof sendResult === 'boolean' ? sendResult : sendResult?.ok === true
  const messageId = typeof sendResult === 'object' && sendResult?.messageId ? String(sendResult.messageId).trim() : null
  const hasTraceableId = isTraceableWhatsappMessageId(messageId)
  const hasQueueId = !!messageId && isUltramsgNumericQueueId(messageId)
  const error = typeof sendResult === 'object' ? (sendResult?.error || sendResult?.blockedBy || null) : null
  const base = {
    ...context,
    whatsapp_instance_id: opts?.whatsappInstanceId ?? opts?.whatsapp_instance_id ?? null,
    provider_message_id: messageId || null,
  }
  if (!ok) {
    console.warn('[chatbotTriage] envio automatico falhou', {
      ...base,
      erro: String(error || 'desconhecido').slice(0, 200),
    })
    return
  }
  if (!hasTraceableId && !hasQueueId) {
    console.warn('[chatbotTriage] envio automatico aceito sem ID rastreavel nem fila', {
      ...base,
      status_gravado: 'pending',
    })
  }
}

const DEFAULT_CHATBOT_CONFIG = {
  enabled: false,
  welcomeMessage: '',
  invalidOptionMessage: 'Opção inválida. Por favor, responda apenas com o número do setor desejado.',
  confirmSelectionMessage: 'Perfeito! Seu atendimento foi direcionado para o setor {{departamento}}. Em instantes nossa equipe dará continuidade.',
  sendOnlyFirstTime: true,
  fallbackToAI: false,
  businessHoursOnly: false,
  transferMode: 'departamento',
  tipo_distribuicao: 'fila', // fila = primeiro a assumir | round_robin | menor_carga
  reopenMenuCommand: '0',
  options: [],
  // Mensagem de finalização (enviada ao clicar "Finalizar conversa")
  enviarMensagemFinalizacao: false,
  mensagemFinalizacao: 'Atendimento finalizado com sucesso. (Segue seu protocolo: {{protocolo}}.\nPor favor, informe uma nota entre 0 e 10 para avaliar o atendimento prestado.)',
  // Intervalo entre envios do chatbot (segundos) — evita bloqueio WhatsApp/UltraMSG. 0 = sem delay.
  intervaloEnvioSegundos: 3,
  // Mensagem fora do horário comercial — cliente envia msg fora do horário → recebe esta mensagem em vez do menu
  foraHorarioEnabled: false,
  horarioInicio: '09:00',
  horarioFim: '18:00',
  mensagemForaHorario: 'Olá! Nosso horário de atendimento é de segunda a sexta, das 09h às 18h. Sua mensagem foi recebida e retornaremos no próximo dia útil. Obrigado!',
  // Pausa de almoço: durante [almocoInicio, almocoFim) o cliente é tratado como fora do expediente.
  // Depende de foraHorarioEnabled estar ligado. Mensagem própria opcional (cai na de fora do horário se vazia).
  almocoAtivo: false,
  almocoInicio: '12:00',
  almocoFim: '14:00',
  mensagemAlmoco: '',
  // Dias da semana em que NÃO trabalha (0=domingo, 1=segunda, ..., 6=sábado). Ex: [0,6] = fim de semana
  diasSemanaDesativados: [0, 6],
  // Datas específicas fechadas (YYYY-MM-DD) — feriados, recesso etc.
  datasEspecificasFechadas: [],
  // UF da empresa (ex.: 'MT'). Define o timezone IANA abaixo; '' = não configurado (usa fallback).
  estado: '',
  // Timezone IANA para horário comercial — SEMPRE o horário local da empresa (UF acima).
  // VPS em UTC ou outra empresa em Brasília não afeta: a conversão usa esta zona IANA.
  timezone: 'America/Sao_Paulo',
  // Janelas múltiplas (ex: manhã 07:40-11:00 e tarde 12:30-18:00). Se vazio, usa horarioInicio/horarioFim.
  horariosJanelas: [],
  // Debounce imediato por conversa (segundos) para rajadas quase simultâneas.
  foraHorarioDebounceSegundos: 15,
  // Cooldown por conversa para nova mensagem fora do horário (minutos).
  foraHorarioCooldownMinutos: 60,
  // Máximo de envios fora do horário por conversa em 24h.
  foraHorarioMaxEnvios24h: 2,
  // Finalização automática por ausência do cliente (backend)
  finalizar_por_ausencia_ativo: false,
  finalizar_por_ausencia_prazo: 24,
  finalizar_por_ausencia_unidade: 'horas_corridas',
  finalizar_por_ausencia_mensagem: '',
  finalizar_por_ausencia_reabrir_automaticamente: true,
  finalizar_por_ausencia_reabrir_sem_chatbot: true,
  // Redirecionamento por falta de resposta ao menu de triagem (backend scheduler).
  // Após enviar o menu de boas-vindas, se o cliente não responder dentro do prazo,
  // a conversa é encaminhada automaticamente para o setor padrão. Desligado por padrão.
  redirecionar_sem_resposta_ativo: false,
  redirecionar_sem_resposta_minutos: 5,
  redirecionar_sem_resposta_departamento_id: null,
}

/**
 * Repara mojibake em todos os textos editáveis do chatbot_triage (antes de validar/persistir).
 */
function normalizeChatbotTriageStrings(raw) {
  if (!raw || typeof raw !== 'object') return raw
  const opts = Array.isArray(raw.options) ? raw.options : []
  return {
    ...raw,
    welcomeMessage: repairChatbotTriageUtf8(String(raw.welcomeMessage ?? '').trim()),
    invalidOptionMessage: repairChatbotTriageUtf8(String(raw.invalidOptionMessage ?? '').trim()),
    confirmSelectionMessage: repairChatbotTriageUtf8(String(raw.confirmSelectionMessage ?? '').trim()),
    reopenMenuCommand: repairChatbotTriageUtf8(String(raw.reopenMenuCommand ?? '').trim()),
    mensagemFinalizacao: repairChatbotTriageUtf8(String(raw.mensagemFinalizacao ?? '').trim()),
    mensagemForaHorario: repairChatbotTriageUtf8(String(raw.mensagemForaHorario ?? '').trim()),
    mensagemAlmoco: repairChatbotTriageUtf8(String(raw.mensagemAlmoco ?? '').trim()),
    finalizar_por_ausencia_mensagem: repairChatbotTriageUtf8(String(raw.finalizar_por_ausencia_mensagem ?? '').trim()),
    options: opts.map((o) => ({
      ...o,
      key: repairChatbotTriageUtf8(String(o?.key ?? '').trim()),
      label: repairChatbotTriageUtf8(String(o?.label ?? '').trim()),
    })),
  }
}

/**
 * Valida e normaliza a configuração do chatbot.
 * @param {object} raw - Config bruto de ia_config.config.chatbot_triage
 * @returns {object} Config validada
 */
function validateChatbotConfig(raw) {
  if (!raw || typeof raw !== 'object') return null
  const src = normalizeChatbotTriageStrings(raw)
  const opts = Array.isArray(src.options) ? src.options : []
  const activeOptions = opts.filter((o) => o && o.active !== false && o.departamento_id != null)
  // Menu de setores: false explícito = só boas-vindas; true = menu ligado; ausente = inferir pelas opções.
  const usarMenuSetores = src.usarMenuSetores === false
    ? false
    : src.usarMenuSetores === true
      ? true
      : activeOptions.length > 0
  const tipoDist = String(src.tipo_distribuicao || 'fila').trim().toLowerCase()
  const tipoDistribuicao = tipoDist === 'menor_carga' ? 'menor_carga' : (tipoDist === 'round_robin' ? 'round_robin' : 'fila')

  return {
    enabled: !!src.enabled,
    welcomeMessage: String(src.welcomeMessage || '').trim() || null,
    invalidOptionMessage: String(src.invalidOptionMessage || DEFAULT_CHATBOT_CONFIG.invalidOptionMessage).trim(),
    confirmSelectionMessage: String(src.confirmSelectionMessage || DEFAULT_CHATBOT_CONFIG.confirmSelectionMessage).trim(),
    sendOnlyFirstTime: src.sendOnlyFirstTime !== false,
    fallbackToAI: !!src.fallbackToAI,
    businessHoursOnly: !!src.businessHoursOnly,
    transferMode: src.transferMode || 'departamento',
    tipo_distribuicao: tipoDistribuicao,
    reopenMenuCommand: String(src.reopenMenuCommand || '0').trim().toLowerCase(),
    enviarMensagemFinalizacao: !!src.enviarMensagemFinalizacao,
    mensagemFinalizacao: String(src.mensagemFinalizacao || DEFAULT_CHATBOT_CONFIG.mensagemFinalizacao || '').trim() || DEFAULT_CHATBOT_CONFIG.mensagemFinalizacao,
    foraHorarioEnabled: !!src.foraHorarioEnabled,
    horarioInicio: (() => {
      const v = String(src.horarioInicio || DEFAULT_CHATBOT_CONFIG.horarioInicio || '09:00').trim()
      return /^\d{1,2}:\d{2}$/.test(v) ? v : '09:00'
    })(),
    horarioFim: (() => {
      const v = String(src.horarioFim || DEFAULT_CHATBOT_CONFIG.horarioFim || '18:00').trim()
      return /^\d{1,2}:\d{2}$/.test(v) ? v : '18:00'
    })(),
    mensagemForaHorario: String(src.mensagemForaHorario || DEFAULT_CHATBOT_CONFIG.mensagemForaHorario || '').trim() || DEFAULT_CHATBOT_CONFIG.mensagemForaHorario,
    almocoAtivo: !!src.almocoAtivo,
    almocoInicio: (() => {
      const v = String(src.almocoInicio || DEFAULT_CHATBOT_CONFIG.almocoInicio || '12:00').trim()
      return /^\d{1,2}:\d{2}$/.test(v) ? v : '12:00'
    })(),
    almocoFim: (() => {
      const v = String(src.almocoFim || DEFAULT_CHATBOT_CONFIG.almocoFim || '14:00').trim()
      return /^\d{1,2}:\d{2}$/.test(v) ? v : '14:00'
    })(),
    // Vazio = usa mensagemForaHorario como fallback em tempo de execução.
    mensagemAlmoco: String(src.mensagemAlmoco || '').trim(),
    diasSemanaDesativados: (() => {
      const arr = src.diasSemanaDesativados
      if (!Array.isArray(arr)) return DEFAULT_CHATBOT_CONFIG.diasSemanaDesativados || [0, 6]
      return arr.filter((d) => Number.isInteger(Number(d)) && d >= 0 && d <= 6).map(Number)
    })(),
    datasEspecificasFechadas: (() => {
      const arr = src.datasEspecificasFechadas
      if (!Array.isArray(arr)) return []
      return arr.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d).trim())).map((d) => String(d).trim())
    })(),
    // UF da empresa + timezone IANA derivado (fonte única do fuso de atendimento).
    // UF válida manda no fuso (respeitando escolha em estados multi-fuso); sem UF, usa o
    // timezone informado se válido; por fim America/Sao_Paulo. Nunca grava zona inválida.
    estado: normalizeUf(src.estado) || '',
    timezone: resolveTimezoneForUf(src.estado, src.timezone, resolveTimezone(src.timezone, DEFAULT_TIMEZONE)),
    horariosJanelas: (() => {
      const arr = src.horariosJanelas || src.janelasHorario
      if (!Array.isArray(arr)) return []
      return arr
        .filter((j) => j && typeof j === 'object' && j.inicio && j.fim && /^\d{1,2}:\d{2}$/.test(String(j.inicio).trim()) && /^\d{1,2}:\d{2}$/.test(String(j.fim).trim()))
        .map((j) => ({ inicio: String(j.inicio).trim(), fim: String(j.fim).trim() }))
    })(),
    foraHorarioDebounceSegundos: (() => {
      const v = src.foraHorarioDebounceSegundos ?? DEFAULT_CHATBOT_CONFIG.foraHorarioDebounceSegundos ?? 15
      const n = Number(v)
      return Number.isFinite(n) ? Math.max(0, Math.min(300, Math.round(n))) : 15
    })(),
    foraHorarioCooldownMinutos: (() => {
      const v = src.foraHorarioCooldownMinutos ?? DEFAULT_CHATBOT_CONFIG.foraHorarioCooldownMinutos ?? 60
      const n = Number(v)
      return Number.isFinite(n) ? Math.max(0, Math.min(1440, Math.round(n))) : 60
    })(),
    foraHorarioMaxEnvios24h: (() => {
      const v = src.foraHorarioMaxEnvios24h ?? DEFAULT_CHATBOT_CONFIG.foraHorarioMaxEnvios24h ?? 2
      const n = Number(v)
      return Number.isFinite(n) ? Math.max(1, Math.min(20, Math.round(n))) : 2
    })(),
    finalizar_por_ausencia_ativo: !!src.finalizar_por_ausencia_ativo,
    finalizar_por_ausencia_prazo: (() => {
      const n = Number(src.finalizar_por_ausencia_prazo ?? DEFAULT_CHATBOT_CONFIG.finalizar_por_ausencia_prazo ?? 24)
      return Number.isFinite(n) ? Math.max(1, Math.min(720, Math.round(n))) : 24
    })(),
    finalizar_por_ausencia_unidade: (() => {
      const v = String(src.finalizar_por_ausencia_unidade || DEFAULT_CHATBOT_CONFIG.finalizar_por_ausencia_unidade || 'horas_corridas')
        .trim()
        .toLowerCase()
      return v === 'horas_uteis' ? 'horas_uteis' : 'horas_corridas'
    })(),
    finalizar_por_ausencia_mensagem: String(src.finalizar_por_ausencia_mensagem || '').trim(),
    finalizar_por_ausencia_reabrir_automaticamente: src.finalizar_por_ausencia_reabrir_automaticamente !== false,
    finalizar_por_ausencia_reabrir_sem_chatbot: src.finalizar_por_ausencia_reabrir_sem_chatbot !== false,
    redirecionar_sem_resposta_ativo: !!src.redirecionar_sem_resposta_ativo,
    redirecionar_sem_resposta_minutos: (() => {
      const n = Number(src.redirecionar_sem_resposta_minutos ?? DEFAULT_CHATBOT_CONFIG.redirecionar_sem_resposta_minutos ?? 5)
      return Number.isFinite(n) ? Math.max(1, Math.min(1440, Math.round(n))) : 5
    })(),
    redirecionar_sem_resposta_departamento_id: (() => {
      const n = Number(src.redirecionar_sem_resposta_departamento_id)
      return Number.isFinite(n) && n > 0 ? Math.round(n) : null
    })(),
    intervaloEnvioSegundos: (() => {
      const v = src.intervaloEnvioSegundos ?? DEFAULT_CHATBOT_CONFIG.intervaloEnvioSegundos ?? 3
      const n = Number(v)
      return Number.isFinite(n) ? Math.max(0, Math.min(60, Math.round(n))) : 3
    })(),
    usarMenuSetores: usarMenuSetores,
    options: usarMenuSetores
      ? opts.map((o) => ({
        key: String(o.key || '').trim(),
        label: String(o.label || '').trim() || 'Setor',
        departamento_id: o.departamento_id != null ? Number(o.departamento_id) : null,
        active: o.active !== false,
        tag_id: o.tag_id != null ? Number(o.tag_id) : null,
      }))
      : [],
  }
}

/**
 * Busca configuração do chatbot para a empresa.
 * @param {number} company_id
 * @returns {Promise<object|null>} Config validada ou null
 */
async function getChatbotConfig(company_id) {
  if (!company_id) return null

  const cacheKey = Number(company_id)
  const cached = _chatbotConfigCache.get(cacheKey)
  if (cached && Date.now() - cached.ts < _CHATBOT_CONFIG_CACHE_TTL) {
    return cached.config
  }

  try {
    const { data, error } = await supabase
      .from('ia_config')
      .select('config')
      .eq('company_id', company_id)
      .maybeSingle()

    if (error) {
      console.warn('[chatbotTriage] getChatbotConfig: erro ao buscar ia_config', error.message)
      return null
    }
    if (!data?.config) {
      console.log('[chatbotTriage] getChatbotConfig: sem registro em ia_config para company_id', company_id)
      return null
    }
    const ct = data.config.chatbot_triage || data.config
    const validatedConfig = validateChatbotConfig(ct)
    _chatbotConfigCache.set(cacheKey, { ts: Date.now(), config: validatedConfig })
    return validatedConfig
  } catch (e) {
    console.warn('[chatbotTriage] getChatbotConfig:', e?.message || e)
    return null
  }
}

/**
 * Registra log do bot em bot_logs.
 */
async function logBotAction(company_id, conversa_id, tipo, detalhes = {}) {
  try {
    await supabase.from('bot_logs').insert({
      company_id,
      conversa_id: conversa_id || null,
      tipo,
      detalhes: typeof detalhes === 'object' ? detalhes : { raw: detalhes },
    })
  } catch (e) {
    console.warn('[chatbotTriage] logBotAction:', e?.message || e)
  }
}

/**
 * Reseta o estado do chatbot para uma conversa (ex: após reabertura).
 * Remove logs de menu_enviado, opcao_valida etc. para que o fluxo reinicie do zero.
 * Chamado pelo webhook quando conversa fechada é reaberta por nova mensagem do cliente.
 */
async function resetChatbotStateForConversa(supabaseClient, company_id, conversa_id) {
  if (!conversa_id || !company_id) return
  try {
    const { error } = await (supabaseClient || supabase)
      .from('bot_logs')
      .delete()
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
    if (error) {
      console.warn('[chatbotTriage] resetChatbotStateForConversa:', error.message)
      return
    }
    console.log('[chatbotTriage] 🔄 Estado do chatbot resetado para conversa reaberta', { conversa_id, company_id })
    const cid = Number(conversa_id)
    if (Number.isFinite(cid) && cid > 0) {
      lastMenuEnviadoServerAt.delete(cid)
      lastWelcomeSentAt.delete(cid)
      lastOpcaoInvalidaSentAt.delete(cid)
      lastForaHorarioSentAt.delete(cid)
    }
    // Lazy require evita ciclo de importação com a triagem Whapi.
    require('./whapiTriage/whapiTriageService').resetWhapiTriageStateForConversa(conversa_id)
  } catch (e) {
    console.warn('[chatbotTriage] resetChatbotStateForConversa:', e?.message || e)
  }
}

/**
 * Zera o limite da RPC de opção inválida para um novo ciclo após o atendimento ser encerrado.
 * Remove só `bot_logs` tipo opcao_invalida e o debounce em memória — não apaga menu_enviado / opcao_valida.
 */
async function resetOpcaoInvalidaLimitForConversa(supabaseClient, company_id, conversa_id) {
  const cid = Number(conversa_id)
  const cidEmp = Number(company_id)
  if (!Number.isFinite(cid) || cid <= 0 || !Number.isFinite(cidEmp) || cidEmp <= 0) return
  lastOpcaoInvalidaSentAt.delete(cid)
  try {
    const sb = supabaseClient || supabase
    const { error } = await sb
      .from('bot_logs')
      .delete()
      .eq('company_id', cidEmp)
      .eq('conversa_id', cid)
      .eq('tipo', 'opcao_invalida')
    if (error) console.warn('[chatbotTriage] resetOpcaoInvalidaLimitForConversa:', error.message)
  } catch (e) {
    console.warn('[chatbotTriage] resetOpcaoInvalidaLimitForConversa:', e?.message || e)
  }
}

/**
 * Verifica se já enviamos o menu para esta conversa (para sendOnlyFirstTime).
 */
async function wasMenuSentForConversa(supabaseClient, company_id, conversa_id) {
  try {
    const { data } = await supabaseClient
      .from('bot_logs')
      .select('id')
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
      .in('tipo', ['menu_enviado', 'menu_reenviado'])
      .limit(1)
      .maybeSingle()
    return !!data?.id
  } catch (e) {
    console.warn('[chatbotTriage] wasMenuSentForConversa: erro ao verificar bot_logs', e?.message)
    return false
  }
}

/**
 * Quando o cliente manda várias mensagens seguidas, o webhook pode processar a segunda depois do menu já gravado.
 * Nesse caso não devemos enviar "opção inválida" para texto que no WhatsApp foi enviado antes (ou no mesmo instante)
 * do registro do menu — só depois que o menu existir no fluxo.
 */
async function shouldSkipOpcaoInvalidaMensagemAntigaAoMenu(supabaseClient, company_id, conversa_id, mensagemClienteCriadoEm) {
  if (!mensagemClienteCriadoEm) return false
  const inboundMs = Date.parse(String(mensagemClienteCriadoEm).trim())
  if (!Number.isFinite(inboundMs)) return false
  try {
    const { data: menuRow } = await supabaseClient
      .from('bot_logs')
      .select('criado_em')
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
      .in('tipo', ['menu_enviado', 'menu_reenviado'])
      .order('criado_em', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (!menuRow?.criado_em) return false
    const menuMs = Date.parse(String(menuRow.criado_em))
    if (!Number.isFinite(menuMs)) return false
    return inboundMs <= menuMs
  } catch (e) {
    console.warn('[chatbotTriage] shouldSkipOpcaoInvalidaMensagemAntigaAoMenu:', e?.message || e)
    return false
  }
}

/**
 * Fallback quando bot_logs não tem menu_enviado mas o menu já foi enviado (ex.: log falhou após insert em mensagens).
 * Evita não enviar "opção inválida" após boas-vindas reais.
 */
async function wasMenuLikelySentViaOutboundMensagens(supabaseClient, company_id, conversa_id, config) {
  const menu = buildMenuText(config)
  if (!menu) return false
  const firstLine = menu
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length >= 2)
  if (!firstLine) return false
  const needle = firstLine.slice(0, Math.min(80, firstLine.length))
  try {
    const { data: rows } = await supabaseClient
      .from('mensagens')
      .select('texto, status, status_mensagem')
      .eq('conversa_id', conversa_id)
      .eq('company_id', company_id)
      .eq('direcao', 'out')
      .order('criado_em', { ascending: false })
      .limit(40)
    return outboundContainsNeedle(rows, needle)
  } catch (e) {
    console.warn('[chatbotTriage] wasMenuLikelySentViaOutboundMensagens:', e?.message || e)
    return false
  }
}

/**
 * Modo "só boas-vindas": já enviamos ESTA mensagem (não um menu antigo de setores).
 * bot_logs menu_enviado de uma config anterior não conta — senão a única nunca chega.
 */
async function wasWelcomeLikelySentViaOutboundMensagens(supabaseClient, company_id, conversa_id, config) {
  const needle = welcomeTextNeedle(config)
  if (!needle) return false
  try {
    const { data: rows } = await supabaseClient
      .from('mensagens')
      .select('texto, status, status_mensagem')
      .eq('conversa_id', conversa_id)
      .eq('company_id', company_id)
      .eq('direcao', 'out')
      .order('criado_em', { ascending: false })
      .limit(40)
    return outboundContainsNeedle(rows, needle)
  } catch (e) {
    console.warn('[chatbotTriage] wasWelcomeLikelySentViaOutboundMensagens:', e?.message || e)
    return false
  }
}

/**
 * Verifica se o cliente já selecionou uma opção válida nesta conversa.
 * Evita processar a mesma seleção duas vezes em caso de reentrada.
 */
async function wasOptionSelectedForConversa(supabaseClient, company_id, conversa_id) {
  try {
    const { data } = await supabaseClient
      .from('bot_logs')
      .select('id')
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
      .eq('tipo', 'opcao_valida')
      .limit(1)
      .maybeSingle()
    return !!data?.id
  } catch (e) {
    console.warn('[chatbotTriage] wasOptionSelectedForConversa: erro ao verificar bot_logs', e?.message)
    return false
  }
}

/**
 * Verifica se o texto parece mensagem do bot (menu, opção inválida, confirmação, fora do horário).
 * Usado para detectar se a última mensagem 'out' foi do bot ou do operador humano.
 */
function looksLikeBotMessage(texto, config) {
  const t = String(texto || '').trim()
  if (!t) return false
  // Resposta automática de ausência (Smart Status, doc 44): nunca é fala do atendente.
  if (ehRespostaAusencia(t)) return true
  // Follow-up automático de orçamento (doc 45): idem.
  if (ehFollowup(t)) return true
  const lower = t.toLowerCase()
  // Padrões típicos do bot
  if (lower.includes('opção inválida') || lower.includes('opcao invalida')) return true
  if (config?.invalidOptionMessage && t.includes(config.invalidOptionMessage.slice(0, 40))) return true
  if (lower.includes('responda com o número') || lower.includes('responda apenas com o número')) return true
  // Confirmação padrão e templates customizados ("Perfeito, você foi direcionado para…")
  if (
    lower.includes('perfeito!') ||
    lower.includes('perfeito,') ||
    lower.includes('seu atendimento foi direcionado') ||
    lower.includes('você foi direcionado') ||
    lower.includes('voce foi direcionado')
  ) {
    return true
  }
  if (config?.confirmSelectionMessage) {
    const confHint = String(config.confirmSelectionMessage)
      .replace(/\{\{departamento\}\}/gi, '')
      .trim()
      .slice(0, 40)
      .toLowerCase()
    if (confHint.length >= 12 && lower.includes(confHint)) return true
  }
  if (config?.welcomeMessage) {
    const welcomeHint = String(config.welcomeMessage).trim().slice(0, 40).toLowerCase()
    if (welcomeHint.length >= 12 && lower.includes(welcomeHint)) return true
  }
  // Menu no painel costuma ser "1 - X" ou "1. X" / "1) X"; sem isso a última out parecia "humana" e bloqueava opção inválida
  const linhaMenuNumerada = /\d+\s*[-–—.\)]\s*[\w\sáàâãéèêíìîóòôõúùûç]+/i.test(t)
  const pareceSetorNoTexto =
    lower.includes('vendas') ||
    lower.includes('atendimento') ||
    lower.includes('financeiro') ||
    lower.includes('compras') ||
    lower.includes('diretoria') ||
    lower.includes('rh') ||
    lower.includes('suporte') ||
    lower.includes('comercial') ||
    lower.includes('administrativo') ||
    lower.includes('crediário') ||
    lower.includes('crediario') ||
    lower.includes('setor') ||
    lower.includes('escolha') ||
    lower.includes('bem-vindo') ||
    lower.includes('bem vindo')
  if (linhaMenuNumerada && pareceSetorNoTexto) return true
  if (config?.mensagemForaHorario && t.includes(String(config.mensagemForaHorario || '').slice(0, 30))) return true
  if (config?.mensagemAlmoco && t.includes(String(config.mensagemAlmoco || '').slice(0, 30))) return true
  return false
}

/**
 * Persiste mensagem outbound do bot e registra falha de insert (WA pode ter recebido mesmo assim).
 */
async function insertBotOutboundMensagem(supabaseClient, payload) {
  const { data, error } = await supabaseClient
    .from('mensagens')
    .insert(payload)
    .select('*')
    .single()
  if (error && String(error.code || '') === '23505' && payload?.whatsapp_id) {
    // Whapi: o eco from_me desta mesma mensagem chegou antes do insert e já gravou a linha
    // (mesmo conversa_id + whatsapp_id) e já a anunciou em realtime. Não é falha — só não duplica.
    console.log('[chatbotTriage] bolha do bot já gravada pelo eco do provedor (23505) — sem duplicar', {
      conversa_id: payload?.conversa_id,
      company_id: payload?.company_id,
    })
    return null
  }
  if (error) {
    console.error('[chatbotTriage] ❌ falha ao gravar mensagem outbound no ZapERP (WhatsApp pode ter recebido)', {
      conversa_id: payload?.conversa_id,
      company_id: payload?.company_id,
      erro: error.message,
      textoPreview: String(payload?.texto || '').slice(0, 80),
    })
    return null
  }
  return data
}

/**
 * Verifica se o operador humano enviou mensagem recentemente (pelo celular ou painel).
 * Usa o último menu_enviado/menu_reenviado em bot_logs como âncora: só importam mensagens `out`
 * **depois** do menu. Evita falso positivo em conversas longas, onde as últimas 10 linhas podem ser
 * só `in` e a "última out" vista no slice errado não é o menu atual.
 */
async function hasHumanIntervenedRecently(supabaseClient, company_id, conversa_id, config, { sinceMs = null } = {}) {
  // sinceMs (opcional): só conta mensagem humana a partir deste instante. Usado pela mensagem
  // fora do horário — uma fala do atendente de um atendimento ANTIGO (ex.: conversa finalizada
  // ontem e reaberta hoje pelo cliente) não é "operador conversando agora".
  const sinceIso = Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null
  try {
    const { data: menuRow } = await supabaseClient
      .from('bot_logs')
      .select('criado_em')
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
      .in('tipo', ['menu_enviado', 'menu_reenviado'])
      .order('criado_em', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (menuRow?.criado_em) {
      let qOuts = supabaseClient
        .from('mensagens')
        .select('id, texto, direcao, tipo, status, criado_em')
        .eq('conversa_id', conversa_id)
        .eq('company_id', company_id)
        .eq('direcao', 'out')
        .gt('criado_em', menuRow.criado_em)
      if (sinceIso) qOuts = qOuts.gte('criado_em', sinceIso)
      const { data: outsDepoisMenu } = await qOuts.order('criado_em', { ascending: true })

      for (const m of outsDepoisMenu || []) {
        if (isInternalNoteRow(m)) continue
        if (!looksLikeBotMessage(m.texto, config)) {
          console.log('[chatbotTriage] intervenção humana após menu (mensagem out não reconhecida como bot)', {
            conversa_id,
            textoPreview: String(m.texto || '').slice(0, 60),
          })
          return true
        }
      }
      return false
    }

    let qUltimas = supabaseClient
      .from('mensagens')
      .select('id, direcao, tipo, status, texto, criado_em')
      .eq('conversa_id', conversa_id)
      .eq('company_id', company_id)
      .in('direcao', REAL_MESSAGE_DIRECOES)
    if (sinceIso) qUltimas = qUltimas.gte('criado_em', sinceIso)
    const { data: ultimas } = await qUltimas
      .order('criado_em', { ascending: false })
      .limit(40)

    if (!ultimas || ultimas.length === 0) return false
    const ultimaOut = ultimas.find((m) => m.direcao === 'out' && !isInternalNoteRow(m) && !ehRespostaAusencia(m.texto) && !ehFollowup(m.texto))
    if (!ultimaOut) return false
    if (looksLikeBotMessage(ultimaOut.texto, config)) return false
    return true
  } catch (e) {
    console.warn('[chatbotTriage] hasHumanIntervenedRecently:', e?.message || e)
    return false
  }
}

/** Quantidade máxima de vezes que a mensagem "opção inválida" pode ser enviada por conversa. */
const MAX_OPCAO_INVALIDA_ENVIOS = 2

/**
 * Conta quantas vezes já enviamos a mensagem de opção inválida para esta conversa.
 */
async function countOpcaoInvalidaSent(supabaseClient, company_id, conversa_id) {
  try {
    const { count, error } = await supabaseClient
      .from('bot_logs')
      .select('*', { count: 'exact', head: true })
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
      .eq('tipo', 'opcao_invalida')

    if (error) {
      console.warn('[chatbotTriage] countOpcaoInvalidaSent:', error.message)
      return 0
    }
    return Number(count) || 0
  } catch (e) {
    console.warn('[chatbotTriage] countOpcaoInvalidaSent:', e?.message || e)
    return 0
  }
}

/**
 * Monta o texto do menu a partir das opções ativas.
 */
function buildMenuText(config) {
  const active = (config?.options || []).filter((o) => o && o.active !== false && o.departamento_id != null)
  if (!active.length) return ''
  const lines = active.map((o) => `${o.key} - ${o.label}`)
  return lines.join('\n')
}

/**
 * Monta a mensagem de finalização substituindo placeholders.
 * @param {string} template - Template com {{protocolo}}, {{nome_atendente}}
 * @param {object} vars - { protocolo, nome_atendente }
 */
function buildMensagemFinalizacao(template, vars = {}) {
  if (!template || typeof template !== 'string') return null
  return template
    .replace(/\{\{protocolo\}\}/gi, String(vars.protocolo ?? ''))
    .replace(/\{\{nome_atendente\}\}/gi, String(vars.nome_atendente ?? ''))
    .trim()
}

/**
 * Monta a mensagem completa de boas-vindas (welcome + menu).
 * Se welcomeMessage já contiver o menu completo, usa APENAS o que foi configurado.
 * Detecta: "1 - Label", "1️⃣ Label", ou múltiplas linhas numeradas.
 */
function buildWelcomeMessage(config) {
  const welcome = String(config?.welcomeMessage || '').trim()
  const menu = buildMenuText(config)
  if (!welcome && !menu) return null
  if (!menu) return welcome
  // Se welcomeMessage foi configurado e já contém menu (ex: "1 - X", "1️⃣ X", múltiplas opções), usar APENAS a mensagem configurada
  if (welcome) {
    const jaTemMenuComHifen = /\d+\s*[-–—]\s*[\w\sáàâãéèêíìîóòôõúùûç]+/i.test(welcome) // "1 - Vendas e Atendimento"
    const jaTemMenuEmoji = /[1-9]\uFE0F?\u20E3?\s*[\w\sáàâãéèêíìîóòôõúùûç]+/i.test(welcome) // "1️⃣ Vendas e Atendimento"
    const linhasNumeradas = welcome.split('\n').filter((l) => /^\s*\d/.test(l.trim()))
    const jaTemMultiplasOpcoes = linhasNumeradas.length >= 2
    if (jaTemMenuComHifen || jaTemMenuEmoji || jaTemMultiplasOpcoes) {
      return welcome
    }
  }
  // Welcome sem menu → concatenar menu gerado das opções
  return welcome ? `${welcome}\n\n${menu}\n\nResponda com o número da opção desejada.` : `${menu}\n\nResponda com o número da opção desejada.`
}

/**
 * Encontra a opção pelo key (ex: "1", "2") ou por label (ex: "Atendimento", "Vendas").
 * Suporta:
 *   - Match exato por key (ex: "1" == "1")
 *   - Match case-insensitive por key (ex: "A" == "a")
 *   - Match por label case-insensitive (ex: "comercial" == "Comercial")
 *   - Match por key numérico (ex: 1 == "1")
 */
function findOptionByKey(config, texto) {
  const key = String(texto || '').trim()
  if (!key) return null
  const activeOptions = (config?.options || []).filter(
    (o) => o && o.active !== false && o.departamento_id != null && String(o.key || '').trim()
  )
  if (!activeOptions.length) return null

  // Normaliza "3️⃣" -> "3", removendo variações visuais do keycap emoji.
  const normalizeOptionKey = (v) =>
    String(v || '')
      .normalize('NFKD')
      .replace(/[\uFE0F\u20E3]/g, '')
      .replace(/\s+/g, ' ')
      .trim()

  const extractNumericCandidate = (v) => {
    const normalized = normalizeOptionKey(v)
    // Aceita "3", "3 - Vendas", "3. Vendas", "3) Vendas".
    const m = normalized.match(/^(\d{1,2})(?:\s*[-.)].*)?$/)
    return m ? m[1] : null
  }

  // 1. Match exato (case-sensitive)
  const exactMatch = activeOptions.find((o) => String(o.key).trim() === key)
  if (exactMatch) return exactMatch

  // 2. Match case-insensitive por key
  const keyLower = key.toLowerCase()
  const caseInsensitiveMatch = activeOptions.find(
    (o) => String(o.key).trim().toLowerCase() === keyLower
  )
  if (caseInsensitiveMatch) return caseInsensitiveMatch

  // 3. Match por chave normalizada (resolve keycap emoji: "3️⃣" vs "3").
  const normalizedInput = normalizeOptionKey(key).toLowerCase()
  const normalizedMatch = activeOptions.find(
    (o) => normalizeOptionKey(o.key).toLowerCase() === normalizedInput
  )
  if (normalizedMatch) return normalizedMatch

  // 4. Match numérico tolerante (ex.: input "3", key "3️⃣" / "3 - Vendas").
  const inputNumeric = extractNumericCandidate(key)
  if (inputNumeric) {
    const numericMatch = activeOptions.find((o) => extractNumericCandidate(o.key) === inputNumeric)
    if (numericMatch) return numericMatch
  }

  // 5. Match por label case-insensitive (ex: cliente digitou "Comercial")
  return activeOptions.find((o) => String(o.label || '').trim().toLowerCase() === keyLower) || null
}

/**
 * Transfere conversa para o departamento: atualiza conversa e opcionalmente atribui a um usuário.
 * tipo_distribuicao:
 *   - 'fila': deixa aberta na fila — todos do setor veem, primeiro a clicar "Assumir" ganha
 *   - 'round_robin' | 'menor_carga': atribui automaticamente a um usuário do setor
 */
async function transferToDepartment(supabaseClient, company_id, conversa_id, departamento_id, config = {}) {
  const depId = Number(departamento_id)
  if (!depId) return { ok: false }

  let dep = null
  try {
    const { data, error } = await supabaseClient
      .from('departamentos')
      .select('id, nome')
      .eq('id', depId)
      .eq('company_id', company_id)
      .maybeSingle()

    if (error) {
      console.warn('[chatbotTriage] transferToDepartment: erro ao buscar departamento', { depId, company_id, error: error.message })
    } else {
      dep = data
    }
  } catch (e) {
    console.warn('[chatbotTriage] transferToDepartment: exceção ao buscar departamento', { depId, company_id, erro: e?.message })
  }

  if (!dep) {
    console.warn('[chatbotTriage] transferToDepartment: departamento não encontrado para company_id', { depId, company_id })
    return { ok: false }
  }

  const transferMode = config.transferMode || 'departamento'
  const tipoDistribuicao = config.tipo_distribuicao || 'fila'

  const updatePayload = {
    departamento_id: depId,
    atendente_id: null,
    status_atendimento: 'aberta',
    ultima_atividade: new Date().toISOString(),
  }

  // 'fila': não atribui — conversa fica aberta para todos do setor; primeiro a assumir ganha
  if (transferMode === 'departamento' && tipoDistribuicao !== 'fila') {
    let userIds = []
    const { data: udRows } = await supabaseClient
      .from('usuario_departamentos')
      .select('usuario_id')
      .eq('company_id', company_id)
      .eq('departamento_id', depId)
    if (Array.isArray(udRows) && udRows.length > 0) {
      const ids = [...new Set(udRows.map((r) => r.usuario_id))].filter(Boolean)
      const { data: usuarios } = await supabaseClient
        .from('usuarios')
        .select('id')
        .eq('company_id', company_id)
        .in('id', ids)
        .eq('ativo', true)
      userIds = (usuarios || []).map((u) => u.id).filter(Boolean)
    }
    if (userIds.length === 0) {
      const { data: usuariosLegado } = await supabaseClient
        .from('usuarios')
        .select('id')
        .eq('company_id', company_id)
        .eq('departamento_id', depId)
        .eq('ativo', true)
      userIds = (usuariosLegado || []).map((u) => u.id).filter(Boolean)
    }
    // Smart Status (doc 44): ausentes podem sair do sorteio. Desligado/'manter' = lista intacta.
    if (userIds.length > 0) {
      userIds = await require('./disponibilidade/filaPolicy').filtrarUsuariosParaDistribuicao(company_id, userIds)
    }
    if (userIds.length > 0) {
      let escolhido = null
      if (tipoDistribuicao === 'menor_carga') {
        const { data: cargas } = await supabaseClient
          .from('conversas')
          .select('atendente_id')
          .eq('company_id', company_id)
          .in('status_atendimento', ['em_atendimento', 'aguardando_cliente'])
          .in('atendente_id', userIds)

        const contagem = {}
        userIds.forEach((id) => { contagem[id] = 0 })
        ;(cargas || []).forEach((c) => {
          if (c?.atendente_id) contagem[c.atendente_id] = (contagem[c.atendente_id] || 0) + 1
        })
        const menor = userIds.reduce((a, b) => (contagem[a] <= contagem[b] ? a : b))
        escolhido = menor
      } else {
        const { data: ultima } = await supabaseClient
          .from('conversas')
          .select('atendente_id')
          .eq('company_id', company_id)
          .eq('departamento_id', depId)
          .not('atendente_id', 'is', null)
          .order('atendente_atribuido_em', { ascending: false })
          .limit(1)
          .maybeSingle()
        const lastId = ultima?.atendente_id
        const idx = lastId ? userIds.indexOf(lastId) + 1 : 0
        escolhido = userIds[idx % userIds.length]
      }
      if (escolhido) {
        updatePayload.atendente_id = escolhido
        updatePayload.status_atendimento = 'em_atendimento'
        updatePayload.atendente_atribuido_em = new Date().toISOString()
      }
    }
  }

  const { data: updatedRow, error } = await supabaseClient
    .from('conversas')
    .update(updatePayload)
    .eq('id', conversa_id)
    .eq('company_id', company_id)
    .is('departamento_id', null) // claim atômico: não sobrescreve setor já escolhido (race de webhooks)
    .is('atendente_id', null)
    .eq('status_atendimento', 'aberta')
    .select('id, departamento_id')
    .maybeSingle()

  if (error) {
    console.warn('[chatbotTriage] transferToDepartment:', error.message)
    return { ok: false, reason: 'db_error' }
  }
  if (!updatedRow?.id) {
    console.log('[chatbotTriage] transferToDepartment: setor já atribuído — claim ignorado', {
      conversa_id,
      company_id,
      depIdTentativa: depId,
    })
    return { ok: false, reason: 'already_assigned', departamento_nome: dep.nome }
  }

  await supabaseClient.from('atendimentos').insert({
    conversa_id,
    de_usuario_id: null,
    para_usuario_id: updatePayload.atendente_id || null,
    acao: 'transferiu',
    observacao: `Chatbot: direcionado para ${dep.nome}`,
    company_id,
  })

  return {
    ok: true,
    departamento_nome: dep.nome,
    departamento_id: depId,
    atendente_id: updatePayload.atendente_id ?? null,
    status_atendimento: updatePayload.status_atendimento,
    atendente_atribuido_em: updatePayload.atendente_atribuido_em ?? null,
  }
}

/**
 * Aplica tag na conversa (opcional).
 */
async function applyTagIfConfigured(supabaseClient, company_id, conversa_id, tag_id) {
  if (!tag_id) return
  try {
    await supabaseClient.from('conversa_tags').insert({
      conversa_id,
      tag_id: Number(tag_id),
      company_id,
    })
  } catch (e) {
    if (String(e?.code || '') !== '23505') console.warn('[chatbotTriage] applyTag:', e?.message || e)
  }
}

async function shouldSendForaHorarioMessage(supabaseClient, company_id, conversa_id, textoMensagem, config) {
  const convKey = Number(conversa_id)
  const nowMs = Date.now()
  const debounceMs = Math.max(0, Number(config?.foraHorarioDebounceSegundos) || 0) * 1000
  const cooldownMs = Math.max(0, Number(config?.foraHorarioCooldownMinutos) || 0) * 60_000
  const max24h = Math.max(1, Number(config?.foraHorarioMaxEnvios24h) || 2)
  const texto = String(textoMensagem || '').trim()

  // 1) debounce local por conversa (rajada no mesmo processo)
  const lastLocal = lastForaHorarioSentAt.get(convKey) || 0
  if (debounceMs > 0 && nowMs - lastLocal < debounceMs) {
    return { ok: false, reason: 'debounce_local' }
  }

  // 2) idempotência curta cross-process via bot_logs (tipo fora_horario recente)
  try {
    const sinceIso = new Date(nowMs - FORA_HORARIO_IDEMPOTENCIA_MS).toISOString()
    const { data: recentRows } = await supabaseClient
      .from('bot_logs')
      .select('id')
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
      .eq('tipo', 'fora_horario')
      .gte('criado_em', sinceIso)
      .limit(1)
    if ((recentRows || []).length > 0) return { ok: false, reason: 'idempotencia_curta' }
  } catch (e) {
    console.warn('[chatbotTriage] shouldSendForaHorarioMessage:idempotencia_curta', e?.message || e)
  }

  // 3) cooldown por conversa + mesma mensagem enviada recentemente
  try {
    const sinceIso = new Date(nowMs - Math.max(cooldownMs, 5 * 60_000)).toISOString()
    const { data: rows } = await supabaseClient
      .from('mensagens')
      .select('texto, criado_em, status, status_mensagem')
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
      .eq('direcao', 'out')
      .order('criado_em', { ascending: false })
      .gte('criado_em', sinceIso)
      .limit(20)

    const ultimaIgual = (rows || []).find((r) => !isFailedOutbound(r) && String(r?.texto || '').trim() === texto)
    if (ultimaIgual?.criado_em) {
      const ms = Date.parse(String(ultimaIgual.criado_em))
      if (Number.isFinite(ms) && nowMs - ms < Math.max(cooldownMs, 5 * 60_000)) {
        return { ok: false, reason: 'mensagem_igual_recente' }
      }
    }

    if (cooldownMs > 0) {
      const ultimoBotForaHorario = (rows || []).find((r) => !isFailedOutbound(r) && String(r?.texto || '').trim() === texto)
      if (ultimoBotForaHorario?.criado_em) {
        const ms = Date.parse(String(ultimoBotForaHorario.criado_em))
        if (Number.isFinite(ms) && nowMs - ms < cooldownMs) {
          return { ok: false, reason: 'cooldown' }
        }
      }
    }
  } catch (e) {
    console.warn('[chatbotTriage] shouldSendForaHorarioMessage:cooldown', e?.message || e)
  }

  // 4) limite de envios por conversa em 24h
  try {
    const since24hIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString()
    const { count, error } = await supabaseClient
      .from('bot_logs')
      .select('*', { count: 'exact', head: true })
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
      .eq('tipo', 'fora_horario')
      .gte('criado_em', since24hIso)
    if (!error && (Number(count) || 0) >= max24h) {
      return { ok: false, reason: 'max_24h' }
    }
  } catch (e) {
    console.warn('[chatbotTriage] shouldSendForaHorarioMessage:max24h', e?.message || e)
  }

  return { ok: true }
}

/**
 * Só conta como "operador conversando agora" a fala humana destas últimas horas. Uma resposta
 * de atendente de dias atrás (atendimento antigo) não pode calar a mensagem fora do horário.
 */
const FORA_HORARIO_HUMANO_JANELA_MS = 6 * 60 * 60 * 1000

/**
 * Decide (sem I/O) se AGORA é fora do expediente ou pausa de almoço para a empresa.
 * Usa o fuso da empresa (VPS em UTC não pode tratar 15:05 BRT como 18:05).
 * @returns {{ deveEnviar: boolean, motivo: 'fora_horario'|'almoco', mensagem: string, foraDia: boolean }}
 */
function avaliarForaHorario(config, now = new Date()) {
  const naoAplica = { deveEnviar: false, motivo: 'fora_horario', mensagem: '', foraDia: false }
  if (!config?.foraHorarioEnabled || !config?.mensagemForaHorario) return naoAplica
  try {
    const timezone = config.timezone || 'America/Sao_Paulo'
    const foraDia = isOutsideBusinessDays(config.diasSemanaDesativados, config.datasEspecificasFechadas, now, timezone)
    const janelas = config.horariosJanelas?.length > 0 ? config.horariosJanelas : null
    const dentroHorario = isWithinBusinessHours(config.horarioInicio, config.horarioFim, now, timezone, janelas)
    const foraExpediente = foraDia || !dentroHorario
    const dentroAlmoco = !!config.almocoAtivo && isWithinLunchBreak(config.almocoInicio, config.almocoFim, now, timezone)
    if (!foraExpediente && !dentroAlmoco) return { ...naoAplica, foraDia }
    // Só é "almoço" quando o cliente escreveu dentro do expediente, mas na janela de almoço.
    if (dentroAlmoco && !foraExpediente) {
      return {
        deveEnviar: true,
        motivo: 'almoco',
        mensagem: String(config.mensagemAlmoco || '').trim() || config.mensagemForaHorario,
        foraDia,
      }
    }
    return { deveEnviar: true, motivo: 'fora_horario', mensagem: config.mensagemForaHorario, foraDia }
  } catch (errTz) {
    console.warn('[chatbotTriage] Erro ao avaliar horário comercial (timezone/janelas) — fallback: NÃO enviar fora-horário', errTz?.message || errTz)
    return naoAplica
  }
}

/**
 * Mensagem fora do horário / pausa de almoço — ÚNICO ponto de envio, compartilhado pelo chatbot
 * de texto e pela Triagem Interativa Whapi (antes a Whapi pulava o chatbot inteiro e o cliente
 * nunca recebia o aviso). Independe do menu de triagem estar ligado.
 *
 * @param {object} p
 * @param {object} p.config - config validada do chatbot_triage (getChatbotConfig)
 * @param {Function} p.sendMessage - envio JÁ protegido pelo guarda da triagem (cancela se humano assumir)
 * @param {boolean} [p.conversaReabertaAposFinalizacao] - reaberta agora pelo cliente: o ciclo começou
 *   nesta mensagem, então nenhuma fala humana anterior conta como "atendente conversando".
 * @returns {Promise<{ applies: boolean, sent: boolean, motivo?: string, reason?: string }>}
 *   applies=false → dentro do expediente (ou recurso desligado): o chamador segue o fluxo normal.
 *   applies=true  → é fora do expediente: o chamador NÃO envia menu/boas-vindas.
 */
async function handleForaHorarioInbound({
  config,
  company_id,
  conversa_id,
  telefone,
  supabaseClient = null,
  sendMessage,
  opts = {},
  emitRealtime = null,
  conversaReabertaAposFinalizacao = false,
  now = new Date(),
}) {
  const decisao = avaliarForaHorario(config, now)
  if (!decisao.deveEnviar || !decisao.mensagem) return { applies: false, sent: false }

  const { motivo, mensagem, foraDia } = decisao
  const sb = supabaseClient || supabase
  console.log('[chatbotTriage] fora do horário comercial — avaliando envio', {
    conversa_id, company_id, timezone: config.timezone, motivo,
    horario: config.horariosJanelas?.length ? `janelas:${config.horariosJanelas.length}` : `${config.horarioInicio}-${config.horarioFim}`,
    almoco: config.almocoAtivo ? `${config.almocoInicio}-${config.almocoFim}` : 'off', foraDia,
  })

  const fhLockKey = `${company_id}:${conversaLockKey(conversa_id)}`
  if (foraHorarioInFlight.has(fhLockKey)) {
    console.log('[chatbotTriage] ❌ skip fora_horario: envio concorrente em andamento', { conversa_id, company_id })
    return { applies: true, sent: false, motivo, reason: 'em_andamento' }
  }
  foraHorarioInFlight.add(fhLockKey)
  try {
    // Operador conversando agora (pelo celular/painel) → não se intromete. Conversa reaberta
    // agora pelo cliente começou um ciclo novo: nada do atendimento anterior conta.
    if (!conversaReabertaAposFinalizacao) {
      const humanIntervened = await hasHumanIntervenedRecently(sb, company_id, conversa_id, config, {
        sinceMs: now.getTime() - FORA_HORARIO_HUMANO_JANELA_MS,
      })
      if (humanIntervened) {
        console.log('[chatbotTriage] ❌ skip fora_horario: operador humano interveio nas últimas horas', { conversa_id, company_id })
        return { applies: true, sent: false, motivo, reason: 'humano_interveio' }
      }
    }
    const canSend = await shouldSendForaHorarioMessage(sb, company_id, conversa_id, mensagem, config)
    if (!canSend.ok) {
      console.log('[chatbotTriage] ❌ skip fora_horario: regra anti-duplicação', {
        conversa_id, company_id, motivo, reason: canSend.reason,
      })
      return { applies: true, sent: false, motivo, reason: canSend.reason }
    }
    const sendResultFora = await sendWithThrottle(sendMessage, telefone, mensagem, opts, company_id, config.intervaloEnvioSegundos)
    logBotSendResult({ company_id, conversa_id, tipo: 'fora_horario' }, sendResultFora, opts)
    const rowFora = await insertBotOutboundMensagem(sb, buildBotOutboundPayload({
      conversa_id,
      texto: mensagem,
      company_id,
      sendResult: sendResultFora,
      opts,
    }))
    if (rowFora && typeof emitRealtime === 'function') {
      try { await emitRealtime(rowFora) } catch (e) { console.warn('[chatbotTriage] emit fora_horario:', e?.message || e) }
    }
    const aceito = botSendAccepted(sendResultFora)
    await logBotAction(company_id, conversa_id, aceito ? 'fora_horario' : 'fora_horario_falhou', {
      motivo,
      origem: opts?.sendOrigin === 'whapi_triage' ? 'whapi_triage' : 'chatbot_triage',
      horario_inicio: config.horarioInicio,
      horario_fim: config.horarioFim,
      almoco_ativo: !!config.almocoAtivo,
      almoco_inicio: config.almocoInicio,
      almoco_fim: config.almocoFim,
      dias_semana_desativados: config.diasSemanaDesativados,
      data_fechada: foraDia,
      debounce_segundos: config.foraHorarioDebounceSegundos,
      cooldown_minutos: config.foraHorarioCooldownMinutos,
      max_envios_24h: config.foraHorarioMaxEnvios24h,
    })
    lastForaHorarioSentAt.set(conversaLockKey(conversa_id), Date.now())
    return { applies: true, sent: aceito, motivo }
  } catch (e) {
    if (e?.code === 'TRIAGE_CANCELLED') {
      console.log('[chatbotTriage] fora_horario cancelado: atendente assumiu antes do envio', { conversa_id, company_id })
    } else {
      console.error('[chatbotTriage] ❌ Erro ao enviar mensagem fora do horário:', e?.message || e)
    }
    return { applies: true, sent: false, motivo, reason: e?.code === 'TRIAGE_CANCELLED' ? 'cancelado' : 'erro' }
  } finally {
    foraHorarioInFlight.delete(fhLockKey)
  }
}

/**
 * Processa mensagem recebida do cliente no contexto do chatbot de triagem.
 * Chamado pelo webhook quando: !fromMe, !isGroup, departamento_id == null.
 *
 * @param {object} ctx
 * @param {number} ctx.company_id
 * @param {number} ctx.conversa_id
 * @param {string} ctx.telefone - Para envio
 * @param {string} ctx.texto - Mensagem do cliente
 * @param {object} ctx.supabase - Cliente Supabase
 * @param {Function} ctx.sendMessage - async (phone, message, opts) => { ok, messageId }
 * @param {object} [ctx.opts] - { phoneNumberId } para Meta, { companyId } para Z-API
 * @param {boolean} [ctx.conversaReabertaAposFinalizacao] - true quando cliente mandou msg em conversa fechada e reabrimos — enviar boas-vindas novamente
 * @param {string} [ctx.mensagemClienteCriadoEm] - ISO do timestamp da mensagem inbound (WhatsApp), p.ex. do webhook — para não enviar opção inválida em rajada antes do menu
 * @param {function(object): Promise<void>} [ctx.emitChatbotRealtime] - após insert de mensagem outbound, emite Socket.IO (nova_mensagem + conversa_atualizada)
 * @returns {Promise<{ handled: boolean, departamento_id?: number }>}
 */
async function processIncomingMessage(ctx) {
  const {
    company_id,
    conversa_id,
    telefone,
    sendMessage,
    conversaReabertaAposFinalizacao = false,
  } = ctx
  
  // Só com WHATSAPP_DEBUG (doc 29 §3 item 15): corria em TODA mensagem elegível ao bot, com
  // 8 dígitos do telefone e 50 caracteres do texto do cliente. Telefone mascarado; texto só tamanho.
  if (whatsappDebugAtivo()) {
    console.log('[chatbotTriage] 🤖 INÍCIO DO PROCESSAMENTO', {
      company_id,
      conversa_id,
      telefone: telefoneParaLog(telefone),
      texto: textoParaLog(ctx.texto),
      conversaReabertaAposFinalizacao,
      timestamp: new Date().toISOString()
    })
  }
  
  if (!company_id || !conversa_id || !telefone || !sendMessage) {
    console.log('[chatbotTriage] ❌ skip: falta company_id, conversa_id, telefone ou sendMessage')
    return { handled: false }
  }
  if (String(telefone).startsWith('lid:')) {
    console.log('[chatbotTriage] ❌ skip: telefone é LID (não é possível enviar via Z-API)')
    return { handled: false }
  }
  if (isInboundTooOldForWelcome(ctx.mensagemClienteCriadoEm)) return { handled: true }

  // Human takeover / setor já escolhido: não processar se atendente ou departamento já definidos
  let conversaEstado = null
  try {
    const { data: conv, error } = await (ctx.supabase || supabase)
      .from('conversas')
      .select('atendente_id, departamento_id, status_atendimento')
      .eq('id', conversa_id)
      .eq('company_id', company_id)
      .maybeSingle()
    conversaEstado = conv || null
    if (error || blocksTriage(conv)) {
      console.log('[chatbotTriage] skip: conversa indisponível para triagem', { conversa_id })
      return { handled: false }
    }
    if (conv?.departamento_id != null && !conversaReabertaAposFinalizacao) {
      console.log('[chatbotTriage] ❌ skip: conversa já possui setor — triagem encerrada', {
        conversa_id,
        departamento_id: conv.departamento_id,
      })
      return { handled: true, departamento_id: conv.departamento_id }
    }
  } catch (e) {
    console.warn('[chatbotTriage] Erro ao verificar estado da conversa:', e?.message || e)
    return { handled: false }
  }

  return processIncomingMessageLocked(ctx, conversaEstado)
}

/**
 * Corpo do processamento (após checagens iniciais de estado).
 * @private
 */
async function processIncomingMessageLocked(ctx, conversaEstadoInicial) {
  const {
    company_id,
    conversa_id,
    telefone,
    texto,
    supabase: supabaseClient,
    sendMessage: sendMessageOriginal,
    opts = {},
    conversaReabertaAposFinalizacao = false,
    hints = null,
    emitChatbotRealtime,
    mensagemClienteCriadoEm = null,
  } = ctx

  // Executada após o throttle e novamente pelo transporte, após os delays do provedor.
  let automaticAssignment = null
  let selectedDepartmentId = null
  const sendMessage = async (phone, message, sendOpts = {}) => {
    const beforeRequest = createTriageSendGuard(supabaseClient || supabase, company_id, conversa_id, {
      allowDepartment: sendOpts.triageSelectionConfirmation === true,
      automaticAssignment,
      expectedDepartmentId: sendOpts.triageSelectionConfirmation === true ? selectedDepartmentId : null,
    })
    await beforeRequest()
    const result = await sendMessageOriginal(phone, message, { ...sendOpts, beforeRequest })
    if (beforeRequest.cancelled) throw Object.assign(new Error('Triagem cancelada'), { code: 'TRIAGE_CANCELLED' })
    return result
  }

  const emitRt = typeof emitChatbotRealtime === 'function' ? emitChatbotRealtime : null
  const emitAfterBotMsg = async (row) => {
    if (emitRt && row) {
      try {
        await emitRt(row)
      } catch (e) {
        console.warn('[chatbotTriage] emitChatbotRealtime:', e?.message || e)
      }
    }
  }

  const config = await getChatbotConfig(company_id)
  if (!config) {
    console.log('[chatbotTriage] ❌ skip: config não encontrada ou inválida para company_id', company_id)
    return { handled: false }
  }
  // ── Mensagem fora do horário / pausa de almoço ───────────────────────────────
  // INDEPENDENTE do chatbot de triagem: deve chegar ao cliente mesmo com o menu de setores
  // desligado (config.enabled=false) ou sem opções/boas-vindas. Avaliada ANTES dos gates do menu.
  // Mesma função usada pela Triagem Interativa Whapi (handleForaHorarioInbound).
  const foraHorario = await handleForaHorarioInbound({
    config,
    company_id,
    conversa_id,
    telefone,
    supabaseClient,
    sendMessage,
    opts,
    emitRealtime: emitRt,
    conversaReabertaAposFinalizacao,
  })
  if (foraHorario.applies) return { handled: true }

  // Gates do MENU de triagem (não afetam a mensagem fora do horário acima).
  if (!config.enabled) {
    console.log('[chatbotTriage] ❌ skip: chatbot desativado para company_id', company_id)
    return { handled: false }
  }
  // Sem opções E sem mensagem de boas-vindas: nada para o chatbot fazer
  if (!config.options?.length && !config.welcomeMessage) {
    console.log('[chatbotTriage] ❌ skip: nenhuma opção nem mensagem de boas-vindas para company_id', company_id)
    return { handled: false }
  }

  console.log('[chatbotTriage] ✅ configuração válida encontrada', {
    company_id,
    enabled: config.enabled,
    totalOpcoes: config.options.length,
    sendOnlyFirstTime: config.sendOnlyFirstTime,
    foraHorarioEnabled: config.foraHorarioEnabled
  })

  const sb = supabaseClient || supabase
  const textoNorm = String(texto || '').trim().toLowerCase()
  const welcomeFull = buildWelcomeMessage(config)
  const menuOnly = buildMenuText(config)
  const lockCid = conversaLockKey(conversa_id)

  // Já houve escolha válida nesta conversa? Não reenviar menu nem confirmar outro setor.
  // (Exceto reabertura explícita, que reseta bot_logs antes de chamar o chatbot.)
  if (!conversaReabertaAposFinalizacao) {
    const alreadySelected = await wasOptionSelectedForConversa(sb, company_id, conversa_id)
    if (alreadySelected || conversaEstadoInicial?.departamento_id != null) {
      console.log('[chatbotTriage] ❌ skip: opção já selecionada / setor já definido — sem novas msgs do bot', {
        conversa_id,
        company_id,
        alreadySelected,
        departamento_id: conversaEstadoInicial?.departamento_id ?? null,
        texto: String(texto || '').slice(0, 30),
      })
      return {
        handled: true,
        departamento_id: conversaEstadoInicial?.departamento_id != null
          ? Number(conversaEstadoInicial.departamento_id)
          : undefined,
      }
    }
  }

  // Outra requisição está reivindicando o setor — não enviar menu/opção inválida em paralelo.
  if (optionSelectInFlight.has(lockCid)) {
    console.log('[chatbotTriage] ❌ skip: seleção de setor em andamento', { conversa_id, company_id })
    return { handled: true }
  }

  const isReopenCommand = config.reopenMenuCommand && textoNorm === config.reopenMenuCommand.toLowerCase()
  const option = findOptionByKey(config, textoNorm) || findOptionByKey(config, texto)

  if (option) {
    if (optionSelectInFlight.has(lockCid)) {
      console.log('[chatbotTriage] ❌ skip opção: seleção concorrente em andamento', { conversa_id, company_id })
      return { handled: true }
    }
    optionSelectInFlight.add(lockCid)
    try {
      // Revalida estado fresco imediatamente antes do claim (webhooks paralelos).
      const { data: convFresh, error: stateError } = await sb
        .from('conversas')
        .select('departamento_id, atendente_id, status_atendimento')
        .eq('id', conversa_id)
        .eq('company_id', company_id)
        .maybeSingle()
      if (stateError || blocksTriage(convFresh)) {
        console.log('[chatbotTriage] ❌ skip opção: atendente assumiu durante o processamento', { conversa_id })
        return { handled: true }
      }
      if (convFresh?.departamento_id != null) {
        console.log('[chatbotTriage] ❌ skip opção: setor já definido por outro webhook', {
          conversa_id,
          departamento_id: convFresh.departamento_id,
          opcaoIgnorada: option.key,
        })
        return { handled: true, departamento_id: Number(convFresh.departamento_id) }
      }
      if (await wasOptionSelectedForConversa(sb, company_id, conversa_id)) {
        console.log('[chatbotTriage] ❌ skip opção: opcao_valida já registrada', { conversa_id, opcaoIgnorada: option.key })
        return { handled: true }
      }

      const depId = option.departamento_id
      selectedDepartmentId = depId
      const result = await transferToDepartment(sb, company_id, conversa_id, depId, config)
      if (result.ok && result.atendente_id != null) automaticAssignment = result
      // Não atribuir diretamente um setor que não foi validado na empresa.
      if (!result.ok && result.reason !== 'db_error' && result.reason !== 'already_assigned') return { handled: true }

      // Outro webhook ganhou o claim — não enviar confirmação do setor "errado"/atrasado.
      if (!result.ok && result.reason === 'already_assigned') {
        console.log('[chatbotTriage] ❌ skip confirmação: claim perdido (já havia setor)', {
          conversa_id, company_id, opcao: option.key,
        })
        return { handled: true }
      }

      let depNome = option.label || 'setor'
      let atendenteApos = result.atendente_id ?? null
      let statusApos = result.status_atendimento || 'aberta'

      if (!result.ok) {
        // Fallback só se ainda estiver sem setor (não sobrescrever claim alheio).
        console.warn('[chatbotTriage] ⚠️ transferToDepartment falhou — tentando claim direto', {
          depId, conversa_id, company_id, reason: result.reason
        })
        try {
          const { data: claimed, error: directErr } = await sb
            .from('conversas')
            .update({
              departamento_id: depId,
              atendente_id: null,
              status_atendimento: 'aberta',
              ultima_atividade: new Date().toISOString(),
            })
            .eq('id', conversa_id)
            .eq('company_id', company_id)
            .is('departamento_id', null)
            .is('atendente_id', null)
            .eq('status_atendimento', 'aberta')
            .select('id')
            .maybeSingle()

          if (directErr) {
            console.error('[chatbotTriage] ❌ Falha crítica ao atribuir departamento (fallback direto):', directErr.message)
            return { handled: true }
          }
          if (!claimed?.id) {
            console.log('[chatbotTriage] ❌ skip confirmação: fallback perdeu claim', { conversa_id, depId })
            return { handled: true }
          }
          console.log('[chatbotTriage] ✅ Departamento atribuído via fallback direto', { depId, conversa_id })
          atendenteApos = null
          statusApos = 'aberta'
        } catch (e) {
          console.error('[chatbotTriage] ❌ Exceção no fallback direto de departamento:', e?.message || e)
          return { handled: true }
        }
      } else {
        depNome = result.departamento_nome || option.label || 'setor'
      }

      // Loga a escolha ANTES do envio — webhooks paralelos veem opcao_valida e param.
      await logBotAction(company_id, conversa_id, 'opcao_valida', {
        opcao_key: option.key,
        departamento_id: depId,
        departamento_nome: depNome,
        transfer_ok: result.ok,
      })

      await applyTagIfConfigured(sb, company_id, conversa_id, option.tag_id)

      const confirmMsg = (config.confirmSelectionMessage || '').replace(/\{\{departamento\}\}/gi, depNome)
      const msgToSend = confirmMsg || `Seu atendimento foi direcionado para ${depNome}. Em instantes nossa equipe dará continuidade.`

      console.log('[chatbotTriage] ✅ Enviando confirmação de seleção', {
        conversa_id, company_id, opcao: option.key, depNome, transfer_ok: result.ok
      })

      try {
        const sendResultConf = await sendWithThrottle(
          sendMessage,
          telefone,
          msgToSend,
          opts,
          company_id,
          config.intervaloEnvioSegundos,
          { bypassChatbotInterval: true, sendOptions: { skipProviderDelay: true, triageSelectionConfirmation: true } }
        )
        logBotSendResult({ company_id, conversa_id, tipo: 'opcao_valida' }, sendResultConf, opts)
        const rowConf = await insertBotOutboundMensagem(sb, buildBotOutboundPayload({
          conversa_id,
          texto: msgToSend,
          company_id,
          sendResult: sendResultConf,
          opts,
        }))
        await emitAfterBotMsg(rowConf)
      } catch (sendErr) {
        console.error('[chatbotTriage] ❌ Erro ao enviar mensagem de confirmação:', sendErr?.message || sendErr)
      }

      return {
        handled: true,
        departamento_id: depId,
        atendente_id: atendenteApos,
        status_atendimento: statusApos,
      }
    } finally {
      optionSelectInFlight.delete(lockCid)
    }
  }

  if (isReopenCommand) {
    const msg = welcomeFull || menuOnly
    if (msg) {
      try {
        const sendResultReab = await sendWithThrottle(
          sendMessage,
          telefone,
          msg,
          opts,
          company_id,
          config.intervaloEnvioSegundos,
          { bypassChatbotInterval: true, sendOptions: { skipProviderDelay: true } }
        )
        logBotSendResult({ company_id, conversa_id, tipo: 'menu_reenviado' }, sendResultReab, opts)
        const rowReab = await insertBotOutboundMensagem(sb, buildBotOutboundPayload({
          conversa_id,
          texto: msg,
          company_id,
          sendResult: sendResultReab,
          opts,
        }))
        await emitAfterBotMsg(rowReab)
        if (botSendAccepted(sendResultReab)) lastMenuEnviadoServerAt.set(lockCid, Date.now())
        await logBotAction(company_id, conversa_id, botSendAccepted(sendResultReab) ? 'menu_reenviado' : 'menu_falhou', { comando: textoNorm })
      } catch (e) {
        console.error('[chatbotTriage] ❌ Erro ao reenviar menu:', e?.message || e)
      }
    }
    return { handled: true }
  }

  const isWelcomeOnly = isWelcomeOnlyConfig(config)
  const primeiraMensagemHint = hints && typeof hints.isPrimeiraMensagemCliente === 'boolean' ? hints.isPrimeiraMensagemCliente : null
  // O hint do webhook pode considerar uma bolha com erro como menu enviado.
  // Confirma nos logs/histórico antes de tratar a entrada como resposta ao menu.
  let menuAlreadySent = false
  if (isWelcomeOnly) {
    menuAlreadySent = await wasWelcomeLikelySentViaOutboundMensagens(sb, company_id, conversa_id, config)
  } else {
    menuAlreadySent = await wasMenuSentForConversa(sb, company_id, conversa_id)
    if (!menuAlreadySent) {
      menuAlreadySent = await wasMenuLikelySentViaOutboundMensagens(sb, company_id, conversa_id, config)
    }
  }

  let isPrimeiraMensagemCliente = false
  let clientStartedConversation = true
  let hasHumanOutbound = false
  if (!menuAlreadySent) {
    try {
      const { data: mensagensAnteriores } = await sb
        .from('mensagens')
        .select('id, direcao, texto, status, status_mensagem')
        .eq('conversa_id', conversa_id)
        .eq('company_id', company_id)
        .order('criado_em', { ascending: true })
        .limit(25)

      const rows = (mensagensAnteriores || []).filter((m) =>
        !(m.direcao === 'out' && isFailedOutbound(m) && looksLikeBotMessage(m.texto, config)))
      if (rows.length === 0) {
        clientStartedConversation = true
        isPrimeiraMensagemCliente = true
      } else {
        clientStartedConversation = rows[0]?.direcao !== 'out'
        isPrimeiraMensagemCliente = rows.every((m) => m.direcao === 'in')
        hasHumanOutbound = rows.some((m) => m.direcao === 'out' && !looksLikeBotMessage(m.texto, config))
      }
      // Hint true do webhook (zero histórico / só inbound) é útil; hint false por "tem outbound"
      // não deve anular o modo única sem setores.
      if (!isWelcomeOnly && primeiraMensagemHint === true) {
        isPrimeiraMensagemCliente = true
      }
    } catch (e) {
      console.warn('[chatbotTriage] Erro ao verificar mensagens anteriores:', e?.message)
      isPrimeiraMensagemCliente = true
      clientStartedConversation = true
    }
  }

  console.log('[chatbotTriage] análise da conversa', {
    conversa_id,
    company_id,
    menuAlreadySent,
    conversaReabertaAposFinalizacao,
    isPrimeiraMensagemCliente,
    isWelcomeOnly,
    sendOnlyFirstTime: config.sendOnlyFirstTime,
    hasHumanOutbound,
  })

  // Anti-replay: só iniciar o menu para inbound recente. Uma reentrega/re-sync de mensagem antiga
  // (timestamp do WhatsApp de horas/dias atrás) não deve disparar boas-vindas do zero — foi o bug
  // de "boas-vindas sem o cliente ter mandado mensagem". Usa o instante real do WhatsApp (webhook).
  const inboundAntigoParaWelcome = isInboundTooOldForWelcome(mensagemClienteCriadoEm)
  if (inboundAntigoParaWelcome) {
    const inboundMs = Date.parse(String(mensagemClienteCriadoEm).trim())
    console.log('[chatbotTriage] ❌ skip boas-vindas: inbound antigo (reentrega/re-sync), não iniciar menu', {
      conversa_id,
      company_id,
      idade_min: Number.isFinite(inboundMs) ? Math.round((Date.now() - inboundMs) / 60000) : null,
    })
  }

  // Única (sendOnlyFirstTime): envia se esta boas-vindas ainda não está na conversa.
  // Não exige "todas as msgs inbound" — conversa reaproveitada com menu antigo travava o envio.
  const shouldSendWelcome = decideShouldSendTriageWelcome({
    inboundAntigoParaWelcome,
    conversaReabertaAposFinalizacao,
    welcomeAlreadySent: menuAlreadySent,
    clientStartedConversation: isWelcomeOnly ? clientStartedConversation : isPrimeiraMensagemCliente,
    hasHumanOutbound: isWelcomeOnly ? hasHumanOutbound : false,
  })

  if (shouldSendWelcome) {
    // Debounce em memória para evitar menu duplicado em requisições paralelas da mesma conversa.
    const nowMs = Date.now()
    const lastWelcomeMs = lastWelcomeSentAt.get(lockCid) || 0
    if (nowMs - lastWelcomeMs < WELCOME_DEBOUNCE_MS) {
      console.log('[chatbotTriage] ❌ skip menu: debounce ativo (proteção anti-duplicação)', {
        conversa_id,
        company_id,
        segundosAtras: Math.round((nowMs - lastWelcomeMs) / 1000),
      })
      return { handled: true }
    }
    // Marca antes do envio para bloquear concorrência em rajada.
    lastWelcomeSentAt.set(lockCid, nowMs)

    const msg = welcomeFull || menuOnly
    if (msg) {
      const motivo = conversaReabertaAposFinalizacao ? 'conversa_reaberta' : 'primeira_mensagem'
      console.log('[chatbotTriage] enviando menu de boas-vindas', { conversa_id, company_id, motivo })
      try {
        const sendResultMenu = await sendWithThrottle(sendMessage, telefone, msg, opts, company_id, config.intervaloEnvioSegundos)
        logBotSendResult({ company_id, conversa_id, tipo: 'menu_enviado', motivo }, sendResultMenu, opts)
        const rowMenu = await insertBotOutboundMensagem(sb, buildBotOutboundPayload({
          conversa_id,
          texto: msg,
          company_id,
          sendResult: sendResultMenu,
          opts,
        }))
        await emitAfterBotMsg(rowMenu)
        if (botSendAccepted(sendResultMenu)) lastMenuEnviadoServerAt.set(lockCid, Date.now())
        await logBotAction(company_id, conversa_id, botSendAccepted(sendResultMenu) ? 'menu_enviado' : 'menu_falhou', {
          opcoes: config.options.map((o) => o.key),
          motivo,
        })
      } catch (e) {
        console.error('[chatbotTriage] ❌ Erro ao enviar menu de boas-vindas:', e?.message || e)
      }
    } else {
      console.warn('[chatbotTriage] ⚠️ menu vazio — welcomeMessage e opções estão vazios. Verifique a configuração.')
    }
    return { handled: true }
  }

  // Modo "só boas-vindas" (sem opções de setor): após enviar a mensagem, não processar respostas.
  if (isWelcomeOnly) {
    console.log('[chatbotTriage] ✅ modo só boas-vindas (sem setores) — não processar resposta do cliente', {
      conversa_id, company_id,
    })
    return { handled: false }
  }

  // Segurança: se o menu NUNCA foi enviado para esta conversa, não enviar "opção inválida".
  // Garante que a mensagem só aparece em contextos onde o fluxo de boas-vindas já foi iniciado.
  if (!menuAlreadySent) {
    console.log('[chatbotTriage] ❌ skip: menu nunca foi enviado para esta conversa — não enviar opção inválida', {
      conversa_id,
      company_id,
    })
    return { handled: false }
  }

  // Rajada de mensagens: esta inbound pode ter timestamp do WhatsApp anterior ao menu — não tratar como resposta ao menu.
  const skipOpcaoInvalidaAntesMenu = await shouldSkipOpcaoInvalidaMensagemAntigaAoMenu(
    sb,
    company_id,
    conversa_id,
    mensagemClienteCriadoEm
  )
  if (skipOpcaoInvalidaAntesMenu) {
    console.log('[chatbotTriage] ❌ skip opção inválida: mensagem com instante anterior ou igual ao envio do menu (rajada)', {
      conversa_id,
      company_id,
    })
    return { handled: true }
  }

  // Rajada inicial: várias "oi" / saudações com o mesmo horário no WhatsApp ou webhook sem timestamp fiel —
  // não enviar opção inválida até passar a janela, exceto se o cliente mandar só número (tentativa de opção).
  const menuServerMs = lastMenuEnviadoServerAt.get(lockCid) || 0
  if (menuServerMs && Date.now() - menuServerMs < POS_MENU_OPCAO_INVALIDA_GRACE_MS) {
    if (!pareceTentativaOpcaoSoNumeros(texto)) {
      console.log('[chatbotTriage] ❌ skip opção inválida: janela pós-menu (rajada / texto não é tentativa numérica)', {
        conversa_id,
        company_id,
        msDesdeMenu: Date.now() - menuServerMs,
      })
      return { handled: true }
    }
  }

  // Opção inválida: menu já foi enviado mas o cliente não digitou uma opção válida
  // Regra 1: Se o operador humano enviou mensagem recentemente (celular ou painel), não se intrometer
  const humanIntervened = await hasHumanIntervenedRecently(sb, company_id, conversa_id, config)
  if (humanIntervened) {
    console.log('[chatbotTriage] ❌ skip opção inválida: operador humano está conversando — chatbot não se intromete', {
      conversa_id,
      company_id,
    })
    return { handled: true }
  }

  // Regra 2: Debounce em memória por conversa (60 s) — evita envio múltiplo em rajada de mensagens.
  // O Map é por processo; em caso de restart os contadores são zerados (comportamento aceitável).
  const agoraMs = Date.now()
  const ultimoEnvioMs = lastOpcaoInvalidaSentAt.get(lockCid) || 0
  if (agoraMs - ultimoEnvioMs < OPCAO_INVALIDA_DEBOUNCE_MS) {
    console.log('[chatbotTriage] ❌ skip opção inválida: debounce ativo (janela 60 s)', {
      conversa_id,
      company_id,
      segundosAtras: Math.round((agoraMs - ultimoEnvioMs) / 1000),
    })
    return { handled: true }
  }
  // Marcar antes de prosseguir para que requisições paralelas que ainda não finalizaram também sejam bloqueadas
  lastOpcaoInvalidaSentAt.set(lockCid, agoraMs)

  // Regra 3: Enviar no máximo 2 vezes por conversa (total) — camada adicional via RPC atômico no banco.
  // Garante o limite mesmo após restart do servidor (estado persistente).
  const detalhes = {
    texto_recebido: String(texto || '').slice(0, 100),
    opcoes_validas: (config.options || []).filter((o) => o && o.active !== false).map((o) => o.key),
  }
  let slotReservado = false
  let usouRpc = false
  try {
    const { data: reservado, error } = await sb.rpc('reserve_opcao_invalida_slot', {
      p_company_id: company_id,
      p_conversa_id: conversa_id,
      p_detalhes: detalhes,
    })
    if (error) {
      console.warn('[chatbotTriage] reserve_opcao_invalida_slot:', error.message)
      // Fallback: conta manualmente (pode ter race em burst - execute a migration)
      const count = await countOpcaoInvalidaSent(sb, company_id, conversa_id)
      if (count >= MAX_OPCAO_INVALIDA_ENVIOS) return { handled: true }
      slotReservado = true
    } else {
      usouRpc = true
      slotReservado = Boolean(reservado)
    }
  } catch (e) {
    console.warn('[chatbotTriage] reserve_opcao_invalida_slot exceção:', e?.message || e)
    const count = await countOpcaoInvalidaSent(sb, company_id, conversa_id)
    if (count >= MAX_OPCAO_INVALIDA_ENVIOS) return { handled: true }
    slotReservado = true
  }

  if (!slotReservado) {
    console.log('[chatbotTriage] ❌ skip opção inválida: limite atingido (máx 2)', {
      conversa_id,
      company_id,
    })
    return { handled: true }
  }

  const invalidMsg =
    config.invalidOptionMessage || 'Opção inválida. Por favor, responda apenas com o número do setor desejado.'
  const menuText = buildMenuText(config)
  const fullInvalid = menuText
    ? `${invalidMsg}\n\n${menuText}\n\nResponda com o número da opção desejada.`
    : invalidMsg

  console.log('[chatbotTriage] enviando mensagem de opção inválida', {
    conversa_id,
    company_id,
    textoRecebido: String(texto || '').slice(0, 50),
    maxEnvio: MAX_OPCAO_INVALIDA_ENVIOS,
  })

  try {
    const sendResultInvalid = await sendWithThrottle(sendMessage, telefone, fullInvalid, opts, company_id, config.intervaloEnvioSegundos)
    logBotSendResult({ company_id, conversa_id, tipo: 'opcao_invalida' }, sendResultInvalid, opts)
    const rowInv = await insertBotOutboundMensagem(sb, buildBotOutboundPayload({
      conversa_id,
      texto: fullInvalid,
      company_id,
      sendResult: sendResultInvalid,
      opts,
    }))
    await emitAfterBotMsg(rowInv)
    if (!usouRpc) {
      await (sb || supabase).from('bot_logs').insert({
        company_id,
        conversa_id: conversa_id || null,
        tipo: 'opcao_invalida',
        detalhes: typeof detalhes === 'object' ? detalhes : { raw: detalhes },
      })
    }
  } catch (e) {
    console.error('[chatbotTriage] ❌ Erro ao enviar mensagem de opção inválida:', e?.message || e)
  }

  return { handled: true }
}

module.exports = {
  // expostos para teste da varredura (doc 29 item 14)
  pruneDebounceMapsPorConversa,
  DEBOUNCE_MAPS_RETENCAO_MS,
  __mapasDebouncePorConversa: mapasDebouncePorConversa,
  DEFAULT_CHATBOT_CONFIG,
  validateChatbotConfig,
  normalizeChatbotTriageStrings,
  invalidateChatbotConfigCache,
  getChatbotConfig,
  looksLikeBotMessage,
  isWithinBusinessHours,
  isOutsideBusinessDays,
  isWithinLunchBreak,
  avaliarForaHorario,
  handleForaHorarioInbound,
  processIncomingMessage,
  logBotAction,
  buildWelcomeMessage,
  buildMenuText,
  buildMensagemFinalizacao,
  findOptionByKey,
  transferToDepartment,
  resetChatbotStateForConversa,
  resetOpcaoInvalidaLimitForConversa,
  wasMenuSentForConversa,
  wasOptionSelectedForConversa,
  getWelcomeMaxInboundAgeMs,
  isInboundTooOldForWelcome,
  isWelcomeOnlyConfig,
  welcomeTextNeedle,
  outboundContainsNeedle,
  decideShouldSendTriageWelcome,
}
