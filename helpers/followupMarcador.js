'use strict'

/**
 * Assinatura da mensagem de Follow-up Inteligente (doc 45).
 *
 * No ZapERP, "foi pessoa ou robô?" é decidido pelo TEXTO quando a mensagem não tem autor (o
 * vendedor pode responder pelo celular e o eco chega sem autor). Sem assinatura, o eco do nosso
 * follow-up contaria como fala do vendedor em SLA, pendências, ranking e encerramento.
 *
 * É um marcador PRÓPRIO, diferente do Smart Status, porque o significado é outro: a resposta de
 * ausência quer dizer "o cliente ainda espera uma pessoa"; o follow-up é TRANSPARENTE — quem
 * calcula "última mensagem" deve ignorá-lo e usar a anterior.
 *
 * São 3 caracteres invisíveis depois da 1ª palavra (sobrevivem a .trim() e aos cortes de prévia).
 * O registro em memória cobre só o provedor que devolve o eco SEM os invisíveis.
 *
 * Módulo sem dependências: é carregado por chatbotTriageService (base de tudo).
 */

const MARCADOR = String.fromCharCode(0x2063, 0x2064, 0x2063)
const TTL_RECENTES_MS = 15 * 60 * 1000
const MAX_RECENTES = 2000
const MAX_PRIMEIRA_PALAVRA = 120
// Sem U+200C/U+200D de propósito: o ZWJ une emojis compostos (👨‍👩‍👧) e tirá-lo os quebraria.
const INVISIVEIS_RE = new RegExp('[\\u200B\\u2060-\\u2064\\uFEFF]', 'g')

/** `company:conversa` → { texto visível, expiraEm } */
const recentes = new Map()

function textoVisivel(texto) {
  return String(texto == null ? '' : texto).replace(INVISIVEIS_RE, '').replace(/\s+/g, ' ').trim()
}

function assinarFollowup(texto) {
  const limpo = String(texto == null ? '' : texto).split(MARCADOR).join('').trim()
  if (!limpo) return ''
  const espaco = limpo.search(/\s/)
  const pos = espaco >= 0 && espaco <= MAX_PRIMEIRA_PALAVRA ? espaco : limpo.length <= MAX_PRIMEIRA_PALAVRA ? limpo.length : 0
  return limpo.slice(0, pos) + MARCADOR + limpo.slice(pos)
}

/** true = este texto é um follow-up automático (nunca fala humana). */
function ehFollowup(texto) {
  return typeof texto === 'string' && texto.includes(MARCADOR)
}

/**
 * A MENSAGEM é o nosso follow-up? Os invisíveis viajam no copiar/colar, então:
 *  - do CLIENTE (direcao 'in') nunca é — ele pode encaminhar de volta o que recebeu;
 *  - com autor é gente — um vendedor colou o texto.
 */
function ehMensagemFollowup(msg) {
  return !!msg && msg.direcao !== 'in' && msg.autor_usuario_id == null && ehFollowup(msg.texto)
}

/** Chamar ANTES do envio: o eco pode chegar antes de o envio retornar. */
function lembrarFollowup(companyId, conversaId, texto) {
  const agora = Date.now()
  for (const [k, e] of recentes) if (e.expiraEm <= agora) recentes.delete(k)
  while (recentes.size > MAX_RECENTES) recentes.delete(recentes.keys().next().value)
  recentes.set(`${Number(companyId)}:${Number(conversaId)}`, { texto: textoVisivel(texto), expiraEm: agora + TTL_RECENTES_MS })
}

/** Eco do nosso follow-up (com ou sem os caracteres invisíveis). */
function ehEcoFollowup(companyId, conversaId, texto) {
  if (ehFollowup(texto)) return true
  if (recentes.size === 0) return false
  const e = recentes.get(`${Number(companyId)}:${Number(conversaId)}`)
  if (!e || e.expiraEm <= Date.now()) return false
  return !!e.texto && e.texto === textoVisivel(texto)
}

/** Eco sem os invisíveis volta a ser assinado ANTES de ser gravado. Outro texto volta igual. */
function reassinarEcoFollowup(companyId, conversaId, texto) {
  if (recentes.size === 0 || typeof texto !== 'string' || ehFollowup(texto)) return texto
  return ehEcoFollowup(companyId, conversaId, texto) ? assinarFollowup(texto) : texto
}

/** Para `.or()`: tudo, menos o follow-up automático (mesma régua de `ehMensagemFollowup`). */
const FILTRO_SEM_FOLLOWUP = `texto.is.null,direcao.eq.in,autor_usuario_id.not.is.null,texto.not.like.*${MARCADOR}*`

module.exports = {
  MARCADOR,
  INVISIVEIS_RE,
  FILTRO_SEM_FOLLOWUP,
  textoVisivel,
  assinarFollowup,
  ehFollowup,
  ehMensagemFollowup,
  lembrarFollowup,
  ehEcoFollowup,
  reassinarEcoFollowup,
  _limparRecentes: () => recentes.clear(),
}
