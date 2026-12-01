'use strict'

/**
 * Smart Status — clientes que escreveram durante a ausência e AINDA precisam de resposta.
 *
 * "Respondido" usa a mesma régua humana do resto do sistema (`outboundQualificaParaAguardandoCliente`):
 * resposta automática, menu e mensagem de encerramento não contam; resposta dada pelo celular conta.
 * O que sai da lista é gravado como resolvido (respondida | finalizada | transferida), então a
 * conta fica barata e o indicador "tempo de retorno" tem a hora real.
 */

const supabase = require('../../config/supabase')
const { cid } = require('./gate')
const { toMs } = require('./regras')
const { lancarSeNaoInstalado } = require('./configService')

const JANELA_DIAS = 7
const LOTE = 100
const FECHADOS = new Set(['fechada', 'finalizada', 'encerrada', 'finalizado', 'encerrado'])

async function lerLinhas(company_id, usuarioIds, desdeIso) {
  const { data, error } = await supabase
    .from('disponibilidade_atendimentos')
    .select('id, sessao_id, usuario_id, conversa_id, primeira_msg_em, ultima_msg_em, total_mensagens')
    .eq('company_id', company_id)
    .in('usuario_id', usuarioIds)
    .is('resolvida_em', null)
    .gte('ultima_msg_em', desdeIso)
    .order('ultima_msg_em', { ascending: false })
    .limit(1000)
  if (error) lancarSeNaoInstalado(error)
  return data || []
}

async function lerConversas(company_id, ids) {
  const map = new Map()
  for (let i = 0; i < ids.length; i += LOTE) {
    const { data, error } = await supabase
      .from('conversas')
      .select('id, atendente_id, status_atendimento, nome_contato_cache, foto_perfil_contato_cache, telefone, cliente_id, departamento_id')
      .eq('company_id', company_id)
      .in('id', ids.slice(i, i + LOTE))
    if (error) throw error
    for (const c of data || []) map.set(Number(c.id), c)
  }
  return map
}

/**
 * conversa_id → saídas humanas (ms). Cada lote lê só a partir da mensagem de cliente mais antiga
 * DELE (as conversas vêm ordenadas por tempo), nunca do histórico inteiro.
 */
async function lerRespostasHumanas(company_id, ultimaPorConversa) {
  const map = new Map()
  const ordenadas = [...ultimaPorConversa].sort((a, b) => a[1] - b[1])
  if (!ordenadas.length) return map
  const { loadChatbotTriageMergeAndAbsence, outboundQualificaParaAguardandoCliente } = require('../absenceFinalizationService')
  const { triageMerged, absence } = await loadChatbotTriageMergeAndAbsence(company_id)
  for (let i = 0; i < ordenadas.length; i += LOTE) {
    const lote = ordenadas.slice(i, i + LOTE)
    for (let de = 0; ; de += 1000) {
      const { data, error } = await supabase
        .from('mensagens')
        .select('id, conversa_id, criado_em, autor_usuario_id, texto')
        .eq('company_id', company_id)
        .eq('direcao', 'out')
        .in('conversa_id', lote.map(([id]) => id))
        .gt('criado_em', new Date(lote[0][1]).toISOString())
        .order('criado_em', { ascending: true })
        .order('id', { ascending: true })
        .range(de, de + 999)
      if (error) throw error
      for (const m of data || []) {
        if (!outboundQualificaParaAguardandoCliente(m.texto, m.autor_usuario_id, triageMerged, absence, { permitirConteudoSemTexto: true })) continue
        const k = Number(m.conversa_id)
        if (!map.has(k)) map.set(k, [])
        map.get(k).push(toMs(m.criado_em))
      }
      if ((data || []).length < 1000) break
    }
  }
  return map
}

/**
 * Um UPDATE só, condicionado à `ultima_msg_em` que foi lida: se o cliente escreveu de novo entre
 * a leitura e a gravação, a linha NÃO é marcada como resolvida (ele não some da lista).
 */
async function marcarResolvidas(company_id, itens) {
  const { error } = await supabase.rpc('disponibilidade_resolver', { p_company_id: company_id, p_itens: itens })
  if (error) console.warn('[disponibilidade] resolver pendência:', error.message)
}

/**
 * @returns {Promise<Array<{usuario_id, sessao_id, conversa_id, desde, ultima, total, conversa}>>}
 *   mais antigo primeiro (maior espera); no máximo uma entrada por conversa
 */
async function calcularPendentes(companyId, usuarioIds, { agora = new Date() } = {}) {
  const company_id = cid(companyId)
  const ids = [...new Set((usuarioIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
  if (!ids.length) return []
  const linhas = await lerLinhas(company_id, ids, new Date(agora.getTime() - JANELA_DIAS * 86400000).toISOString())
  if (!linhas.length) return []

  const convIds = [...new Set(linhas.map((l) => Number(l.conversa_id)))]
  const ultimaPorConversa = new Map()
  for (const l of linhas) {
    const k = Number(l.conversa_id)
    ultimaPorConversa.set(k, Math.min(ultimaPorConversa.get(k) ?? Infinity, toMs(l.ultima_msg_em)))
  }
  const [conversas, humanas] = await Promise.all([lerConversas(company_id, convIds), lerRespostasHumanas(company_id, ultimaPorConversa)])

  const pendentes = new Map()
  const resolver = []
  const resolvida = (l, motivo, em) => resolver.push({ id: Number(l.id), ultima: l.ultima_msg_em, em, motivo })
  for (const l of linhas) {
    const conv = conversas.get(Number(l.conversa_id))
    const ultimaMs = toMs(l.ultima_msg_em)
    const resposta = (humanas.get(Number(l.conversa_id)) || []).find((ms) => ms > ultimaMs)
    if (resposta) {
      resolvida(l, 'respondida', new Date(resposta).toISOString())
      continue
    }
    if (!conv || FECHADOS.has(String(conv.status_atendimento || '').toLowerCase())) {
      resolvida(l, 'finalizada', agora.toISOString())
      continue
    }
    if (Number(conv.atendente_id) !== Number(l.usuario_id)) {
      resolvida(l, 'transferida', agora.toISOString())
      continue
    }
    const atual = pendentes.get(Number(l.conversa_id))
    if (atual) {
      atual.total += Number(l.total_mensagens) || 1
      atual.desde = new Date(Math.min(toMs(atual.desde), toMs(l.primeira_msg_em))).toISOString()
      atual.ultima = new Date(Math.max(toMs(atual.ultima), ultimaMs)).toISOString()
      continue
    }
    pendentes.set(Number(l.conversa_id), {
      usuario_id: Number(l.usuario_id),
      sessao_id: Number(l.sessao_id),
      conversa_id: Number(l.conversa_id),
      desde: new Date(toMs(l.primeira_msg_em)).toISOString(),
      ultima: new Date(ultimaMs).toISOString(),
      total: Number(l.total_mensagens) || 1,
      conversa: conv,
    })
  }
  if (resolver.length) await marcarResolvidas(company_id, resolver)
  return [...pendentes.values()].sort((a, b) => toMs(a.desde) - toMs(b.desde))
}

async function nomesClientes(company_id, conversas) {
  const ids = [...new Set(conversas.map((c) => Number(c.cliente_id)).filter((n) => n > 0))]
  const map = new Map()
  for (let i = 0; i < ids.length; i += LOTE) {
    const { data } = await supabase.from('clientes').select('id, nome, pushname, telefone').eq('company_id', company_id).in('id', ids.slice(i, i + LOTE))
    for (const c of data || []) map.set(Number(c.id), c)
  }
  return map
}

/** Lista para a tela "Atendimentos pendentes" do próprio atendente. */
async function listarMeusPendentes(companyId, usuarioId) {
  const { primeiroNomeUtilizavel } = require('../../helpers/contactEnrichment')
  const itens = await calcularPendentes(companyId, [usuarioId])
  const clientes = await nomesClientes(cid(companyId), itens.map((i) => i.conversa))
  return itens.map((i) => {
    const cli = clientes.get(Number(i.conversa.cliente_id))
    return {
      conversa_id: i.conversa_id,
      nome: primeiroNomeUtilizavel(cli?.nome, i.conversa.nome_contato_cache, cli?.pushname) || i.conversa.telefone || 'Contato',
      foto: i.conversa.foto_perfil_contato_cache || null,
      telefone: i.conversa.telefone || null,
      desde: i.desde,
      ultima: i.ultima,
      total_mensagens: i.total,
    }
  })
}

/** usuario_id → quantidade de clientes aguardando. */
async function contarPendentesPorUsuario(companyId, usuarioIds) {
  const map = new Map()
  for (const p of await calcularPendentes(companyId, usuarioIds)) map.set(p.usuario_id, (map.get(p.usuario_id) || 0) + 1)
  return map
}

module.exports = { calcularPendentes, listarMeusPendentes, contarPendentesPorUsuario }
