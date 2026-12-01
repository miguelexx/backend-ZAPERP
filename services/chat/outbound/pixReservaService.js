/**
 * Reserva em TEXTO do cartão Pix.
 *
 * Por que existe (medido em produção, 01/12/2026): de 98 cartões Pix enviados pela Whapi, 20
 * ficaram para sempre em `sent` (um tique) enquanto os textos de antes e de depois, na MESMA
 * conversa, foram lidos. A própria Whapi responde `status: sent` para eles. Todas as falhas são
 * em Android; no iPhone, nenhuma. O WhatsApp descarta o cartão de botão nesses aparelhos sem
 * devolver erro — logo, o aceite do provedor não prova que o cliente viu a chave.
 *
 * O que faz:
 *  1. Depois de enviar o cartão, confere a entrega. Sem entrega, manda a chave em texto (uma vez).
 *  2. Lembra: se o último cartão da conversa não chegou, o próximo Pix já sai em texto.
 *
 * Na dúvida, envia: no pior caso (celular do cliente desligado) ele vê o cartão e o texto. O
 * contrário — não receber a chave — perde o pagamento.
 */

const supabase = require('../../../config/supabase')
const { getProvider } = require('../../providers')
const { gravarResultadoDoEnvio } = require('./outboundResultPersistence')
const { mapProviderSendResultComTransitoria, enviarSemEstourar } = require('./providerResultMapper')
const { buildPixTextoReserva, canonizarChavePix } = require('./pixConfig')
const { resolveConversationProvider, resolverTelefoneEnvioDaConversa } = require('../identity/conversationAddressService')
const { emitirConversaAtualizada, emitirEventoEmpresaConversa } = require('../realtime/chatRealtimeGateway')
const { enrichMensagemComAutorUsuario, getUsuarioParaEnvioCliente, textoParaEnvioWhatsapp } = require('../presentation/messageAuthorEnrichment')
const { schedulePendingOutboundReconciliation } = require('../../pendingOutboundReconciliationService')
const { normalizeRawAckStatus } = require('../../../helpers/messageStatusHelper')
const { parseTimestampSemFusoComoUtc } = require('../../../helpers/timestampApiCompat')

const ENTREGUE = ['delivered', 'read', 'played']
/** Conferências após o envio: a 1.ª pega o caso comum; a 2.ª, o cartão ainda no relógio. */
const ESPERAS_MS = [20_000, 45_000]
/** Cartão sem entrega só conta como "não chega neste contato" depois disto. */
const IDADE_MINIMA_VEREDITO_MS = 60_000
/** Após um restart, só vale retomar o que ainda faz sentido para quem está esperando a chave. */
const JANELA_RETOMADA_MS = 15 * 60_000

const _timers = new Map()

function reservaAtiva() {
  const raw = String(process.env.PIX_RESERVA_TEXTO_ENABLED ?? 'true').trim().toLowerCase()
  return !['0', 'false', 'no', 'off'].includes(raw)
}

function statusDe(row) {
  return String(row?.status_mensagem || row?.status || '').trim().toLowerCase()
}

function entregue(row) {
  return ENTREGUE.includes(String(row?.status || '').toLowerCase()) || ENTREGUE.includes(statusDe(row))
}

function idadeMs(row) {
  const t = parseTimestampSemFusoComoUtc(row?.criado_em)
  return Number.isFinite(t) ? Date.now() - t : 0
}

/** Último Pix da conversa dentro da janela (toque duplo / retry de rede), ou null. */
async function buscarPixRecente({ company_id, conversa_id, janelaMs }) {
  try {
    const { data } = await supabase
      .from('mensagens')
      .select('id, status, status_mensagem, criado_em')
      .eq('company_id', company_id)
      .eq('conversa_id', Number(conversa_id))
      .eq('direcao', 'out')
      .gte('criado_em', new Date(Date.now() - janelaMs).toISOString())
      .not('reply_meta->pix', 'is', null)
      .order('id', { ascending: false })
      .limit(1)
    const row = Array.isArray(data) ? data[0] : null
    if (!row || ['erro', 'failed'].includes(statusDe(row))) return null
    return row
  } catch (_) {
    return null
  }
}

/** true quando o último CARTÃO desta conversa não chegou ao aparelho. Na dúvida, false. */
async function contatoNaoRecebeCartaoPix({ company_id, conversa_id }) {
  if (!reservaAtiva()) return false
  try {
    const { data } = await supabase
      .from('mensagens')
      .select('id, status, status_mensagem, criado_em')
      .eq('company_id', company_id)
      .eq('conversa_id', Number(conversa_id))
      .eq('direcao', 'out')
      .eq('tipo', 'interactive')
      .not('reply_meta->pix', 'is', null)
      .order('id', { ascending: false })
      .limit(1)
    const row = Array.isArray(data) ? data[0] : null
    if (!row || entregue(row)) return false
    return idadeMs(row) >= IDADE_MINIMA_VEREDITO_MS
  } catch (_) {
    return false
  }
}

/** O webhook de status pode ter se perdido: pergunta ao provedor antes de mandar a reserva. */
async function provedorConfirmaEntrega(provider, row) {
  if (!row.whatsapp_id || typeof provider?.getMessages !== 'function') return false
  try {
    const r = await provider.getMessages({
      companyId: row.company_id,
      whatsappInstanceId: row.whatsapp_instance_id || undefined,
      id: row.whatsapp_id,
    })
    const item = r?.ok === true && Array.isArray(r.data) ? r.data[0] : null
    return ENTREGUE.includes(normalizeRawAckStatus(item?.status))
  } catch (_) {
    return false
  }
}

/** Só letras/números (e @): compara a chave sem depender de pontuação. */
function soChave(v) {
  return String(v || '').replace(/[^0-9a-z@]/gi, '').toLowerCase()
}

/** O atendente já mandou a chave depois do cartão? Então a reserva só repetiria. */
async function atendenteJaMandouChave(row, pix) {
  const alvo = soChave(pix.chave_pix)
  if (alvo.length < 6) return false
  // Telefone: quem digita raramente põe o +55.
  const alvos = [alvo]
  if (pix.tipo_chave === 'telefone' && alvo.startsWith('55')) alvos.push(alvo.slice(2))
  try {
    const { data } = await supabase
      .from('mensagens')
      .select('texto')
      .eq('company_id', row.company_id)
      .eq('conversa_id', row.conversa_id)
      .eq('direcao', 'out')
      .gt('id', row.id)
      .order('id', { ascending: true })
      .limit(20)
    return (data || []).some((m) => {
      const t = soChave(m.texto)
      return alvos.some((a) => t.includes(a))
    })
  } catch (_) {
    return false
  }
}

/**
 * Reivindica a reserva de forma ATÔMICA: o UPDATE só casa se ninguém reivindicou e se o cartão
 * continua sem entrega. Timer e retomada pós-restart nunca enviam os dois.
 */
async function reivindicarReserva(row) {
  const meta = row.reply_meta
  const { data, error } = await supabase
    .from('mensagens')
    .update({ reply_meta: { ...meta, pix: { ...meta.pix, reserva_em: new Date().toISOString() } } })
    .eq('company_id', row.company_id)
    .eq('id', row.id)
    .is('reply_meta->pix->>reserva_em', null)
    .in('status', ['pending', 'sending', 'sent', 'erro', 'failed'])
    .select('id')
  return !error && Array.isArray(data) && data.length > 0
}

async function enviarReserva({ row, pix, provider, telefone, io }) {
  const { company_id, conversa_id, autor_usuario_id } = row
  const texto = buildPixTextoReserva(pix)
  const criadoEm = new Date().toISOString()
  const { data: msg, error } = await supabase
    .from('mensagens')
    .insert({
      company_id,
      conversa_id,
      texto,
      direcao: 'out',
      tipo: 'texto',
      status: 'pending',
      autor_usuario_id,
      criado_em: criadoEm,
      reply_meta: {
        pix: {
          ...pix,
          chave_copia: pix.chave_copia || canonizarChavePix(pix.tipo_chave, pix.chave_pix),
          enviado_como: 'texto',
          reserva_de: row.id,
        },
      },
      ...(row.whatsapp_instance_id ? { whatsapp_instance_id: row.whatsapp_instance_id } : {}),
    })
    .select()
    .single()
  if (error || !msg) {
    console.warn('[PIX_RESERVA] não gravou a mensagem de reserva:', error?.message || 'sem linha')
    return { enviado: false, motivo: 'insert' }
  }

  await supabase
    .from('conversas')
    .update({ ultima_atividade: criadoEm })
    .eq('company_id', company_id)
    .eq('id', conversa_id)

  if (io) {
    const payload = await enrichMensagemComAutorUsuario(supabase, company_id, { ...msg, status: 'sending', status_mensagem: 'sending' })
    emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.NOVA_MENSAGEM || 'nova_mensagem', payload)
    emitirConversaAtualizada(io, company_id, conversa_id, {
      id: conversa_id,
      ultima_atividade: payload.criado_em || criadoEm,
      ultima_mensagem_preview: { texto: '🔑 Chave Pix', criado_em: payload.criado_em || criadoEm, direcao: 'out', fromMe: true },
      reordenar_suave: true,
    }, { skipAtualizarConversa: true })
  }

  const { nome } = await getUsuarioParaEnvioCliente(supabase, company_id, autor_usuario_id)
  const result = await enviarSemEstourar(
    () => provider.sendText(telefone, textoParaEnvioWhatsapp(texto, nome), {
      companyId: company_id,
      conversaId: conversa_id,
      whatsappInstanceId: row.whatsapp_instance_id || undefined,
      sendOrigin: 'atendimento_humano_pix_reserva',
      referenceId: `crm-${msg.id}`,
    }),
    'enviar a chave Pix em texto'
  )
  const m = mapProviderSendResultComTransitoria(result)
  const gravacao = await gravarResultadoDoEnvio({
    company_id,
    mensagem_id: msg.id,
    status: m.nextStatus,
    status_mensagem: m.nextStatusMensagem,
    whatsapp_id: m.hasValidId ? m.waMessageId : null,
    provider_queue_id: m.hasQueueId ? m.waMessageId : null,
  })
  if (io && !gravacao?.jaAvancada) {
    io.to(`empresa_${company_id}`).to(`conversa_${conversa_id}`)
      .emit(io.EVENTS?.STATUS_MENSAGEM || 'status_mensagem', {
        mensagem_id: msg.id,
        conversa_id,
        status: m.nextStatus,
        status_mensagem: m.nextStatusMensagem,
        ...(m.hasValidId ? { whatsapp_id: m.waMessageId } : {}),
      })
  }
  if (m.needsReconciliation) schedulePendingOutboundReconciliation({ companyId: company_id, mensagemId: msg.id, io })
  console.log('[PIX_RESERVA] chave enviada em texto (cartão sem entrega)', {
    company_id, conversa_id, cartao_id: row.id, reserva_id: msg.id, ok: m.ok,
  })
  return { enviado: true, mensagem_id: msg.id, ok: m.ok }
}

/**
 * Confere UM cartão. `ultima` = não há nova conferência depois desta.
 * @returns {Promise<{ enviado?: boolean, reconferir?: boolean, motivo?: string }>}
 */
async function conferirCartaoPix({ company_id, mensagem_id, io = null, ultima = false }) {
  if (!reservaAtiva()) return { motivo: 'desligada' }
  const { data: row, error } = await supabase
    .from('mensagens')
    .select('*')
    .eq('company_id', company_id)
    .eq('id', mensagem_id)
    .maybeSingle()
  if (error) return { reconferir: !ultima, motivo: 'leitura' }
  const pix = row?.reply_meta?.pix
  if (!row || row.tipo !== 'interactive' || !pix?.chave_pix) return { motivo: 'nao_e_cartao' }
  if (row.apagada_para_todos === true) return { motivo: 'apagada' }
  if (pix.reserva_em) return { motivo: 'ja_enviada' }
  if (entregue(row)) return { motivo: 'entregue' }

  if (['pending', 'sending'].includes(statusDe(row))) {
    // Ainda no relógio: dá mais tempo. No fim, COM id o provedor tem o cartão na fila (canal
    // desconectado: o texto ficaria na mesma fila); SEM id nem eco, o cartão não saiu.
    if (!ultima) return { reconferir: true, motivo: 'pendente' }
    if (row.whatsapp_id) return { motivo: 'na_fila' }
  }

  const providerNome = await resolveConversationProvider(company_id, row.whatsapp_instance_id)
  const provider = getProvider({ provider: providerNome })
  if (typeof provider?.sendText !== 'function') return { motivo: 'provider' }
  if (await provedorConfirmaEntrega(provider, row)) return { motivo: 'entregue_no_provedor' }
  if (await atendenteJaMandouChave(row, pix)) return { motivo: 'atendente_ja_mandou' }

  const { data: conversa } = await supabase
    .from('conversas')
    .select('id, telefone, cliente_id, chat_lid, whatsapp_instance_id')
    .eq('company_id', company_id)
    .eq('id', row.conversa_id)
    .maybeSingle()
  if (!conversa) return { motivo: 'sem_conversa' }
  const { telefone } = await resolverTelefoneEnvioDaConversa(company_id, conversa, row.whatsapp_instance_id)
  if (!telefone) return { motivo: 'sem_telefone' }

  if (!(await reivindicarReserva(row))) return { motivo: 'reivindicada_ou_entregue' }
  return enviarReserva({ row, pix, provider, telefone, io })
}

/** Agenda as conferências de um cartão recém-enviado. Nunca lança nem segura o processo. */
function agendarConferenciaCartaoPix({ company_id, mensagem_id, io = null, tentativa = 0, esperaMs = null }) {
  if (!reservaAtiva() || !mensagem_id || _timers.has(mensagem_id)) return
  const timer = setTimeout(async () => {
    _timers.delete(mensagem_id)
    try {
      const ultima = tentativa >= ESPERAS_MS.length - 1
      const r = await conferirCartaoPix({ company_id, mensagem_id, io, ultima })
      if (r?.reconferir && !ultima) {
        agendarConferenciaCartaoPix({ company_id, mensagem_id, io, tentativa: tentativa + 1 })
      }
    } catch (e) {
      console.warn('[PIX_RESERVA] conferência falhou:', e?.message || e)
    }
  }, esperaMs ?? ESPERAS_MS[tentativa] ?? ESPERAS_MS[0])
  if (typeof timer.unref === 'function') timer.unref()
  _timers.set(mensagem_id, timer)
}

/** Na subida do processo: retoma os cartões recentes cuja conferência morreu com o restart. */
function retomarConferenciasPix(io = null) {
  if (!reservaAtiva()) return
  const timer = setTimeout(async () => {
    try {
      const { data } = await supabase
        .from('mensagens')
        .select('id, company_id, reply_meta')
        .eq('direcao', 'out')
        .eq('tipo', 'interactive')
        .in('status', ['pending', 'sending', 'sent', 'erro', 'failed'])
        .gte('criado_em', new Date(Date.now() - JANELA_RETOMADA_MS).toISOString())
        .not('reply_meta->pix', 'is', null)
        .order('id', { ascending: true })
        .limit(50)
      ;(data || []).forEach((m, i) => {
        if (m.reply_meta?.pix?.reserva_em) return
        agendarConferenciaCartaoPix({ company_id: m.company_id, mensagem_id: m.id, io, esperaMs: 1000 + i * 500 })
      })
    } catch (e) {
      console.warn('[PIX_RESERVA] retomada falhou:', e?.message || e)
    }
  }, 30_000)
  if (typeof timer.unref === 'function') timer.unref()
}

module.exports = {
  agendarConferenciaCartaoPix,
  conferirCartaoPix,
  contatoNaoRecebeCartaoPix,
  buscarPixRecente,
  retomarConferenciasPix,
}
