'use strict'

/**
 * Smart Status — leitura de "última mensagem da conversa" ignorando a resposta automática.
 *
 * Várias telas decidem "o cliente está esperando?" pela direção da última mensagem. A resposta
 * automática é a última, mas não é resposta: o cliente continua esperando. Este módulo troca a
 * entrada do Map pela mensagem do cliente que a disparou.
 *
 * No-op (uma leitura de cache) para empresa que nunca configurou o Smart Status. Nunca lança.
 */

const supabase = require('../../config/supabase')
const { empresaConfigurou } = require('./gate')
const { toMs } = require('./regras')
const { FILTRO_SEM_RESPOSTA_AUSENCIA } = require('../../helpers/respostaAusenciaMarcador')

const LOTE = 120

/**
 * @param {number} companyId
 * @param {Map<number, {direcao, criado_em}>} map alterado no lugar
 */
async function restaurarClienteAguardando(companyId, map) {
  // Follow-up automático (doc 45): também não é resposta. Nunca lança; no-op se a empresa não usa.
  await require('../followup/ultimaMensagem').ignorarFollowups(companyId, map)
  try {
    if (!map || map.size === 0 || !(await empresaConfigurou(companyId))) return map
    const ids = [...map].filter(([, m]) => String(m?.direcao || '').toLowerCase() === 'out').map(([id]) => Number(id))
    for (let i = 0; i < ids.length; i += LOTE) {
      const { data: respostas, error } = await supabase
        .from('disponibilidade_respostas')
        .select('conversa_id, mensagem_id, mensagem_gatilho_id, gatilho_em')
        .eq('company_id', Number(companyId))
        .in('conversa_id', ids.slice(i, i + LOTE))
        .not('mensagem_id', 'is', null)
        .order('criado_em', { ascending: false })
        .limit(1000)
      if (error || !respostas?.length) continue
      const ultima = new Map()
      for (const r of respostas) if (!ultima.has(Number(r.conversa_id))) ultima.set(Number(r.conversa_id), r)
      const { data: msgs, error: e2 } = await supabase
        .from('mensagens')
        .select('id, criado_em, texto, tipo')
        .eq('company_id', Number(companyId))
        .in('id', [...ultima.values()].flatMap((r) => [Number(r.mensagem_id), Number(r.mensagem_gatilho_id)]))
      if (e2) continue
      const porId = new Map((msgs || []).map((m) => [Number(m.id), m]))
      for (const [conversaId, r] of ultima) {
        const atual = map.get(conversaId)
        // Só troca se a última mensagem É a resposta automática (mesmo instante de gravação).
        const auto = porId.get(Number(r.mensagem_id))
        if (!atual || !auto || toMs(atual.criado_em) !== toMs(auto.criado_em)) continue
        const cliente = porId.get(Number(r.mensagem_gatilho_id))
        map.set(conversaId, {
          ...atual,
          direcao: 'in',
          criado_em: new Date(toMs(r.gatilho_em)).toISOString(),
          // Quem exibe a "última mensagem" mostra a do cliente, não o nosso aviso.
          ...('texto' in atual ? { texto: cliente?.texto ?? '' } : {}),
          ...('tipo' in atual ? { tipo: cliente?.tipo ?? 'texto' } : {}),
        })
      }
    }
  } catch (e) {
    console.warn('[disponibilidade] última mensagem:', e?.message || e)
  }
  return map
}

/**
 * Filtro para consultas de tempo/taxa de resposta: devolve uma função que tira da query as
 * respostas automáticas. Empresa que nunca configurou o Smart Status → query INTACTA.
 * (Devolve função, e não a query: o builder do supabase-js é thenable e dispararia no await.)
 */
async function semRespostaAusencia(companyId) {
  const configurou = await empresaConfigurou(companyId)
  const semFollowup = await require('../followup/ultimaMensagem').semFollowup(companyId)
  return (query) => semFollowup(configurou ? query.or(FILTRO_SEM_RESPOSTA_AUSENCIA) : query)
}

module.exports = { restaurarClienteAguardando, semRespostaAusencia }
