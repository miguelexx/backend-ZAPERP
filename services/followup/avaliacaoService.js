'use strict'

/**
 * Follow-up Inteligente — cancela quem não precisa mais de follow-up e registra quem respondeu.
 * Cancelar é sempre seguro; por isso, na dúvida, cancela.
 */

const supabase = require('../../config/supabase')
const { avaliarConversa, ehRespostaDoCliente, falhou, foiEntregue, foiEnviada, toMs } = require('./regras')
const { ehMensagemFollowup } = require('../../helpers/followupMarcador')
const fatos = require('./fatos')
const { transicionar, emitirUsuario, registrarEvento } = require('./suporte')
const { EVENTOS, JANELA_RESPOSTA_MS } = require('./constantes')

const LOTE = 50

const contexto = (a) => ({
  enviadoEm: a.enviado_em,
  carenciaMin: a.carencia_min,
  mensagemOrcamentoId: a.mensagem_orcamento_id,
})

async function listar(company_id, filtrar) {
  const out = []
  for (let pagina = 0; ; pagina += 1) {
    const { data, error } = await filtrar(
      supabase.from('followup_acompanhamentos').select('*').eq('company_id', Number(company_id))
    ).order('id', { ascending: true }).range(pagina * 500, pagina * 500 + 499)
    if (error) throw error
    out.push(...(data || []))
    if (!data || data.length < 500) return out
  }
}

const lotes = (lista, n) => Array.from({ length: Math.ceil(lista.length / n) }, (_, i) => lista.slice(i * n, (i + 1) * n))

/** Mensagem curta de prévia para o aviso do vendedor (nunca o texto inteiro). */
function previa(m) {
  const t = String(m?.texto || '').replace(/\s+/g, ' ').trim()
  return t ? (t.length > 90 ? `${t.slice(0, 89)}…` : t) : null
}

async function quemPodeVer(company_id, conversa_id) {
  try {
    const { obterUsuarioIdsQuePodemVerConversa } = require('../chat/access/conversationVisibilityService')
    return new Set(((await obterUsuarioIdsQuePodemVerConversa(Number(company_id), Number(conversa_id))) || []).map(Number))
  } catch {
    return new Set() // na dúvida, o aviso vai sem o texto
  }
}

/**
 * Avisa o vendedor UMA vez (trava em `resposta_notificada_em`), inclusive em conversa encerrada e
 * para "Sim"/"OK"/"Fechado", que não reabrem o atendimento. Também avisa quem está com a conversa.
 */
async function notificarResposta(a, mensagem, io) {
  const agora = new Date().toISOString()
  const { data, error } = await supabase
    .from('followup_acompanhamentos')
    .update({ resposta_notificada_em: agora })
    .eq('company_id', Number(a.company_id)).eq('id', Number(a.id)).is('resposta_notificada_em', null)
    .select('id').maybeSingle()
  if (error || !data) return false
  const conv = await fatos.carregarConversa(a.company_id, a.conversa_id).catch(() => null)
  const payload = {
    company_id: Number(a.company_id),
    acompanhamento_id: Number(a.id),
    conversa_id: a.conversa_id != null ? Number(a.conversa_id) : null,
    cliente: a.cliente_nome || null,
    numero_orcamento: a.numero_orcamento,
    valor: a.valor != null ? Number(a.valor) : null,
    apos_followup: ['enviado', 'incerto'].includes(a.estado),
    conversa_encerrada: ['fechada', 'finalizada', 'encerrada'].includes(String(conv?.status_atendimento || '')),
    em: a.resposta_em || agora,
  }
  // O texto só vai para quem pode VER a conversa onde ele foi escrito (outro número ou setor, não).
  const conversaDaResposta = mensagem?.conversa_id != null ? Number(mensagem.conversa_id) : Number(a.conversa_id)
  const podemVer = conversaDaResposta === Number(a.conversa_id) ? await quemPodeVer(a.company_id, conversaDaResposta) : new Set()
  for (const id of new Set([a.usuario_id, conv?.atendente_id].filter(Boolean).map(Number))) {
    emitirUsuario(io, id, EVENTOS.RESPOSTA, {
      ...payload,
      previa: podemVer.has(id) ? previa(mensagem) : null,
      destinatario: id === Number(a.usuario_id) ? 'vendedor' : 'atendente',
    })
  }
  return true
}

/** Respondeu antes de o follow-up sair: cancela, registra e avisa. */
async function cancelarPorResposta(a, mensagem, io, { em = null } = {}) {
  const resposta_em = em || new Date(toMs(mensagem.criado_em)).toISOString()
  const feito = await transicionar(
    a, a.estado,
    {
      estado: 'respondido', motivo: 'cliente_respondeu', espera_motivo: null, lease_token: null, lease_ate: null, reservado_em: null,
      resposta_em, resposta_mensagem_id: mensagem?.id != null ? Number(mensagem.id) : null, encerrado_em: new Date().toISOString(),
    },
    { evento: 'respondido' }
  )
  if (feito) await notificarResposta(feito, mensagem, io)
  return feito
}

async function cancelar(a, estado, motivo, opts = {}) {
  return transicionar(
    a, a.estado,
    { estado, motivo, espera_motivo: null, lease_token: null, lease_ate: null, reservado_em: null, encerrado_em: new Date().toISOString() },
    { evento: estado, detalhes: { motivo }, ...opts }
  )
}

/**
 * Reúne os fatos de um conjunto de acompanhamentos e devolve um leitor por acompanhamento.
 * @returns {Promise<(a) => {tipo, mensagem}|null>} + `.orcamento(a)`
 */
async function reunirFatos(company_id, acomps) {
  const porContato = await fatos.conversasDosContatos(company_id, acomps)
  const idsDe = (a) => new Set([...(porContato.get(a.contato_chave) || []), Number(a.conversa_id)].filter(Boolean))
  const todas = [...new Set(acomps.flatMap((a) => [...idsDe(a)]))]
  const desde = Math.min(...acomps.map((a) => toMs(a.enviado_em)))
  const [mensagens, encerramentos, filtro] = await Promise.all([
    fatos.mensagensDesde(company_id, todas, desde),
    fatos.encerramentosDesde(company_id, todas, desde),
    fatos.criarFiltroAutomatica(company_id),
  ])
  const ehAutomatica = (m) => filtro(m, encerramentos)
  const deles = (a) => { const ids = idsDe(a); return mensagens.filter((m) => ids.has(Number(m.conversa_id))) }
  return {
    avaliar: (a) => avaliarConversa(deles(a), { ...contexto(a), ehAutomatica }),
    orcamento: (a) => mensagens.find((m) => Number(m.id) === Number(a.mensagem_orcamento_id)) || null,
  }
}

/** Só o necessário para quem JÁ recebeu o follow-up: o que o cliente escreveu e a entrega da bolha. */
async function reunirDesfechos(company_id, acomps) {
  const porContato = await fatos.conversasDosContatos(company_id, acomps)
  const idsDe = (a) => new Set([...(porContato.get(a.contato_chave) || []), Number(a.conversa_id)].filter(Boolean))
  // Incerto: o eco do WhatsApp pode ter nascido em OUTRA linha (timeout antes de recebermos o id).
  const semProva = acomps.filter((a) => a.estado === 'incerto' && a.requisicao_em && a.conversa_id)
  const [recebidas, bolhas, ecos] = await Promise.all([
    fatos.mensagensDesde(company_id, acomps.flatMap((a) => [...idsDe(a)]), Math.min(...acomps.map((a) => toMs(a.enviado_em))), { direcoes: ['in'] }),
    fatos.mensagensPorId(company_id, acomps.map((a) => a.mensagem_followup_id)),
    semProva.length
      ? fatos.mensagensDesde(company_id, semProva.map((a) => a.conversa_id), Math.min(...semProva.map((a) => toMs(a.requisicao_em))), { direcoes: ['out'] })
      : [],
  ])
  return {
    resposta: (a) => {
      const ids = idsDe(a)
      return recebidas
        .filter((m) => ids.has(Number(m.conversa_id)) && ehRespostaDoCliente(m, contexto(a)))
        .sort((x, y) => toMs(x.criado_em) - toMs(y.criado_em))[0] || null
    },
    /** A bolha do follow-up. No incerto, o eco assinado que o WhatsApp confirmou vale mais que a nossa linha. */
    followup: (a) => {
      const nossa = bolhas.find((m) => Number(m.id) === Number(a.mensagem_followup_id)) || null
      if (a.estado !== 'incerto' || !a.requisicao_em) return nossa
      const candidatas = [nossa, ...ecos.filter((m) => Number(m.conversa_id) === Number(a.conversa_id) && ehMensagemFollowup(m) && toMs(m.criado_em) >= toMs(a.requisicao_em) - 5000)].filter(Boolean)
      return candidatas.find(foiEntregue) || candidatas.find((m) => m.whatsapp_id != null && !falhou(m)) || candidatas[0] || null
    },
  }
}

/** Motivo para cancelar, ou null. Usado na varredura e de novo antes do envio. */
function motivoDeCancelamento(a, { participantes, nomes, orcamento, config }) {
  // Enviado antes da (re)ativação: não volta, aconteça o que acontecer no meio do caminho.
  if (!config?.ativado_em || toMs(a.enviado_em) < toMs(config.ativado_em)) return ['cancelado_sistema', 'desativado']
  if (!a.conversa_id) return ['cancelado_sistema', 'conversa_removida']
  if (!a.usuario_id || !participantes.has(Number(a.usuario_id))) return ['cancelado_sistema', 'atendente_desativado']
  if (!nomes.has(Number(a.usuario_id))) return ['cancelado_sistema', 'atendente_inativo']
  if (!orcamento) return ['cancelado_sistema', 'orcamento_removido']
  if (orcamento.apagada_para_todos === true) return ['cancelado_sistema', 'orcamento_apagado']
  if (falhou(orcamento)) return ['cancelado_sistema', 'orcamento_nao_entregue']
  return null
}

/** Uma volta sobre os programados. @returns {Promise<{mudou:number, vivos:object[]}>} */
async function avaliarProgramados(company_id, { io = null, agora = new Date(), participantes, config }) {
  const programados = await listar(company_id, (q) => q.eq('estado', 'programado'))
  // Lotes por data: um acompanhamento reprogramado para longe não alonga a leitura dos outros.
  programados.sort((a, b) => toMs(a.enviado_em) - toMs(b.enviado_em))
  let mudou = 0
  const vivos = []
  for (const lote of lotes(programados, LOTE)) {
    const f = await reunirFatos(company_id, lote)
    const nomes = await fatos.usuariosAtivos(company_id, lote.map((a) => a.usuario_id))
    for (const a of lote) {
      const fato = f.avaliar(a)
      const cancelamento = motivoDeCancelamento(a, { participantes, nomes, orcamento: f.orcamento(a), config })
      let feito = null
      // Resposta primeiro: o cliente que respondeu precisa gerar aviso, seja qual for o resto.
      if (fato?.tipo === 'resposta') feito = await cancelarPorResposta(a, fato.mensagem, io)
      else if (fato?.tipo === 'retomada') feito = await cancelar(a, 'cancelado_retomada', 'vendedor_retomou')
      else if (cancelamento) feito = await cancelar(a, cancelamento[0], cancelamento[1])
      else if (agora.getTime() > toMs(a.expira_em)) feito = await cancelar(a, 'expirado', a.espera_motivo || 'prazo_vencido', { mesmoPrazo: true })
      else vivos.push(a)
      if (feito) mudou += 1
    }
  }
  return { mudou, vivos }
}

/**
 * O desfecho de entrega chega DEPOIS do envio: "incerto" que o WhatsApp confirmou vira enviado, e
 * "enviado" que o WhatsApp recusou depois do aceite vira falha. Nunca dispara nada.
 */
async function conciliarEntrega(a, f) {
  const m = f.followup(a)
  if (!m) return a
  if (a.estado === 'enviado' && falhou(m)) {
    return (await transicionar(a, 'enviado', { estado: 'falhou', motivo: 'recusado_depois_do_aceite' }, { evento: 'falhou', detalhes: { motivo: 'recusado_depois_do_aceite' } })) || a
  }
  // O reconciliador marca como enviada uma linha automática que ele não achou no WhatsApp (para não
  // duplicar). Isso não prova nada: exige entrega, ou o id que só o WhatsApp dá.
  const provada = foiEntregue(m) || (foiEnviada(m) && m.whatsapp_id != null)
  // "Erro" também pode ser corrigido depois (ACK tardio): a falha deixa de valer.
  const corrigida = a.estado === 'falhou' && foiEntregue(m)
  if ((a.estado === 'incerto' && provada) || corrigida) {
    return (await transicionar(a, a.estado, { estado: 'enviado', motivo: null, mensagem_followup_id: Number(m.id) }, { evento: 'enviado', detalhes: { confirmado_depois: true } })) || a
  }
  return a
}

/** Follow-ups enviados há até 7 dias: registra a primeira resposta e avisa o vendedor. */
async function registrarRespostas(company_id, { io = null, agora = new Date() }) {
  const desde = new Date(agora.getTime() - JANELA_RESPOSTA_MS).toISOString()
  const enviados = await listar(company_id, (q) => q.in('estado', ['enviado', 'incerto', 'falhou']).is('resposta_em', null).gte('followup_enviado_em', desde))
  let n = 0
  enviados.sort((a, b) => toMs(a.enviado_em) - toMs(b.enviado_em))
  for (const lote of lotes(enviados, LOTE)) {
    const f = await reunirDesfechos(company_id, lote)
    for (const linha of lote) {
      const a = await conciliarEntrega(linha, f)
      if (a.estado !== linha.estado) n += 1
      const m = f.resposta(a)
      if (!m || a.estado === 'falhou') continue
      const { data, error } = await supabase
        .from('followup_acompanhamentos')
        .update({ resposta_em: new Date(toMs(m.criado_em)).toISOString(), resposta_mensagem_id: Number(m.id), atualizado_em: new Date().toISOString() })
        .eq('company_id', Number(company_id)).eq('id', Number(a.id)).is('resposta_em', null)
        .select('*').maybeSingle()
      if (error) throw error
      if (!data) continue
      n += 1
      await registrarEvento({ company_id, acompanhamento_id: a.id, tipo: 'resposta_recebida' })
      await notificarResposta(data, m, io)
    }
  }
  return n
}

module.exports = { avaliarProgramados, registrarRespostas, reunirFatos, motivoDeCancelamento, cancelar, cancelarPorResposta, notificarResposta, listar }
