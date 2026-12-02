/**
 * absenceFinalizationService.js — máquina de estado de "ausência" do cliente no atendimento.
 *
 * Dois papéis acoplados:
 *   1) "Aguardando cliente": após uma saída de ATENDENTE HUMANO, marca a conversa como aguardando
 *      resposta do cliente (`markWaitingForClient` / `tryMarkWaitingAfterHumanOutbound`).
 *   2) Finalização por ausência: encerra conversas sem interação do cliente por X tempo
 *      (`finalizeConversationsByAbsence` / `finalizeAbsenceForConversaIds`), envia mensagem de
 *      fallback e grava um snapshot do encerramento em `conversas.observacao` (prefixo `|ausencia_snap:`)
 *      para permitir reabertura/atribuição corretas depois (`resolveReopenAssignmentAfterAbsence`).
 *
 * Consumidores: chat controllers (envio), `absenceFinalizationScheduler` (job periódico),
 * `jobsController`, `webhookZapiController` (inbound reabre), `atendimentoModoSimplesService`.
 *
 * ⚠️ `isAbsenceFinalizationEmergencyDisabled()` é um kill-switch — respeitar antes de finalizar.
 * Interage com `chatbotTriageService` (`looksLikeBotMessage` distingue msg de bot de msg humana).
 */
const supabase = require('../config/supabase')
const { ehEcoRespostaAusencia } = require('../helpers/respostaAusenciaMarcador')
const { ehEcoFollowup, ehMensagemFollowup } = require('../helpers/followupMarcador')
const { mapProviderSendResultComTransitoria, enviarSemEstourar } = require('./chat/outbound/providerResultMapper')
const { getProvider } = require('./providers')
const { resolveConversationProvider } = require('./chat/identity/conversationAddressService')
const {
  DEFAULT_CHATBOT_CONFIG,
  looksLikeBotMessage,
  logBotAction,
} = require('./chatbotTriageService')

const ABSENCE_FALLBACK_MESSAGE =
  'Seu atendimento foi encerrado por falta de interação no momento. Caso precise continuar, basta nos enviar uma nova mensagem.'

const CONFIRM_FINALIZE_ABSENCE = 'FINALIZAR_AUSENCIA_CLIENTE'
const CONFIRM_FINALIZE_ABSENCE_BATCH = 'FINALIZAR_LOTE_AUSENCIA_CLIENTE'
const SNAP_PREFIX = '|ausencia_snap:'

function isAbsenceFinalizationEmergencyDisabled() {
  const raw = String(process.env.ABSENCE_FINALIZATION_EMERGENCY_DISABLED || '').trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

function getMaxFinalizationsPerCycle() {
  const n = Number(process.env.ABSENCE_FINALIZATION_MAX_PER_CYCLE)
  if (Number.isFinite(n) && n >= 1) return Math.min(500, Math.floor(n))
  return 12
}

function getScanLimitPerCompany() {
  const n = Number(process.env.ABSENCE_FINALIZATION_SCAN_LIMIT)
  if (Number.isFinite(n) && n >= 10) return Math.min(2000, Math.floor(n))
  return 250
}

function getAbsenceConfig(chatbotConfig) {
  const cfg = chatbotConfig || {}
  return {
    ativo: !!cfg.finalizar_por_ausencia_ativo,
    prazo: Math.max(1, Number(cfg.finalizar_por_ausencia_prazo) || 24),
    unidade: String(cfg.finalizar_por_ausencia_unidade || 'horas_corridas').trim().toLowerCase(),
    mensagem: String(cfg.finalizar_por_ausencia_mensagem ?? '').trim(),
    reabrirAutomaticamente: cfg.finalizar_por_ausencia_reabrir_automaticamente !== false,
    reabrirSemChatbot: cfg.finalizar_por_ausencia_reabrir_sem_chatbot !== false,
    timezone: String(cfg.timezone || DEFAULT_CHATBOT_CONFIG.timezone || 'America/Sao_Paulo').trim() || 'America/Sao_Paulo',
  }
}

/**
 * Uma leitura de ia_config por empresa: triagem completa (defaults) + política de ausência.
 */
async function loadChatbotTriageMergeAndAbsence(company_id) {
  if (!company_id) {
    return { triageMerged: { ...DEFAULT_CHATBOT_CONFIG }, absence: getAbsenceConfig(null) }
  }
  try {
    const { data, error } = await supabase
      .from('ia_config')
      .select('config')
      .eq('company_id', company_id)
      .maybeSingle()
    if (error || !data?.config || typeof data.config !== 'object') {
      return { triageMerged: { ...DEFAULT_CHATBOT_CONFIG }, absence: getAbsenceConfig(null) }
    }
    const raw =
      data.config.chatbot_triage && typeof data.config.chatbot_triage === 'object'
        ? data.config.chatbot_triage
        : {}
    const triageMerged = { ...DEFAULT_CHATBOT_CONFIG, ...raw }
    return { triageMerged, absence: getAbsenceConfig(triageMerged) }
  } catch (e) {
    console.warn('[absenceFinalization] loadChatbotTriageMergeAndAbsence:', e?.message || e)
    return { triageMerged: { ...DEFAULT_CHATBOT_CONFIG }, absence: getAbsenceConfig(null) }
  }
}

/**
 * Lê `ia_config.config.chatbot_triage` cru e mescla com defaults.
 * Necessário porque `validateChatbotConfig` pode retornar null (ex.: chatbot enabled sem opções),
 * mas a empresa ainda pode ter `finalizar_por_ausencia_*` válido no JSON.
 */
async function getAbsencePolicyForCompany(company_id) {
  const { absence } = await loadChatbotTriageMergeAndAbsence(company_id)
  return absence
}

/**
 * Espelha o realtime do encerramento manual (encerrarChat): sem isso a conversa some do banco
 * mas continua "Em atendimento"/"Aguardando cliente" na lista de todos até um F5/resync.
 * `io` é opcional (cron HTTP sem socket, testes) — sem ele, nada é emitido.
 */
function emitirRealtimeEncerramentoAutomatico(io, company_id, conversaRow, mensagemRow = null) {
  if (!io || !conversaRow?.id) return
  try {
    const {
      emitirEventoEmpresaConversa,
      emitirConversaAtualizada,
      emitirSincronizacaoListaConversas,
      emitirLock,
    } = require('./chat/realtime/chatRealtimeGateway')
    const conversa_id = conversaRow.id
    // Mesma ordem do encerrarChat: primeiro o encerramento (fecha o card), depois a
    // mensagem de encerramento — a bolha nunca chega com a conversa ainda "aberta" na UI.
    emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.CONVERSA_ENCERRADA || 'conversa_encerrada', {
      ...conversaRow,
      lista_realtime: { minha_fila: true, motivo: 'encerrada' },
    })
    emitirLock(io, conversa_id, null)
    if (mensagemRow?.id) {
      emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.NOVA_MENSAGEM || 'nova_mensagem', mensagemRow)
    }
    emitirConversaAtualizada(io, company_id, conversa_id, { ...conversaRow }, { skipAtualizarConversa: true })
    emitirSincronizacaoListaConversas(io, company_id, conversa_id)
  } catch (e) {
    console.warn('[absenceFinalization] realtime encerramento:', e?.message || e)
  }
}

function textoEhSoMensagemAusencia(texto, absenceCfg) {
  const t = String(texto || '').trim()
  if (!t) return false
  if (t === ABSENCE_FALLBACK_MESSAGE) return true
  const am = String(absenceCfg?.mensagem || '').trim()
  if (am && t === am) return true
  return false
}

function isHumanAttendantOutboundContent(texto, triageMerged, absenceCfg) {
  const t = String(texto || '').trim()
  if (!t) return false
  if (looksLikeBotMessage(t, triageMerged)) return false
  if (t === ABSENCE_FALLBACK_MESSAGE) return false
  const am = String(absenceCfg?.mensagem || '').trim()
  if (am && t === am) return false
  return true
}

function outboundQualificaParaAguardandoCliente(texto, autorUsuarioIdOpt, triageMerged, absenceCfg, opts = {}) {
  const uid = autorUsuarioIdOpt != null ? Number(autorUsuarioIdOpt) : NaN
  if (Number.isFinite(uid) && uid > 0) {
    const t = String(texto || '').trim()
    if (!t) return !!opts.permitirConteudoSemTexto
    return !textoEhSoMensagemAusencia(t, absenceCfg)
  }
  return isHumanAttendantOutboundContent(texto, triageMerged, absenceCfg)
}

function isHumanAttendantLastOutbound(lastMsg, triageMerged, absenceCfg) {
  if (!lastMsg || lastMsg.direcao !== 'out') return false
  const uid = lastMsg.autor_usuario_id
  if (uid != null && Number(uid) > 0) {
    const t = String(lastMsg.texto || '').trim()
    if (!t) return false
    if (t === ABSENCE_FALLBACK_MESSAGE) return false
    const am = String(absenceCfg?.mensagem || '').trim()
    if (am && t === am) return false
    return true
  }
  return isHumanAttendantOutboundContent(lastMsg.texto, triageMerged, absenceCfg)
}

/**
 * Assinatura de um encerramento por ausência que ficou PELA METADE: a mensagem de encerramento
 * já é a última mensagem da conversa, mas a conversa continua "em atendimento" e sem
 * `ausencia_mensagem_enviada_em`. Só a reversão por falha de envio produz esse estado.
 *
 * Por que precisa de tratamento próprio: a mensagem de ausência NÃO conta como "fala de
 * atendente humano", então o ciclo seguinte apenas limpava `aguardando_cliente_desde` e seguia —
 * a conversa ficava presa em "em atendimento" para sempre, sem nenhum caminho automático de volta.
 */
function ehEncerramentoAusenciaInterrompido(conv, lastMsg, absenceCfg) {
  if (!conv || !lastMsg) return false
  if (String(conv.status_atendimento || '').trim().toLowerCase() !== 'em_atendimento') return false
  if (conv.ausencia_mensagem_enviada_em) return false
  if (lastMsg.direcao !== 'out') return false
  // Mensagem do SISTEMA (sem autor): atendente que digitou o mesmo texto não é encerramento.
  const uid = lastMsg.autor_usuario_id
  if (uid != null && Number(uid) > 0) return false
  return textoEhSoMensagemAusencia(lastMsg.texto, absenceCfg)
}

/**
 * Conclui o encerramento interrompido SEM reenviar nada: a mensagem já está na conversa (e pode
 * até ter sido entregue — timeout depois do aceite). Só falta fechar a conversa de fato.
 */
async function concluirEncerramentoAusenciaInterrompido({ company_id, conv, lastMsg, absence, io }) {
  const prevDepartamentoId = conv.departamento_id != null ? Number(conv.departamento_id) : null
  const snap = {
    atendente_id: conv.atendente_id != null ? Number(conv.atendente_id) : null,
    departamento_id: Number.isFinite(prevDepartamentoId) && prevDepartamentoId > 0 ? prevDepartamentoId : null,
  }
  const nowIso = new Date().toISOString()
  const { data: locked } = await supabase
    .from('conversas')
    .update({
      status_atendimento: 'fechada',
      finalizacao_motivo: 'ausencia_cliente',
      finalizada_automaticamente: true,
      finalizada_automaticamente_em: nowIso,
      ausencia_mensagem_enviada_em: lastMsg.criado_em || nowIso,
      atendente_id: null,
      atendente_atribuido_em: null,
      // Remove o setor ao finalizar (visível a todos sem setor). O snapshot acima preserva
      // departamento_id para a eventual reabertura automática, então o vínculo não se perde.
      departamento_id: null,
    })
    .eq('company_id', company_id)
    .eq('id', conv.id)
    .eq('status_atendimento', 'em_atendimento')
    .is('finalizada_automaticamente_em', null)
    .select()
    .maybeSingle()

  if (!locked?.id) return false

  await supabase.from('historico_atendimentos').insert({
    conversa_id: conv.id,
    usuario_id: null,
    acao: 'encerramento_automatico_ausencia',
    observacao: buildEncerramentoObservacao({ prazo: absence.prazo, unidade: absence.unidade, snap }),
  })
  await logBotAction(company_id, conv.id, 'encerramento_ausencia_retomado', {
    prazo: absence.prazo,
    unidade: absence.unidade,
    snap,
    mensagem_encerramento_id: lastMsg.id ?? null,
  })
  // Sem nova bolha: a mensagem de encerramento já existe na conversa.
  emitirRealtimeEncerramentoAutomatico(io, company_id, locked, null)
  return true
}

/**
 * Retorna o timestamp efetivo do início do prazo de ausência.
 * Se o atendente assumiu/reabriu a conversa DEPOIS da última mensagem enviada,
 * o prazo deve contar a partir da assunção — não da mensagem antiga.
 * Isso evita que o scheduler feche imediatamente conversas recém-reabertas.
 */
function resolveAguardandoDesde(atendente_atribuido_em, lastMsgCriadoEm) {
  if (!atendente_atribuido_em) return lastMsgCriadoEm
  const tAtrib = new Date(atendente_atribuido_em).getTime()
  const tMsg = new Date(lastMsgCriadoEm).getTime()
  if (Number.isFinite(tAtrib) && tAtrib > tMsg) return atendente_atribuido_em
  return lastMsgCriadoEm
}

/**
 * Prazo em horas (config da tela). `horas_uteis` ainda usa horas corridas no relógio — evolução futura: janelas comerciais.
 * `timezone` da empresa entra em logs/preview e em evoluções de horas úteis.
 */
function getCutoffDate(absence) {
  const hours = absence.prazo
  if (absence.unidade === 'horas_uteis') {
    return new Date(Date.now() - hours * 60 * 60 * 1000)
  }
  return new Date(Date.now() - hours * 60 * 60 * 1000)
}

function buildEncerramentoObservacao({ prazo, unidade, snap }) {
  const base = `Conversa encerrada automaticamente por ausência do cliente (prazo ${prazo} ${unidade})`
  if (!snap || (snap.atendente_id == null && snap.departamento_id == null)) return base
  try {
    return `${base}${SNAP_PREFIX}${JSON.stringify(snap)}`
  } catch (_) {
    return base
  }
}

function parseAbsenceSnapFromObservacao(observacao) {
  const s = String(observacao || '')
  const idx = s.indexOf(SNAP_PREFIX)
  if (idx < 0) return null
  try {
    const parsed = JSON.parse(s.slice(idx + SNAP_PREFIX.length))
    if (!parsed || typeof parsed !== 'object') return null
    const atendente_id = parsed.atendente_id != null ? Number(parsed.atendente_id) : null
    const departamento_id = parsed.departamento_id != null ? Number(parsed.departamento_id) : null
    return {
      atendente_id: Number.isFinite(atendente_id) && atendente_id > 0 ? atendente_id : null,
      departamento_id: Number.isFinite(departamento_id) && departamento_id > 0 ? departamento_id : null,
    }
  } catch (_) {
    return null
  }
}

async function fetchLastAbsenceEncerramentoSnap(conversa_id) {
  const { data } = await supabase
    .from('historico_atendimentos')
    .select('observacao')
    .eq('conversa_id', conversa_id)
    .eq('acao', 'encerramento_automatico_ausencia')
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle()
  return parseAbsenceSnapFromObservacao(data?.observacao)
}

/**
 * Reabrir em atendimento só se o atendente do snapshot ainda existir e estiver ativo na empresa.
 */
async function resolveReopenAssignmentAfterAbsence(company_id, snap) {
  const cidEmp = Number(company_id)
  if (!Number.isFinite(cidEmp) || cidEmp <= 0) {
    return { status_atendimento: 'aberta', atendente_id: null, atendente_atribuido_em: null }
  }
  const aid = snap?.atendente_id != null ? Number(snap.atendente_id) : null
  if (!aid || aid <= 0) {
    return { status_atendimento: 'aberta', atendente_id: null, atendente_atribuido_em: null }
  }
  try {
    const { data: u } = await supabase
      .from('usuarios')
      .select('id')
      .eq('company_id', cidEmp)
      .eq('id', aid)
      .eq('ativo', true)
      .maybeSingle()
    if (!u?.id) {
      return { status_atendimento: 'aberta', atendente_id: null, atendente_atribuido_em: null }
    }
    return {
      status_atendimento: 'em_atendimento',
      atendente_id: Number(u.id),
      atendente_atribuido_em: new Date().toISOString(),
    }
  } catch (_) {
    return { status_atendimento: 'aberta', atendente_id: null, atendente_atribuido_em: null }
  }
}

async function markWaitingForClient(company_id, conversa_id, aguardandoDesde = null) {
  if (!company_id || !conversa_id) return
  const ts = aguardandoDesde || new Date().toISOString()
  await supabase
    .from('conversas')
    .update({
      aguardando_cliente_desde: ts,
      finalizacao_motivo: null,
      finalizada_automaticamente: false,
      finalizada_automaticamente_em: null,
    })
    .eq('company_id', company_id)
    .eq('id', conversa_id)
    .neq('status_atendimento', 'fechada')
}

async function clearWaitingForClient(company_id, conversa_id) {
  if (!company_id || !conversa_id) return
  await supabase.from('conversas').update({ aguardando_cliente_desde: null }).eq('company_id', company_id).eq('id', conversa_id)
}

function buildWaitingForClientAfterOutboundPatch(conv, autorUsuarioIdOpt, aguardandoDesde) {
  if (!conv || !aguardandoDesde) return null
  const status = String(conv.status_atendimento || '').trim().toLowerCase()
  if (status === 'fechada' || status === 'encerrada' || status === 'finalizada') return null
  // Estados de atendimento com regra própria NÃO são rebaixados para em_atendimento por um envio:
  // - aguardando_cliente (manual, com prazo/alarme): já espera o cliente; virar em_atendimento
  //   apagava o alarme e as etiquetas por tempo a cada follow-up do atendente;
  // - pagamento_pendente / em_atraso (Financeiro): o lembrete de cobrança tirava a conversa do
  //   filtro de cobrança. O "aguardando cliente" deles já é derivado da última mensagem.
  if (status === 'aguardando_cliente' || status === 'pagamento_pendente' || status === 'em_atraso') return null

  const uid = autorUsuarioIdOpt != null ? Number(autorUsuarioIdOpt) : NaN
  const hasHumanUser = Number.isFinite(uid) && uid > 0
  const hasAssignee = conv.atendente_id != null
  const isHumanAttendance = status === 'em_atendimento' && hasAssignee
  if (!isHumanAttendance && !hasHumanUser) return null

  return {
    aguardando_cliente_desde: aguardandoDesde,
    finalizacao_motivo: null,
    finalizada_automaticamente: false,
    finalizada_automaticamente_em: null,
    ...(status !== 'em_atendimento' ? { status_atendimento: 'em_atendimento' } : {}),
    ...(!hasAssignee && hasHumanUser ? { atendente_id: uid, atendente_atribuido_em: aguardandoDesde } : {}),
  }
}

async function tryMarkWaitingAfterHumanOutbound({ company_id, conversa_id, texto, criado_em, autor_usuario_id, permitir_conteudo_sem_texto = false }) {
  if (!company_id || !conversa_id) return { marked: false, reason: 'missing_context' }
  // Eco da resposta automática de ausência (Smart Status): o cliente continua esperando a pessoa.
  if (autor_usuario_id == null && ehEcoRespostaAusencia(company_id, conversa_id, texto)) {
    return { marked: false, reason: 'resposta_automatica_ausencia' }
  }
  // Eco do follow-up automático (doc 45): não é o vendedor falando, não mexe no "aguardando cliente".
  if (autor_usuario_id == null && ehEcoFollowup(company_id, conversa_id, texto)) {
    return { marked: false, reason: 'followup_automatico' }
  }
  const ts = criado_em || new Date().toISOString()
  const { data: conv } = await supabase
    .from('conversas')
    .select('tipo, telefone, status_atendimento, atendente_id, aguardando_cliente_desde')
    .eq('id', conversa_id)
    .eq('company_id', company_id)
    .maybeSingle()
  const isGroup =
    String(conv?.tipo || '').toLowerCase() === 'grupo' || String(conv?.telefone || '').includes('@g.us')
  if (!conv || isGroup) return { marked: false, reason: 'not_eligible_conversation' }
  // Valor real gravado: o realtime do envio o repassa quando NÃO marca, para o frontend
  // corrigir na hora um "Aguardando cliente" que ele tenha previsto de forma otimista.
  const aguardandoAtual = conv.aguardando_cliente_desde ?? null
  const waitingPatch = buildWaitingForClientAfterOutboundPatch(conv, autor_usuario_id, ts)
  if (!waitingPatch) {
    return { marked: false, reason: 'not_in_human_attendance', aguardando_cliente_desde_atual: aguardandoAtual }
  }
  const { triageMerged, absence: absenceCfg } = await loadChatbotTriageMergeAndAbsence(company_id)
  if (!outboundQualificaParaAguardandoCliente(texto, autor_usuario_id, triageMerged, absenceCfg, { permitirConteudoSemTexto: permitir_conteudo_sem_texto })) {
    return { marked: false, reason: 'message_not_qualified', aguardando_cliente_desde_atual: aguardandoAtual }
  }
  const jaAguardando = !!conv.aguardando_cliente_desde
  await supabase
    .from('conversas')
    .update(waitingPatch)
    .eq('company_id', company_id)
    .eq('id', conversa_id)
    .neq('status_atendimento', 'fechada')
  if (!jaAguardando) {
    await supabase.from('historico_atendimentos').insert({
      conversa_id,
      usuario_id: Number(conv.atendente_id ?? waitingPatch.atendente_id) || null,
      acao: 'aguardando_cliente',
      observacao: 'Conversa marcada como aguardando cliente após mensagem do atendente',
    })
  }
  return {
    marked: true,
    aguardando_cliente_desde: ts,
    jaAguardando,
    status_atendimento: waitingPatch.status_atendimento || conv.status_atendimento,
    atendente_id: conv.atendente_id ?? waitingPatch.atendente_id ?? null,
  }
}

async function sendAbsenceClosingMessage({ provider, company_id, conversa_id, telefone, mensagem }) {
  const texto = String(mensagem || '').trim()
  if (!texto) {
    return { ok: true, skippedNoMessage: true }
  }
  if (!provider?.sendText) {
    return { ok: false, error: 'Provider de envio não disponível' }
  }
  const { data: row } = await supabase
    .from('conversas')
    .select('ausencia_mensagem_enviada_em, finalizacao_motivo, whatsapp_instance_id')
    .eq('company_id', company_id)
    .eq('id', conversa_id)
    .maybeSingle()
  if (row?.ausencia_mensagem_enviada_em) {
    return { ok: true, skippedDuplicate: true }
  }
  const instanceProvider = await resolveConversationProvider(company_id, row?.whatsapp_instance_id)
  const adapter = getProvider({ provider: instanceProvider })
  if (!adapter?.sendText) {
    return { ok: false, error: 'Provider de envio não disponível' }
  }
  // `enviarSemEstourar`: adapters podem PROPAGAR timeout/rede. Sem isso a exceção subia para o
  // chamador, que revertia o encerramento sem nenhum rastro da tentativa.
  const result = await enviarSemEstourar(
    () => adapter.sendText(telefone, texto, {
      companyId: company_id,
      conversaId: conversa_id,
      whatsappInstanceId: row?.whatsapp_instance_id || undefined,
      sendOrigin: 'finalizacao_ausencia_cliente',
    }),
    'enviar mensagem de encerramento por ausência'
  )
  // Falha TRANSITÓRIA (timeout/rede/429/5xx) não prova que nada saiu: a linha fica
  // pending/sending para a varredura de reconciliação confirmar ou reenviar sem duplicar.
  const mappedResult = mapProviderSendResultComTransitoria(result, { failedStatusMensagem: 'failed' })
  const { ok, waMessageId: messageId, hasValidId: hasTraceableId, hasQueueId, falhaTransitoria } = mappedResult
  if (!ok) {
    console.warn('[absenceFinalization] envio de mensagem de ausencia falhou', {
      company_id,
      conversa_id,
      whatsapp_instance_id: row?.whatsapp_instance_id || null,
      transitoria: falhaTransitoria,
      erro: String(result?.error || 'desconhecido').slice(0, 200),
    })
  } else if (!hasTraceableId) {
    console.warn('[absenceFinalization] provider aceitou sem ID rastreavel', {
      company_id,
      conversa_id,
      whatsapp_instance_id: row?.whatsapp_instance_id || null,
      provider_message_id: messageId || null,
    })
  }
  // Recusa DEFINITIVA (o provedor rejeitou: 4xx, token inválido, destino inválido): nada foi
  // entregue. Gravar a bolha aqui deixava a mensagem de ausência como última da conversa — e,
  // como ela não é "fala de atendente humano", o ciclo seguinte nunca mais reconhecia a conversa
  // como candidata. Resultado: conversa revertida para "em atendimento" PARA SEMPRE.
  if (!ok && !falhaTransitoria) {
    return { ok: false, falhaTransitoria: false, mensagemRow: null }
  }
  const { data: mensagemRow } = await supabase
    .from('mensagens')
    .insert({
      conversa_id,
      texto,
      direcao: 'out',
      company_id,
      status: mappedResult.nextStatus,
      status_mensagem: mappedResult.nextStatusMensagem,
      ...(hasTraceableId ? { whatsapp_id: messageId } : {}),
      // Id de FILA da UltraMSG (numérico) era simplesmente descartado: a linha ficava sem
      // nenhum id e o ACK não tinha como casá-la (fallback 4b do statusZapi usa esta coluna),
      // então o tique ficava no relógio para sempre. Ver doc 29 §3 item 4.
      ...(hasQueueId ? { provider_queue_id: messageId } : {}),
      ...(row?.whatsapp_instance_id ? { whatsapp_instance_id: row.whatsapp_instance_id } : {}),
    })
    .select()
    .maybeSingle()
  return { ok, falhaTransitoria: !!falhaTransitoria, mensagemRow: mensagemRow || null }
}

async function getLastMessage(conversa_id, company_id) {
  const { data } = await supabase
    .from('mensagens')
    .select('id, direcao, criado_em, autor_usuario_id, texto')
    .eq('conversa_id', conversa_id)
    .eq('company_id', company_id)
    .order('criado_em', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle()
  // O follow-up automático (doc 45) é transparente: vale a mensagem anterior a ele. Sem isto, ele
  // seria a última saída, não contaria como fala humana e a conversa NUNCA mais encerraria por
  // ausência. Só consulta de novo neste caso.
  if (ehMensagemFollowup(data)) {
    const { data: anteriores } = await supabase
      .from('mensagens')
      .select('id, direcao, criado_em, autor_usuario_id, texto')
      .eq('conversa_id', conversa_id)
      .eq('company_id', company_id)
      .order('criado_em', { ascending: false })
      .order('id', { ascending: false })
      .limit(20)
    return (anteriores || []).find((m) => !ehMensagemFollowup(m)) || data
  }
  return data || null
}

async function hasInboundAfterTimestamp(company_id, conversa_id, tsIso) {
  if (!tsIso) return false
  const { count, error } = await supabase
    .from('mensagens')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', company_id)
    .eq('conversa_id', conversa_id)
    .eq('direcao', 'in')
    .gt('criado_em', tsIso)
  if (error) return true
  return Number(count || 0) > 0
}

function msIdleFromLastOutbound(lastCriadoEm) {
  if (!lastCriadoEm) return null
  const t = new Date(lastCriadoEm).getTime()
  if (!Number.isFinite(t)) return null
  return Math.max(0, Date.now() - t)
}

/**
 * @param {object} opts
 * @param {boolean} [opts.dryRun] — só simula (sem UPDATE de encerramento / sem envio)
 * @param {boolean} [opts.execute] — quando false, equivalente a dry-run
 * @param {string} [opts.source] — 'scheduler' | 'http' | 'batch'
 * @param {object} [opts.io] — Socket.IO para realtime do encerramento (opcional)
 */
async function finalizeConversationsByAbsence(opts = {}) {
  const dryRun = opts.dryRun === true || opts.execute === false
  const io = opts.io || null
  if (isAbsenceFinalizationEmergencyDisabled()) {
    return { ok: true, processadas: 0, analisadas: 0, dryRun, emergencyDisabled: true, candidatos: [] }
  }

  const { data: configs } = await supabase.from('ia_config').select('company_id')
  if (!configs?.length) return { ok: true, processadas: 0, analisadas: 0, dryRun, candidatos: [] }

  const maxPerCycle = getMaxFinalizationsPerCycle()
  const scanLimit = getScanLimitPerCompany()

  let processadas = 0
  let analisadas = 0
  /** @type {object[]} */
  const candidatos = []

  for (const item of configs) {
    const company_id = Number(item.company_id)

    const { triageMerged, absence } = await loadChatbotTriageMergeAndAbsence(company_id)
    if (!absence.ativo) continue
    const enviaMensagemEncerramento = !!String(absence.mensagem || '').trim()
    const provider = !dryRun && enviaMensagemEncerramento ? getProvider() : null
    if (!dryRun && enviaMensagemEncerramento && !provider?.sendText) {
      return { ok: false, error: 'Provider de envio não disponível' }
    }

    const cutoff = getCutoffDate(absence).toISOString()
    const cutoffMs = new Date(cutoff).getTime()

    const { data: conversas } = await supabase
      .from('conversas')
      .select(
        'id, telefone, status_atendimento, atendente_id, atendente_atribuido_em, aguardando_cliente_desde, finalizacao_motivo, ausencia_mensagem_enviada_em, tipo, departamento_id, cliente_id'
      )
      .eq('company_id', company_id)
      .eq('status_atendimento', 'em_atendimento')
      .not('atendente_id', 'is', null)
      .neq('tipo', 'grupo')
      // Sem filtro por `finalizacao_motivo`: uma conversa EM ATENDIMENTO com motivo
      // 'ausencia_cliente' é resíduo de quem a tirou de "fechada" sem limpar os campos de
      // encerramento automático (ex.: `marcarAguardandoRespostaCampanha`, que leva fechada →
      // aberta num novo disparo, e o bloco "separar mensagens disparadas" do webhook). O filtro
      // antigo excluía essas conversas do scan PARA SEMPRE — elas nunca mais eram finalizadas.
      // `markWaitingForClient`, logo abaixo, zera o resíduo antes do lock de encerramento.
      .order('ultima_atividade', { ascending: true, nullsFirst: true })
      .limit(scanLimit)

    for (const conv of conversas || []) {
      if (!dryRun && processadas >= maxPerCycle) {
        return {
          ok: true,
          processadas,
          analisadas,
          dryRun,
          truncatedByMaxPerCycle: true,
          candidatos,
          aviso: `Limite de ${maxPerCycle} finalizações por ciclo atingido; rode novamente para continuar.`,
        }
      }

      analisadas++
      if (!conv?.id) continue
      if (conv.status_atendimento !== 'em_atendimento') continue
      const telefone = String(conv.telefone || '')
      if (!telefone || telefone.includes('@g.us') || telefone.toLowerCase().startsWith('lid:')) continue

      const lastMsg = await getLastMessage(conv.id, company_id)
      if (!lastMsg) continue
      if (lastMsg.direcao !== 'out') {
        if (!dryRun) await clearWaitingForClient(company_id, conv.id)
        continue
      }
      if (!isHumanAttendantLastOutbound(lastMsg, triageMerged, absence)) {
        // Encerramento que ficou pela metade (reversão por falha de envio): concluir o
        // fechamento em vez de deixar a conversa presa em "em atendimento" para sempre.
        if (!dryRun && ehEncerramentoAusenciaInterrompido(conv, lastMsg, absence)) {
          const semRespostaDoCliente = !(await hasInboundAfterTimestamp(company_id, conv.id, lastMsg.criado_em))
          if (semRespostaDoCliente) {
            const concluido = await concluirEncerramentoAusenciaInterrompido({
              company_id,
              conv,
              lastMsg,
              absence,
              io,
            })
            if (concluido) {
              processadas++
              continue
            }
          }
        }
        if (!dryRun) await clearWaitingForClient(company_id, conv.id)
        continue
      }

      // Se o atendente assumiu/reabriu depois da última msg, o prazo conta da assunção
      const aguardandoDesde = resolveAguardandoDesde(conv.atendente_atribuido_em, lastMsg.criado_em)
      const inboundRecente = await hasInboundAfterTimestamp(company_id, conv.id, aguardandoDesde)
      if (inboundRecente) {
        if (!dryRun) await clearWaitingForClient(company_id, conv.id)
        continue
      }

      if (!dryRun) {
        const jaAguardandoCol = !!conv.aguardando_cliente_desde
        await markWaitingForClient(company_id, conv.id, aguardandoDesde)
        if (!jaAguardandoCol) {
          await supabase.from('historico_atendimentos').insert({
            conversa_id: conv.id,
            usuario_id: null,
            acao: 'aguardando_cliente',
            observacao: 'Conversa marcada como aguardando cliente após última mensagem do atendente (job)',
          })
        }
      }

      if (new Date(aguardandoDesde).getTime() > cutoffMs) continue

      const lastBeforeLock = dryRun ? lastMsg : await getLastMessage(conv.id, company_id)
      if (!lastBeforeLock || lastBeforeLock.direcao !== 'out') {
        if (!dryRun) await clearWaitingForClient(company_id, conv.id)
        continue
      }
      if (!isHumanAttendantLastOutbound(lastBeforeLock, triageMerged, absence)) {
        if (!dryRun) await clearWaitingForClient(company_id, conv.id)
        continue
      }
      const aguardandoParaLock = lastBeforeLock.criado_em
      if (new Date(aguardandoParaLock).getTime() > cutoffMs) continue
      if (!dryRun && (await hasInboundAfterTimestamp(company_id, conv.id, aguardandoParaLock))) {
        await clearWaitingForClient(company_id, conv.id)
        continue
      }

      const idleMs = msIdleFromLastOutbound(aguardandoParaLock)
      const clienteLabel = conv.cliente_id ? `cliente_id:${conv.cliente_id}` : telefone
      const ultimoAutor =
        lastBeforeLock.autor_usuario_id != null && Number(lastBeforeLock.autor_usuario_id) > 0
          ? `atendente_usuario:${lastBeforeLock.autor_usuario_id}`
          : 'atendente_sistema_ou_whatsapp'

      if (dryRun) {
        if (candidatos.length >= maxPerCycle) {
          return {
            ok: true,
            processadas: 0,
            analisadas,
            dryRun: true,
            candidatos,
            truncatedByMaxPerCycle: true,
            aviso: `Pré-visualização limitada a ${maxPerCycle} conversas por ciclo.`,
          }
        }
        candidatos.push({
          company_id,
          conversa_id: conv.id,
          cliente: clienteLabel,
          telefone,
          ultima_mensagem_texto: String(lastBeforeLock.texto || '').slice(0, 200),
          ultima_mensagem_direcao: lastBeforeLock.direcao,
          ultima_mensagem_quem: ultimoAutor,
          ultima_mensagem_criado_em: aguardandoParaLock,
          tempo_parado_ms: idleMs,
          tempo_parado_h: idleMs != null ? Number((idleMs / 3600000).toFixed(2)) : null,
          prazo_config_h: absence.prazo,
          unidade: absence.unidade,
          timezone_config: absence.timezone,
        })
        continue
      }

      const prevAtendenteId = conv.atendente_id != null ? Number(conv.atendente_id) : null
      const prevAtendenteAtribuidoEm = conv.atendente_atribuido_em || null
      const prevDepartamentoId = conv.departamento_id != null ? Number(conv.departamento_id) : null
      const snap = {
        atendente_id: prevAtendenteId,
        departamento_id: Number.isFinite(prevDepartamentoId) && prevDepartamentoId > 0 ? prevDepartamentoId : null,
      }

      const nowIso = new Date().toISOString()
      const { data: locked } = await supabase
        .from('conversas')
        .update({
          status_atendimento: 'fechada',
          finalizacao_motivo: 'ausencia_cliente',
          finalizada_automaticamente: true,
          finalizada_automaticamente_em: nowIso,
          ausencia_mensagem_enviada_em: null,
          atendente_id: null,
          atendente_atribuido_em: null,
          // Remove o setor ao finalizar (visível a todos sem setor). `snap` preserva o
          // departamento_id para a reabertura automática e para o revert abaixo.
          departamento_id: null,
        })
        .eq('company_id', company_id)
        .eq('id', conv.id)
        .eq('status_atendimento', 'em_atendimento')
        .is('finalizada_automaticamente_em', null)
        .select()
        .maybeSingle()

      if (!locked?.id) continue

      let sendOk = false
      let skippedDuplicate = false
      let skippedNoMessage = false
      let falhaTransitoriaEnvio = false
      let mensagemEncerramentoRow = null
      try {
        const sendRes = await sendAbsenceClosingMessage({
          provider,
          company_id,
          conversa_id: conv.id,
          telefone,
          mensagem: absence.mensagem,
        })
        sendOk = !!sendRes?.ok
        skippedDuplicate = !!sendRes?.skippedDuplicate
        skippedNoMessage = !!sendRes?.skippedNoMessage
        falhaTransitoriaEnvio = !!sendRes?.falhaTransitoria
        mensagemEncerramentoRow = sendRes?.mensagemRow || null
      } catch (e) {
        console.warn('[absenceFinalization] erro ao enviar mensagem de encerramento:', e?.message || e)
      }

      // Transitória: a mensagem PODE ter saído e a linha já está pending para a reconciliação.
      // Reverter aqui reabriria uma conversa que o cliente vê como encerrada — e, pior, a deixaria
      // presa em "em atendimento" sem nenhum ciclo futuro capaz de fechá-la.
      if (falhaTransitoriaEnvio) {
        await supabase.from('historico_atendimentos').insert({
          conversa_id: conv.id,
          usuario_id: null,
          acao: 'encerramento_ausencia_envio_pendente',
          observacao: 'Conversa encerrada; mensagem de encerramento ficou pendente de confirmação do provedor (falha transitória)',
        })
      }

      if (!sendOk && !skippedDuplicate && !falhaTransitoriaEnvio) {
        await supabase
          .from('conversas')
          .update({
            status_atendimento: 'em_atendimento',
            atendente_id: prevAtendenteId,
            atendente_atribuido_em: prevAtendenteId ? prevAtendenteAtribuidoEm : null,
            // Restaura o setor junto do restante do estado anterior (o fechamento o havia zerado).
            departamento_id: snap.departamento_id,
            finalizacao_motivo: null,
            finalizada_automaticamente: false,
            finalizada_automaticamente_em: null,
            ausencia_mensagem_enviada_em: null,
            aguardando_cliente_desde: aguardandoParaLock,
          })
          .eq('company_id', company_id)
          .eq('id', conv.id)
          .eq('finalizacao_motivo', 'ausencia_cliente')
        await supabase.from('historico_atendimentos').insert({
          conversa_id: conv.id,
          usuario_id: null,
          acao: 'encerramento_ausencia_falha_envio',
          observacao: 'Falha ao enviar mensagem de encerramento por ausência — conversa revertida para em atendimento',
        })
        await logBotAction(company_id, conv.id, 'encerramento_ausencia_falha_envio', { prazo: absence.prazo, unidade: absence.unidade })
        continue
      }

      if (!skippedNoMessage) {
        await supabase
          .from('conversas')
          .update({ ausencia_mensagem_enviada_em: nowIso })
          .eq('company_id', company_id)
          .eq('id', conv.id)
          .eq('finalizacao_motivo', 'ausencia_cliente')
      }

      const observacaoEncerramento = buildEncerramentoObservacao({
        prazo: absence.prazo,
        unidade: absence.unidade,
        snap,
      })
      await supabase.from('historico_atendimentos').insert({
        conversa_id: conv.id,
        usuario_id: null,
        acao: 'encerramento_automatico_ausencia',
        observacao: observacaoEncerramento,
      })
      await logBotAction(company_id, conv.id, 'encerramento_automatico_ausencia', {
        prazo: absence.prazo,
        unidade: absence.unidade,
        timezone: absence.timezone,
        snap,
        skippedDuplicate,
        skippedNoMessage,
      })
      emitirRealtimeEncerramentoAutomatico(
        io,
        company_id,
        { ...locked, ...(skippedNoMessage ? {} : { ausencia_mensagem_enviada_em: nowIso }) },
        mensagemEncerramentoRow
      )
      processadas++
    }
  }

  return { ok: true, processadas, analisadas, dryRun, candidatos, maxPerCycle }
}

/**
 * Finalização em lote (futuro / operação): só com confirmação explícita e limite de quantidade.
 * @param {object} p
 * @param {number} p.company_id
 * @param {number[]} p.conversa_ids
 * @param {boolean} p.dryRun
 * @param {boolean} p.execute
 * @param {string} p.confirm
 * @param {object} [p.io] — Socket.IO para realtime do encerramento (opcional)
 */
async function finalizeAbsenceForConversaIds(p) {
  const company_id = Number(p.company_id)
  const dryRun = !!p.dryRun
  const io = p.io || null
  if (isAbsenceFinalizationEmergencyDisabled()) {
    return {
      ok: false,
      emergencyDisabled: true,
      error: 'Finalização por ausência pausada por kill switch emergencial (ABSENCE_FINALIZATION_EMERGENCY_DISABLED).',
    }
  }

  if (p.execute === true && String(p.confirm || '').trim() !== CONFIRM_FINALIZE_ABSENCE_BATCH) {
    return { ok: false, error: `Para executar o lote, informe confirm: "${CONFIRM_FINALIZE_ABSENCE_BATCH}".` }
  }
  const execute = !!p.execute && !dryRun

  const ids = Array.isArray(p.conversa_ids) ? p.conversa_ids.map((x) => Number(x)).filter((n) => n > 0) : []
  if (!ids.length) return { ok: false, error: 'Informe conversa_ids (array de inteiros).' }
  const maxBatch = Number(process.env.ABSENCE_FINALIZATION_LOTE_MAX) || 50
  if (ids.length > maxBatch) {
    return { ok: false, error: `Máximo de ${maxBatch} conversas por lote. Reduza a lista ou ajuste ABSENCE_FINALIZATION_LOTE_MAX.` }
  }

  const { triageMerged, absence } = await loadChatbotTriageMergeAndAbsence(company_id)
  if (!absence.ativo) {
    return { ok: false, error: 'Política de ausência desativada para esta empresa.' }
  }

  const enviaMensagemEncerramento = !!String(absence.mensagem || '').trim()
  const provider = execute && enviaMensagemEncerramento ? getProvider() : null
  if (execute && enviaMensagemEncerramento && !provider?.sendText) {
    return { ok: false, error: 'Provider de envio não disponível' }
  }

  const cutoff = getCutoffDate(absence).toISOString()
  const cutoffMs = new Date(cutoff).getTime()
  const resultados = []

  for (const convId of ids) {
    const { data: conv } = await supabase
      .from('conversas')
      .select(
        'id, telefone, status_atendimento, atendente_id, atendente_atribuido_em, aguardando_cliente_desde, finalizacao_motivo, tipo, departamento_id, cliente_id'
      )
      .eq('company_id', company_id)
      .eq('id', convId)
      .maybeSingle()
    if (!conv || conv.status_atendimento !== 'em_atendimento' || conv.atendente_id == null) {
      resultados.push({ conversa_id: convId, ok: false, motivo: 'nao_elegivel_estado' })
      continue
    }
    if (String(conv.tipo || '').toLowerCase() === 'grupo') {
      resultados.push({ conversa_id: convId, ok: false, motivo: 'grupo' })
      continue
    }
    const telefone = String(conv.telefone || '')
    if (!telefone || telefone.includes('@g.us') || telefone.toLowerCase().startsWith('lid:')) {
      resultados.push({ conversa_id: convId, ok: false, motivo: 'telefone_invalido' })
      continue
    }

    const lastMsg = await getLastMessage(conv.id, company_id)
    if (!lastMsg || lastMsg.direcao !== 'out' || !isHumanAttendantLastOutbound(lastMsg, triageMerged, absence)) {
      resultados.push({ conversa_id: convId, ok: false, motivo: 'ultima_nao_e_atendente' })
      continue
    }
    // Se o atendente assumiu/reabriu depois da última msg, o prazo conta da assunção
    const aguardandoDesde = resolveAguardandoDesde(conv.atendente_atribuido_em, lastMsg.criado_em)
    if (await hasInboundAfterTimestamp(company_id, conv.id, aguardandoDesde)) {
      resultados.push({ conversa_id: convId, ok: false, motivo: 'cliente_respondeu_depois' })
      continue
    }
    if (new Date(aguardandoDesde).getTime() > cutoffMs) {
      resultados.push({ conversa_id: convId, ok: false, motivo: 'prazo_nao_cumprido' })
      continue
    }

    if (dryRun || !execute) {
      resultados.push({
        conversa_id: convId,
        ok: true,
        dryRun: true,
        preview: {
          ultima_mensagem_criado_em: lastMsg.criado_em,
          aguardando_desde: aguardandoDesde,
          tempo_parado_h: msIdleFromLastOutbound(aguardandoDesde) / 3600000,
        },
      })
      continue
    }

    const prevAtendenteId = conv.atendente_id != null ? Number(conv.atendente_id) : null
    const prevAtendenteAtribuidoEm = conv.atendente_atribuido_em || null
    const prevDepartamentoId = conv.departamento_id != null ? Number(conv.departamento_id) : null
    const snap = {
      atendente_id: prevAtendenteId,
      departamento_id: Number.isFinite(prevDepartamentoId) && prevDepartamentoId > 0 ? prevDepartamentoId : null,
    }
    const nowIso = new Date().toISOString()

    const { data: locked } = await supabase
      .from('conversas')
      .update({
        status_atendimento: 'fechada',
        finalizacao_motivo: 'ausencia_cliente',
        finalizada_automaticamente: true,
        finalizada_automaticamente_em: nowIso,
        ausencia_mensagem_enviada_em: null,
        atendente_id: null,
        atendente_atribuido_em: null,
        // Remove o setor ao finalizar (visível a todos sem setor). `snap` preserva o
        // departamento_id para a reabertura automática e para o revert abaixo.
        departamento_id: null,
      })
      .eq('company_id', company_id)
      .eq('id', conv.id)
      .eq('status_atendimento', 'em_atendimento')
      .is('finalizada_automaticamente_em', null)
      .select()
      .maybeSingle()

    if (!locked?.id) {
      resultados.push({ conversa_id: convId, ok: false, motivo: 'lock_ou_ja_processada' })
      continue
    }

    let sendOk = false
    let skippedDuplicate = false
    let skippedNoMessage = false
    let falhaTransitoriaEnvio = false
    let mensagemEncerramentoRow = null
    try {
      const sendRes = await sendAbsenceClosingMessage({
        provider,
        company_id,
        conversa_id: conv.id,
        telefone,
        mensagem: absence.mensagem,
      })
      sendOk = !!sendRes?.ok
      skippedDuplicate = !!sendRes?.skippedDuplicate
      skippedNoMessage = !!sendRes?.skippedNoMessage
      falhaTransitoriaEnvio = !!sendRes?.falhaTransitoria
      mensagemEncerramentoRow = sendRes?.mensagemRow || null
    } catch (e) {
      console.warn('[absenceFinalization][lote] envio:', e?.message || e)
    }

    // Mesma regra do ciclo automático: falha transitória mantém a conversa ENCERRADA
    // (mensagem pending + reconciliação), só recusa definitiva reverte.
    if (falhaTransitoriaEnvio) {
      await supabase.from('historico_atendimentos').insert({
        conversa_id: conv.id,
        usuario_id: null,
        acao: 'encerramento_ausencia_envio_pendente',
        observacao: 'Conversa encerrada; mensagem de encerramento ficou pendente de confirmação do provedor (falha transitória)',
      })
    }

    if (!sendOk && !skippedDuplicate && !falhaTransitoriaEnvio) {
      await supabase
        .from('conversas')
        .update({
          status_atendimento: 'em_atendimento',
          atendente_id: prevAtendenteId,
          atendente_atribuido_em: prevAtendenteId ? prevAtendenteAtribuidoEm : null,
          // Restaura o setor junto do restante do estado anterior (o fechamento o havia zerado).
          departamento_id: snap.departamento_id,
          finalizacao_motivo: null,
          finalizada_automaticamente: false,
          finalizada_automaticamente_em: null,
          ausencia_mensagem_enviada_em: null,
          aguardando_cliente_desde: lastMsg.criado_em,
        })
        .eq('company_id', company_id)
        .eq('id', conv.id)
        .eq('finalizacao_motivo', 'ausencia_cliente')
      resultados.push({ conversa_id: convId, ok: false, motivo: 'falha_envio' })
      continue
    }

    if (!skippedNoMessage) {
      await supabase
        .from('conversas')
        .update({ ausencia_mensagem_enviada_em: nowIso })
        .eq('company_id', company_id)
        .eq('id', conv.id)
        .eq('finalizacao_motivo', 'ausencia_cliente')
    }

    await supabase.from('historico_atendimentos').insert({
      conversa_id: conv.id,
      usuario_id: null,
      acao: 'encerramento_automatico_ausencia',
      observacao: buildEncerramentoObservacao({
        prazo: absence.prazo,
        unidade: absence.unidade,
        snap,
      }),
    })
    await logBotAction(company_id, conv.id, 'encerramento_automatico_ausencia_lote', {
      prazo: absence.prazo,
      unidade: absence.unidade,
      snap,
      skippedDuplicate,
      skippedNoMessage,
    })
    emitirRealtimeEncerramentoAutomatico(
      io,
      company_id,
      { ...locked, ...(skippedNoMessage ? {} : { ausencia_mensagem_enviada_em: nowIso }) },
      mensagemEncerramentoRow
    )
    resultados.push({ conversa_id: convId, ok: true })
  }

  return { ok: true, dryRun: !execute, resultados }
}

module.exports = {
  ABSENCE_FALLBACK_MESSAGE,
  CONFIRM_FINALIZE_ABSENCE,
  CONFIRM_FINALIZE_ABSENCE_BATCH,
  isAbsenceFinalizationEmergencyDisabled,
  getAbsenceConfig,
  getAbsencePolicyForCompany,
  loadChatbotTriageMergeAndAbsence,
  isHumanAttendantOutboundContent,
  outboundQualificaParaAguardandoCliente,
  isHumanAttendantLastOutbound,
  ehEncerramentoAusenciaInterrompido,
  buildWaitingForClientAfterOutboundPatch,
  markWaitingForClient,
  clearWaitingForClient,
  tryMarkWaitingAfterHumanOutbound,
  finalizeConversationsByAbsence,
  finalizeAbsenceForConversaIds,
  fetchLastAbsenceEncerramentoSnap,
  parseAbsenceSnapFromObservacao,
  resolveReopenAssignmentAfterAbsence,
  emitirRealtimeEncerramentoAutomatico,
}
