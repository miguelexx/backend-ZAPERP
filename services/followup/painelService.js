'use strict'

/**
 * Follow-up Inteligente — configuração e painel (aba em Integrações → Icthus).
 *
 * ISOLAMENTO: `company_id` sempre do JWT, em toda consulta. Quem não tem
 * `orcamentos.ver_historico_empresa` só enxerga e só mexe nos próprios acompanhamentos — imposto
 * aqui, nunca confiado ao navegador. Fora do escopo responde 404, igual a inexistente.
 */

const supabase = require('../../config/supabase')
const { usuarioTemPermissao, carregarPermissoesUsuario } = require('../../helpers/permissoesService')
const gate = require('./gate')
const regras = require('./regras')
const fatos = require('./fatos')
const deteccao = require('./deteccaoService')
const { registrarEvento, transicionar, emitirMudou } = require('./suporte')
const {
  MENSAGEM_PADRAO, VARIAVEIS, LIMITES, MODOS, CONFIG_PADRAO, MAX_MENSAGEM, MAX_REPROGRAMACAO_MS, JANELA_RESPOSTA_MS, FollowupError,
} = require('./constantes')

const { toMs } = regras
const PERIODOS_DIAS = Object.freeze({ 7: 7, 30: 30, 90: 90, 365: 365 })
const GRUPOS = Object.freeze({
  todos: null,
  programados: ['programado', 'enviando'],
  enviados: ['enviado'],
  simulados: ['simulado'],
  respondidos: 'RESPONDIDOS',
  cancelados: ['cancelado_manual', 'cancelado_retomada', 'cancelado_sistema', 'substituido', 'expirado'],
  falhas: ['falhou', 'incerto'],
})
const POR_PAGINA = 20

const LISTA_COLS =
  'id, company_id, operacao_id, conversa_id, usuario_id, usuario_nome, vendedor_nome, cliente_nome, numero_orcamento, valor, vinculo, enviado_em, programado_para, reprogramado_por, modo, estado, motivo, espera_motivo, followup_enviado_em, resposta_em, resposta_vista_em, encerrado_em, criado_em'

async function permissoes(user) {
  const base = { usuario_id: Number(user.id), company_id: gate.cid(user.company_id), perfil: user.perfil }
  const overrides = await carregarPermissoesUsuario(base.usuario_id, base.company_id)
  const tem = (permissao_codigo) => usuarioTemPermissao({ ...base, permissao_codigo }, overrides)
  const [ver, configurar, empresa] = await Promise.all([tem('followup.ver'), tem('followup.configurar'), tem('orcamentos.ver_historico_empresa')])
  return { ver, configurar, empresa }
}

async function exigir(user, qual) {
  const p = await permissoes(user)
  if (!p[qual]) throw new FollowupError('Sem permissão para esta ação.', 403, 'PERMISSAO_NEGADA')
  return p
}

async function exigirInstalado(companyId) {
  const config = await gate.lerConfig(companyId)
  if (!config.instalado) throw new FollowupError('O Follow-up Inteligente ainda não está instalado.', 503, 'NAO_INSTALADO')
  return config
}

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------

function descreverExpediente(expediente) {
  const hh = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`
  const nomes = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb']
  const abertos = [0, 1, 2, 3, 4, 5, 6].filter((d) => !expediente.diasSemanaDesativados.includes(d))
  return {
    dias: abertos.map((d) => nomes[d]),
    janelas: expediente.windows.map((w) => `${hh(w.start)}–${hh(w.end === 1440 ? 1439 : w.end)}`),
    datas_fechadas: expediente.datasEspecificasFechadas.length,
    aberto: abertos.length > 0 && expediente.windows.length > 0,
  }
}

function publica(companyId, config) {
  return {
    ativo: config.ativo,
    ativado_em: config.ativado_em,
    modo: config.modo,
    modo_efetivo: gate.modoEfetivo(companyId, config),
    espera_min: config.espera_min,
    carencia_vendedor_min: config.carencia_vendedor_min,
    mensagem: config.mensagem || '',
    somente_horario_comercial: config.somente_horario_comercial,
    limite_diario: config.limite_diario,
    intervalo_envio_seg: config.intervalo_envio_seg,
    atualizado_em: config.atualizado_em,
  }
}

/** Tudo que a aba precisa para abrir. Sem a migration responde `instalado:false`, nunca erro. */
async function estado(user) {
  const p = await exigir(user, 'ver')
  const company_id = gate.cid(user.company_id)
  const config = await gate.lerConfig(company_id)
  const saida = {
    instalado: config.instalado,
    servidor_ligado: gate.moduloLigado(),
    envio_real_liberado: gate.envioRealLiberado(company_id),
    permissoes: { configurar: p.configurar, ver_empresa: p.empresa },
    config: publica(company_id, config),
    padrao: { mensagem: MENSAGEM_PADRAO, espera_min: CONFIG_PADRAO.espera_min },
    limites: { ...LIMITES, mensagem: MAX_MENSAGEM },
    variaveis: VARIAVEIS,
    horario: null,
    participantes_ativos: 0,
    participa: false,
    agora: new Date().toISOString(),
  }
  if (!config.instalado) return saida
  const ativos = await fatos.participantes(company_id)
  saida.participantes_ativos = ativos.size
  saida.participa = ativos.has(Number(user.id))
  try {
    const h = await fatos.contextoDeHorario(company_id)
    saida.horario = { timezone: h.timezone, ...descreverExpediente(h.expediente), aberto_agora: regras.dentroDoExpediente(new Date(), h.expediente) }
  } catch (e) {
    console.warn('[followup] horário:', e?.message || e)
  }
  return saida
}

async function salvarConfig(user, body, { io = null } = {}) {
  await exigir(user, 'configurar')
  const company_id = gate.cid(user.company_id)
  const atual = await exigirInstalado(company_id)
  const b = body && typeof body === 'object' ? body : {}
  const patch = {}
  if (b.espera_min !== undefined) patch.espera_min = regras.validarInteiro('espera_min', b.espera_min, 'O tempo de espera (minutos)')
  if (b.carencia_vendedor_min !== undefined) patch.carencia_vendedor_min = regras.validarInteiro('carencia_vendedor_min', b.carencia_vendedor_min, 'A carência (minutos)')
  if (b.limite_diario !== undefined) patch.limite_diario = regras.validarInteiro('limite_diario', b.limite_diario, 'O limite diário')
  if (b.intervalo_envio_seg !== undefined) patch.intervalo_envio_seg = regras.validarInteiro('intervalo_envio_seg', b.intervalo_envio_seg, 'O espaçamento (segundos)')
  if (b.mensagem !== undefined) patch.mensagem = regras.validarMensagem(b.mensagem)
  if (b.somente_horario_comercial !== undefined) {
    if (typeof b.somente_horario_comercial !== 'boolean') throw new FollowupError('Opção de horário comercial inválida.')
    patch.somente_horario_comercial = b.somente_horario_comercial
  }
  if (b.modo !== undefined) {
    if (!MODOS.includes(b.modo)) throw new FollowupError('Modo inválido.')
    if (b.modo === 'real' && !gate.envioRealLiberado(company_id)) {
      throw new FollowupError('O envio real ainda não foi liberado para esta empresa. Use o modo observação.', 409, 'ENVIO_REAL_BLOQUEADO')
    }
    patch.modo = b.modo
  }
  if (b.ativo !== undefined && typeof b.ativo !== 'boolean') throw new FollowupError('Opção de ativação inválida.')

  if (Object.keys(patch).length) {
    const linha = { ...patch, atualizado_por: Number(user.id), atualizado_em: new Date().toISOString() }
    const { error } = atual.configurada
      ? await supabase.from('followup_config').update(linha).eq('company_id', company_id)
      : await supabase.from('followup_config').upsert({ company_id, ...linha }, { onConflict: 'company_id' })
    if (error) throw error
    await registrarEvento({ company_id, autor_id: user.id, tipo: 'config', detalhes: { campos: Object.keys(patch), ...(patch.modo ? { modo: patch.modo } : {}) } })
  }
  if (b.ativo !== undefined && b.ativo !== atual.ativo) {
    const { error } = await supabase.rpc('followup_definir_ativo', { p_company_id: company_id, p_ativo: b.ativo, p_autor: Number(user.id) })
    if (error) throw error
  }
  gate.invalidarConfig(company_id)
  emitirMudou(io, company_id)
  return estado(user)
}

async function listarAtendentes(user) {
  await exigir(user, 'configurar')
  const company_id = gate.cid(user.company_id)
  await exigirInstalado(company_id)
  const [{ data: usuarios, error }, ativos] = await Promise.all([
    supabase.from('usuarios').select('id, nome, perfil').eq('company_id', company_id).eq('ativo', true).order('nome', { ascending: true }).limit(1000),
    fatos.participantes(company_id),
  ])
  if (error) throw error
  return { atendentes: (usuarios || []).map((u) => ({ id: Number(u.id), nome: u.nome || 'Sem nome', perfil: u.perfil || null, ativo: ativos.has(Number(u.id)) })) }
}

/** Lista COMPLETA de quem participa. Quem sair tem os programados cancelados na próxima volta. */
async function salvarAtendentes(user, body, { io = null } = {}) {
  await exigir(user, 'configurar')
  const company_id = gate.cid(user.company_id)
  await exigirInstalado(company_id)
  if (!Array.isArray(body?.ids)) throw new FollowupError('Informe os atendentes.')
  const ids = [...new Set(body.ids.map(Number))]
  if (ids.some((n) => !Number.isInteger(n) || n <= 0) || ids.length > 1000) throw new FollowupError('Lista de atendentes inválida.')
  const validos = await fatos.usuariosAtivos(company_id, ids)
  if (validos.size !== ids.length) throw new FollowupError('Há atendentes que não pertencem a esta empresa ou estão inativos.')
  const agora = new Date().toISOString()
  const autor = Number(user.id)
  if (ids.length) {
    const { error } = await supabase.from('followup_usuario').upsert(
      ids.map((usuario_id) => ({ company_id, usuario_id, ativo: true, atualizado_por: autor, atualizado_em: agora })),
      { onConflict: 'company_id,usuario_id' }
    )
    if (error) throw error
  }
  const fora = [...(await fatos.participantes(company_id))].filter((id) => !validos.has(id))
  if (fora.length) {
    const { error } = await supabase.from('followup_usuario').update({ ativo: false, atualizado_por: autor, atualizado_em: agora }).eq('company_id', company_id).in('usuario_id', fora)
    if (error) throw error
  }
  await registrarEvento({ company_id, autor_id: autor, tipo: 'atendentes', detalhes: { ativos: ids.length, removidos: fora.length } })
  emitirMudou(io, company_id)
  return listarAtendentes(user)
}

/** Como a mensagem chega ao cliente. Usa um orçamento real da empresa quando existe. */
async function previsualizar(user, body) {
  const p = await exigir(user, 'ver')
  const company_id = gate.cid(user.company_id)
  const template = regras.validarMensagem(body?.mensagem)
  let exemplo = null
  if ((await gate.lerConfig(company_id)).instalado) {
    let q = supabase.from('followup_acompanhamentos').select('cliente_nome, usuario_nome, vendedor_nome, numero_orcamento, valor').eq('company_id', company_id)
    if (!p.empresa) q = q.eq('usuario_id', Number(user.id))
    const { data } = await q.order('id', { ascending: false }).limit(1).maybeSingle()
    exemplo = data || null
  }
  const dados = exemplo || { cliente_nome: 'Maria Souza', usuario_nome: user.nome || 'Vendedor', numero_orcamento: '0001234', valor: 1250.5 }
  return {
    texto: regras.renderizarMensagem(template, {
      nome_cliente: dados.cliente_nome,
      vendedor: dados.usuario_nome || dados.vendedor_nome,
      numero_orcamento: dados.numero_orcamento,
      valor_orcamento: regras.formatarValor(dados.valor),
    }),
    exemplo_real: !!exemplo,
  }
}

// ---------------------------------------------------------------------------
// Painel
// ---------------------------------------------------------------------------

function termoBusca(bruto) {
  return typeof bruto === 'string' ? bruto.replace(/[,()*%"'\\:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : ''
}

function filtros(q = {}) {
  const dias = PERIODOS_DIAS[q.periodo] || 30
  return {
    grupo: Object.prototype.hasOwnProperty.call(GRUPOS, q.grupo) ? q.grupo : 'todos',
    desde: new Date(Date.now() - dias * 86_400_000).toISOString(),
    periodo: String(dias),
    busca: termoBusca(q.busca),
    pagina: Math.max(1, Math.min(10_000, Number.parseInt(q.pagina, 10) || 1)),
    apenasMeus: ['1', 'true', true].includes(q.apenas_meus),
  }
}

/** O que vai acontecer a seguir, em vocabulário fechado (a frase é da tela). */
function proximaAcao(a, agora = Date.now()) {
  if (a.estado === 'programado') {
    if (a.espera_motivo) return { tipo: 'segurado', motivo: a.espera_motivo, em: a.programado_para }
    return { tipo: a.modo === 'real' && gate.envioRealLiberado(a.company_id) ? 'enviar' : 'simular', em: a.programado_para }
  }
  if (a.estado === 'enviando') return { tipo: 'enviando', em: null }
  if (['enviado', 'incerto'].includes(a.estado) && !a.resposta_em && toMs(a.followup_enviado_em) >= agora - JANELA_RESPOSTA_MS) {
    return { tipo: 'aguardar_resposta', em: new Date(toMs(a.followup_enviado_em) + JANELA_RESPOSTA_MS).toISOString() }
  }
  return { tipo: 'nenhuma', em: null }
}

function projetar(a, { contatos, p, userId }) {
  const contato = contatos.get(Number(a.conversa_id)) || null
  return {
    id: Number(a.id),
    conversa_id: a.conversa_id ?? null,
    cliente: contato?.nome || a.cliente_nome || null,
    telefone: contato?.telefone || null,
    numero_orcamento: a.numero_orcamento,
    valor: a.valor != null ? Number(a.valor) : null,
    vendedor: a.usuario_nome || a.vendedor_nome || null,
    vendedor_erp: a.vendedor_nome || null,
    usuario_id: a.usuario_id ?? null,
    vinculo: a.vinculo,
    modo: a.modo,
    estado: a.estado,
    motivo: a.motivo || null,
    espera_motivo: a.espera_motivo || null,
    enviado_em: a.enviado_em,
    programado_para: a.programado_para,
    reprogramado: a.reprogramado_por != null,
    followup_enviado_em: a.followup_enviado_em || null,
    resposta_em: a.resposta_em || null,
    encerrado_em: a.encerrado_em || null,
    proxima_acao: proximaAcao(a),
    pode_alterar: a.estado === 'programado' && (p.empresa || Number(a.usuario_id) === userId),
  }
}

async function contatosDe(company_id, conversaIds) {
  const out = new Map()
  const ids = [...new Set(conversaIds.filter(Boolean).map(Number))]
  if (!ids.length) return out
  const { data: convs } = await supabase.from('conversas').select('id, cliente_id, telefone, nome_contato_cache').eq('company_id', company_id).in('id', ids)
  const cliIds = [...new Set((convs || []).map((c) => c.cliente_id).filter(Boolean))]
  const clientes = new Map()
  if (cliIds.length) {
    const { data } = await supabase.from('clientes').select('id, nome, pushname, telefone').eq('company_id', company_id).in('id', cliIds)
    for (const c of data || []) clientes.set(Number(c.id), c)
  }
  for (const c of convs || []) {
    const cli = clientes.get(Number(c.cliente_id))
    const telefone = cli?.telefone || c.telefone || null
    out.set(Number(c.id), {
      nome: regras.escolherNomeCliente(cli?.nome, c.nome_contato_cache, cli?.pushname),
      telefone: telefone && !String(telefone).startsWith('lid:') ? telefone : null,
    })
  }
  return out
}

async function painel(user, query) {
  const p = await exigir(user, 'ver')
  const company_id = gate.cid(user.company_id)
  const config = await exigirInstalado(company_id)
  const f = filtros(query)
  const userId = Number(user.id)
  const usuarioFiltro = !p.empresa || f.apenasMeus ? userId : null

  let q = supabase.from('followup_acompanhamentos').select(LISTA_COLS, { count: 'exact' }).eq('company_id', company_id)
  if (usuarioFiltro) q = q.eq('usuario_id', usuarioFiltro)
  const estados = GRUPOS[f.grupo]
  if (estados === 'RESPONDIDOS') q = q.not('resposta_em', 'is', null)
  else if (estados) q = q.in('estado', estados)
  // O que está na fila aparece sempre; o período vale para o histórico.
  if (f.grupo !== 'programados') q = q.gte('enviado_em', f.desde)
  if (f.busca) q = q.or(['cliente_nome', 'numero_orcamento', 'usuario_nome', 'vendedor_nome'].map((c) => `${c}.ilike.*${f.busca}*`).join(','))
  q = f.grupo === 'programados'
    ? q.order('programado_para', { ascending: true }).order('id', { ascending: true })
    : q.order('enviado_em', { ascending: false }).order('id', { ascending: false })
  const inicio = (f.pagina - 1) * POR_PAGINA
  const [lista, ind, pendentes] = await Promise.all([
    q.range(inicio, inicio + POR_PAGINA - 1),
    supabase.rpc('followup_indicadores', { p_company_id: company_id, p_usuario_id: usuarioFiltro, p_desde: f.desde }),
    config.ativo ? contarPendentes(company_id, config, usuarioFiltro) : 0,
  ])
  // Página que deixou de existir (itens mudaram de situação): o PostgREST responde erro, não vazio.
  const foraDaFaixa = lista.error && (String(lista.error.code) === 'PGRST103' || Number(lista.status) === 416)
  if (lista.error && !foraDaFaixa) throw lista.error
  if (ind.error) throw ind.error
  if (foraDaFaixa && f.pagina > 1) return painel(user, { ...query, pagina: 1 })
  const i = ind.data || {}
  const enviados = Number(i.enviados) || 0
  const total = Number(lista.count) || 0
  const contatos = await contatosDe(company_id, (lista.data || []).map((a) => a.conversa_id))
  return {
    agora: new Date().toISOString(),
    escopo: usuarioFiltro ? 'proprio' : 'empresa',
    filtros: { grupo: f.grupo, periodo: f.periodo, busca: f.busca },
    indicadores: {
      ...i,
      pendentes_vinculo: pendentes,
      // null = sem base para calcular (a tela mostra "—", nunca 0% inventado).
      taxa_resposta: enviados > 0 ? Math.round(((Number(i.respondidos_apos) || 0) / enviados) * 1000) / 10 : null,
    },
    itens: (lista.data || []).map((a) => projetar(a, { contatos, p, userId })),
    paginacao: { pagina: f.pagina, por_pagina: POR_PAGINA, total, total_paginas: Math.max(1, Math.ceil(total / POR_PAGINA)) },
  }
}

/** Linha visível para este usuário, ou 404 (outra empresa, outro vendedor e inexistente são iguais). */
async function carregarVisivel(user, id) {
  const p = await exigir(user, 'ver')
  const company_id = gate.cid(user.company_id)
  await exigirInstalado(company_id)
  const n = Number(id)
  if (!Number.isInteger(n) || n <= 0) throw new FollowupError('Acompanhamento não encontrado.', 404)
  const { data, error } = await supabase.from('followup_acompanhamentos').select('*').eq('company_id', company_id).eq('id', n).maybeSingle()
  if (error) throw error
  if (!data || (!p.empresa && Number(data.usuario_id) !== Number(user.id))) throw new FollowupError('Acompanhamento não encontrado.', 404)
  return { a: data, p, company_id }
}

async function detalhe(user, id) {
  const { a, p, company_id } = await carregarVisivel(user, id)
  const [{ data: eventos, error }, contatos] = await Promise.all([
    supabase.from('followup_eventos').select('id, tipo, autor_id, detalhes, criado_em').eq('company_id', company_id).eq('acompanhamento_id', Number(a.id)).order('id', { ascending: true }).limit(100),
    contatosDe(company_id, [a.conversa_id]),
  ])
  if (error) throw error
  const autores = [...new Set((eventos || []).map((e) => Number(e.autor_id)).filter(Boolean))]
  const nomes = new Map()
  if (autores.length) {
    const { data } = await supabase.from('usuarios').select('id, nome').eq('company_id', company_id).in('id', autores)
    for (const u of data || []) nomes.set(Number(u.id), u.nome)
  }
  return {
    item: { ...projetar(a, { contatos, p, userId: Number(user.id) }), texto: a.texto || null },
    eventos: (eventos || []).map((e) => ({ id: Number(e.id), tipo: e.tipo, autor: nomes.get(Number(e.autor_id)) || null, detalhes: e.detalhes || {}, em: e.criado_em })),
  }
}

const JA_MUDOU = () => new FollowupError('Este acompanhamento já mudou de situação. Atualize a lista.', 409, 'JA_MUDOU')

async function cancelarManual(user, id, { io = null } = {}) {
  const { a, company_id } = await carregarVisivel(user, id)
  if (a.estado !== 'programado') throw JA_MUDOU()
  const feito = await transicionar(
    a, 'programado',
    { estado: 'cancelado_manual', motivo: 'cancelado_pelo_usuario', espera_motivo: null, encerrado_em: new Date().toISOString(), encerrado_por: Number(user.id) },
    { evento: 'cancelado_manual', autor_id: user.id }
  )
  if (!feito) throw JA_MUDOU()
  emitirMudou(io, company_id)
  return { ok: true }
}

async function reprogramar(user, id, body, { io = null } = {}) {
  const { a, company_id } = await carregarVisivel(user, id)
  if (a.estado !== 'programado') throw JA_MUDOU()
  const config = await gate.lerConfig(company_id)
  if (!config.ativo) throw new FollowupError('O Follow-up Inteligente está desativado.', 409)
  const pedido = typeof body?.programado_para === 'string' ? toMs(body.programado_para) : NaN
  if (!Number.isFinite(pedido)) throw new FollowupError('Informe a nova data e horário.')
  const agora = Date.now()
  if (pedido < agora + 60_000) throw new FollowupError('Escolha um horário a partir de 1 minuto no futuro.')
  if (pedido > agora + MAX_REPROGRAMACAO_MS) throw new FollowupError('O máximo é 30 dias à frente.')
  const { expediente } = await fatos.contextoDeHorario(company_id)
  let alvo = new Date(pedido)
  if (config.somente_horario_comercial) {
    alvo = regras.proximoHorarioComercial(pedido, expediente)
    if (!alvo) throw new FollowupError('A empresa não tem horário comercial aberto nas próximas semanas.', 409)
  }
  const expira = regras.calcularExpiracao(alvo, { somenteHorarioComercial: config.somente_horario_comercial, expediente })
  // Comparar `programado_para` evita que duas pessoas sobrescrevam uma à outra sem perceber.
  const { data, error } = await supabase
    .from('followup_acompanhamentos')
    .update({ programado_para: alvo.toISOString(), expira_em: expira.toISOString(), reprogramado_por: Number(user.id), espera_motivo: null, tentar_apos: null, atualizado_em: new Date().toISOString() })
    .eq('company_id', company_id).eq('id', Number(a.id)).eq('estado', 'programado').eq('programado_para', a.programado_para)
    .select('id').maybeSingle()
  if (error) throw error
  if (!data) throw JA_MUDOU()
  await registrarEvento({ company_id, acompanhamento_id: a.id, autor_id: user.id, tipo: 'reprogramado', detalhes: { de: a.programado_para, para: alvo.toISOString() } })
  emitirMudou(io, company_id)
  return { ok: true, programado_para: alvo.toISOString(), ajustado: alvo.getTime() !== pedido }
}

// ---------------------------------------------------------------------------
// Vincular envio (PDF, imagem ou texto sem o número)
// ---------------------------------------------------------------------------

async function pendentesDe(company_id, config, usuarioFiltro) {
  const ativos = await fatos.participantes(company_id)
  if (!ativos.size) return []
  return (await deteccao.operacoesSemAcompanhamento(company_id, config, { usuarioId: usuarioFiltro })).filter((o) => ativos.has(Number(o.usuario_id)))
}

async function contarPendentes(company_id, config, usuarioFiltro) {
  return (await pendentesDe(company_id, config, usuarioFiltro)).length
}

async function listarPendentes(user, query) {
  const p = await exigir(user, 'ver')
  const company_id = gate.cid(user.company_id)
  const config = await exigirInstalado(company_id)
  if (!config.ativo) return { itens: [] }
  const usuarioFiltro = !p.empresa || filtros(query).apenasMeus ? Number(user.id) : null
  const ops = (await pendentesDe(company_id, config, usuarioFiltro)).reverse().slice(0, 100)
  const [contatos, nomes] = await Promise.all([contatosDe(company_id, ops.map((o) => o.conversa_id)), fatos.usuariosAtivos(company_id, ops.map((o) => o.usuario_id))])
  return {
    itens: ops.map((o) => ({
      operacao_id: o.id,
      conversa_id: o.conversa_id,
      numero_orcamento: deteccao.numeroDa(o),
      valor: Number(o.wm_resultado_sanitizado?.valor_total ?? o.previa_sanitizada?.valor_total) || null,
      cliente: contatos.get(Number(o.conversa_id))?.nome || o.wm_resultado_sanitizado?.cliente?.nome || o.previa_sanitizada?.cliente?.nome || null,
      vendedor: nomes.get(Number(o.usuario_id)) || null,
      criado_em: o.criado_em,
    })),
  }
}

/** Orçamento pendente que ESTE usuário pode vincular. */
async function carregarPendente(user, operacaoId) {
  const p = await exigir(user, 'ver')
  const company_id = gate.cid(user.company_id)
  const config = await exigirInstalado(company_id)
  if (!config.ativo) throw new FollowupError('O Follow-up Inteligente está desativado.', 409)
  if (!/^[0-9a-f-]{36}$/i.test(String(operacaoId || ''))) throw new FollowupError('Orçamento não encontrado.', 404)
  const op = (await pendentesDe(company_id, config, p.empresa ? null : Number(user.id))).find((o) => o.id === String(operacaoId).toLowerCase())
  if (!op) throw new FollowupError('Orçamento não encontrado ou já acompanhado.', 404)
  return { op, config, company_id }
}

async function mensagensEnviadas(company_id, op) {
  const { falhou, foiEnviada } = regras
  const { ehMensagemFollowup } = require('../../helpers/followupMarcador')
  const todas = await fatos.mensagensDesde(company_id, [op.conversa_id], toMs(op.criado_em))
  return todas.filter(
    (m) => m.direcao === 'out' && m.apagada_para_todos !== true && !['reaction', 'call'].includes(String(m.tipo)) && !falhou(m) && foiEnviada(m) && !ehMensagemFollowup(m)
  )
}

/** Ser dono do orçamento não basta: só quem pode VER a conversa hoje lê as mensagens dela. */
async function exigirConversaVisivel(user, conversa_id) {
  const { assertPermissaoConversa } = require('../chat/access/conversationPolicy')
  const { data: deps, error } = await supabase.from('usuario_departamentos').select('departamento_id').eq('company_id', gate.cid(user.company_id)).eq('usuario_id', Number(user.id))
  if (error) throw error
  const r = await assertPermissaoConversa({
    company_id: gate.cid(user.company_id), conversa_id: Number(conversa_id), user_id: Number(user.id), role: user.perfil,
    user_dep_ids: deps?.length ? deps.map((d) => Number(d.departamento_id)) : user.departamento_ids || [],
  })
  if (!r?.ok) throw new FollowupError('Você não tem mais acesso à conversa deste orçamento.', 403, 'CONVERSA_SEM_ACESSO')
}

/** Mensagens que podem ter levado o orçamento: saídas confirmadas, depois de ele ser criado. */
async function candidatas(user, operacaoId) {
  const { op, company_id } = await carregarPendente(user, operacaoId)
  await exigirConversaVisivel(user, op.conversa_id)
  const peso = (m) => (['arquivo', 'documento', 'document', 'imagem', 'image'].includes(String(m.tipo)) ? 0 : 1)
  const lista = (await mensagensEnviadas(company_id, op)).sort((a, b) => peso(a) - peso(b) || toMs(a.criado_em) - toMs(b.criado_em)).slice(0, 30)
  return {
    numero_orcamento: deteccao.numeroDa(op),
    mensagens: lista.map((m) => ({
      id: Number(m.id),
      tipo: m.tipo || 'texto',
      texto: String(m.texto || '').replace(/\s+/g, ' ').trim().slice(0, 140) || null,
      arquivo: m.nome_arquivo || null,
      em: new Date(toMs(m.criado_em)).toISOString(),
    })),
  }
}

async function vincular(user, operacaoId, body, { io = null } = {}) {
  const { op, config, company_id } = await carregarPendente(user, operacaoId)
  await exigirConversaVisivel(user, op.conversa_id)
  const id = Number(body?.mensagem_id)
  if (!Number.isInteger(id) || id <= 0) throw new FollowupError('Escolha a mensagem em que o orçamento foi enviado.')
  // Só vale mensagem da PRÓPRIA conversa, de saída, confirmada e posterior ao orçamento.
  const mensagem = (await mensagensEnviadas(company_id, op)).find((m) => Number(m.id) === id)
  if (!mensagem) throw new FollowupError('Esta mensagem não pode ser usada como envio do orçamento.', 409)
  const nomes = await fatos.usuariosAtivos(company_id, [op.usuario_id])
  if (!nomes.size) throw new FollowupError('O vendedor deste orçamento está inativo.', 409)
  const r = await deteccao.iniciar({
    company_id, op, mensagem, config, horario: await fatos.contextoDeHorario(company_id), usuarioNome: nomes.get(Number(op.usuario_id)), vinculo: 'manual', autor_id: Number(user.id),
  })
  if (r.acao !== 'criado') {
    const textos = {
      existe: 'Este orçamento já tem acompanhamento.',
      ocupado: 'Há um follow-up saindo agora para este cliente. Tente de novo em instantes.',
      antigo: 'Orçamento enviado antes da ativação não é acompanhado.',
      atendente_inativo: 'O vendedor deste orçamento não participa do follow-up.',
      sem_expediente: 'A empresa não tem horário comercial aberto nas próximas semanas.',
      sem_telefone: 'A conversa não tem um telefone utilizável.',
    }
    throw new FollowupError(textos[r.acao] || 'Não foi possível vincular agora.', 409)
  }
  emitirMudou(io, company_id)
  return { ok: true, id: r.id, estado: r.estado }
}

// ---------------------------------------------------------------------------
// Avisos de resposta (sobrevivem a F5 e ao navegador fechado)
// ---------------------------------------------------------------------------

async function avisos(user) {
  const p = await permissoes(user)
  const company_id = gate.cid(user.company_id)
  if (!p.ver || !gate.moduloLigado()) return { itens: [] }
  const { data, error } = await supabase
    .from('followup_acompanhamentos')
    .select('id, conversa_id, cliente_nome, numero_orcamento, valor, estado, resposta_em')
    .eq('company_id', company_id).eq('usuario_id', Number(user.id))
    .not('resposta_em', 'is', null).is('resposta_vista_em', null)
    .gte('resposta_em', new Date(Date.now() - JANELA_RESPOSTA_MS).toISOString())
    .order('resposta_em', { ascending: false }).limit(20)
  if (error) {
    if (gate.tabelaAusente(error)) return { itens: [] }
    throw error
  }
  return {
    itens: (data || []).map((a) => ({
      acompanhamento_id: Number(a.id), conversa_id: a.conversa_id, cliente: a.cliente_nome, numero_orcamento: a.numero_orcamento,
      valor: a.valor != null ? Number(a.valor) : null, apos_followup: ['enviado', 'incerto'].includes(a.estado), em: a.resposta_em,
    })),
  }
}

async function avisoVisto(user, body) {
  const company_id = gate.cid(user.company_id)
  const ids = (Array.isArray(body?.ids) ? body.ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100)
  if (!ids.length) return { ok: true }
  const { error } = await supabase
    .from('followup_acompanhamentos').update({ resposta_vista_em: new Date().toISOString() })
    .eq('company_id', company_id).eq('usuario_id', Number(user.id)).in('id', ids).is('resposta_vista_em', null)
  if (error && !gate.tabelaAusente(error)) throw error
  return { ok: true }
}

module.exports = {
  estado, salvarConfig, listarAtendentes, salvarAtendentes, previsualizar,
  painel, detalhe, cancelarManual, reprogramar,
  listarPendentes, candidatas, vincular, avisos, avisoVisto,
  proximaAcao,
}
