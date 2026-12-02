'use strict'

/**
 * Follow-up Inteligente — regras PURAS (sem banco, sem relógio próprio, sem rede). Tudo que decide
 * "inicia, cancela ou envia" passa por aqui e é testado isoladamente.
 */

const { normalizeBusinessSchedule, isBusinessTime } = require('../../helpers/businessSchedule')
const { toMs, primeiroNome, partesNoFuso, horarioDeParedeParaUtc } = require('../disponibilidade/regras')
const { INVISIVEIS_RE, ehFollowup } = require('../../helpers/followupMarcador')
const {
  MENSAGEM_PADRAO, VARIAVEIS, LIMITES, MAX_MENSAGEM, TOLERANCIA_RELOGIO_MS, EXPIRA_MS,
  STATUS_ENVIADA, STATUS_ENTREGUE, STATUS_FALHA, FollowupError,
} = require('./constantes')

const MIN_MS = 60_000

// ---------------------------------------------------------------------------
// Horário comercial
// ---------------------------------------------------------------------------

function minutosDe(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim())
  const n = m ? Number(m[1]) * 60 + Number(m[2]) : NaN
  return n >= 0 && n < 1440 ? n : NaN
}

/** Expediente da empresa (mesma configuração do chatbot), já sem a pausa de almoço. */
function montarExpediente(chatbotTriage, timezone) {
  const ct = chatbotTriage && typeof chatbotTriage === 'object' ? chatbotTriage : {}
  const base = normalizeBusinessSchedule({ timezone }, { chatbot_triage: ct })
  // Lista vazia é legítima ("abre todos os dias"); o normalizador compartilhado a troca por fim de semana.
  const dias = Array.isArray(ct.diasSemanaDesativados)
    ? ct.diasSemanaDesativados.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : base.diasSemanaDesativados
  let windows = base.windows
  if (ct.almocoAtivo === true) {
    const ini = minutosDe(ct.almocoInicio)
    const fim = minutosDe(ct.almocoFim)
    let pausas = []
    if (Number.isFinite(ini) && Number.isFinite(fim) && ini !== fim) {
      pausas = ini < fim ? [[ini, fim]] : [[ini, 1440], [0, fim]]
    }
    for (const [a, b] of pausas) {
      windows = windows.flatMap((w) => {
        if (b <= w.start || a >= w.end) return [w]
        return [{ start: w.start, end: a }, { start: b, end: w.end }].filter((x) => x.end > x.start)
      })
    }
  }
  return { ...base, enabled: true, timezone, diasSemanaDesativados: dias, windows }
}

const dentroDoExpediente = (instante, expediente) => isBusinessTime(new Date(instante), expediente)

/** Primeiro instante ≥ `instante` dentro do expediente (até 21 dias), ou null. */
function proximoHorarioComercial(instante, expediente) {
  const inicio = toMs(instante)
  if (!Number.isFinite(inicio) || !expediente?.windows?.length) return null
  if (dentroDoExpediente(inicio, expediente)) return new Date(inicio)
  // De 15 em 15 minutos; expediente com janela menor que isso é varrido minuto a minuto.
  const passo = expediente.windows.some((w) => w.end - w.start < 15) ? 1 : 15
  let t = Math.ceil(inicio / MIN_MS) * MIN_MS
  const limite = t + 21 * 24 * 60 * MIN_MS
  while (t <= limite && !dentroDoExpediente(t, expediente)) t += passo * MIN_MS
  if (t > limite) return null
  while (t - MIN_MS >= inicio && dentroDoExpediente(t - MIN_MS, expediente)) t -= MIN_MS
  return new Date(Math.max(t, inicio))
}

/** Quando enviar: minutos corridos; fora do expediente, na próxima abertura. null = nunca abre. */
function calcularProgramacao({ enviadoEm, esperaMin, somenteHorarioComercial, expediente, minimo = null }) {
  let t = toMs(enviadoEm) + Number(esperaMin) * MIN_MS
  if (minimo != null) t = Math.max(t, toMs(minimo))
  return somenteHorarioComercial ? proximoHorarioComercial(t, expediente) : new Date(t)
}

/**
 * Até quando ainda vale enviar: 24 h depois do programado. Se isso cair fora do expediente (sexta no
 * fim da tarde → sábado), vai até 2 h depois da próxima abertura, para não expirar sem chance.
 */
function calcularExpiracao(programadoPara, { somenteHorarioComercial, expediente }) {
  const fim = toMs(programadoPara) + EXPIRA_MS
  if (!somenteHorarioComercial || dentroDoExpediente(fim, expediente)) return new Date(fim)
  const abre = proximoHorarioComercial(fim, expediente)
  return new Date(abre ? abre.getTime() + 2 * 60 * MIN_MS : fim)
}

/** Meia-noite de hoje no fuso da empresa (janela do limite diário). */
function inicioDoDia(instante, timezone) {
  const p = partesNoFuso(toMs(instante), timezone)
  return horarioDeParedeParaUtc({ year: p.year, month: p.month, day: p.day, hour: 0, minute: 0 }, timezone)
}

// ---------------------------------------------------------------------------
// Reconhecimento do envio do orçamento
// ---------------------------------------------------------------------------

const statusDe = (m) => [m?.status, m?.status_mensagem].map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
const algum = (m, conjunto) => statusDe(m).some((s) => conjunto.has(s))
const falhou = (m) => algum(m, STATUS_FALHA)
const foiEnviada = (m) => !falhou(m) && algum(m, STATUS_ENVIADA)
const foiEntregue = (m) => !falhou(m) && algum(m, STATUS_ENTREGUE)

function numeroSemZeros(numero) {
  return String(numero || '').trim().replace(/^0+(?=\d)/, '')
}

/**
 * Esta mensagem de saída É o envio do orçamento `numero`?
 *  - texto/legenda: "Orçamento: 0000045979" (a linha que o resumo do ZapERP gera);
 *  - arquivo: o nome contém o número (com os zeros, ou sem eles se tiver 5+ dígitos — um número
 *    curto casaria por acaso com valores como "5.123,45.pdf").
 */
function mensagemContemOrcamento(msg, numero) {
  const cheio = String(numero || '').trim()
  if (!/^\d+$/.test(cheio)) return false
  const n = numeroSemZeros(cheio)
  if (n === '0' || !msg || String(msg.direcao) !== 'out' || ehFollowup(msg.texto)) return false
  const noTexto = new RegExp(`or[çc]amento\\s*(?:n[ºo°.]{0,2}\\s*)?:?\\s*#?\\s*0*${n}(?![\\d]|[.,]\\d)`, 'i')
  if (noTexto.test(String(msg.texto || ''))) return true
  const arquivo = String(msg.nome_arquivo || '')
  if (!arquivo || cheio.length < 5) return false
  const formas = n.length >= 5 ? [cheio, n] : [cheio]
  return formas.some((x) => new RegExp(`(?<![\\d.,])${x}(?!\\d|[.,]\\d)`).test(arquivo))
}

/** Primeira mensagem CONFIRMADA que levou este orçamento, ou null. */
function acharEnvioDoOrcamento(mensagens, { numero, desde }) {
  const de = toMs(desde) - TOLERANCIA_RELOGIO_MS
  return (
    (mensagens || []).find(
      (m) => m.apagada_para_todos !== true && toMs(m.criado_em) >= de && foiEnviada(m) && mensagemContemOrcamento(m, numero)
    ) || null
  )
}

// ---------------------------------------------------------------------------
// O que aconteceu depois do envio
// ---------------------------------------------------------------------------

/** Qualquer linha recebida do cliente depois do orçamento. Reação também conta (decisão 5). */
function ehRespostaDoCliente(m, { enviadoEm, mensagemOrcamentoId }) {
  if (String(m?.direcao) !== 'in') return false
  const t = toMs(m.criado_em)
  const base = toMs(enviadoEm)
  if (!Number.isFinite(t) || t < base - TOLERANCIA_RELOGIO_MS) return false
  // Histórico antigo importado depois tem id maior, mas horário bem anterior (barrado acima).
  return t > base || Number(m.id) > Number(mensagemOrcamentoId || 0)
}

/**
 * Vendedor retomou a negociação? Só depois da carência, e só fala humana. `ehAutomatica(m)` é
 * injetado (robô, ausência, finalização…). Na dúvida é humana: cancelar é sempre o lado seguro.
 */
function ehRetomadaDoVendedor(m, { enviadoEm, carenciaMin, mensagemOrcamentoId, ehAutomatica }) {
  if (String(m?.direcao) !== 'out') return false
  if (Number(m.id) === Number(mensagemOrcamentoId)) return false
  if (String(m.tipo || '') === 'reaction') return false
  if (toMs(m.criado_em) <= toMs(enviadoEm) + Number(carenciaMin || 0) * MIN_MS) return false
  if (m.autor_usuario_id == null && ehFollowup(m.texto)) return false
  return !(ehAutomatica && ehAutomatica(m))
}

/** @returns {{tipo:'resposta'|'retomada', mensagem:object}|null} o PRIMEIRO fato relevante */
function avaliarConversa(mensagens, ctx) {
  const ordenadas = [...(mensagens || [])].sort((a, b) => toMs(a.criado_em) - toMs(b.criado_em) || Number(a.id) - Number(b.id))
  for (const m of ordenadas) {
    if (ehRespostaDoCliente(m, ctx)) return { tipo: 'resposta', mensagem: m }
    if (ehRetomadaDoVendedor(m, ctx)) return { tipo: 'retomada', mensagem: m }
  }
  return null
}

// ---------------------------------------------------------------------------
// Mensagem
// ---------------------------------------------------------------------------

const tem = (v) => v != null && String(v).trim() !== ''

function variaveisDesconhecidas(texto) {
  const out = []
  for (const m of String(texto || '').matchAll(/\{([^{}\s]{1,40})\}/g)) {
    if (!VARIAVEIS.includes(m[1].toLowerCase()) && !out.includes(m[0])) out.push(m[0])
  }
  return out
}

/** Texto do gestor validado, ou null para usar o padrão. */
function validarMensagem(texto) {
  if (texto == null) return null
  if (typeof texto !== 'string') throw new FollowupError('Mensagem inválida.')
  const t = texto.replace(INVISIVEIS_RE, '').replace(/\r\n?/g, '\n').trim()
  if (!t) return null
  if (t.length > MAX_MENSAGEM) throw new FollowupError(`A mensagem tem ${t.length} caracteres; o máximo é ${MAX_MENSAGEM}.`)
  const ruins = variaveisDesconhecidas(t)
  if (ruins.length) throw new FollowupError(`Variável não reconhecida: ${ruins.join(', ')}.`)
  if (!/[\p{L}\p{N}]/u.test(t.replace(/\{[^{}\s]{1,40}\}/g, ''))) throw new FollowupError('Escreva um texto além das variáveis.')
  return t
}

const GENERICOS = /^(venda (ao |a )?)?consumidor( final)?$|^cliente( padr[aã]o| avulso| final)?$|^balc[aã]o$|^diversos$/i

/** Nome do contato no WhatsApp primeiro; o do ERP só se não for um cadastro genérico. */
function escolherNomeCliente(...nomes) {
  for (const n of nomes) {
    const s = String(n || '').replace(INVISIVEIS_RE, '').replace(/\s+/g, ' ').trim()
    if (s && /\p{L}/u.test(s) && !GENERICOS.test(s)) return s
  }
  return null
}

/** "JOAO DA SILVA" → "Joao da Silva": o ERP grava em maiúsculas e a mensagem não deve gritar. */
function nomeProprio(nome) {
  const s = String(nome || '').trim()
  if (!s || s !== s.toLocaleUpperCase('pt-BR')) return s
  return s
    .toLocaleLowerCase('pt-BR')
    .split(' ')
    .map((p, i) => (i > 0 && /^(da|de|do|das|dos|e)$/.test(p) ? p : p.charAt(0).toLocaleUpperCase('pt-BR') + p.slice(1)))
    .join(' ')
}

function formatarValor(valor) {
  if (!tem(valor)) return null
  const n = Number(valor)
  if (!Number.isFinite(n)) return null
  return n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/ /g, ' ')
}

/**
 * Troca as variáveis. Nunca deixa `{codigo}` no texto: valor ausente some com a pontuação que o
 * cercava ("Olá, {primeiro_nome_cliente}!" → "Olá!"). Uma passada só: chaves dentro de um nome de
 * contato não são reinterpretadas.
 */
function renderizarMensagem(template, v = {}) {
  let t = tem(template) ? String(template) : MENSAGEM_PADRAO
  const nome = nomeProprio(v.nome_cliente)
  if (!tem(nome)) t = t.replace(/\s*,?\s*\{(?:nome_cliente|primeiro_nome_cliente)\}/gi, '')
  const valores = {
    nome_cliente: nome,
    primeiro_nome_cliente: primeiroNome(nome),
    vendedor: tem(v.vendedor) ? nomeProprio(v.vendedor) : 'nossa equipe',
    numero_orcamento: tem(v.numero_orcamento) ? numeroSemZeros(v.numero_orcamento) : '',
    valor_orcamento: tem(v.valor_orcamento) ? v.valor_orcamento : '',
  }
  return t
    .replace(/\{([^{}\s]{1,40})\}/g, (_, k) => {
      const chave = k.toLowerCase()
      const x = Object.prototype.hasOwnProperty.call(valores, chave) ? valores[chave] : ''
      return tem(x) ? String(x).replace(INVISIVEIS_RE, '').replace(/[\r\n]+/g, ' ').trim() : ''
    })
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([,.!?;:])/g, '$1')
    .replace(/^[\s,;:]+/, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ---------------------------------------------------------------------------
// Validação de configuração
// ---------------------------------------------------------------------------

function validarInteiro(campo, valor, rotulo) {
  const [min, max] = LIMITES[campo]
  const n = typeof valor === 'string' && valor.trim() !== '' ? Number(valor) : valor
  if (!Number.isInteger(n) || n < min || n > max) throw new FollowupError(`${rotulo} deve ser um número inteiro entre ${min} e ${max}.`)
  return n
}

module.exports = {
  MIN_MS,
  toMs,
  montarExpediente,
  dentroDoExpediente,
  proximoHorarioComercial,
  calcularProgramacao,
  calcularExpiracao,
  inicioDoDia,
  falhou,
  foiEnviada,
  foiEntregue,
  numeroSemZeros,
  mensagemContemOrcamento,
  acharEnvioDoOrcamento,
  ehRespostaDoCliente,
  ehRetomadaDoVendedor,
  avaliarConversa,
  variaveisDesconhecidas,
  validarMensagem,
  escolherNomeCliente,
  nomeProprio,
  formatarValor,
  renderizarMensagem,
  validarInteiro,
}
