'use strict'

/**
 * Follow-up Inteligente — reconhece o orçamento REALMENTE enviado e inicia o acompanhamento.
 *
 * Não existe gancho no envio de mensagens: o agendador lê o que já foi gravado. Se este módulo
 * falhar, o atendimento não percebe. A criação é atômica (`followup_iniciar`) e o índice único por
 * orçamento garante um acompanhamento só, mesmo com duas voltas simultâneas.
 */

const supabase = require('../../config/supabase')
const { acharEnvioDoOrcamento, calcularExpiracao, calcularProgramacao, escolherNomeCliente, toMs } = require('./regras')
const fatos = require('./fatos')
const { modoEfetivo } = require('./gate')
const { FOLGA_MINIMA_MS, IDADE_MAXIMA_ORCAMENTO_MS } = require('./constantes')

const OP_COLS = 'id, company_id, usuario_id, conversa_id, estado, criado_em, concluido_em, previa_sanitizada, wm_resultado_sanitizado'
const MAX_OPERACOES = 300

const numeroDa = (op) => String(op?.wm_resultado_sanitizado?.codigo_pedido_erp || '').trim()

/** Orçamentos criados depois da ativação, recentes, com conversa e AINDA sem acompanhamento. */
async function operacoesSemAcompanhamento(company_id, config, { agora = new Date(), usuarioId = null } = {}) {
  if (!config.ativado_em) return []
  const desde = new Date(Math.max(toMs(config.ativado_em), agora.getTime() - IDADE_MAXIMA_ORCAMENTO_MS)).toISOString()
  let q = supabase
    .from('wm_orcamento_operacoes')
    .select(OP_COLS)
    .eq('company_id', Number(company_id))
    .eq('estado', 'CRIADO')
    .not('conversa_id', 'is', null)
    .gte('criado_em', desde)
  if (usuarioId) q = q.eq('usuario_id', Number(usuarioId))
  const { data, error } = await q.order('criado_em', { ascending: false }).limit(MAX_OPERACOES)
  if (error) throw error
  const ops = (data || []).filter((o) => numeroDa(o))
  if (!ops.length) return []
  const feitos = new Set()
  for (let i = 0; i < ops.length; i += 80) { // uuids na URL: lotes curtos evitam "URI too long"
    const { data: ja, error: e2 } = await supabase
      .from('followup_acompanhamentos').select('operacao_id').eq('company_id', Number(company_id)).in('operacao_id', ops.slice(i, i + 80).map((o) => o.id))
    if (e2) throw e2
    for (const a of ja || []) feitos.add(a.operacao_id)
  }
  return ops.filter((o) => !feitos.has(o.id)).reverse() // mais antigo primeiro: o novo substitui
}

/**
 * Cria o acompanhamento a partir da mensagem que levou o orçamento.
 * @returns {Promise<{acao: string, id?: number, estado?: string}>}
 */
async function iniciar({ company_id, op, mensagem, config, horario, usuarioNome, vinculo = 'automatico', autor_id = null, agora = new Date() }) {
  const conv = await fatos.carregarConversa(company_id, op.conversa_id)
  if (!conv || fatos.ehGrupo(conv)) return { acao: 'sem_conversa' }
  const { resolveConversationWhatsappInstance, resolverTelefoneEnvioDaConversa } = require('../chat/identity/conversationAddressService')
  // Só resolve (o que grava o padrão na conversa) quando a conversa ainda não tem número.
  const whatsappInstanceId = conv.whatsapp_instance_id ?? (await resolveConversationWhatsappInstance(company_id, conv))
  const { telefone } = await resolverTelefoneEnvioDaConversa(company_id, conv, whatsappInstanceId)
  const contato_chave = telefone ? fatos.chaveDoContato(telefone) : ''
  if (!contato_chave) return { acao: 'sem_telefone' }

  const enviadoMs = toMs(mensagem.criado_em)
  const prazo = {
    enviadoEm: enviadoMs,
    esperaMin: config.espera_min,
    somenteHorarioComercial: config.somente_horario_comercial,
    expediente: horario.expediente,
  }
  let programado = calcularProgramacao(prazo)
  if (!programado) return { acao: 'sem_expediente' }
  // Servidor parado por muito tempo: o envio ficou antigo demais para cobrar agora.
  const vencido = vinculo === 'automatico' && agora.getTime() > calcularExpiracao(programado, prazo).getTime()
  // Reconhecido no limite do prazo ou depois: nunca sai no mesmo instante, dá tempo de cancelar.
  if (!vencido && programado.getTime() < agora.getTime() + 60_000) {
    programado = calcularProgramacao({ ...prazo, minimo: agora.getTime() + FOLGA_MINIMA_MS })
    if (!programado) return { acao: 'sem_expediente' }
  }
  const cli = await fatos.nomesDoContato(company_id, conv)
  const previa = op.previa_sanitizada || {}
  const resultado = op.wm_resultado_sanitizado || {}
  const valor = resultado.valor_total ?? previa.valor_total
  const { data, error } = await supabase.rpc('followup_iniciar', {
    p_company_id: Number(company_id),
    p: {
      operacao_id: op.id,
      conversa_id: Number(conv.id),
      usuario_id: Number(op.usuario_id),
      whatsapp_instance_id: whatsappInstanceId != null ? Number(whatsappInstanceId) : null,
      contato_chave,
      usuario_nome: usuarioNome || null,
      vendedor_nome: resultado.vendedor?.nome || previa.vendedor?.nome || null,
      cliente_nome: escolherNomeCliente(cli?.nome, conv.nome_contato_cache, cli?.pushname, resultado.cliente?.nome, previa.cliente?.nome),
      numero_orcamento: numeroDa(op),
      valor: /^\d+(\.\d+)?$/.test(String(valor ?? '')) ? String(valor) : null,
      mensagem_orcamento_id: Number(mensagem.id),
      enviado_em: new Date(enviadoMs).toISOString(),
      programado_para: programado.toISOString(),
      expira_em: calcularExpiracao(programado, prazo).toISOString(),
      modo: modoEfetivo(company_id, config),
      estado: vencido ? 'expirado' : 'programado',
      motivo: vencido ? 'reconhecido_tarde' : null,
      vinculo,
      autor_id,
    },
  })
  if (error) throw error
  return data || { acao: 'ocupado' }
}

/** Uma volta de detecção para a empresa. @returns {Promise<number>} quantos começaram */
async function detectarEnvios(company_id, config, { agora = new Date(), horario, participantes }) {
  if (!participantes.size) return 0
  const ops = (await operacoesSemAcompanhamento(company_id, config, { agora })).filter((o) => participantes.has(Number(o.usuario_id)))
  if (!ops.length) return 0
  const nomes = await fatos.usuariosAtivos(company_id, ops.map((o) => o.usuario_id))
  const desde = Math.min(...ops.map((o) => toMs(o.criado_em)))
  const mensagens = await fatos.saidasComOrcamento(company_id, ops.map((o) => o.conversa_id), desde)
  let criados = 0
  for (const op of ops) {
    if (!nomes.has(Number(op.usuario_id))) continue
    const daConversa = mensagens.filter((m) => Number(m.conversa_id) === Number(op.conversa_id))
    const mensagem = acharEnvioDoOrcamento(daConversa, { numero: numeroDa(op), desde: op.criado_em })
    if (!mensagem) continue
    try {
      const r = await iniciar({ company_id, op, mensagem, config, horario, usuarioNome: nomes.get(Number(op.usuario_id)), agora })
      if (r.acao === 'criado') criados += 1
    } catch (e) {
      console.warn('[followup] iniciar', { company_id, operacao: op.id, erro: e?.message || String(e) })
    }
  }
  return criados
}

module.exports = { OP_COLS, numeroDa, operacoesSemAcompanhamento, iniciar, detectarEnvios }
