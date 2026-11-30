/**
 * Citação (reply) nas mensagens de SAÍDA: o que se grava em `mensagens.reply_meta` e o id que vai
 * ao provedor. Um lugar só para texto e mídia — eram regras só do texto até 29/11/2026, por isso
 * responder com foto/documento/áudio nunca citava.
 *
 * Provedores: a Whapi aceita `quoted` em todo POST /messages/{image,video,document,audio,voice,
 * sticker}; a UltraMSG aceita `msgId` nos mesmos endpoints (na documentação o campo só aparece com
 * o "Advanced Mode" ligado). Os dois leem `opts.replyMessageId`.
 */

const supabaseDefault = require('../../../config/supabase')
const { resolveUltraMsgReplyMessageId } = require('../read/conversationLookups')
const { isTransientOutboundFailure } = require('./outboundFailureClassifier')

const AVISO_CITACAO_NAO_ENVIADA =
  'O WhatsApp não reconheceu a mensagem citada. O arquivo foi enviado sem a citação.'

/* O jsonb recusa a linha INTEIRA com meio emoji (o corte por tamanho parte o par substituto, aqui ou
   no navegador) ou com NUL: a mídia nunca saía e travava a fila do navegador (30/11/2026). */
const MEIO_EMOJI_OU_NUL = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\u0000/g
const cortar = (valor, max) => String(valor || '').slice(0, max).replace(MEIO_EMOJI_OU_NUL, '')

/**
 * reply_meta vindo do cliente → só os campos da citação, com os mesmos cortes do texto.
 * Aceita objeto (JSON) ou string JSON (campo de multipart). Qualquer outra coisa vira null: uma
 * citação malformada nunca pode impedir o envio. A lista fechada de campos também impede o cliente
 * de gravar chaves especiais (poll, pix, product…) por aqui.
 */
function normalizarReplyMeta(raw) {
  let valor = raw
  if (typeof valor === 'string') {
    const texto = valor.trim()
    if (!texto) return null
    try {
      valor = JSON.parse(texto)
    } catch (_) {
      return null
    }
  }
  if (!valor || typeof valor !== 'object' || Array.isArray(valor)) return null
  try {
    return {
      name: cortar(valor.name, 80),
      snippet: cortar(valor.snippet, 180),
      ts: Number(valor.ts || Date.now()),
      replyToId: valor.replyToId != null ? cortar(String(valor.replyToId), 256) : undefined,
      ...(valor.thumb ? { thumb: cortar(valor.thumb, 500) } : {}),
      ...(valor.reply_kind ? { reply_kind: cortar(valor.reply_kind, 24) } : {}),
    }
  } catch (_) {
    return null // campo que não vira texto (objeto com toString quebrado)
  }
}

/**
 * Id da mensagem citada NO WHATSAPP (null quando não dá para citar). A busca é restrita à empresa
 * e à conversa. Best-effort: falhar aqui degrada para "sem citação", nunca derruba o envio.
 */
async function resolverIdDaCitacao({ supabase = supabaseDefault, company_id, conversa_id, replyMeta }) {
  const alvo = replyMeta?.replyToId
  if (alvo == null || String(alvo).trim() === '') return null
  let id = null
  try {
    id = await resolveUltraMsgReplyMessageId(supabase, company_id, conversa_id, alvo)
  } catch (e) {
    console.warn('[WhatsApp reply] falha ao resolver a citação:', e?.message || e)
  }
  if (!id) {
    console.warn('[WhatsApp reply] id da citação não resolvido — envio sem reply no WhatsApp.', {
      conversa_id,
      replyToId: String(alvo).slice(0, 96),
    })
  }
  return id || null
}

/**
 * Id da citação de uma mensagem JÁ GRAVADA, para os reenvios (manual, varredura e linha órfã de
 * restart). Consulta à parte, só na hora de reenviar: a varredura não passa a carregar reply_meta
 * de todas as linhas, e um banco sem a coluna degrada para "sem citação".
 */
async function resolverIdDaCitacaoGravada({ supabase = supabaseDefault, company_id, conversa_id, mensagem_id }) {
  try {
    const { data, error } = await supabase
      .from('mensagens')
      .select('reply_meta')
      .eq('company_id', company_id)
      .eq('id', mensagem_id)
      .maybeSingle()
    if (error || !data?.reply_meta) return null
    return await resolverIdDaCitacao({ supabase, company_id, conversa_id, replyMeta: data.reply_meta })
  } catch (_) {
    return null
  }
}

/** Recusa DEFINITIVA e sem id: nada saiu, então repetir não duplica no cliente. */
function recusaDefinitivaSemId(result) {
  if (!result || typeof result !== 'object' || result.ok !== false) return false
  // Com id, timeout ou 5xx a mensagem pode ter saído: reenviar sem a citação duplicaria no cliente.
  if (result.messageId) return false
  return !isTransientOutboundFailure({
    httpStatus: result.httpStatus,
    transportError: result.transportError === true,
  })
}

/** O provedor recusou DE VEZ por causa da citação (id que ele não conhece, campo inválido)? */
function recusouPorCausaDaCitacao(result) {
  if (!recusaDefinitivaSemId(result)) return false
  let detalhe = ''
  try {
    detalhe = typeof result.rawResponse === 'string' ? result.rawResponse : JSON.stringify(result.rawResponse ?? '')
  } catch (_) { /* resposta não serializável: fica só o texto do erro */ }
  const texto = `${result.error || ''} ${detalhe.slice(0, 1000)}`
  // "quoted" cobre quotedMessageId e quoted_message_id ("&quot;" não casa). A outra forma é a mensagem
  // citada que este canal não conhece mais (canal recriado, histórico antigo, apagada no WhatsApp).
  return /quoted|\bquote\b|\bmsg_?id\b|\bmessage\b[^.]{0,40}\bnot found\b|mensagem n[aã]o encontrada/i.test(texto)
}

/**
 * Envia com a citação e, se o provedor recusar por causa DELA, envia sem. Perder a citação é
 * aceitável; perder o arquivo não — e sem isto o "Tentar novamente" repetiria a mesma recusa.
 * `tentarSemEm4xx` é do "Tentar novamente": o texto do erro dos provedores não é documentado, e a
 * linha guarda a citação — sem isto o atendente repetia a mesma recusa para sempre.
 * @param {{ enviar: (replyMessageId?: string) => Promise<any>, replyMessageId?: string|null, contexto?: object, tentarSemEm4xx?: boolean }} params
 */
async function enviarComCitacao({ enviar, replyMessageId = null, contexto = {}, tentarSemEm4xx = false }) {
  if (!replyMessageId) return enviar(undefined)
  const result = await enviar(replyMessageId)
  const tentarSem =
    recusouPorCausaDaCitacao(result) ||
    (tentarSemEm4xx && recusaDefinitivaSemId(result) && [400, 404, 422].includes(Number(result.httpStatus)))
  if (!tentarSem) return result
  console.warn('[WhatsApp reply] provedor recusou a citação — reenviando sem ela.', {
    ...contexto,
    erro: String(result?.error || '').slice(0, 160),
  })
  return enviar(undefined)
}

module.exports = {
  AVISO_CITACAO_NAO_ENVIADA,
  normalizarReplyMeta,
  resolverIdDaCitacao,
  resolverIdDaCitacaoGravada,
  recusouPorCausaDaCitacao,
  enviarComCitacao,
}
