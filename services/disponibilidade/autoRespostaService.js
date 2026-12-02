'use strict'

/**
 * Smart Status — resposta automática de ausência (doc 44 §4).
 *
 * Chamado DEPOIS que a mensagem do cliente já foi gravada, contada e anunciada em tempo real,
 * fora do ciclo do webhook (setImmediate). Nada aqui pode atrasar ou impedir o recebimento.
 *
 * Garantias:
 *  - no máximo UMA resposta por conversa por sessão: a linha em `disponibilidade_respostas` é
 *    RESERVADA (UNIQUE) antes do envio. Quem não consegue reservar não envia. Se o processo
 *    cair entre reservar e enviar, prefere-se não enviar a arriscar duplicar;
 *  - tudo é conferido de novo imediatamente antes do envio (ausência ativa, mesmo responsável,
 *    conversa aberta, empresa ligada): retorno ou transferência no meio do caminho cancela;
 *  - só recusa DEFINITIVA do provedor libera nova tentativa, e apenas na próxima mensagem do
 *    cliente, na mesma sessão, até MAX_TENTATIVAS. Timeout/rede = incerto → nunca reenvia.
 */

const supabase = require('../../config/supabase')
const { fusoDaEmpresa } = require('./fuso')
const { assinarRespostaAusencia, ehRespostaAusencia, lembrarRespostaAusencia } = require('../../helpers/respostaAusenciaMarcador')
const { primeiroNomeUtilizavel } = require('../../helpers/contactEnrichment')
const { ehFollowup } = require('../../helpers/followupMarcador')
const { TIPOS, EVENTOS } = require('./constantes')
const { empresaAtiva } = require('./gate')
const { carregarAtendente } = require('./configService')
const { getSessaoAtiva } = require('./sessaoService')
const { toMs, formatarHora, formatarData, montarMensagem, sessaoVencida } = require('./regras')
const { isExactOptOutCommand } = require('../../helpers/disparoOptOutHelper')
const { emitirUsuario } = require('./suporte')

const MAX_TENTATIVAS = 3
/** Mensagem mais velha que isto é histórico/backlog reentregue, não conversa de agora. */
const IDADE_MAXIMA_MS = 10 * 60 * 1000
/** O relógio do WhatsApp tem precisão de segundo e pode divergir um pouco do nosso. */
const TOLERANCIA_RELOGIO_MS = 5 * 1000

const STATUS_FECHADOS = new Set(['fechada', 'finalizada', 'encerrada', 'finalizado', 'encerrado'])
/** Conversa que só existe por disparo de campanha: não é atendimento em andamento. */
const STATUS_INELEGIVEIS = new Set(['mensagem_disparada'])
const CONVERSA_COLS =
  'id, company_id, tipo, telefone, chat_lid, cliente_id, atendente_id, departamento_id, status_atendimento, nome_contato_cache, whatsapp_instance_id'

function ehGrupo(conv) {
  const tel = String(conv?.telefone || '')
  return String(conv?.tipo || '').toLowerCase() === 'grupo' || tel.includes('@g.us')
}

/** Ausência que vale AGORA para este responsável: ativa, não vencida e de usuário ativo. */
async function ausenciaVigente(company_id, usuario_id, agora) {
  const sessao = await getSessaoAtiva(company_id, usuario_id)
  if (!sessao || sessaoVencida(sessao, agora)) return null
  const { data, error } = await supabase.from('usuarios').select('id').eq('company_id', company_id).eq('id', Number(usuario_id)).eq('ativo', true).maybeSingle()
  if (error) throw error
  return data ? sessao : null
}

async function carregarConversa(company_id, conversa_id) {
  const { data, error } = await supabase
    .from('conversas')
    .select(CONVERSA_COLS)
    .eq('company_id', company_id)
    .eq('id', conversa_id)
    .maybeSingle()
  if (error) throw error
  return data || null
}

/** null = elegível; senão o motivo. */
function motivoInelegivel(conv, atendenteEsperado = null) {
  if (!conv) return 'conversa_inexistente'
  if (ehGrupo(conv)) return 'grupo'
  const st = String(conv.status_atendimento || '').toLowerCase()
  if (STATUS_FECHADOS.has(st)) return 'conversa_fechada'
  if (STATUS_INELEGIVEIS.has(st)) return 'fora_de_atendimento'
  const atendente = Number(conv.atendente_id)
  if (!Number.isInteger(atendente) || atendente <= 0) return 'sem_responsavel'
  if (atendenteEsperado != null && atendente !== Number(atendenteEsperado)) return 'responsavel_mudou'
  return null
}

/**
 * Outra automação (triagem, regra, opt-out) ou uma pessoa já respondeu ESTA mensagem? Então não
 * há o que avisar — e duas mensagens automáticas seguidas seria conflito.
 */
async function jaHouveSaidaDepoisDe(company_id, conversa_id, gatilhoIso) {
  const { data, error } = await supabase
    .from('mensagens')
    .select('id, texto')
    .eq('company_id', company_id)
    .eq('conversa_id', conversa_id)
    .eq('direcao', 'out')
    .gte('criado_em', gatilhoIso)
    .limit(20)
  if (error) throw error
  // O follow-up (doc 45) não responde o cliente: não pode calar o aviso de ausência.
  return (data || []).some((m) => !ehRespostaAusencia(m.texto) && !ehFollowup(m.texto))
}

/** @returns {Promise<{id:number}|null>} null = outra execução já é dona desta resposta */
async function reservar({ company_id, sessao, conv, mensagem, gatilhoIso }) {
  const linha = {
    company_id,
    sessao_id: Number(sessao.id),
    usuario_id: Number(sessao.usuario_id),
    conversa_id: Number(conv.id),
    estado: 'reservada',
    mensagem_gatilho_id: Number(mensagem.id),
    gatilho_em: gatilhoIso,
  }
  const { data, error } = await supabase.from('disponibilidade_respostas').insert(linha).select('id').single()
  if (!error) return data
  if (String(error.code) !== '23505') throw error

  // Já existe. Só reabre se a tentativa anterior foi RECUSADA pelo provedor (nada saiu).
  const { data: anterior, error: e2 } = await supabase
    .from('disponibilidade_respostas')
    .select('id, estado, tentativas')
    .eq('company_id', company_id)
    .eq('sessao_id', linha.sessao_id)
    .eq('conversa_id', linha.conversa_id)
    .maybeSingle()
  if (e2) throw e2
  // 'cancelada' = reservou e desistiu ANTES de enviar (ex.: conflito/instabilidade): pode tentar.
  if (!anterior || !['falhou', 'cancelada'].includes(anterior.estado) || Number(anterior.tentativas) >= MAX_TENTATIVAS) return null
  const { data: retomada, error: e3 } = await supabase
    .from('disponibilidade_respostas')
    .update({
      estado: 'reservada',
      tentativas: Number(anterior.tentativas) + 1,
      mensagem_gatilho_id: linha.mensagem_gatilho_id,
      gatilho_em: gatilhoIso,
      erro: null,
    })
    .eq('company_id', company_id)
    .eq('id', anterior.id)
    .eq('estado', anterior.estado)
    .eq('tentativas', anterior.tentativas)
    .select('id')
    .maybeSingle()
  if (e3) throw e3
  return retomada || null
}

async function atualizarResposta(company_id, id, patch) {
  const { error } = await supabase.from('disponibilidade_respostas').update(patch).eq('company_id', company_id).eq('id', id)
  if (error) console.warn('[disponibilidade] resposta update:', error.message)
}

async function montarVariaveis(company_id, conv, sessao, atendente, timezone) {
  const usuarioId = Number(sessao.usuario_id)
  const [cli, emp, dep] = await Promise.all([
    conv.cliente_id
      ? supabase.from('clientes').select('nome, pushname').eq('company_id', company_id).eq('id', conv.cliente_id).maybeSingle()
      : { data: null },
    supabase.from('empresas').select('nome').eq('id', company_id).maybeSingle(),
    conv.departamento_id
      ? supabase.from('departamentos').select('nome').eq('company_id', company_id).eq('id', conv.departamento_id).maybeSingle()
      : { data: null },
  ])
  let nomeAtendente = sessao.usuario_nome
  if (!nomeAtendente) {
    const { data } = await supabase.from('usuarios').select('nome').eq('company_id', company_id).eq('id', usuarioId).maybeSingle()
    nomeAtendente = data?.nome || null
  }
  // Retorno já vencido (sem retorno automático): não prometer um horário que passou.
  const retornoMs = toMs(sessao.retorno_previsto)
  const temRetorno = Number.isFinite(retornoMs) && retornoMs > Date.now()
  return {
    nome_cliente: primeiroNomeUtilizavel(cli?.data?.nome, conv.nome_contato_cache, cli?.data?.pushname),
    nome_atendente: nomeAtendente,
    departamento: dep?.data?.nome || sessao.departamento_nome || null,
    hora_retorno: temRetorno ? formatarHora(retornoMs, timezone) : null,
    data_retorno: temRetorno ? formatarData(retornoMs, timezone) : null,
    // Motivo real só com autorização explícita do atendente.
    motivo_ausencia: atendente.config.expor_motivo
      ? sessao.tipo === 'personalizada'
        ? sessao.rotulo || TIPOS.personalizada.motivo
        : TIPOS[sessao.tipo]?.motivo
      : null,
    nome_empresa: emp?.data?.nome || null,
  }
}

/** Grava a bolha e a anuncia. Eco do provedor pode ter chegado antes (23505): reaproveita. */
async function gravarMensagem({ company_id, conv, texto, sendResult, whatsappInstanceId }) {
  const { mapProviderSendResultComTransitoria } = require('../chat/outbound/providerResultMapper')
  const mapped = mapProviderSendResultComTransitoria(sendResult, { failedStatusMensagem: 'failed' })
  const { data, error } = await supabase
    .from('mensagens')
    .insert({
      conversa_id: Number(conv.id),
      company_id,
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
    // A linha do eco fica com o NOSSO texto: garante a assinatura mesmo se o provedor a removeu.
    const { data: eco } = await supabase
      .from('mensagens')
      .update({ texto })
      .eq('company_id', company_id)
      .eq('conversa_id', Number(conv.id))
      .eq('whatsapp_id', mapped.waMessageId)
      .select('*')
      .maybeSingle()
    return { row: eco || null, emitir: false }
  }
  console.error('[disponibilidade] resposta enviada mas não gravada:', { company_id, conversa_id: conv.id, erro: error.message })
  return { row: null, emitir: false }
}

/**
 * @param {object} p
 * @param {number} p.company_id
 * @param {number} p.conversa_id
 * @param {object} p.mensagem linha REAL inserida em `mensagens` (direcao 'in')
 * @param {object|null} [p.io]
 * @returns {Promise<{enviada: boolean, motivo?: string}>} nunca lança
 */
async function processarMensagemRecebida({ company_id: companyId, conversa_id: conversaId, mensagem, io = null, agora = () => new Date() }) {
  const company_id = Number(companyId)
  const conversa_id = Number(conversaId)
  let reserva = null
  let enviando = false
  try {
    // 1) ligado para a empresa?
    const config = await empresaAtiva(company_id)
    if (!config) return { enviada: false, motivo: 'desligado' }

    // 2) mensagem real, do cliente, de agora?
    if (!mensagem?.id || String(mensagem.direcao || 'in').toLowerCase() !== 'in') return { enviada: false, motivo: 'nao_e_cliente' }
    const gatilhoMs = toMs(mensagem.criado_em)
    if (!Number.isFinite(gatilhoMs)) return { enviada: false, motivo: 'sem_data' }
    if (agora().getTime() - gatilhoMs > IDADE_MAXIMA_MS) return { enviada: false, motivo: 'historico' }

    // 3–4) atendimento elegível, com responsável
    const conv = await carregarConversa(company_id, conversa_id)
    const inelegivel = motivoInelegivel(conv)
    if (inelegivel) return { enviada: false, motivo: inelegivel }

    // 5) responsável está ausente?
    const sessao = await ausenciaVigente(company_id, conv.atendente_id, agora())
    if (!sessao) return { enviada: false, motivo: 'responsavel_disponivel' }
    if (gatilhoMs < toMs(sessao.inicio) - TOLERANCIA_RELOGIO_MS) return { enviada: false, motivo: 'anterior_a_ausencia' }

    // Conta para "clientes aguardando retorno" — independe de a resposta automática estar ligada.
    const gatilhoIso = new Date(gatilhoMs).toISOString()
    const { error: errReg } = await supabase.rpc('disponibilidade_registrar_inbound', {
      p_company_id: company_id,
      p_sessao_id: Number(sessao.id),
      p_usuario_id: Number(sessao.usuario_id),
      p_conversa_id: conversa_id,
      p_em: gatilhoIso,
    })
    if (errReg) console.warn('[disponibilidade] registrar inbound:', errReg.message)
    else {
      emitirUsuario(io, sessao.usuario_id, EVENTOS.MINHA, {
        company_id,
        usuario_id: Number(sessao.usuario_id),
        motivo: 'cliente_aguardando',
      })
    }

    // Descadastro de campanha tem confirmação própria: não mandar duas automáticas.
    if (isExactOptOutCommand(mensagem.texto || '')) return { enviada: false, motivo: 'opt_out' }

    // 6) resposta automática ligada para este tipo?
    const atendente = await carregarAtendente(company_id, sessao.usuario_id)
    if (!atendente?.config.automacao_ativa) return { enviada: false, motivo: 'automacoes_desligadas' }
    const pessoal = atendente.mensagens[sessao.tipo]
    if (pessoal?.ativa !== true) return { enviada: false, motivo: 'resposta_desligada' }

    // 9) outra automação ou pessoa já respondeu esta mensagem?
    if (await jaHouveSaidaDepoisDe(company_id, conversa_id, gatilhoIso)) return { enviada: false, motivo: 'ja_respondida' }

    // 7) mensagem válida
    const { timezone } = await fusoDaEmpresa(company_id)
    const texto = montarMensagem(sessao.tipo, {
      pessoal,
      config,
      variaveis: await montarVariaveis(company_id, conv, sessao, atendente, timezone),
    })
    if (!texto) return { enviada: false, motivo: 'mensagem_invalida' }

    const {
      resolveConversationWhatsappInstance,
      resolveConversationProvider,
      resolverTelefoneEnvioDaConversa,
    } = require('../chat/identity/conversationAddressService')
    const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, conv)
    const { telefone } = await resolverTelefoneEnvioDaConversa(company_id, conv, whatsappInstanceId)
    if (!telefone) return { enviada: false, motivo: 'sem_telefone' }
    const providerNome = await resolveConversationProvider(company_id, whatsappInstanceId)

    // 8) uma por conversa por sessão (trava no banco)
    reserva = await reservar({ company_id, sessao, conv, mensagem, gatilhoIso })
    if (!reserva) return { enviada: false, motivo: 'ja_enviada_nesta_ausencia' }

    // Revalidação final: o que pode ter mudado desde o início desta função.
    const cancelar = async (motivo) => {
      await atualizarResposta(company_id, reserva.id, { estado: 'cancelada', erro: motivo })
      return { enviada: false, motivo }
    }
    const revalidar = async () => {
      if (!(await empresaAtiva(company_id))) return 'desligado'
      const [convAgora, sessaoAgora] = await Promise.all([
        carregarConversa(company_id, conversa_id),
        ausenciaVigente(company_id, sessao.usuario_id, agora()),
      ])
      const mudou = motivoInelegivel(convAgora, sessao.usuario_id)
      if (mudou) return mudou
      if (!sessaoAgora || Number(sessaoAgora.id) !== Number(sessao.id)) return 'ausencia_encerrada'
      return (await jaHouveSaidaDepoisDe(company_id, conversa_id, gatilhoIso)) ? 'ja_respondida' : null
    }
    const mudou = await revalidar()
    if (mudou) return cancelar(mudou)

    // Envio pelo serviço existente.
    const assinado = assinarRespostaAusencia(texto)
    lembrarRespostaAusencia(company_id, conversa_id, assinado)
    const { getProvider } = require('../providers')
    const { enviarSemEstourar, mapProviderSendResultComTransitoria } = require('../chat/outbound/providerResultMapper')
    // O provedor chama isto imediatamente antes de CADA requisição HTTP (a fila de envio pode
    // segurar a mensagem por segundos ou minutos): se algo mudou na espera, nada sai.
    let requisicoes = 0
    let canceladaNaFila = null
    const beforeRequest = async () => {
      const motivo = await revalidar()
      if (motivo) {
        canceladaNaFila = motivo
        throw Object.assign(new Error(`resposta de ausência cancelada: ${motivo}`), { code: 'AUSENCIA_CANCELADA' })
      }
      requisicoes += 1
    }
    enviando = true
    const result = await enviarSemEstourar(
      () =>
        getProvider({ provider: providerNome }).sendText(telefone, assinado, {
          companyId: company_id,
          conversaId: conversa_id,
          whatsappInstanceId: whatsappInstanceId || undefined,
          sendOrigin: 'smart_status_ausencia',
          beforeRequest,
        }),
      'enviar resposta automática de ausência'
    )
    // Cancelada antes da 1ª requisição = nada saiu. Depois disso, o resultado é incerto: segue
    // o fluxo normal (nunca reenvia).
    if (canceladaNaFila && requisicoes === 0) return cancelar(canceladaNaFila)
    const mapped = mapProviderSendResultComTransitoria(result, { failedStatusMensagem: 'failed' })
    if (!mapped.ok && !mapped.falhaTransitoria) {
      const erro = String(mapped.providerError || 'recusada pelo provedor').slice(0, 300)
      console.warn('[disponibilidade] resposta automática recusada', { company_id, conversa_id, sessao_id: Number(sessao.id), erro })
      await atualizarResposta(company_id, reserva.id, { estado: 'falhou', erro, provider: providerNome, whatsapp_instance_id: whatsappInstanceId || null })
      return { enviada: false, motivo: 'falha_envio' }
    }

    const { row, emitir } = await gravarMensagem({ company_id, conv, texto: assinado, sendResult: result, whatsappInstanceId })
    await atualizarResposta(company_id, reserva.id, {
      estado: mapped.ok ? 'enviada' : 'incerta',
      mensagem_id: row?.id != null ? Number(row.id) : null,
      provider: providerNome,
      provider_message_id: mapped.waMessageId || null,
      whatsapp_instance_id: whatsappInstanceId || null,
      enviado_em: new Date().toISOString(),
      erro: mapped.ok ? null : String(mapped.providerError || 'falha transitória').slice(0, 300),
    })
    if (row && emitir && io) {
      const { emitBotMensagemRealtime } = require('../../helpers/chatbotRealtimeEmitter')
      await emitBotMensagemRealtime({ io, supabase, company_id, conversa_id, mensagem: row }).catch((e) =>
        console.warn('[disponibilidade] realtime da resposta:', e?.message || e)
      )
    }
    return { enviada: true, estado: mapped.ok ? 'enviada' : 'incerta' }
  } catch (e) {
    console.error('[disponibilidade] resposta automática:', { company_id, conversa_id, erro: e?.message || String(e) })
    if (reserva?.id) {
      // Antes do envio nada saiu → libera para a próxima mensagem. Depois → incerto, nunca reenvia.
      await atualizarResposta(company_id, reserva.id, {
        estado: enviando ? 'incerta' : 'cancelada',
        erro: String(e?.message || e).slice(0, 300),
      }).catch(() => {})
    }
    return { enviada: false, motivo: 'erro' }
  }
}

module.exports = { processarMensagemRecebida, motivoInelegivel, MAX_TENTATIVAS, IDADE_MAXIMA_MS }
