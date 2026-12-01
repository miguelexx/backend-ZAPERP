'use strict'

/**
 * Smart Status — regras PURAS (sem banco, sem relógio implícito): janelas de horário no fuso
 * da empresa, montagem da mensagem e validação de entrada.
 */

const { normalizarHorario } = require('../rankingGamificado/rankingRegras')
const { INVISIVEIS_RE } = require('../../helpers/respostaAusenciaMarcador')
const {
  TIPOS,
  TIPO_IDS,
  CORES_PERSONALIZADA,
  MENSAGENS_PADRAO,
  VARIAVEIS,
  MAX_MENSAGEM,
  MAX_ROTULO,
  MAX_DURACAO_MIN,
  MIN_JANELA_MIN,
  MAX_JANELA_MIN,
  DisponibilidadeError,
} = require('./constantes')

const DIA_MS = 24 * 60 * 60 * 1000
const MIN_MS = 60 * 1000
const FUSO_PADRAO = 'America/Sao_Paulo'

// Intl.DateTimeFormat é caro de construir (~75 µs): um por fuso, para o agendador e os relatórios
// não ocuparem o processo que também recebe os webhooks.
const formatadores = new Map()
function formatador(timezone) {
  let f = formatadores.get(timezone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    formatadores.set(timezone, f)
  }
  return f
}

/** Data/hora de parede de um instante num fuso IANA. */
function partesNoFuso(instanteMs, timezone) {
  const p = {}
  for (const { type, value } of formatador(timezone).formatToParts(new Date(instanteMs))) p[type] = value
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day), hour: Number(p.hour) % 24, minute: Number(p.minute) }
}

/** Horário de parede → instante UTC (converge em fusos com horário de verão). */
function horarioDeParedeParaUtc({ year, month, day, hour, minute }, timezone) {
  const alvo = Date.UTC(year, month - 1, day, hour, minute)
  let palpite = alvo
  for (let i = 0; i < 3; i += 1) {
    const p = partesNoFuso(palpite, timezone)
    const diff = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - alvo
    if (diff === 0) break
    palpite -= diff
  }
  return new Date(palpite)
}

/** Instante em ms. Timestamp do Postgres SEM fuso é UTC (convenção do banco). */
function toMs(valor) {
  if (valor == null || valor === '') return NaN
  if (valor instanceof Date) return valor.getTime()
  if (typeof valor === 'number') return valor
  let s = String(valor).trim()
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s) && !/(Z|[+-]\d{2}:?\d{2}|[+-]\d{2})$/i.test(s)) {
    s = `${s.replace(' ', 'T')}Z`
  }
  return new Date(s).getTime()
}

function minutosDoHorario(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number)
  return h * 60 + m
}

/** Duração da janela em minutos, considerando virada da meia-noite. */
function duracaoJanelaMin(inicio, fim) {
  const d = minutosDoHorario(fim) - minutosDoHorario(inicio)
  return d > 0 ? d : d + 24 * 60
}

function chaveData({ year, month, day }) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/**
 * Janelas de almoço em torno de `agora` (ontem, hoje e amanhã no fuso da empresa).
 * A chave usa a DATA em que a janela começa: mudar o horário no mesmo dia não cria outra.
 * `diasAdiante` só cresce para EXIBIR o próximo almoço (na sexta à noite ele é na segunda); as
 * decisões do agendador usam sempre o padrão.
 * @returns {Array<{chave: string, inicio: Date, fim: Date}>} em ordem
 */
function janelasProximas(horarios, agora, timezone = FUSO_PADRAO, diasAdiante = 1) {
  const porDia = new Map()
  for (const h of horarios || []) {
    if (!h || h.ativo === false) continue
    const inicio = normalizarHorario(h.inicio)
    const fim = normalizarHorario(h.fim)
    if (!inicio || !fim || inicio === fim) continue
    porDia.set(Number(h.dia_semana), { inicio, fim })
  }
  if (porDia.size === 0) return []
  const hoje = partesNoFuso(agora.getTime(), timezone)
  const base = Date.UTC(hoje.year, hoje.month - 1, hoje.day)
  const out = []
  for (let desloc = -1; desloc <= diasAdiante; desloc += 1) {
    const d = new Date(base + desloc * DIA_MS)
    const regra = porDia.get(d.getUTCDay())
    if (!regra) continue
    const data = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
    const [hi, mi] = regra.inicio.split(':').map(Number)
    const inicio = horarioDeParedeParaUtc({ ...data, hour: hi, minute: mi }, timezone)
    const viraDia = minutosDoHorario(regra.fim) <= minutosDoHorario(regra.inicio)
    const fimDia = viraDia ? new Date(d.getTime() + DIA_MS) : d
    const [hf, mf] = regra.fim.split(':').map(Number)
    const fim = horarioDeParedeParaUtc(
      { year: fimDia.getUTCFullYear(), month: fimDia.getUTCMonth() + 1, day: fimDia.getUTCDate(), hour: hf, minute: mf },
      timezone
    )
    out.push({ chave: `almoco:${chaveData(data)}`, inicio, fim })
  }
  return out
}

/** Janela em andamento neste instante ([inicio, fim)), ou null. */
function janelaAtual(horarios, agora, timezone) {
  const t = agora.getTime()
  return janelasProximas(horarios, agora, timezone).find((j) => j.inicio.getTime() <= t && t < j.fim.getTime()) || null
}

/** Próxima janela que ainda não começou, ou null. */
function proximaJanela(horarios, agora, timezone) {
  const t = agora.getTime()
  return janelasProximas(horarios, agora, timezone).find((j) => j.inicio.getTime() > t) || null
}

function formatarHora(instante, timezone = FUSO_PADRAO) {
  const ms = toMs(instante)
  if (!Number.isFinite(ms)) return null
  const p = partesNoFuso(ms, timezone)
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
}

function formatarData(instante, timezone = FUSO_PADRAO) {
  const ms = toMs(instante)
  if (!Number.isFinite(ms)) return null
  const p = partesNoFuso(ms, timezone)
  return `${String(p.day).padStart(2, '0')}/${String(p.month).padStart(2, '0')}`
}

// ---------------------------------------------------------------------------
// Mensagem
// ---------------------------------------------------------------------------

function primeiroNome(nome) {
  return String(nome || '').trim().split(/\s+/)[0] || ''
}

function tem(x) {
  return x != null && String(x).trim() !== ''
}

function variaveisDesconhecidas(texto) {
  const out = []
  for (const m of String(texto || '').matchAll(/\{([^{}\s]{1,40})\}/g)) {
    const nome = m[1].toLowerCase()
    if (!VARIAVEIS.includes(nome) && !out.includes(m[0])) out.push(m[0])
  }
  return out
}

/**
 * Troca as variáveis pelos valores. Nunca deixa `{codigo}` no texto: valor ausente vira uma
 * alternativa legível ("em breve", "nossa equipe") ou some junto com a pontuação que o cercava
 * ("Olá, {nome_cliente}!" → "Olá!"). Uma passada só: chaves dentro do nome do cliente não são
 * reinterpretadas.
 */
function renderizarMensagem(template, v = {}) {
  let t = String(template || '')

  // Sem hora/data de retorno: troca a expressão inteira, para não sobrar "às em breve".
  // (sem \b: "à" não é caractere de palavra no RegExp do JavaScript)
  if (!tem(v.hora_retorno)) {
    t = t.replace(/(^|\s)(?:por volta d[aeo]s?\s+|a partir d[aeo]s?\s+|às\s+|as\s+|à\s+)?\{hora_retorno\}/gi, '$1em breve')
    t = t.replace(/\{hora_retorno\}/gi, 'em breve')
  }
  if (!tem(v.data_retorno)) {
    t = t.replace(/(^|\s)(?:no dia\s+|em\s+|dia\s+|no\s+)?\{data_retorno\}/gi, '$1em breve')
    t = t.replace(/\{data_retorno\}/gi, 'em breve')
  }
  if (!tem(v.nome_cliente)) {
    t = t.replace(/\s*,?\s*\{(?:nome_cliente|primeiro_nome_cliente)\}/gi, '')
  }

  const temAtendente = tem(v.nome_atendente)
  const valores = {
    nome_cliente: v.nome_cliente,
    primeiro_nome_cliente: primeiroNome(v.nome_cliente),
    nome_atendente: temAtendente ? v.nome_atendente : 'nossa equipe',
    primeiro_nome_atendente: temAtendente ? primeiroNome(v.nome_atendente) : 'nossa equipe',
    departamento: tem(v.departamento) ? v.departamento : 'nossa equipe',
    hora_retorno: v.hora_retorno,
    data_retorno: v.data_retorno,
    motivo_ausencia: tem(v.motivo_ausencia) ? v.motivo_ausencia : 'uma ausência temporária',
    nome_empresa: tem(v.nome_empresa) ? v.nome_empresa : 'nossa empresa',
  }
  t = t.replace(/\{([^{}\s]{1,40})\}/g, (_, nome) => {
    const chave = nome.toLowerCase()
    const valor = Object.prototype.hasOwnProperty.call(valores, chave) ? valores[chave] : ''
    // Quebra de linha e invisíveis vindos de nome de contato não entram na mensagem.
    return tem(valor) ? String(valor).replace(INVISIVEIS_RE, '').replace(/[\r\n]+/g, ' ').trim() : ''
  })
  return t
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([,.!?;:])/g, '$1')
    .replace(/^[\s,;:]+/, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Texto a usar: pessoal (se permitido) → padrão da empresa → padrão do sistema. */
function escolherTemplate(tipo, { pessoal, config } = {}) {
  const t = TIPO_IDS.includes(tipo) ? tipo : 'indisponivel'
  const proprio = config?.permite_mensagens_proprias !== false ? String(pessoal?.texto || '').trim() : ''
  if (proprio) return { texto: proprio, fonte: 'pessoal' }
  const empresa = String(config?.mensagens?.[t] || '').trim()
  if (empresa) return { texto: empresa, fonte: 'empresa' }
  return { texto: MENSAGENS_PADRAO[t], fonte: 'sistema' }
}

/** Mensagem final pronta para envio; nunca vazia. */
function montarMensagem(tipo, { pessoal, config, variaveis } = {}) {
  const { texto } = escolherTemplate(tipo, { pessoal, config })
  const pronta = renderizarMensagem(texto, variaveis)
  if (pronta.length >= 2) return pronta.slice(0, 3500)
  return renderizarMensagem(MENSAGENS_PADRAO[tipo] || MENSAGENS_PADRAO.indisponivel, variaveis)
}

// ---------------------------------------------------------------------------
// Validação
// ---------------------------------------------------------------------------

function validarTipo(tipo) {
  const t = String(tipo || '').trim().toLowerCase()
  if (!TIPO_IDS.includes(t)) throw new DisponibilidadeError('Tipo de ausência inválido.')
  return t
}

function validarTextoMensagem(texto, rotulo = 'mensagem') {
  if (texto == null) return null
  if (typeof texto !== 'string') throw new DisponibilidadeError(`Texto inválido em ${rotulo}.`)
  const t = texto.replace(INVISIVEIS_RE, '').trim()
  if (!t) return null
  if (t.length > MAX_MENSAGEM) {
    throw new DisponibilidadeError(`A ${rotulo} tem ${t.length} caracteres; o máximo é ${MAX_MENSAGEM}.`)
  }
  const desconhecidas = variaveisDesconhecidas(t)
  if (desconhecidas.length) {
    throw new DisponibilidadeError(`Variável não reconhecida em ${rotulo}: ${desconhecidas.join(', ')}.`)
  }
  return t
}

function validarCor(cor) {
  if (cor == null || cor === '') return null
  const c = String(cor).trim().toLowerCase()
  if (!CORES_PERSONALIZADA.includes(c)) throw new DisponibilidadeError('Cor inválida para a ausência personalizada.')
  return c
}

function validarRotulo(rotulo) {
  if (rotulo == null) return null
  const r = String(rotulo).replace(INVISIVEIS_RE, '').replace(/\s+/g, ' ').trim()
  if (!r) return null
  if (r.length > MAX_ROTULO) throw new DisponibilidadeError(`O nome da ausência tem no máximo ${MAX_ROTULO} caracteres.`)
  return r
}

const DIAS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado']

function validarHorarios(lista) {
  if (!Array.isArray(lista)) throw new DisponibilidadeError('Horários inválidos.')
  const vistos = new Map()
  for (const h of lista) {
    const dia = h?.dia_semana == null || h.dia_semana === '' ? NaN : Number(h.dia_semana)
    if (!Number.isInteger(dia) || dia < 0 || dia > 6) throw new DisponibilidadeError('Dia da semana inválido.')
    if (vistos.has(dia)) throw new DisponibilidadeError(`O horário de ${DIAS[dia]} foi enviado duas vezes.`)
    const inicio = normalizarHorario(h.inicio)
    const fim = normalizarHorario(h.fim)
    if (!inicio || !fim) throw new DisponibilidadeError(`Horário inválido em ${DIAS[dia]}. Use o formato HH:MM.`)
    if (inicio === fim) throw new DisponibilidadeError(`Em ${DIAS[dia]}, o início e o término são iguais.`)
    const dur = duracaoJanelaMin(inicio, fim)
    if (dur < MIN_JANELA_MIN) {
      throw new DisponibilidadeError(`Em ${DIAS[dia]}, o intervalo precisa ter pelo menos ${MIN_JANELA_MIN} minutos.`)
    }
    if (dur > MAX_JANELA_MIN) {
      throw new DisponibilidadeError(`Em ${DIAS[dia]}, o intervalo passa de ${MAX_JANELA_MIN / 60} horas. Confira o início e o término.`)
    }
    vistos.set(dia, { dia_semana: dia, ativo: h.ativo !== false, inicio, fim })
  }
  return [...vistos.values()].sort((a, b) => a.dia_semana - b.dia_semana)
}

/** `retorno_previsto` (ISO) ou `duracao_min` → Date; null = sem previsão. */
function resolverRetorno({ retorno_previsto, duracao_min } = {}, agora = new Date()) {
  if (duracao_min != null && duracao_min !== '') {
    const n = Number(duracao_min)
    if (!Number.isInteger(n) || n < 1 || n > MAX_DURACAO_MIN) throw new DisponibilidadeError('Duração inválida.')
    return new Date(agora.getTime() + n * MIN_MS)
  }
  if (retorno_previsto == null || retorno_previsto === '') return null
  const ms = toMs(retorno_previsto)
  if (!Number.isFinite(ms)) throw new DisponibilidadeError('Horário de retorno inválido.')
  if (ms <= agora.getTime()) throw new DisponibilidadeError('O horário de retorno precisa ser no futuro.')
  if (ms - agora.getTime() > MAX_DURACAO_MIN * MIN_MS) {
    throw new DisponibilidadeError('O retorno pode ser no máximo daqui a 7 dias.')
  }
  return new Date(ms)
}

/**
 * Retorno automático já vencido = a pessoa JÁ voltou para todos os efeitos, mesmo que o agendador
 * ainda não tenha passado (até 30 s) ou estivesse fora do ar.
 */
function sessaoVencida(sessao, agora = new Date()) {
  if (!sessao || sessao.retorno_automatico === false) return false
  const retorno = toMs(sessao.retorno_previsto)
  return Number.isFinite(retorno) && retorno <= agora.getTime()
}

/** Minutos de sobreposição entre [a1,a2) e [b1,b2). */
function sobreposicaoMin(a1, a2, b1, b2) {
  const ini = Math.max(toMs(a1), toMs(b1))
  const fim = Math.min(toMs(a2), toMs(b2))
  return Number.isFinite(ini) && Number.isFinite(fim) && fim > ini ? (fim - ini) / MIN_MS : 0
}

function rotuloDoTipo(tipo, rotulo) {
  if (tipo === 'personalizada' && rotulo) return rotulo
  return TIPOS[tipo]?.rotulo || 'Ausente'
}

module.exports = {
  FUSO_PADRAO,
  toMs,
  partesNoFuso,
  horarioDeParedeParaUtc,
  sessaoVencida,
  duracaoJanelaMin,
  janelasProximas,
  janelaAtual,
  proximaJanela,
  formatarHora,
  formatarData,
  primeiroNome,
  variaveisDesconhecidas,
  renderizarMensagem,
  escolherTemplate,
  montarMensagem,
  validarTipo,
  validarTextoMensagem,
  validarCor,
  validarRotulo,
  validarHorarios,
  resolverRetorno,
  sobreposicaoMin,
  rotuloDoTipo,
}
