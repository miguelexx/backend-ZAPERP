'use strict'

/**
 * Smart Status — configurações (empresa e atendente), com hierarquia:
 *   1) regras da empresa  →  2) configuração administrativa do atendente  →  3) preferências.
 */

const supabase = require('../../config/supabase')
const {
  CONFIG_PADRAO,
  USUARIO_PADRAO,
  TIPO_IDS,
  MODOS_FILA,
  EVENTOS,
  DisponibilidadeError,
} = require('./constantes')
const { cid, lerConfig, normalizarConfig, tabelaAusente, invalidarConfig, moduloLigado, CONFIG_COLS } = require('./gate')
const { validarCor, validarHorarios, validarRotulo, validarTextoMensagem } = require('./regras')
const { auditar, emitirEmpresa } = require('./suporte')

const USUARIO_COLS =
  'usuario_id, automacao_ativa, modo, retorno_automatico, lembrete_ativo, lembrete_antecedencia_min, permite_prorrogar, expor_motivo, personalizado_rotulo, personalizado_cor, bloqueado_gestor, atualizado_em'

function lancarSeNaoInstalado(error) {
  if (tabelaAusente(error)) {
    throw new DisponibilidadeError(
      'A disponibilidade inteligente ainda não está instalada no banco de dados (migration pendente).',
      503,
      'NAO_INSTALADO'
    )
  }
  throw error
}

// ---------------------------------------------------------------------------
// Empresa
// ---------------------------------------------------------------------------

const CAMPOS_BOOL_EMPRESA = [
  'ativo',
  'permite_horarios_proprios',
  'permite_mensagens_proprias',
  'permite_manual',
  'permite_automatico',
  'permite_prorrogacao',
  'permite_alterar_retorno',
  'notificar_retorno',
  'alerta_cobertura',
  'sla_considerar_ausencias',
]

function validarConfigEmpresa(body = {}, atual = CONFIG_PADRAO) {
  const out = {}
  for (const c of CAMPOS_BOOL_EMPRESA) {
    const v = body[c] === undefined ? atual[c] : body[c]
    if (typeof v !== 'boolean') throw new DisponibilidadeError(`Valor inválido em ${c}.`)
    out[c] = v
  }
  out.modo_filas = body.modo_filas === undefined ? atual.modo_filas : body.modo_filas
  if (!MODOS_FILA.includes(out.modo_filas)) throw new DisponibilidadeError('Modo de filas inválido.')
  const intervalo = Number(
    body.alerta_cobertura_intervalo_min === undefined ? atual.alerta_cobertura_intervalo_min : body.alerta_cobertura_intervalo_min
  )
  if (!Number.isInteger(intervalo) || intervalo < 10 || intervalo > 1440) {
    throw new DisponibilidadeError('O intervalo do alerta de cobertura deve ficar entre 10 e 1440 minutos.')
  }
  out.alerta_cobertura_intervalo_min = intervalo

  // Só os tipos enviados mudam (null/'' = voltar ao padrão do sistema): duas pessoas editando
  // textos diferentes não se sobrescrevem.
  const msgs = body.mensagens === undefined ? {} : body.mensagens
  if (!msgs || typeof msgs !== 'object' || Array.isArray(msgs)) throw new DisponibilidadeError('Mensagens inválidas.')
  out.mensagens = {}
  for (const tipo of TIPO_IDS) {
    const origem = Object.prototype.hasOwnProperty.call(msgs, tipo) ? msgs[tipo] : atual.mensagens?.[tipo]
    const t = validarTextoMensagem(origem, 'mensagem padrão')
    if (t) out.mensagens[tipo] = t
  }
  return out
}

async function salvarConfigEmpresa(companyId, autorId, body, { io = null } = {}) {
  const company_id = cid(companyId)
  const atual = await lerConfig(company_id)
  if (!atual.instalado) lancarSeNaoInstalado({ code: 'PGRST205' })
  const nova = validarConfigEmpresa(body, atual)
  const { data, error } = await supabase
    .from('disponibilidade_config')
    .upsert(
      { company_id, ...nova, atualizado_por: Number(autorId) || null, atualizado_em: new Date().toISOString() },
      { onConflict: 'company_id' }
    )
    .select(CONFIG_COLS)
    .single()
  if (error) lancarSeNaoInstalado(error)
  invalidarConfig(company_id)

  const mudancas = {}
  for (const k of Object.keys(nova)) {
    if (k === 'mensagens') {
      const tipos = TIPO_IDS.filter((t) => (nova.mensagens[t] || '') !== (atual.mensagens?.[t] || ''))
      if (tipos.length) mudancas.mensagens_alteradas = tipos
    } else if (nova[k] !== atual[k]) mudancas[k] = { de: atual[k], para: nova[k] }
  }
  if (Object.keys(mudancas).length) {
    await auditar({ company_id, autor_id: autorId, acao: 'regras_empresa', detalhes: mudancas })
  }
  emitirEmpresa(io, company_id, EVENTOS.EQUIPE, { motivo: 'config' })
  return normalizarConfig(data)
}

// ---------------------------------------------------------------------------
// Atendente — leitura
// ---------------------------------------------------------------------------

function normalizarUsuario(row) {
  const base = { ...USUARIO_PADRAO }
  if (!row) return base
  for (const k of Object.keys(base)) if (row[k] !== undefined && row[k] !== null) base[k] = row[k]
  base.personalizado_rotulo = row.personalizado_rotulo || null
  return base
}

/**
 * Configuração completa de vários atendentes de uma vez.
 * @returns {Promise<Map<number, {config, horarios, mensagens}>>} mensagens: { tipo: {ativa, texto} }
 */
async function carregarAtendentes(companyId, usuarioIds) {
  const company_id = cid(companyId)
  const ids = [...new Set((usuarioIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
  const map = new Map(ids.map((id) => [id, { config: normalizarUsuario(null), horarios: [], mensagens: {} }]))
  for (let i = 0; i < ids.length; i += 100) {
    const fatia = ids.slice(i, i + 100)
    const [a, b, c] = await Promise.all([
      supabase.from('disponibilidade_usuario').select(USUARIO_COLS).eq('company_id', company_id).in('usuario_id', fatia),
      supabase
        .from('disponibilidade_horarios')
        .select('usuario_id, dia_semana, ativo, inicio, fim')
        .eq('company_id', company_id)
        .in('usuario_id', fatia)
        .limit(1000),
      supabase
        .from('disponibilidade_mensagens')
        .select('usuario_id, tipo, ativa, texto')
        .eq('company_id', company_id)
        .in('usuario_id', fatia)
        .limit(1000),
    ])
    for (const r of [a, b, c]) if (r.error) lancarSeNaoInstalado(r.error)
    for (const row of a.data || []) map.get(Number(row.usuario_id)).config = normalizarUsuario(row)
    for (const row of b.data || []) {
      map.get(Number(row.usuario_id)).horarios.push({
        dia_semana: Number(row.dia_semana),
        ativo: row.ativo !== false,
        inicio: row.inicio,
        fim: row.fim,
      })
    }
    for (const row of c.data || []) {
      map.get(Number(row.usuario_id)).mensagens[row.tipo] = { ativa: row.ativa === true, texto: row.texto || null }
    }
  }
  for (const v of map.values()) v.horarios.sort((x, y) => x.dia_semana - y.dia_semana)
  return map
}

async function carregarAtendente(companyId, usuarioId) {
  return (await carregarAtendentes(companyId, [usuarioId])).get(Number(usuarioId))
}

// ---------------------------------------------------------------------------
// Atendente — escrita
// ---------------------------------------------------------------------------

const CAMPOS_BOOL_USUARIO = ['automacao_ativa', 'retorno_automatico', 'lembrete_ativo', 'permite_prorrogar', 'expor_motivo']

/** Valida só o que veio no corpo (PATCH semântico). Lança em qualquer valor inválido. */
function validarPatchAtendente(body = {}, { gestor = false } = {}) {
  const config = {}
  for (const c of CAMPOS_BOOL_USUARIO) {
    // Chave geral e permissão de prorrogar são do gestor: vindas do próprio atendente são ignoradas.
    if (body[c] === undefined || (!gestor && ['automacao_ativa', 'permite_prorrogar'].includes(c))) continue
    if (typeof body[c] !== 'boolean') throw new DisponibilidadeError(`Valor inválido em ${c}.`)
    config[c] = body[c]
  }
  if (body.modo !== undefined) {
    if (!['manual', 'automatico'].includes(body.modo)) throw new DisponibilidadeError('Modo de ativação inválido.')
    config.modo = body.modo
  }
  if (body.lembrete_antecedencia_min !== undefined) {
    const n = Number(body.lembrete_antecedencia_min)
    if (!Number.isInteger(n) || n < 1 || n > 60) throw new DisponibilidadeError('A antecedência do lembrete deve ficar entre 1 e 60 minutos.')
    config.lembrete_antecedencia_min = n
  }
  if (body.personalizado_rotulo !== undefined) config.personalizado_rotulo = validarRotulo(body.personalizado_rotulo)
  if (body.personalizado_cor !== undefined) config.personalizado_cor = validarCor(body.personalizado_cor) || 'ciano'
  // Só o gestor trava/destrava; vindo do próprio atendente é ignorado.
  if (gestor && body.bloqueado_gestor !== undefined) {
    if (typeof body.bloqueado_gestor !== 'boolean') throw new DisponibilidadeError('Valor inválido em bloqueado_gestor.')
    config.bloqueado_gestor = body.bloqueado_gestor
  }

  const horarios = body.horarios === undefined ? null : validarHorarios(body.horarios)

  let mensagens = null
  if (body.mensagens !== undefined) {
    if (!body.mensagens || typeof body.mensagens !== 'object' || Array.isArray(body.mensagens)) {
      throw new DisponibilidadeError('Mensagens inválidas.')
    }
    mensagens = []
    for (const [tipo, v] of Object.entries(body.mensagens)) {
      if (!TIPO_IDS.includes(tipo)) throw new DisponibilidadeError('Tipo de ausência inválido nas mensagens.')
      const m = { tipo }
      if (v?.ativa !== undefined) {
        if (typeof v.ativa !== 'boolean') throw new DisponibilidadeError('Valor inválido em resposta automática.')
        m.ativa = v.ativa
      }
      if (v?.texto !== undefined) m.texto = validarTextoMensagem(v.texto, 'mensagem')
      if (m.ativa !== undefined || m.texto !== undefined) mensagens.push(m)
    }
  }
  return { config, horarios, mensagens }
}

/** Grava um patch JÁ validado. Horários informados substituem a semana inteira. */
async function gravarAtendente(companyId, usuarioId, patch, autorId) {
  const company_id = cid(companyId)
  const usuario_id = Number(usuarioId)
  const agora = new Date().toISOString()

  // A linha de config sempre existe depois de salvar (é ela que o agendador varre).
  const { error: e1 } = await supabase
    .from('disponibilidade_usuario')
    .upsert(
      { company_id, usuario_id, ...patch.config, atualizado_por: Number(autorId) || null, atualizado_em: agora },
      { onConflict: 'company_id,usuario_id' }
    )
  if (e1) lancarSeNaoInstalado(e1)

  if (patch.horarios) {
    // Upsert dos dias enviados ANTES de desligar os demais: uma falha no meio nunca deixa a
    // pessoa sem horário nenhum. Dias fora do envio ficam inativos (não são apagados).
    if (patch.horarios.length) {
      const { error } = await supabase
        .from('disponibilidade_horarios')
        .upsert(patch.horarios.map((h) => ({ company_id, usuario_id, ...h })), { onConflict: 'company_id,usuario_id,dia_semana' })
      if (error) lancarSeNaoInstalado(error)
    }
    const fora = [0, 1, 2, 3, 4, 5, 6].filter((d) => !patch.horarios.some((h) => h.dia_semana === d))
    if (fora.length) {
      const { error } = await supabase
        .from('disponibilidade_horarios')
        .update({ ativo: false })
        .eq('company_id', company_id)
        .eq('usuario_id', usuario_id)
        .in('dia_semana', fora)
      if (error) lancarSeNaoInstalado(error)
    }
  }

  for (const m of patch.mensagens || []) {
    const { error } = await supabase
      .from('disponibilidade_mensagens')
      .upsert({ company_id, usuario_id, ...m, atualizado_em: agora }, { onConflict: 'company_id,usuario_id,tipo' })
    if (error) lancarSeNaoInstalado(error)
  }
}

/** Texto de auditoria sem o conteúdo das mensagens. */
function resumoPatch(patch) {
  return {
    ...patch.config,
    ...(patch.horarios ? { horarios: patch.horarios } : {}),
    ...(patch.mensagens?.length
      ? { mensagens: patch.mensagens.map((m) => ({ tipo: m.tipo, ativa: m.ativa, texto_alterado: m.texto !== undefined })) }
      : {}),
  }
}

/**
 * O que o PRÓPRIO atendente pode mudar, dado empresa + trava do gestor + permissões. Recusa
 * com 403 em vez de ignorar em silêncio (a tela não pode dizer "salvo" sem ter salvo).
 */
function exigirPermitidoAoAtendente(patch, { empresa, atual, permissoes }) {
  const negar = (msg) => {
    throw new DisponibilidadeError(msg, 403, 'NAO_PERMITIDO')
  }
  if (atual.config.bloqueado_gestor) negar('Sua disponibilidade é configurada pelo gestor. Fale com ele para alterar.')
  const mexeTexto = (patch.mensagens || []).some((m) => m.texto !== undefined)
  const mexeResposta = (patch.mensagens || []).some((m) => m.ativa !== undefined)
  const mexeHorario = !!patch.horarios || Object.keys(patch.config).some((k) => !['expor_motivo', 'personalizado_rotulo', 'personalizado_cor'].includes(k))
  if (mexeTexto && (!permissoes.mensagens || !empresa.permite_mensagens_proprias)) {
    negar('A empresa não permite personalizar mensagens.')
  }
  if ((mexeHorario || mexeResposta) && !permissoes.horarios) negar('Você não tem permissão para configurar seus horários.')
  if (mexeHorario && !empresa.permite_horarios_proprios) negar('Os horários são definidos pela empresa.')
  if (patch.config.modo === 'automatico' && atual.config.modo !== 'automatico' && !empresa.permite_automatico) {
    negar('A empresa não permite a ativação automática.')
  }
}

/** Remove do patch o que não muda nada (a tela envia o formulário inteiro). */
function reduzirPatch(patch, atual) {
  const config = {}
  for (const [k, v] of Object.entries(patch.config)) if (v !== atual.config[k]) config[k] = v
  let horarios = patch.horarios
  if (horarios) {
    const norm = (l) => JSON.stringify(l.filter((h) => h.ativo).map((h) => [h.dia_semana, h.inicio, h.fim]))
    const inativosIguais = horarios.every(
      (h) => h.ativo || atual.horarios.some((a) => a.dia_semana === h.dia_semana && !a.ativo && a.inicio === h.inicio && a.fim === h.fim)
    )
    if (norm(horarios) === norm(atual.horarios) && inativosIguais) horarios = null
  }
  const mensagens = (patch.mensagens || [])
    .map((m) => {
      const a = atual.mensagens[m.tipo] || { ativa: false, texto: null }
      const out = { tipo: m.tipo }
      if (m.ativa !== undefined && m.ativa !== a.ativa) out.ativa = m.ativa
      if (m.texto !== undefined && (m.texto || null) !== (a.texto || null)) out.texto = m.texto
      return out
    })
    .filter((m) => m.ativa !== undefined || m.texto !== undefined)
  return { config, horarios, mensagens }
}

function patchVazio(p) {
  return Object.keys(p.config).length === 0 && !p.horarios && !(p.mensagens || []).length
}

module.exports = {
  lancarSeNaoInstalado,
  validarConfigEmpresa,
  salvarConfigEmpresa,
  normalizarUsuario,
  carregarAtendentes,
  carregarAtendente,
  validarPatchAtendente,
  gravarAtendente,
  resumoPatch,
  exigirPermitidoAoAtendente,
  reduzirPatch,
  patchVazio,
  moduloLigado,
}
