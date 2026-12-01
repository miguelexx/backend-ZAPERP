'use strict'

/**
 * Smart Status — histórico, exportação CSV e indicadores COMPLEMENTARES.
 * Só lê as tabelas `disponibilidade_*`: não recalcula nem altera nenhum indicador existente.
 */

const supabase = require('../../config/supabase')
const { fusoDaEmpresa } = require('./fuso')
const { businessMinutesBetween, normalizeBusinessSchedule } = require('../../helpers/businessSchedule')
const { TIPOS, TIPO_IDS, DisponibilidadeError } = require('./constantes')
const { cid, lerConfig } = require('./gate')
const { toMs, formatarHora, rotuloDoTipo, sobreposicaoMin, horarioDeParedeParaUtc, partesNoFuso } = require('./regras')
const { lancarSeNaoInstalado } = require('./configService')
const { SESSAO_COLS, iso } = require('./sessaoService')
const { ehAdmin, listarUsuarios, usuariosNoEscopo, permissoesDisponibilidade } = require('./acesso')
const { exigirPermissao } = require('./painelService')

const DIA_MS = 86400000
const MAX_PERIODO_DIAS = 366
const MAX_LINHAS_EXPORT = 20000
const MOTIVOS = {
  retorno_manual: 'Retorno do atendente',
  retorno_automatico: 'Retorno automático',
  encerrada_gestor: 'Finalizada pelo gestor',
  troca_status: 'Troca de status',
  funcionalidade_desativada: 'Funcionalidade desativada',
  usuario_desativado: 'Usuário desativado',
}
const ORIGENS = { manual: 'Manual', automatica: 'Automática', gestor: 'Gestor' }

/** 'YYYY-MM-DD' no fuso da empresa → [de, ate) em UTC. Padrão: últimos 7 dias. */
function resolverPeriodo({ de, ate } = {}, timezone, agora = new Date()) {
  const ler = (v) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || '').trim())
    if (!m) return null
    const p = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day))
    return d.getUTCMonth() + 1 === p.month && d.getUTCDate() === p.day ? p : null
  }
  const hoje = partesNoFuso(agora.getTime(), timezone)
  const deslocar = (p, dias) => {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day) + dias * DIA_MS)
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
  }
  if (de && !ler(de)) throw new DisponibilidadeError('Data inicial inválida.')
  if (ate && !ler(ate)) throw new DisponibilidadeError('Data final inválida.')
  const fim = ler(ate) || hoje
  const ini = ler(de) || deslocar(fim, -6)
  const deUtc = horarioDeParedeParaUtc({ ...ini, hour: 0, minute: 0 }, timezone)
  const ateUtc = horarioDeParedeParaUtc({ ...deslocar(fim, 1), hour: 0, minute: 0 }, timezone)
  if (ateUtc <= deUtc) throw new DisponibilidadeError('A data final precisa ser igual ou posterior à inicial.')
  if (ateUtc - deUtc > MAX_PERIODO_DIAS * DIA_MS) throw new DisponibilidadeError('O período máximo é de 1 ano.')
  return { de: deUtc, ate: ateUtc }
}

/** Filtros → ids permitidos. Admin sem filtro = null (inclui quem já saiu da empresa). */
async function resolverAlcance(user, filtros) {
  const escopo = await usuariosNoEscopo(user, { somenteAtivos: false })
  const usuarioId = filtros.usuario_id ? Number(filtros.usuario_id) : null
  if (filtros.usuario_id && !escopo.some((u) => u.id === usuarioId)) {
    throw new DisponibilidadeError('Atendente não encontrado.', 404, 'ATENDENTE_NAO_ENCONTRADO')
  }
  if (usuarioId) return [usuarioId]
  return ehAdmin(user.perfil) ? null : escopo.map((u) => u.id)
}

function aplicarFiltros(q, { company_id, periodo, ids, filtros }) {
  let out = q.eq('company_id', company_id).gte('inicio', periodo.de.toISOString()).lt('inicio', periodo.ate.toISOString())
  if (ids) out = out.in('usuario_id', ids.length ? ids : [-1])
  if (filtros.tipo) {
    if (!TIPO_IDS.includes(filtros.tipo)) throw new DisponibilidadeError('Tipo de ausência inválido.')
    out = out.eq('tipo', filtros.tipo)
  }
  if (filtros.departamento_id) {
    const d = Number(filtros.departamento_id)
    if (!Number.isInteger(d) || d <= 0) throw new DisponibilidadeError('Departamento inválido.')
    out = out.eq('departamento_id', d)
  }
  return out
}

function formatarLinha(s, nomes, agora) {
  const fim = s.fim ? toMs(s.fim) : agora.getTime()
  return {
    id: Number(s.id),
    usuario_id: s.usuario_id != null ? Number(s.usuario_id) : null,
    usuario_nome: s.usuario_nome || nomes.get(Number(s.usuario_id)) || 'Atendente removido',
    departamento_nome: s.departamento_nome || null,
    tipo: s.tipo,
    tipo_rotulo: rotuloDoTipo(s.tipo, s.rotulo),
    cor: s.tipo === 'personalizada' ? s.cor || 'ciano' : TIPOS[s.tipo]?.cor,
    origem: s.origem,
    origem_rotulo: ORIGENS[s.origem] || s.origem,
    status: s.status,
    inicio: iso(s.inicio),
    retorno_previsto: iso(s.retorno_previsto),
    fim: iso(s.fim),
    duracao_min: Math.max(0, Math.round((fim - toMs(s.inicio)) / 60000)),
    prorrogacoes: Number(s.prorrogacoes) || 0,
    minutos_prorrogados: Number(s.minutos_prorrogados) || 0,
    clientes_mensagens: Number(s.clientes_mensagens) || 0,
    respostas_enviadas: Number(s.respostas_enviadas) || 0,
    motivo_fim: s.motivo_fim ? MOTIVOS[s.motivo_fim] || s.motivo_fim : null,
    iniciado_por: s.iniciado_por ? nomes.get(Number(s.iniciado_por)) || 'Usuário' : 'Sistema',
    encerrado_por: s.encerrado_por ? nomes.get(Number(s.encerrado_por)) || 'Usuário' : s.fim ? 'Sistema' : null,
  }
}

/** Sessão em andamento ainda não tem os totais congelados: conta ao vivo. */
async function completarEmAndamento(company_id, linhas) {
  const ativas = linhas.filter((l) => l.status === 'ativa')
  for (const l of ativas) {
    const [a, r] = await Promise.all([
      supabase.from('disponibilidade_atendimentos').select('id', { count: 'exact', head: true }).eq('company_id', company_id).eq('sessao_id', l.id),
      supabase
        .from('disponibilidade_respostas')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', company_id)
        .eq('sessao_id', l.id)
        .in('estado', ['enviada', 'incerta']),
    ])
    l.clientes_mensagens = Number(a.count) || 0
    l.respostas_enviadas = Number(r.count) || 0
  }
  return linhas
}

async function contexto(user, filtros, permissao) {
  const perms = await permissoesDisponibilidade(user)
  exigirPermissao(perms, 'historico')
  if (permissao) exigirPermissao(perms, permissao)
  const company_id = cid(user.company_id)
  const { timezone, timezone_label } = await fusoDaEmpresa(company_id)
  const periodo = resolverPeriodo(filtros, timezone)
  const ids = await resolverAlcance(user, filtros)
  const nomes = new Map((await listarUsuarios(company_id, { somenteAtivos: false })).map((u) => [u.id, u.nome]))
  return { company_id, timezone, timezone_label, periodo, ids, nomes }
}

async function listarHistorico(user, filtros = {}) {
  const c = await contexto(user, filtros)
  const porPagina = Math.max(5, Math.min(100, Number(filtros.por_pagina) || 20))
  const pagina = Math.max(1, Number(filtros.pagina) || 1)
  const q = supabase.from('disponibilidade_sessoes').select(SESSAO_COLS, { count: 'exact' })
  const { data, error, count } = await aplicarFiltros(q, { ...c, filtros })
    .order('inicio', { ascending: false })
    .order('id', { ascending: false })
    .range((pagina - 1) * porPagina, pagina * porPagina - 1)
  if (error) lancarSeNaoInstalado(error)
  const agora = new Date()
  const itens = await completarEmAndamento(c.company_id, (data || []).map((s) => formatarLinha(s, c.nomes, agora)))
  return { itens, total: Number(count) || 0, pagina, por_pagina: porPagina, fuso: { timezone: c.timezone, timezone_label: c.timezone_label } }
}

async function lerTodas(c, filtros) {
  const linhas = []
  for (let de = 0; de < MAX_LINHAS_EXPORT; de += 1000) {
    const { data, error } = await aplicarFiltros(supabase.from('disponibilidade_sessoes').select(SESSAO_COLS), { ...c, filtros })
      .order('inicio', { ascending: false })
      .order('id', { ascending: false })
      .range(de, de + 999)
    if (error) lancarSeNaoInstalado(error)
    linhas.push(...(data || []))
    if ((data || []).length < 1000) break
  }
  return linhas
}

/** Devolve o controle ao event loop: o mesmo processo recebe os webhooks. */
const respirar = () => new Promise((r) => setImmediate(r))

function dataHora(v, timezone) {
  const ms = toMs(v)
  if (!Number.isFinite(ms)) return ''
  const p = partesNoFuso(ms, timezone)
  return `${String(p.day).padStart(2, '0')}/${String(p.month).padStart(2, '0')}/${p.year} ${formatarHora(ms, timezone)}`
}

async function exportarCsv(user, filtros = {}) {
  const { toCsv } = require('../../helpers/disparoCsvExportHelper')
  const c = await contexto(user, filtros, 'exportar')
  const agora = new Date()
  const { data: emp } = await supabase.from('empresas').select('nome').eq('id', c.company_id).maybeSingle()
  const linhas = await completarEmAndamento(c.company_id, (await lerTodas(c, filtros)).map((s) => formatarLinha(s, c.nomes, agora)))
  const rows = []
  for (const [i, l] of linhas.entries()) {
    if (i % 500 === 499) await respirar()
    const inicio = dataHora(l.inicio, c.timezone)
    rows.push({
      empresa: emp?.nome || '',
      ...l,
      data: inicio.slice(0, 10),
      inicio,
      retorno_previsto: dataHora(l.retorno_previsto, c.timezone),
      fim: l.fim ? dataHora(l.fim, c.timezone) : 'Em andamento',
    })
  }
  return toCsv(rows, [
    { key: 'empresa', label: 'Empresa' },
    { key: 'usuario_nome', label: 'Atendente' },
    { key: 'departamento_nome', label: 'Departamento' },
    { key: 'tipo_rotulo', label: 'Tipo de ausência' },
    { key: 'data', label: 'Data' },
    { key: 'inicio', label: 'Início' },
    { key: 'retorno_previsto', label: 'Retorno previsto' },
    { key: 'fim', label: 'Retorno efetivo' },
    { key: 'duracao_min', label: 'Duração (min)' },
    { key: 'origem_rotulo', label: 'Ativação' },
    { key: 'iniciado_por', label: 'Iniciada por' },
    { key: 'encerrado_por', label: 'Encerrada por' },
    { key: 'prorrogacoes', label: 'Prorrogações' },
    { key: 'minutos_prorrogados', label: 'Minutos prorrogados' },
    { key: 'clientes_mensagens', label: 'Clientes que escreveram' },
    { key: 'respostas_enviadas', label: 'Respostas automáticas' },
    { key: 'motivo_fim', label: 'Motivo do encerramento' },
  ])
}

async function lerAtendimentos(c, sessaoIds) {
  const out = []
  for (let i = 0; i < sessaoIds.length; i += 100) {
    for (let de = 0; ; de += 1000) {
      const { data, error } = await supabase
        .from('disponibilidade_atendimentos')
        .select('sessao_id, usuario_id, conversa_id, primeira_msg_em, resolvida_em, resolvida_motivo')
        .eq('company_id', c.company_id)
        .in('sessao_id', sessaoIds.slice(i, i + 100))
        .order('id', { ascending: true })
        .range(de, de + 999)
      if (error) lancarSeNaoInstalado(error)
      out.push(...(data || []))
      if ((data || []).length < 1000) break
    }
  }
  return out
}

function media(v) {
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null
}

/**
 * Indicadores complementares. "Tempo disponível" = horário comercial da empresa no período,
 * menos o que cada pessoa passou em ausência dentro dele.
 */
async function indicadores(user, filtros = {}) {
  const c = await contexto(user, filtros)
  const agora = new Date()
  const fimPeriodo = new Date(Math.min(c.periodo.ate.getTime(), agora.getTime()))
  const sessoes = await lerTodas(c, filtros)
  const ats = await lerAtendimentos(c, sessoes.map((s) => Number(s.id)))
  const config = await lerConfig(c.company_id)

  // Mesmo horário comercial do SLA (ia_config.chatbot_triage), no fuso da empresa.
  let agenda = null
  try {
    const { loadIaConfig } = require('../atendimentoSemResposta/config')
    agenda = normalizeBusinessSchedule({ timezone: c.timezone }, await loadIaConfig(c.company_id))
  } catch (e) {
    console.warn('[disponibilidade] horário comercial:', e?.message || e)
  }
  const expedienteMin = fimPeriodo > c.periodo.de && agenda ? businessMinutesBetween(c.periodo.de, fimPeriodo, agenda) : null

  const escopo = (await usuariosNoEscopo(user)).filter((u) => {
    if (c.ids && !c.ids.includes(u.id)) return false
    return !filtros.departamento_id || u.departamentos.some((d) => d.id === Number(filtros.departamento_id))
  })
  const porUsuario = new Map(
    escopo.map((u) => [u.id, { id: u.id, nome: u.nome, departamentos: u.departamentos, ausencia_min: 0, ausencia_expediente_min: 0, sessoes: 0, clientes: 0, respostas: 0, retornos: [], esperas: [], ajustadas: [] }])
  )

  const linhas = await completarEmAndamento(c.company_id, sessoes.map((s) => formatarLinha(s, c.nomes, agora)))
  const sessaoPorId = new Map(linhas.map((l) => [l.id, l]))
  for (const [i, l] of linhas.entries()) {
    if (i % 200 === 199) await respirar()
    const u = porUsuario.get(l.usuario_id)
    if (!u) continue
    u.sessoes += 1
    u.ausencia_min += l.duracao_min
    u.clientes += l.clientes_mensagens
    u.respostas += l.respostas_enviadas
    if (agenda) u.ausencia_expediente_min += businessMinutesBetween(new Date(l.inicio), l.fim ? new Date(l.fim) : agora, agenda)
  }
  for (const a of ats) {
    const u = porUsuario.get(Number(a.usuario_id))
    const s = sessaoPorId.get(Number(a.sessao_id))
    if (!u || !s || a.resolvida_motivo !== 'respondida') continue
    const espera = (toMs(a.resolvida_em) - toMs(a.primeira_msg_em)) / 60000
    if (!(espera >= 0)) continue
    // Espera REAL do cliente: sempre registrada por inteiro.
    u.esperas.push(espera)
    u.ajustadas.push(Math.max(0, espera - sobreposicaoMin(a.primeira_msg_em, a.resolvida_em, s.inicio, s.fim || agora)))
    if (s.fim && toMs(a.resolvida_em) >= toMs(s.fim)) u.retornos.push((toMs(a.resolvida_em) - toMs(s.fim)) / 60000)
  }

  const pessoas = [...porUsuario.values()]
  const disponivelDe = (u) => (expedienteMin == null ? null : Math.max(0, expedienteMin - u.ausencia_expediente_min))
  const setores = new Map()
  for (const u of pessoas) {
    for (const d of u.departamentos) {
      if (!setores.has(d.id)) setores.set(d.id, { id: d.id, nome: d.nome, atendentes: 0, ausencia_min: 0, disponivel_min: 0 })
      const s = setores.get(d.id)
      s.atendentes += 1
      s.ausencia_min += u.ausencia_min
      s.disponivel_min += disponivelDe(u) || 0
    }
  }
  const almocos = linhas.filter((l) => l.tipo === 'almoco' && l.status === 'encerrada').map((l) => l.duracao_min)
  const soma = (k) => pessoas.reduce((n, u) => n + u[k], 0)
  return {
    periodo: { de: c.periodo.de.toISOString(), ate: c.periodo.ate.toISOString() },
    fuso: { timezone: c.timezone, timezone_label: c.timezone_label },
    horario_comercial_indisponivel: expedienteMin == null,
    resumo: {
      tempo_disponivel_min: expedienteMin == null ? null : pessoas.reduce((n, u) => n + disponivelDe(u), 0),
      tempo_ausencia_min: soma('ausencia_min'),
      tempo_medio_almoco_min: media(almocos),
      clientes_aguardaram: soma('clientes'),
      respostas_automaticas: soma('respostas'),
      tempo_medio_retorno_min: media(pessoas.flatMap((u) => u.retornos)),
    },
    sla: {
      considerar_ausencias: config.sla_considerar_ausencias,
      espera_media_real_min: media(pessoas.flatMap((u) => u.esperas)),
      ...(config.sla_considerar_ausencias ? { espera_media_ajustada_min: media(pessoas.flatMap((u) => u.ajustadas)) } : {}),
    },
    departamentos: [...setores.values()]
      .map((s) => ({
        ...s,
        disponivel_min: expedienteMin == null ? null : s.disponivel_min,
        percentual: expedienteMin ? Math.round((s.disponivel_min / (expedienteMin * s.atendentes)) * 1000) / 10 : null,
      }))
      .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')),
    atendentes: pessoas
      .map((u) => ({
        id: u.id,
        nome: u.nome,
        sessoes: u.sessoes,
        ausencia_min: u.ausencia_min,
        disponivel_min: disponivelDe(u),
        clientes: u.clientes,
        respostas: u.respostas,
        retorno_medio_min: media(u.retornos),
        espera_media_real_min: media(u.esperas),
        ...(config.sla_considerar_ausencias ? { espera_media_ajustada_min: media(u.ajustadas) } : {}),
      }))
      .sort((a, b) => b.ausencia_min - a.ausencia_min || a.nome.localeCompare(b.nome, 'pt-BR')),
  }
}

module.exports = { resolverPeriodo, listarHistorico, exportarCsv, indicadores }
