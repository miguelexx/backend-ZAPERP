/**
 * Mensagem do cliente reabriu a conversa: manda a prévia do card ANTES de o chatbot rodar e de a
 * mensagem ser gravada. Escopado a quem pode ver a conversa — `conversa_reaberta` vai para a empresa
 * inteira e por isso não leva texto. Melhor esforço: falha aqui nunca atrasa nem derruba o webhook.
 */
const { buildPreviaReaberturaPayload } = require('./realtimePayload')
const { invalidateConversaVisibilityCache } = require('../../services/chat/access/conversationVisibilityService')
const { emitirParaUsuariosQuePodemVerConversa } = require('../../services/chat/realtime/chatRealtimeGateway')

async function emitirPreviaReabertura({ io, company_id, conversaRow, previa }) {
  const payload = buildPreviaReaberturaPayload({ conversaRow, previa })
  if (!io || !payload) return false
  try {
    // A conversa acabou de mudar de encerrada para aberta: a lista de quem vê em cache é a antiga.
    invalidateConversaVisibilityCache(company_id, payload.id)
    return await emitirParaUsuariosQuePodemVerConversa(
      io, company_id, payload.id, io.EVENTS?.CONVERSA_ATUALIZADA || 'conversa_atualizada', payload
    )
  } catch (e) {
    console.warn('[webhook] prévia da reabertura:', e?.message || e)
    return false
  }
}

module.exports = { emitirPreviaReabertura }
