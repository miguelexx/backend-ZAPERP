'use strict'

/**
 * Follow-up Inteligente — leitura de "última mensagem" ignorando o follow-up (doc 45 §5).
 *
 * O follow-up é transparente: quem decide "de quem é a vez?" deve enxergar a mensagem anterior a
 * ele. No-op (uma leitura de cache) para empresa que nunca configurou. Nunca lança.
 */

const supabase = require('../../config/supabase')
const { empresaConfigurou } = require('./gate')
const { toMs } = require('./regras')
const { FILTRO_SEM_FOLLOWUP, ehMensagemFollowup } = require('../../helpers/followupMarcador')

const LOTE = 100

/** @param {Map<number, {direcao, criado_em}>} map alterado no lugar */
async function ignorarFollowups(companyId, map) {
  try {
    if (!map || map.size === 0 || !(await empresaConfigurou(companyId))) return map
    const company_id = Number(companyId)
    const ids = [...map].filter(([, m]) => String(m?.direcao || '') === 'out').map(([id]) => Number(id))
    for (let i = 0; i < ids.length; i += LOTE) {
      const { data: acomps, error } = await supabase
        .from('followup_acompanhamentos')
        .select('conversa_id, mensagem_followup_id')
        .eq('company_id', company_id)
        .in('conversa_id', ids.slice(i, i + LOTE))
        .not('mensagem_followup_id', 'is', null)
        .order('id', { ascending: false })
        .limit(1000)
      if (error || !acomps?.length) continue
      for (const conversaId of new Set(acomps.map((a) => Number(a.conversa_id)))) {
        const { data: msgs, error: e2 } = await supabase
          .from('mensagens')
          .select('id, direcao, criado_em, texto, tipo, autor_usuario_id')
          .eq('company_id', company_id)
          .eq('conversa_id', conversaId)
          .in('direcao', ['in', 'out'])
          .order('criado_em', { ascending: false })
          .order('id', { ascending: false })
          .limit(10)
        if (e2 || !msgs?.length || !ehMensagemFollowup(msgs[0])) continue
        const atual = map.get(conversaId)
        // Só troca se o que o chamador tem na mão É o follow-up (mesmo instante de gravação).
        if (!atual || toMs(atual.criado_em) !== toMs(msgs[0].criado_em)) continue
        const anterior = msgs.find((m) => !ehMensagemFollowup(m))
        if (!anterior) continue
        map.set(conversaId, {
          ...atual,
          direcao: anterior.direcao,
          criado_em: anterior.criado_em,
          ...('texto' in atual ? { texto: anterior.texto ?? '' } : {}),
          ...('tipo' in atual ? { tipo: anterior.tipo ?? 'texto' } : {}),
          ...('autor_usuario_id' in atual ? { autor_usuario_id: anterior.autor_usuario_id ?? null } : {}),
        })
      }
    }
  } catch (e) {
    console.warn('[followup] última mensagem:', e?.message || e)
  }
  return map
}

/**
 * Filtro para consultas de tempo/taxa de resposta. Empresa que nunca configurou → query INTACTA.
 * (Devolve função, e não a query: o builder do supabase-js é thenable e dispararia no await.)
 */
async function semFollowup(companyId) {
  const configurou = await empresaConfigurou(companyId)
  return (query) => (configurou ? query.or(FILTRO_SEM_FOLLOWUP) : query)
}

module.exports = { ignorarFollowups, semFollowup }
