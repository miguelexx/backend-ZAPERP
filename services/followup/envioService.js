'use strict'

/**
 * Follow-up Inteligente — o disparo. UM por acompanhamento, no máximo uma vez.
 *
 * Princípio: na dúvida, NÃO envia. Sequência (cada passo pode barrar; nenhum pode duplicar):
 *   1. fatos relidos do banco (resposta, retomada, orçamento apagado, vendedor, descadastro);
 *   2. horário comercial e entrega do orçamento confirmada;
 *   3. conferência no PRÓPRIO WhatsApp: pega resposta que o webhook não entregou;
 *   4. modo observação → registra "enviaria" e para aqui;
 *   5. reserva atômica no banco (limite diário, espaçamento, um só processo);
 *   6. última barreira colada ao HTTP (`followup_autorizar_requisicao`), que marca `requisicao_em`.
 * Queda antes de (6) = nada saiu, volta à fila. Depois = INCERTO, nunca reenviado.
 */

const crypto = require('crypto')
const supabase = require('../../config/supabase')
const { assinarFollowup, ehMensagemFollowup, lembrarFollowup } = require('../../helpers/followupMarcador')
const { primeiroNomeUtilizavel } = require('../../helpers/contactEnrichment')
const { areEquivalentWhatsAppIds } = require('../../helpers/whatsappMessageIdHelper')
const regras = require('./regras')
const fatos = require('./fatos')
const gate = require('./gate')
const { transicionar, registrarEvento } = require('./suporte')
const { reunirFatos, motivoDeCancelamento, cancelar, cancelarPorResposta } = require('./avaliacaoService')
const { LEASE_SEG, STATUS_ENTREGUE, TOLERANCIA_RELOGIO_MS } = require('./constantes')

const { toMs } = regras
/** Eventos do WhatsApp que não são mensagem do cliente. */
// `action` (reação, edição, apagar, voto) não vem detalhado nesta consulta: reação e voto reais já
// chegam ao banco pelo webhook, e são conferidos lá.
const TIPOS_DE_SISTEMA = new Set(['action', 'system', 'e2e_notification', 'notification', 'notification_template', 'gp2', 'ciphertext', 'protocol', 'revoked', 'call', 'call_log', 'missed_call'])

/** Minutos até tentar de novo, por motivo. */
const RECUO_MIN = { limite_diario: 30, whatsapp_nao_confirmou: 5, aguardando_entrega: 5, telefone_indisponivel: 5, erro_interno: 5, envio_nao_iniciado: 5 }

/** Programado que não pode sair AGORA: fica na fila com o motivo visível no painel. */
async function segurar(a, motivo, patch = {}) {
  const recuo = RECUO_MIN[motivo]
  await transicionar(a, 'programado', {
    espera_motivo: motivo,
    tentar_apos: recuo ? new Date(Date.now() + recuo * 60_000).toISOString() : null,
    ...patch,
  }, { mesmoPrazo: true })
  return { resultado: 'segurado', motivo }
}

async function montarTexto(a, conv, config) {
  const cli = await fatos.nomesDoContato(a.company_id, conv)
  const texto = regras.renderizarMensagem(config.mensagem, {
    nome_cliente: regras.escolherNomeCliente(primeiroNomeUtilizavel(cli?.nome, conv.nome_contato_cache, cli?.pushname), a.cliente_nome),
    vendedor: a.usuario_nome || a.vendedor_nome,
    numero_orcamento: a.numero_orcamento,
    valor_orcamento: regras.formatarValor(a.valor),
  })
  return texto.slice(0, 3500)
}

function epochMs(m) {
  const n = Number(m?.timestamp ?? m?.momment ?? m?.time)
  if (!Number.isFinite(n) || n <= 0) return NaN
  return n > 1e12 ? n : n * 1000
}

/**
 * Pergunta ao WhatsApp o que há na conversa desde o orçamento.
 * @returns {Promise<{ok: boolean, resposta?: boolean, entregue?: boolean}>} ok=false = não deu para
 *   confirmar (provedor fora, conversa não localizada) → não envia.
 */
async function conferirNoWhatsapp(a, { provider, telefone, whatsappInstanceId, conv, orcamento }) {
  if (typeof provider?.getChatMessages !== 'function') return { ok: false }
  const base = toMs(a.enviado_em)
  const buscar = async (chat) => {
    try {
      return await provider.getChatMessages(chat, 100, null, {
        companyId: Number(a.company_id),
        conversaId: Number(conv.id),
        whatsappInstanceId: whatsappInstanceId || undefined,
        returnDetails: true,
        timeFrom: Math.floor((base - 60_000) / 1000),
      })
    } catch (e) {
      return { ok: false, erro: e?.message || String(e) }
    }
  }
  const r = await buscar(telefone)
  const lista = Array.isArray(r?.data) ? [...r.data] : []
  // Lista vazia, ou cortada por erro numa página, não prova silêncio.
  const parcial = Array.isArray(r?.attempts) && r.attempts.length > 0 && r.attempts[r.attempts.length - 1].ok === false
  if (r?.ok !== true || lista.length === 0 || parcial) return { ok: false, erro: r?.error || 'conversa_nao_localizada' }
  // O WhatsApp às vezes guarda as respostas sob o id interno (LID) do contato. Falha aqui é neutra:
  // a conversa principal já foi confirmada acima.
  if (conv.chat_lid) {
    const porLid = await buscar(String(conv.chat_lid).includes('@') || String(conv.chat_lid).startsWith('lid:') ? String(conv.chat_lid) : `${conv.chat_lid}@lid`)
    if (porLid?.ok === true && Array.isArray(porLid.data)) lista.push(...porLid.data)
  }
  const doCliente = lista.filter((m) => m && m.fromMe !== true && m.from_me !== true && !TIPOS_DE_SISTEMA.has(String(m.type || '').toLowerCase()))
  const resposta = doCliente.find((m) => epochMs(m) > base - TOLERANCIA_RELOGIO_MS && epochMs(m) >= Math.floor(base / 1000) * 1000)
  const nossa = orcamento?.whatsapp_id ? lista.find((m) => areEquivalentWhatsAppIds(m?.id || m?.messageId, orcamento.whatsapp_id)) : null
  // O próprio orçamento TEM de estar na lista: é a prova de que olhamos a conversa certa, inteira.
  if (!resposta && orcamento?.whatsapp_id && !nossa) return { ok: false, erro: 'orcamento_fora_da_lista' }
  return {
    ok: true,
    resposta: !!resposta,
    respostaEm: resposta ? new Date(epochMs(resposta)).toISOString() : null,
    respostaTexto: resposta ? String(resposta.body || '').slice(0, 200) : null,
    entregue: STATUS_ENTREGUE.has(String(nossa?.whapi_status_raw || '').toLowerCase()),
  }
}

/** Grava a bolha. Eco do provedor pode ter chegado antes (23505): reaproveita a linha dele. */
async function gravarMensagem({ company_id, conv, texto, mapped, whatsappInstanceId, desdeMs }) {
  // Sem id do WhatsApp (timeout, id de fila), o eco do webhook pode JÁ ter gravado esta mensagem:
  // adota a linha dele em vez de criar uma segunda bolha que ninguém confirmaria.
  if (!mapped.hasValidId) {
    const eco = (await fatos.mensagensDesde(company_id, [conv.id], desdeMs, { direcoes: ['out'] })).find(ehMensagemFollowup)
    if (eco) return { row: eco, emitir: false }
  }
  const { data, error } = await supabase
    .from('mensagens')
    .insert({
      conversa_id: Number(conv.id),
      company_id: Number(company_id),
      texto,
      direcao: 'out',
      status: mapped.nextStatus,
      status_mensagem: mapped.nextStatusMensagem,
      ...(mapped.hasValidId ? { whatsapp_id: mapped.waMessageId } : {}),
      ...(mapped.hasQueueId ? { provider_queue_id: mapped.waMessageId } : {}),
      ...(whatsappInstanceId ? { whatsapp_instance_id: whatsappInstanceId } : {}),
    })
    .select('*')
    .single()
  if (!error) return { row: data, emitir: true }
  if (String(error.code) === '23505' && mapped.hasValidId) {
    const { data: eco } = await supabase
      .from('mensagens').update({ texto })
      .eq('company_id', Number(company_id)).eq('conversa_id', Number(conv.id)).eq('whatsapp_id', mapped.waMessageId)
      .select('*').maybeSingle()
    return { row: eco || null, emitir: false }
  }
  console.error('[followup] enviado mas não gravado:', { company_id, conversa_id: conv.id, erro: error.message })
  return { row: null, emitir: false }
}

/**
 * Só `nova_mensagem`: a bolha aparece para quem pode ver. NÃO emite mudança de conversa — o
 * follow-up não reabre e não troca status, atendente nem setor. (O card pode subir na lista, como
 * em qualquer mensagem enviada.)
 */
async function anunciar(io, a, row) {
  if (!io || !row) return
  try {
    const { emitirParaUsuariosQuePodemVerConversa } = require('../chat/realtime/chatRealtimeGateway')
    const { normalizarTimestampSemFusoAmbiguoParaApi } = require('../../helpers/timestampApiCompat')
    await emitirParaUsuariosQuePodemVerConversa(io, Number(a.company_id), Number(row.conversa_id), 'nova_mensagem', {
      ...row,
      criado_em: normalizarTimestampSemFusoAmbiguoParaApi(row.criado_em),
      fromMe: true,
      direcao: 'out',
    })
  } catch (e) {
    console.warn('[followup] realtime:', e?.message || e)
  }
}

/** Reserva desfeita ANTES de qualquer requisição: nada saiu, volta à fila. */
async function devolver(a, motivo) {
  const recuo = RECUO_MIN[motivo]
  const feito = await transicionar(a, 'enviando', {
    estado: 'programado', espera_motivo: motivo, lease_token: null, lease_ate: null, reservado_em: null, requisicao_em: null,
    tentar_apos: recuo ? new Date(Date.now() + recuo * 60_000).toISOString() : null,
  })
  // Desligaram no meio do envio: "programado" ficaria órfão (a varredura de empresa desligada não o vê).
  const config = feito ? await gate.lerConfig(a.company_id) : null
  if (config && (!config.ativo || toMs(a.enviado_em) < toMs(config.ativado_em))) await cancelar(feito, 'cancelado_sistema', 'desativado')
  return { resultado: 'segurado', motivo }
}

/**
 * Processa UM acompanhamento vencido. Nunca lança.
 * @returns {Promise<{resultado: 'enviado'|'incerto'|'falhou'|'simulado'|'segurado'|'cancelado'|'perdido'|'erro', motivo?: string}>}
 */
async function processarVencido(a, { horario, participantes, io = null, agora = () => new Date() }) {
  let reserva = null
  let requisicoes = 0
  try {
    const company_id = Number(a.company_id)
    const config = await gate.lerConfig(company_id)
    if (!gate.moduloLigado() || !config.ativo) return { resultado: 'cancelado', motivo: 'desligado' }

    // 1) fatos
    const f = await reunirFatos(company_id, [a])
    const fato = f.avaliar(a)
    if (fato?.tipo === 'resposta') { await cancelarPorResposta(a, fato.mensagem, io); return { resultado: 'cancelado', motivo: 'respondido' } }
    if (fato?.tipo === 'retomada') { await cancelar(a, 'cancelado_retomada', 'vendedor_retomou'); return { resultado: 'cancelado', motivo: 'retomada' } }
    const orcamento = f.orcamento(a)
    const nomes = await fatos.usuariosAtivos(company_id, [a.usuario_id])
    const motivo = motivoDeCancelamento(a, { participantes, nomes, orcamento, config })
    if (motivo) { await cancelar(a, motivo[0], motivo[1]); return { resultado: 'cancelado', motivo: motivo[1] } }

    const conv = await fatos.carregarConversa(company_id, a.conversa_id)
    if (!conv || fatos.ehGrupo(conv)) { await cancelar(a, 'cancelado_sistema', 'conversa_removida'); return { resultado: 'cancelado', motivo: 'conversa_removida' } }

    // 2) horário e entrega
    if (config.somente_horario_comercial && !regras.dentroDoExpediente(agora(), horario.expediente)) {
      const proximo = regras.proximoHorarioComercial(agora(), horario.expediente)
      if (!proximo) { await cancelar(a, 'cancelado_sistema', 'sem_expediente'); return { resultado: 'cancelado', motivo: 'sem_expediente' } }
      if (proximo.getTime() > toMs(a.expira_em)) { await cancelar(a, 'expirado', a.espera_motivo || 'prazo_vencido', { mesmoPrazo: true }); return { resultado: 'cancelado', motivo: 'expirado' } }
      return segurar(a, 'fora_do_horario', { programado_para: proximo.toISOString() })
    }

    const { resolveConversationWhatsappInstance, resolveConversationProvider, resolverTelefoneEnvioDaConversa } =
      require('../chat/identity/conversationAddressService')
    const whatsappInstanceId = conv.whatsapp_instance_id ?? (await resolveConversationWhatsappInstance(company_id, conv))
    // A conversa mudou de número: sair por outro canal seria abordagem inesperada.
    if (Number(whatsappInstanceId || 0) !== Number(a.canal_chave || 0)) { await cancelar(a, 'cancelado_sistema', 'canal_mudou'); return { resultado: 'cancelado', motivo: 'canal_mudou' } }
    const { telefone } = await resolverTelefoneEnvioDaConversa(company_id, conv, whatsappInstanceId)
    if (!telefone) return segurar(a, 'telefone_indisponivel') // leitura que falhou não é "mudou"
    if (fatos.chaveDoContato(telefone) !== a.contato_chave) { await cancelar(a, 'cancelado_sistema', 'telefone_mudou'); return { resultado: 'cancelado', motivo: 'telefone_mudou' } }
    if (await fatos.estaDescadastrado(company_id, { telefone, cliente_id: conv.cliente_id })) {
      await cancelar(a, 'cancelado_sistema', 'descadastrado')
      return { resultado: 'cancelado', motivo: 'descadastrado' }
    }

    // 3) o próprio WhatsApp
    const providerNome = await resolveConversationProvider(company_id, whatsappInstanceId)
    const { getProvider } = require('../providers')
    const provider = getProvider({ provider: providerNome })
    const zap = await conferirNoWhatsapp(a, { provider, telefone, whatsappInstanceId, conv, orcamento })
    if (!zap.ok) return segurar(a, 'whatsapp_nao_confirmou')
    if (zap.resposta) {
      await cancelarPorResposta(a, { texto: zap.respostaTexto }, io, { em: zap.respostaEm })
      return { resultado: 'cancelado', motivo: 'respondido_no_whatsapp' }
    }
    if (!regras.foiEntregue(orcamento) && !zap.entregue) return segurar(a, 'aguardando_entrega')

    const texto = await montarTexto(a, conv, config)
    if (texto.length < 2) { await cancelar(a, 'cancelado_sistema', 'mensagem_invalida'); return { resultado: 'cancelado', motivo: 'mensagem_invalida' } }

    // 4) observação: registra o que enviaria. Nada sai.
    if (a.modo !== 'real' || gate.modoEfetivo(company_id, config) !== 'real') {
      const feito = await transicionar(a, 'programado', { estado: 'simulado', motivo: null, espera_motivo: null, texto, encerrado_em: agora().toISOString() }, { evento: 'simulado', mesmoPrazo: true })
      return { resultado: feito ? 'simulado' : 'perdido' }
    }

    // 5) reserva
    const token = crypto.randomUUID()
    const p = regras.inicioDoDia(agora(), horario.timezone)
    const { data: vez, error: eReserva } = await supabase.rpc('followup_reservar', {
      p_company_id: company_id, p_id: Number(a.id), p_token: token, p_lease_seg: LEASE_SEG, p_dia_inicio: p.toISOString(),
    })
    if (eReserva) throw eReserva
    if (vez === 'limite') return segurar(a, 'limite_diario')
    if (vez === 'intervalo') return { resultado: 'segurado', motivo: 'intervalo' }
    if (vez !== 'ok') return { resultado: 'perdido' }
    reserva = { ...a, estado: 'enviando', lease_token: token }

    // 6) envio
    const assinado = assinarFollowup(texto)
    lembrarFollowup(company_id, conv.id, assinado)
    const { enviarSemEstourar, mapProviderSendResultComTransitoria } = require('../chat/outbound/providerResultMapper')
    let barrado = false
    const beforeRequest = async () => {
      const { data: pode, error } = await supabase.rpc('followup_autorizar_requisicao', { p_company_id: company_id, p_id: Number(a.id), p_token: token })
      if (error || pode !== true) {
        barrado = true
        throw Object.assign(new Error('follow-up cancelado antes do envio'), { code: 'FOLLOWUP_CANCELADO' })
      }
      requisicoes += 1
    }
    const inicioEnvio = Date.now()
    const result = await enviarSemEstourar(
      () => provider.sendText(telefone, assinado, {
        companyId: company_id,
        conversaId: Number(conv.id),
        whatsappInstanceId: whatsappInstanceId || undefined,
        sendOrigin: 'automacao_followup_orcamento',
        beforeRequest,
      }),
      'enviar follow-up de orçamento'
    )
    // Nenhuma requisição saiu: a próxima volta relê os fatos e cancela pelo motivo certo.
    if (requisicoes === 0) return devolver(reserva, barrado ? null : 'envio_nao_iniciado')

    const mapped = mapProviderSendResultComTransitoria(result, { failedStatusMensagem: 'failed' })
    const enviadoEm = new Date().toISOString()
    const base = { lease_token: null, lease_ate: null, provider: providerNome, provider_message_id: mapped.waMessageId || null, texto, encerrado_em: enviadoEm }
    // Barrado numa nova tentativa do provedor (a 1ª já tinha saído) é incerto, nunca falha.
    if (!mapped.ok && !mapped.falhaTransitoria && !barrado) {
      const erro = String(mapped.providerError || 'recusado pelo WhatsApp').slice(0, 300)
      await transicionar(reserva, 'enviando', { ...base, estado: 'falhou', motivo: erro }, { evento: 'falhou', detalhes: { erro } })
      return { resultado: 'falhou', motivo: erro }
    }
    const { row, emitir } = await gravarMensagem({ company_id, conv, texto: assinado, mapped, whatsappInstanceId, desdeMs: inicioEnvio })
    const estado = mapped.ok ? 'enviado' : 'incerto'
    await transicionar(
      reserva, 'enviando',
      { ...base, estado, motivo: mapped.ok ? null : String(mapped.providerError || 'sem confirmação').slice(0, 300), followup_enviado_em: enviadoEm, mensagem_followup_id: row?.id != null ? Number(row.id) : null },
      { evento: estado }
    )
    if (emitir) await anunciar(io, a, row)
    return { resultado: estado }
  } catch (e) {
    const erro = String(e?.message || e).slice(0, 300)
    console.error('[followup] envio:', { company_id: a?.company_id, id: a?.id, erro })
    if (reserva) {
      try {
        if (requisicoes === 0) await devolver(reserva, 'erro_interno')
        else {
          await transicionar(reserva, 'enviando', { estado: 'incerto', motivo: erro, lease_token: null, lease_ate: null, followup_enviado_em: new Date().toISOString(), encerrado_em: new Date().toISOString() })
          await registrarEvento({ company_id: a.company_id, acompanhamento_id: a.id, tipo: 'incerto', detalhes: { erro } })
        }
      } catch { /* a recuperação de reservas abandonadas resolve */ }
    } else {
      // Um acompanhamento que sempre quebra não pode ocupar a vez dos outros a cada volta.
      try { await segurar(a, 'erro_interno') } catch { /* banco fora: a volta inteira se repete */ }
    }
    return { resultado: 'erro', motivo: erro }
  }
}

module.exports = { processarVencido, conferirNoWhatsapp, montarTexto }
