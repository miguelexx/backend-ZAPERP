'use strict'

/**
 * Textos que o webhook grava no lugar de uma mensagem RECEBIDA cujo conteúdo o provedor
 * não entregou — para a mensagem não sumir do atendimento.
 *
 * Mensagem indisponível (Whapi `type: "unknown"`, sem corpo): o aparelho vinculado não
 * conseguiu decifrar a mensagem (é o "Aguardando mensagem" do WhatsApp Web). O celular
 * principal mostra o texto; o Whapi, não. Antes ela virava '(mídia)' e era DESCARTADA
 * (soPlaceholderMidia) — o atendente nunca sabia que o cliente tinha escrito.
 * Caso de 10/12/2026 (Kimberly, CCAA): 08:16 chegou como unknown e não apareceu.
 *
 * Se o mesmo whatsapp_id voltar depois com o texto real, a idempotência do receberZapi
 * troca este texto pelo real (ver isTextoPlaceholderInbound).
 */
const TEXTO_MENSAGEM_INDISPONIVEL =
  '⏳ Mensagem não pôde ser exibida aqui (o WhatsApp não liberou o conteúdo). Confira no celular.'

const PLACEHOLDERS_SUBSTITUIVEIS = new Set(['(mensagem)', '(mídia)', TEXTO_MENSAGEM_INDISPONIVEL])

/** Texto salvo é um placeholder que pode ser trocado pelo conteúdo real quando ele chegar. */
function isTextoPlaceholderInbound(texto) {
  return PLACEHOLDERS_SUBSTITUIVEIS.has(String(texto || ''))
}

module.exports = {
  TEXTO_MENSAGEM_INDISPONIVEL,
  isTextoPlaceholderInbound,
}
