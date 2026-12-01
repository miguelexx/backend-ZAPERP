'use strict'

/**
 * Smart Status (doc 44) — gancho do inbound. Fire-and-forget, como os demais hooks de
 * webhookInbound/: roda depois que a mensagem já foi gravada, contada e anunciada. Nada aqui
 * pode lançar para o webhook nem atrasar o recebimento.
 */

const { shouldTriggerChatbotForInbound } = require('./chatbotInboundGuard')
const { moduloLigado } = require('../../services/disponibilidade/gate')
const autoResposta = require('../../services/disponibilidade/autoRespostaService')

function scheduleInboundDisponibilidade({ companyId, conversaId, mensagem, fromMe, isGroup, type, phone, payload, io = null }) {
  try {
    if (!moduloLigado() || !companyId || !conversaId || !mensagem?.id) return
    // Mesma régua do chatbot: só mensagem real e privada do contato (nunca eco, grupo, status,
    // reação, ack ou evento de sistema).
    if (!shouldTriggerChatbotForInbound({ fromMe, isGroup, type, phone, payload }).ok) return
    const { id, direcao, criado_em, texto } = mensagem
    // Tudo dentro da cadeia de promessas: exceção SÍNCRONA num setImmediate seria uncaughtException
    // (derruba o processo). Assim qualquer falha vira só um aviso no log.
    setImmediate(() => {
      Promise.resolve()
        .then(() =>
          autoResposta.processarMensagemRecebida({
            company_id: Number(companyId),
            conversa_id: Number(conversaId),
            mensagem: { id, direcao: direcao || 'in', criado_em, texto },
            io,
          })
        )
        .catch((e) => console.warn('[disponibilidade] inbound:', e?.message || e))
    })
  } catch (e) {
    console.warn('[disponibilidade] hook inbound:', e?.message || e)
  }
}

module.exports = { scheduleInboundDisponibilidade }
