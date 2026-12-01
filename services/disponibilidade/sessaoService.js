'use strict'

/**
 * Smart Status — sessões de ausência: abrir, prorrogar, mudar o retorno e encerrar.
 *
 * Invariantes (garantidas no banco, não em memória):
 *  - no máximo UMA sessão ativa por atendente (índice único parcial);
 *  - só a primeira chamada encerra (função `disponibilidade_encerrar`);
 *  - o almoço programado de um dia inicia sozinho no máximo uma vez (`disponibilidade_periodos`).
 */

const supabase = require('../../config/supabase')
const { fusoDaEmpresa } = require('./fuso')
const { TIPOS, EVENTOS, MAX_PRORROGACAO_MIN, MAX_DURACAO_MIN, DisponibilidadeError } = require('./constantes')
const { cid } = require('./gate')
const { toMs, janelaAtual, janelasProximas, validarTipo, validarRotulo, validarCor, resolverRetorno, rotuloDoTipo } = require('./regras')
const { auditar, emitirUsuario, emitirEmpresa } = require('./suporte')
const { carregarAtendente, lancarSeNaoInstalado } = require('./configService')
const { listarUsuarios } = require('./acesso')

const SESSAO_COLS =
  'id, company_id, usuario_id, usuario_nome, departamento_id, departamento_nome, tipo, rotulo, cor, origem, status, chave_periodo, inicio, retorno_previsto, retorno_automatico, retorno_ajustado, fim, motivo_fim, iniciado_por, encerrado_por, prorrogacoes, minutos_prorrogados, clientes_mensagens, respostas_enviadas, aviso_retorno_em, retorno_visto_em'

const MIN_MS = 60 * 1000

function iso(v) {
  const ms = toMs(v)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function formatarSessao(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    usuario_id: row.usuario_id != null ? Number(row.usuario_id) : null,
    tipo: row.tipo,
    rotulo: rotuloDoTipo(row.tipo, row.rotulo),
    cor: row.tipo === 'personalizada' ? row.cor || 'ciano' : TIPOS[row.tipo]?.cor || 'cinza',
    origem: row.origem,
    status: row.status,
    inicio: iso(row.inicio),
    retorno_previsto: iso(row.retorno_previsto),
    retorno_automatico: row.retorno_automatico !== false,
    fim: iso(row.fim),
    motivo_fim: row.motivo_fim || null,
    prorrogacoes: Number(row.prorrogacoes) || 0,
    minutos_prorrogados: Number(row.minutos_prorrogados) || 0,
    clientes_mensagens: Number(row.clientes_mensagens) || 0,
    respostas_enviadas: Number(row.respostas_enviadas) || 0,
  }
}

async function getSessaoAtiva(companyId, usuarioId) {
  const { data, error } = await supabase
    .from('disponibilidade_sessoes')
    .select(SESSAO_COLS)
    .eq('company_id', cid(companyId))
    .eq('usuario_id', Number(usuarioId))
    .eq('status', 'ativa')
    .maybeSingle()
  if (error) lancarSeNaoInstalado(error)
  return data || null
}

async function listarSessoesAtivas(companyId, usuarioIds = null) {
  let q = supabase.from('disponibilidade_sessoes').select(SESSAO_COLS).eq('company_id', cid(companyId)).eq('status', 'ativa')
  if (usuarioIds) q = q.in('usuario_id', usuarioIds)
  const { data, error } = await q.limit(1000)
  if (error) lancarSeNaoInstalado(error)
  return data || []
}

function notificarMudanca(io, company_id, usuario_id, motivo, extra = {}) {
  emitirUsuario(io, usuario_id, EVENTOS.MINHA, { company_id, usuario_id, motivo, ...extra })
  emitirEmpresa(io, company_id, EVENTOS.EQUIPE, { usuario_id, motivo })
}

/** Marca o almoço como tratado: o agendador não o inicia (de novo) sozinho. Idempotente. */
async function consumirPeriodo(company_id, usuario_id, chave, motivo) {
  const { data, error } = await supabase
    .from('disponibilidade_periodos')
    .update({ consumido_em: new Date().toISOString(), motivo })
    .eq('company_id', company_id)
    .eq('usuario_id', usuario_id)
    .eq('chave', chave)
    .is('consumido_em', null)
    .select('chave')
  if (error) throw error
  if (data?.length) return
  const { error: e2 } = await supabase
    .from('disponibilidade_periodos')
    .insert({ company_id, usuario_id, chave, consumido_em: new Date().toISOString(), motivo })
  if (e2 && String(e2.code) !== '23505') throw e2
}

/**
 * Abre uma ausência manual (própria ou pelo gestor).
 * @param {object} p
 * @param {boolean} [p.substituir] já está ausente: encerra a atual e abre a nova (troca de status)
 */
async function iniciarAusencia({
  company_id: companyId,
  usuario_id: usuarioId,
  autor_id = null,
  origem = 'manual',
  tipo: tipoRaw,
  retorno_previsto,
  duracao_min,
  sem_previsao = false,
  rotulo: rotuloRaw,
  cor: corRaw,
  substituir = false,
  io = null,
  agora = new Date(),
}) {
  const company_id = cid(companyId)
  const usuario_id = Number(usuarioId)
  const tipo = validarTipo(tipoRaw)
  const atendente = await carregarAtendente(company_id, usuario_id)
  const { timezone } = await fusoDaEmpresa(company_id)
  let retorno = resolverRetorno({ retorno_previsto, duracao_min }, agora)
  // Almoço sem retorno informado: usa o término programado de hoje (em andamento ou por vir).
  if (tipo === 'almoco' && !retorno && sem_previsao !== true) {
    const janela = janelasProximas(atendente.horarios, agora, timezone).find(
      (j) => j.fim.getTime() > agora.getTime() + MIN_MS && j.inicio.getTime() - agora.getTime() < 4 * 60 * MIN_MS
    )
    if (janela) {
      // Começou antes do horário: preserva a duração do almoço, não o relógio do término.
      const duracao = janela.fim.getTime() - janela.inicio.getTime()
      retorno = janela.inicio.getTime() > agora.getTime() ? new Date(agora.getTime() + duracao) : janela.fim
    }
  }
  const personalizada = tipo === 'personalizada'
  const rotulo = personalizada ? validarRotulo(rotuloRaw) || atendente.config.personalizado_rotulo || null : null
  const cor = personalizada ? validarCor(corRaw) || atendente.config.personalizado_cor || 'ciano' : null

  const ativa = await getSessaoAtiva(company_id, usuario_id)
  if (ativa) {
    if (!substituir) {
      throw new DisponibilidadeError('Já existe uma ausência em andamento.', 409, 'SESSAO_ATIVA')
    }
    await encerrarAusencia({ company_id, usuario_id, autor_id, motivo: 'troca_status', sessao: ativa, io, silencioso: true, agora })
  }

  const [usuario] = await listarUsuarios(company_id, { ids: [usuario_id] })
  if (!usuario) throw new DisponibilidadeError('Atendente não encontrado.', 404, 'ATENDENTE_NAO_ENCONTRADO')
  const dep = usuario.departamentos[0] || null

  const { data, error } = await supabase
    .from('disponibilidade_sessoes')
    .insert({
      company_id,
      usuario_id,
      usuario_nome: usuario.nome,
      departamento_id: dep?.id ?? null,
      departamento_nome: dep?.nome ?? null,
      tipo,
      rotulo,
      cor,
      origem,
      inicio: agora.toISOString(),
      retorno_previsto: retorno ? retorno.toISOString() : null,
      retorno_automatico: atendente.config.retorno_automatico !== false,
      iniciado_por: autor_id != null ? Number(autor_id) : usuario_id,
    })
    .select(SESSAO_COLS)
    .single()
  if (error) {
    // Duplo clique / dois aparelhos / agendador ao mesmo tempo: o banco só deixou um passar.
    if (String(error.code) === '23505') {
      throw new DisponibilidadeError('Já existe uma ausência em andamento.', 409, 'SESSAO_ATIVA')
    }
    lancarSeNaoInstalado(error)
  }

  // O almoço de hoje já foi feito à mão (ou há ausência manual dentro da janela): não reiniciar.
  const janela =
    tipo === 'almoco'
      ? janelasProximas(atendente.horarios, agora, timezone).find(
          (j) => j.fim.getTime() > agora.getTime() && j.inicio.getTime() - agora.getTime() < 4 * 60 * MIN_MS
        )
      : janelaAtual(atendente.horarios, agora, timezone)
  if (janela) {
    await consumirPeriodo(company_id, usuario_id, janela.chave, 'ausencia_manual').catch((e) =>
      console.warn('[disponibilidade] periodo:', e?.message || e)
    )
  }

  await auditar({
    company_id,
    usuario_id,
    autor_id: autor_id ?? usuario_id,
    sessao_id: data.id,
    acao: 'ausencia_iniciada',
    detalhes: { tipo, origem, retorno_previsto: iso(data.retorno_previsto) },
  })
  notificarMudanca(io, company_id, usuario_id, 'iniciada', { origem })
  return formatarSessao(data)
}

/**
 * Encerra a ausência. Idempotente: se outra chamada já encerrou, devolve null sem efeitos.
 * Depois do UPDATE nenhuma resposta automática desta sessão é enviada (revalidada no envio).
 */
async function encerrarAusencia({
  company_id: companyId,
  usuario_id: usuarioId,
  autor_id = null,
  motivo = 'retorno_manual',
  sessao = null,
  io = null,
  silencioso = false,
  agora = new Date(),
}) {
  const company_id = cid(companyId)
  const usuario_id = Number(usuarioId)
  const alvo = sessao || (await getSessaoAtiva(company_id, usuario_id))
  if (!alvo) return null
  const { data, error } = await supabase.rpc('disponibilidade_encerrar', {
    p_company_id: company_id,
    p_sessao_id: Number(alvo.id),
    p_motivo: motivo,
    p_encerrado_por: autor_id != null ? Number(autor_id) : null,
  })
  if (error) lancarSeNaoInstalado(error)
  const fechada = Array.isArray(data) ? data[0] : data
  if (!fechada?.id) return null

  // Voltou antes da hora: o agendador não pode reiniciar este mesmo almoço.
  try {
    const { timezone } = await fusoDaEmpresa(company_id)
    const { horarios } = await carregarAtendente(company_id, usuario_id)
    const janela = janelaAtual(horarios, agora, timezone)
    if (janela) await consumirPeriodo(company_id, usuario_id, janela.chave, motivo)
  } catch (e) {
    console.warn('[disponibilidade] periodo no retorno:', e?.message || e)
  }

  await auditar({
    company_id,
    usuario_id,
    autor_id,
    sessao_id: fechada.id,
    acao: 'ausencia_encerrada',
    detalhes: {
      motivo,
      clientes_mensagens: Number(fechada.clientes_mensagens) || 0,
      respostas_enviadas: Number(fechada.respostas_enviadas) || 0,
    },
  })
  if (silencioso) {
    // Troca de status: não é um retorno, então não deve saudar a pessoa depois.
    await supabase
      .from('disponibilidade_sessoes')
      .update({ retorno_visto_em: agora.toISOString() })
      .eq('company_id', company_id)
      .eq('id', fechada.id)
  } else {
    notificarMudanca(io, company_id, usuario_id, 'encerrada', { motivo_fim: motivo })
  }
  return formatarSessao(fechada)
}

async function atualizarRetorno(company_id, sessao, patch) {
  // Guarda otimista: quem perdeu a corrida (encerrada/alterada em outro aparelho) não grava.
  let q = supabase
    .from('disponibilidade_sessoes')
    .update({ ...patch, aviso_retorno_em: null })
    .eq('company_id', company_id)
    .eq('id', sessao.id)
    .eq('status', 'ativa')
    .eq('prorrogacoes', Number(sessao.prorrogacoes) || 0)
  q = sessao.retorno_previsto ? q.eq('retorno_previsto', sessao.retorno_previsto) : q.is('retorno_previsto', null)
  const { data, error } = await q.select(SESSAO_COLS).maybeSingle()
  if (error) lancarSeNaoInstalado(error)
  if (!data) {
    throw new DisponibilidadeError('Esta ausência acabou de mudar em outro lugar. Confira e tente de novo.', 409, 'SESSAO_MUDOU')
  }
  return data
}

async function exigirSessaoAtiva(company_id, usuario_id) {
  const sessao = await getSessaoAtiva(company_id, usuario_id)
  if (!sessao) throw new DisponibilidadeError('Não há ausência em andamento.', 409, 'SEM_SESSAO')
  return sessao
}

async function prorrogarAusencia({ company_id: companyId, usuario_id, autor_id = null, minutos, io = null, agora = new Date() }) {
  const company_id = cid(companyId)
  const n = Number(minutos)
  if (!Number.isInteger(n) || n < 1 || n > MAX_PRORROGACAO_MIN) {
    throw new DisponibilidadeError(`A prorrogação deve ficar entre 1 minuto e ${MAX_PRORROGACAO_MIN / 60} horas.`)
  }
  const sessao = await exigirSessaoAtiva(company_id, usuario_id)
  const previsto = toMs(sessao.retorno_previsto)
  const base = Number.isFinite(previsto) ? Math.max(previsto, agora.getTime()) : agora.getTime()
  const novo = base + n * MIN_MS
  if (novo - agora.getTime() > MAX_DURACAO_MIN * MIN_MS) throw new DisponibilidadeError('O retorno pode ser no máximo daqui a 7 dias.')
  const data = await atualizarRetorno(company_id, sessao, {
    retorno_previsto: new Date(novo).toISOString(),
    prorrogacoes: (Number(sessao.prorrogacoes) || 0) + 1,
    minutos_prorrogados: (Number(sessao.minutos_prorrogados) || 0) + n,
  })
  await auditar({
    company_id,
    usuario_id,
    autor_id,
    sessao_id: data.id,
    acao: 'ausencia_prorrogada',
    detalhes: { minutos: n, de: iso(sessao.retorno_previsto), para: iso(data.retorno_previsto) },
  })
  notificarMudanca(io, company_id, usuario_id, 'prorrogada')
  return formatarSessao(data)
}

async function alterarRetorno({ company_id: companyId, usuario_id, autor_id = null, retorno_previsto, io = null, agora = new Date() }) {
  const company_id = cid(companyId)
  const novo = resolverRetorno({ retorno_previsto }, agora)
  const sessao = await exigirSessaoAtiva(company_id, usuario_id)
  const data = await atualizarRetorno(company_id, sessao, { retorno_previsto: novo ? novo.toISOString() : null, retorno_ajustado: true })
  await auditar({
    company_id,
    usuario_id,
    autor_id,
    sessao_id: data.id,
    acao: 'retorno_alterado',
    detalhes: { de: iso(sessao.retorno_previsto), para: iso(data.retorno_previsto) },
  })
  notificarMudanca(io, company_id, usuario_id, 'retorno_alterado')
  return formatarSessao(data)
}

/**
 * Horário mudou com o almoço automático em andamento: acompanha o novo término. Retorno já
 * prorrogado/ajustado à mão é respeitado.
 */
async function realinharAlmocoAutomatico({ company_id: companyId, usuario_id, io = null, agora = new Date() }) {
  const company_id = cid(companyId)
  const sessao = await getSessaoAtiva(company_id, usuario_id)
  if (!sessao || sessao.origem !== 'automatica' || Number(sessao.prorrogacoes) > 0 || sessao.retorno_ajustado) return null
  const { timezone } = await fusoDaEmpresa(company_id)
  const { horarios } = await carregarAtendente(company_id, usuario_id)
  const janela = janelasProximas(horarios, agora, timezone).find((j) => j.chave === sessao.chave_periodo)
  if (!janela) return null
  const alvo = Math.max(janela.fim.getTime(), agora.getTime())
  if (alvo === toMs(sessao.retorno_previsto)) return null
  const data = await atualizarRetorno(company_id, sessao, { retorno_previsto: new Date(alvo).toISOString() })
  notificarMudanca(io, company_id, usuario_id, 'retorno_alterado')
  return formatarSessao(data)
}

/** Lembrete "Adiar": empurra o início automático do almoço de hoje. */
async function adiarAlmoco({ company_id: companyId, usuario_id: usuarioId, minutos, io = null, agora = new Date() }) {
  const company_id = cid(companyId)
  const usuario_id = Number(usuarioId)
  const n = Number(minutos)
  if (!Number.isInteger(n) || n < 1 || n > 120) throw new DisponibilidadeError('Adiamento inválido.')
  const { timezone } = await fusoDaEmpresa(company_id)
  const { horarios } = await carregarAtendente(company_id, usuario_id)
  const janela = janelasProximas(horarios, agora, timezone).find((j) => j.fim.getTime() > agora.getTime())
  if (!janela) throw new DisponibilidadeError('Não há almoço programado para adiar.', 409, 'SEM_ALMOCO')
  const base = Math.max(janela.inicio.getTime(), agora.getTime())
  const adiado = new Date(base + n * MIN_MS)
  if (adiado.getTime() >= janela.fim.getTime()) {
    throw new DisponibilidadeError('O adiamento passa do término do almoço. Altere o horário nas configurações.')
  }
  const { data, error } = await supabase
    .from('disponibilidade_periodos')
    .update({ adiado_ate: adiado.toISOString() })
    .eq('company_id', company_id)
    .eq('usuario_id', usuario_id)
    .eq('chave', janela.chave)
    .is('consumido_em', null)
    .select('chave')
  if (error) lancarSeNaoInstalado(error)
  if (!data?.length) {
    const { error: e2 } = await supabase
      .from('disponibilidade_periodos')
      .insert({ company_id, usuario_id, chave: janela.chave, adiado_ate: adiado.toISOString() })
    if (e2) {
      if (String(e2.code) === '23505') throw new DisponibilidadeError('O almoço de hoje já foi iniciado ou encerrado.', 409, 'SEM_ALMOCO')
      lancarSeNaoInstalado(e2)
    }
  }
  await auditar({ company_id, usuario_id, autor_id: usuario_id, acao: 'almoco_adiado', detalhes: { minutos: n, ate: adiado.toISOString() } })
  emitirUsuario(io, usuario_id, EVENTOS.MINHA, { company_id, usuario_id, motivo: 'almoco_adiado' })
  return { adiado_ate: adiado.toISOString() }
}

/** Último retorno ainda não visto (últimas 24 h) — inclusive de quem estava com o navegador fechado. */
async function getRetornoNaoVisto(companyId, usuarioId, agora = new Date()) {
  const { data, error } = await supabase
    .from('disponibilidade_sessoes')
    .select(SESSAO_COLS)
    .eq('company_id', cid(companyId))
    .eq('usuario_id', Number(usuarioId))
    .eq('status', 'encerrada')
    .is('retorno_visto_em', null)
    .gte('fim', new Date(agora.getTime() - 24 * 60 * MIN_MS).toISOString())
    .order('fim', { ascending: false })
    .limit(1)
  if (error) lancarSeNaoInstalado(error)
  return data?.[0] || null
}

async function marcarRetornoVisto(companyId, usuarioId, sessaoId) {
  const { error } = await supabase
    .from('disponibilidade_sessoes')
    .update({ retorno_visto_em: new Date().toISOString() })
    .eq('company_id', cid(companyId))
    .eq('usuario_id', Number(usuarioId))
    .eq('status', 'encerrada')
    .lte('id', Number(sessaoId) || 0)
    .is('retorno_visto_em', null)
  if (error) lancarSeNaoInstalado(error)
}

module.exports = {
  SESSAO_COLS,
  iso,
  formatarSessao,
  getSessaoAtiva,
  listarSessoesAtivas,
  consumirPeriodo,
  notificarMudanca,
  iniciarAusencia,
  encerrarAusencia,
  prorrogarAusencia,
  alterarRetorno,
  realinharAlmocoAutomatico,
  adiarAlmoco,
  getRetornoNaoVisto,
  marcarRetornoVisto,
}
