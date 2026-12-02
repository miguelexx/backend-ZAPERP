'use strict'

/**
 * Ranking gamificado — regras PURAS (sem banco, sem relógio implícito).
 *
 * 1) Período: quando termina um ciclo semanal, no fuso da empresa.
 * 2) Atendimento válido: `apurarAtendimentos` (finalizações + respostas humanas → pontos).
 * 3) Classificação: posição de cada atendente a partir dos atendimentos válidos.
 *
 * Até 02/12/2026 cada linha `atendimentos.acao = 'encerrou'` valia 1 (regra do "Finalizadas"
 * da Supervisão): reencerramento de cortesia contava 2×, fechar sem responder contava e a
 * finalização por ausência não contava para ninguém. Doc 42 §"Regra de contagem".
 */

const DIA_MS = 24 * 60 * 60 * 1000
/** Ciclo nunca nasce mais curto que isto: ativar sexta 17h não cria uma "semana" de 1 hora. */
const DURACAO_MINIMA_CICLO_MS = DIA_MS
const HORARIO_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const DIAS_SEMANA = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado']
const WEEKDAY_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function normalizarHorario(valor) {
  const raw = String(valor ?? '').trim()
  const m = raw.match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return null
  const hh = m[1].padStart(2, '0')
  const out = `${hh}:${m[2]}`
  return HORARIO_RE.test(out) ? out : null
}

function normalizarDiaSemana(valor) {
  if (valor === null || valor === undefined || valor === '') return null
  const n = Number(valor)
  return Number.isInteger(n) && n >= 0 && n <= 6 ? n : null
}

function fusoValido(timezone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(0)
    return true
  } catch {
    return false
  }
}

/** Data/hora de parede de um instante num fuso IANA. */
function partesNoFuso(instanteMs, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(new Date(instanteMs))
  const get = (type) => parts.find((p) => p.type === type)?.value || ''
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    weekday: WEEKDAY_EN.indexOf(get('weekday')),
  }
}

/**
 * Converte um horário de parede (no fuso) para o instante UTC.
 * Duas passadas de correção cobrem fusos com horário de verão.
 */
function horarioDeParedeParaUtc({ year, month, day, hour, minute }, timezone) {
  const alvo = Date.UTC(year, month - 1, day, hour, minute)
  let palpite = alvo
  for (let i = 0; i < 3; i += 1) {
    const p = partesNoFuso(palpite, timezone)
    const visto = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
    const diff = visto - alvo
    if (diff === 0) break
    palpite -= diff
  }
  return new Date(palpite)
}

/**
 * Fim do ciclo que começa em `inicio`: a primeira ocorrência de (diaSemana, horario) no fuso
 * que fique a pelo menos `duracaoMinimaMs` do início.
 *
 * - Ciclo semanal contínuo (início = fim anterior, mesma regra) → exatamente 7 dias depois.
 * - Primeiro ciclo após ativar (quarta 10h, regra sexta 18h) → esta sexta 18h.
 * - Ativou sexta 17h → a sexta seguinte (o ciclo não nasce com 1 hora).
 * - Regra mudou para quarta → o próximo ciclo termina na quarta seguinte ao início.
 */
function calcularFimDoCiclo(inicio, { diaSemana, horario }, timezone, { duracaoMinimaMs = DURACAO_MINIMA_CICLO_MS } = {}) {
  const dia = normalizarDiaSemana(diaSemana)
  const hhmm = normalizarHorario(horario)
  if (dia == null) throw new Error('dia_semana inválido')
  if (!hhmm) throw new Error('horario inválido')
  const tz = fusoValido(timezone) ? timezone : 'America/Sao_Paulo'
  const inicioMs = new Date(inicio).getTime()
  if (!Number.isFinite(inicioMs)) throw new Error('inicio inválido')

  const limiteMs = inicioMs + Math.max(0, Number(duracaoMinimaMs) || 0)
  const [hour, minute] = hhmm.split(':').map(Number)
  const base = partesNoFuso(limiteMs, tz)
  const baseDia = Date.UTC(base.year, base.month - 1, base.day)

  for (let i = 0; i <= 8; i += 1) {
    const d = new Date(baseDia + i * DIA_MS)
    if (d.getUTCDay() !== dia) continue
    const candidato = horarioDeParedeParaUtc(
      { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour, minute },
      tz
    )
    if (candidato.getTime() >= limiteMs) return candidato
  }
  // Inalcançável na prática (8 dias sempre contêm o dia da semana); fallback defensivo.
  return new Date(limiteMs + 7 * DIA_MS)
}

/**
 * Classificação a partir das linhas `atendimentos` (já filtradas: empresa, acao='encerrou',
 * janela do ciclo). Linhas sem `de_usuario_id` são ignoradas.
 *
 * Posição "de competição": empatados dividem a posição e a seguinte pula (1, 1, 3).
 * Vencedores = TODOS na 1ª posição com pelo menos 1 atendimento — sem desempate arbitrário.
 * A ordem entre empatados (nome) é só de exibição; não muda a posição.
 *
 * @param {Array<{de_usuario_id:number|null}>} linhas
 * @param {Record<string,string>} nomes  id → nome
 */
function montarClassificacao(linhas, nomes = {}) {
  const totais = new Map()
  const porAusencia = new Map()
  for (const row of linhas || []) {
    const id = Number(row?.de_usuario_id)
    if (!Number.isInteger(id) || id <= 0) continue
    totais.set(id, (totais.get(id) || 0) + 1)
    if (row?.origem === 'ausencia') porAusencia.set(id, (porAusencia.get(id) || 0) + 1)
  }

  const lista = [...totais.entries()].map(([usuario_id, total]) => ({
    usuario_id,
    // Nome com quebra de linha/espaço sobrando no cadastro (ex.: "Suzy\n") vira 1 linha limpa.
    nome: String(nomes[usuario_id] ?? nomes[String(usuario_id)] ?? '').replace(/\s+/g, ' ').trim() || 'Atendente',
    total,
    detalhe: { encerrados: total - (porAusencia.get(usuario_id) || 0), por_ausencia: porAusencia.get(usuario_id) || 0 },
  }))
  lista.sort((a, b) => b.total - a.total || a.nome.localeCompare(b.nome, 'pt-BR') || a.usuario_id - b.usuario_id)

  let posicaoAtual = 0
  let totalAnterior = null
  lista.forEach((item, index) => {
    if (item.total !== totalAnterior) {
      posicaoAtual = index + 1
      totalAnterior = item.total
    }
    item.posicao = posicaoAtual
  })

  const vencedores = lista.filter((item) => item.posicao === 1 && item.total > 0)
  return {
    classificacao: lista,
    vencedores,
    total_vencedor: vencedores.length > 0 ? vencedores[0].total : 0,
    total_atendimentos: lista.reduce((acc, item) => acc + item.total, 0),
  }
}

// ---------------------------------------------------------------------------
// Atendimento válido (regra do ranking desde 02/12/2026 — doc 42 §"Regra de contagem")
// ---------------------------------------------------------------------------

/** Reencerrar a MESMA conversa antes disso = o mesmo atendimento (cliente mandou "obrigado/👍"). */
const JANELA_CONTINUACAO_MS = 30 * 60 * 1000
/**
 * A mensagem de finalização é gravada com `autor_usuario_id` = quem encerrou, logo DEPOIS da
 * linha `encerrou`. Mensagem desse autor até este prazo após o encerramento não é "resposta".
 */
const JANELA_MSG_FINALIZACAO_MS = 15 * 1000

/** Instante (ms). Colunas `timestamp without time zone` (mensagens, historico) são UTC. */
function instanteMs(valor) {
  if (valor instanceof Date) return valor.getTime()
  if (typeof valor === 'number') return valor
  const s = String(valor ?? '').trim()
  if (!s) return NaN
  const temFuso = /[zZ]$|[+-]\d{2}(:?\d{2})?$/.test(s)
  return new Date(temFuso ? s : `${s.replace(' ', 'T')}Z`).getTime()
}

function idPositivo(v) {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * Transforma finalizações + respostas humanas em ATENDIMENTOS VÁLIDOS da janela [inicio, fim).
 *
 * Unidade = episódio de uma conversa terminado por uma finalização (manual ou por ausência).
 * 1) Finalizações da mesma conversa a menos de 30 min uma da outra formam UM atendimento
 *    (reencerramento de cortesia não conta de novo — nem para outra pessoa).
 * 2) O atendimento só conta se algum atendente respondeu o cliente no episódio
 *    (mensagem `out` com autor humano). Fechar "oi", figurinha ou spam sem responder não conta.
 * 3) Crédito: quem fez a última finalização do grupo (ou, na ausência, o atendente que estava
 *    com a conversa) — desde que tenha respondido no episódio. Se não respondeu, vai para quem
 *    respondeu por último (quem de fato atendeu).
 * 4) Pertence à janela do ciclo pela PRIMEIRA finalização do grupo → nunca conta em dois ciclos.
 *
 * Cada finalização da janela recebe exatamente um destino: valido | reencerramento | sem_resposta.
 *
 * @param {object} p
 * @param {Array<{conversa_id:number, em:any, id?:number, origem:'manual'|'ausencia', usuario_id:number|null}>} p.finalizacoes
 *        Inclua as anteriores à janela (lookback): delimitam o episódio e a continuação.
 * @param {Array<{conversa_id:number, autor_usuario_id:number|null, em:any}>} p.respostas mensagens `out`
 * @returns {{ linhas: Array<{de_usuario_id:number, origem:string, conversa_id:number}>,
 *            desconsiderados: { reencerramento:number, sem_resposta:number }, finalizacoes_no_periodo:number }}
 */
function apurarAtendimentos({
  finalizacoes = [],
  respostas = [],
  inicio,
  fim,
  janelaContinuacaoMs = JANELA_CONTINUACAO_MS,
  janelaMsgFinalizacaoMs = JANELA_MSG_FINALIZACAO_MS,
} = {}) {
  const iniMs = instanteMs(inicio)
  const fimMs = instanteMs(fim)
  const porConversa = new Map()
  for (const f of finalizacoes) {
    const conversa = idPositivo(f?.conversa_id)
    const em = instanteMs(f?.em)
    if (!conversa || !Number.isFinite(em)) continue
    const item = { em, id: Number(f.id) || 0, origem: f.origem === 'ausencia' ? 'ausencia' : 'manual', usuario_id: idPositivo(f.usuario_id) }
    if (!porConversa.has(conversa)) porConversa.set(conversa, [])
    porConversa.get(conversa).push(item)
  }
  const respostasPorConversa = new Map()
  for (const r of respostas) {
    const conversa = idPositivo(r?.conversa_id)
    const autor = idPositivo(r?.autor_usuario_id)
    const em = instanteMs(r?.em)
    if (!conversa || !autor || !Number.isFinite(em)) continue
    if (!respostasPorConversa.has(conversa)) respostasPorConversa.set(conversa, [])
    respostasPorConversa.get(conversa).push({ autor, em })
  }

  const linhas = []
  const desconsiderados = { reencerramento: 0, sem_resposta: 0 }
  let finalizacoesNoPeriodo = 0
  const naJanela = (ms) => ms >= iniMs && ms < fimMs

  for (const [conversa, lista] of porConversa) {
    lista.sort((a, b) => a.em - b.em || a.id - b.id)
    const manuais = lista.filter((f) => f.origem === 'manual' && f.usuario_id)
    const resps = (respostasPorConversa.get(conversa) || [])
      // Mensagem de finalização automática do próprio encerramento não é resposta ao cliente.
      .filter((r) => !manuais.some((f) => f.usuario_id === r.autor && r.em >= f.em && r.em - f.em <= janelaMsgFinalizacaoMs))
      .sort((a, b) => a.em - b.em)

    // Agrupa finalizações em sequência (continuação < janela).
    const grupos = []
    for (const f of lista) {
      const atual = grupos[grupos.length - 1]
      if (atual && f.em - atual[atual.length - 1].em < janelaContinuacaoMs) atual.push(f)
      else grupos.push([f])
    }

    grupos.forEach((grupo, gi) => {
      const primeira = grupo[0]
      const ultima = grupo[grupo.length - 1]
      for (const f of grupo.slice(1)) if (naJanela(f.em)) { finalizacoesNoPeriodo += 1; desconsiderados.reencerramento += 1 }
      if (!naJanela(primeira.em)) return
      finalizacoesNoPeriodo += 1

      const anterior = gi > 0 ? grupos[gi - 1][grupos[gi - 1].length - 1].em : -Infinity
      const doEpisodio = resps.filter((r) => r.em > anterior && r.em < ultima.em)
      if (doEpisodio.length === 0) { desconsiderados.sem_resposta += 1; return }

      const responsavel = ultima.usuario_id
      const respondeu = responsavel && doEpisodio.some((r) => r.autor === responsavel)
      const creditado = respondeu ? responsavel : doEpisodio[doEpisodio.length - 1].autor
      linhas.push({ de_usuario_id: creditado, origem: ultima.origem, conversa_id: conversa })
    })
  }

  return { linhas, desconsiderados, finalizacoes_no_periodo: finalizacoesNoPeriodo }
}

function descreverEncerramento(diaSemana, horario) {
  const dia = normalizarDiaSemana(diaSemana)
  const hhmm = normalizarHorario(horario)
  if (dia == null || !hhmm) return ''
  const [h, m] = hhmm.split(':')
  const hora = m === '00' ? `${Number(h)}h` : `${Number(h)}h${m}`
  return `${DIAS_SEMANA[dia]}, às ${hora}`
}

module.exports = {
  DURACAO_MINIMA_CICLO_MS,
  DIAS_SEMANA,
  normalizarHorario,
  normalizarDiaSemana,
  fusoValido,
  partesNoFuso,
  horarioDeParedeParaUtc,
  calcularFimDoCiclo,
  montarClassificacao,
  apurarAtendimentos,
  instanteMs,
  JANELA_CONTINUACAO_MS,
  JANELA_MSG_FINALIZACAO_MS,
  descreverEncerramento,
}
