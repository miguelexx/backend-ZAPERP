/**
 * Citação (reply) nos envios UltraMSG.
 *
 * `msgId` vale em POST /messages/{chat,image,document,video,audio,voice,sticker}. Na documentação o
 * campo só aparece com o "Advanced Mode" ligado ("for Reply to a Specific Message").
 */
function aplicarCitacao(body, opts) {
  const replyMessageId = opts?.replyMessageId ? String(opts.replyMessageId).trim() : null
  if (replyMessageId) body.msgId = replyMessageId
  return body
}

module.exports = { aplicarCitacao }
