'use strict'

/**
 * Assinatura da resposta automática de ausência (Smart Status, doc 44).
 *
 * Por que existe: no ZapERP, "quem respondeu: pessoa ou robô?" é decidido pelo TEXTO quando a
 * mensagem não tem autor (o atendente pode responder pelo celular, e o eco do WhatsApp chega
 * sem autor). Sem uma assinatura, o eco da nossa própria resposta automática contaria como
 * fala do atendente: marcaria a conversa "aguardando cliente", a tiraria das pendências,
 * fecharia o tempo de resposta do SLA e poderia até encerrá-la por ausência do cliente.
 *
 * A assinatura são 3 caracteres invisíveis de largura zero logo após a 1ª palavra: não aparecem
 * para o cliente, sobrevivem ao .trim() (não são espaço) e aos CORTES de prévia (o card recebe só
 * os primeiros 500 caracteres; o cache da lista, 280) e ficam gravados com a mensagem. Não vão no
 * início absoluto para não quebrar a formatação do WhatsApp (*negrito* na 1ª palavra).
 *
 * O registro em memória cobre só o caso de o provedor devolver o eco SEM os invisíveis.
 *
 * Módulo sem dependências: é carregado por chatbotTriageService (base de tudo).
 */

const MARCADOR = String.fromCharCode(0x2063, 0x2060, 0x2063)
const TTL_RECENTES_MS = 15 * 60 * 1000
const MAX_RECENTES = 2000
const MAX_PRIMEIRA_PALAVRA = 120
const INVISIVEIS_RE = new RegExp('[\\u200B-\\u200D\\u2060-\\u2064\\uFEFF]', 'g')

/** `company:conversa` → { texto visível, expiraEm } */
const recentes = new Map()

function textoVisivel(texto) {
  return String(texto == null ? '' : texto)
    .replace(INVISIVEIS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function assinarRespostaAusencia(texto) {
  const limpo = String(texto == null ? '' : texto).split(MARCADOR).join('').trim()
  if (!limpo) return ''
  const espaco = limpo.search(/\s/)
  const pos = espaco >= 0 && espaco <= MAX_PRIMEIRA_PALAVRA ? espaco : limpo.length <= MAX_PRIMEIRA_PALAVRA ? limpo.length : 0
  return limpo.slice(0, pos) + MARCADOR + limpo.slice(pos)
}

/** true = este texto é uma resposta automática de ausência (nunca fala humana). */
function ehRespostaAusencia(texto) {
  return typeof texto === 'string' && texto.includes(MARCADOR)
}

function limparVencidos(agora) {
  for (const [k, e] of recentes) if (e.expiraEm <= agora) recentes.delete(k)
  while (recentes.size > MAX_RECENTES) recentes.delete(recentes.keys().next().value)
}

/** Chamar ANTES do envio: o eco pode chegar antes de o envio retornar. */
function lembrarRespostaAusencia(companyId, conversaId, texto) {
  const agora = Date.now()
  limparVencidos(agora)
  recentes.set(`${Number(companyId)}:${Number(conversaId)}`, {
    texto: textoVisivel(texto),
    expiraEm: agora + TTL_RECENTES_MS,
  })
}

/** Eco da nossa resposta (com ou sem os caracteres invisíveis). */
function ehEcoRespostaAusencia(companyId, conversaId, texto) {
  if (ehRespostaAusencia(texto)) return true
  if (recentes.size === 0) return false
  const e = recentes.get(`${Number(companyId)}:${Number(conversaId)}`)
  if (!e || e.expiraEm <= Date.now()) return false
  return !!e.texto && e.texto === textoVisivel(texto)
}

/**
 * Eco sem os invisíveis (provedor que os remove) volta a ser assinado ANTES de ser gravado: a
 * linha nasce classificada certa para todo mundo. Qualquer outro texto volta igual.
 */
function reassinarEcoRespostaAusencia(companyId, conversaId, texto) {
  if (recentes.size === 0 || typeof texto !== 'string' || ehRespostaAusencia(texto)) return texto
  return ehEcoRespostaAusencia(companyId, conversaId, texto) ? assinarRespostaAusencia(texto) : texto
}

/** Para `.or()`: mensagens que NÃO são resposta automática (texto nulo continua entrando). */
const FILTRO_SEM_RESPOSTA_AUSENCIA = `texto.is.null,texto.not.like.*${MARCADOR}*`

module.exports = {
  MARCADOR,
  FILTRO_SEM_RESPOSTA_AUSENCIA,
  reassinarEcoRespostaAusencia,
  INVISIVEIS_RE,
  assinarRespostaAusencia,
  ehRespostaAusencia,
  lembrarRespostaAusencia,
  ehEcoRespostaAusencia,
  textoVisivel,
  _limparRecentes: () => recentes.clear(),
}
