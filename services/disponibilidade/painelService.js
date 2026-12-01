'use strict'

/** Smart Status — casos de uso das telas (minha disponibilidade e gestão da equipe). */

const supabase = require('../../config/supabase')
const { fusoDaEmpresa } = require('./fuso')
const { MENSAGENS_PADRAO, VARIAVEIS, TIPO_IDS, TIPOS, MAX_MENSAGEM, EVENTOS, DisponibilidadeError } = require('./constantes')
const { cid, moduloLigado, lerConfig } = require('./gate')
const { janelasProximas, escolherTemplate, rotuloDoTipo, toMs, formatarHora } = require('./regras')
const cfg = require('./configService')
const sessoes = require('./sessaoService')
const { listarUsuarios, usuariosNoEscopo, exigirUsuarioNoEscopo, permissoesDisponibilidade } = require('./acesso')
const { calcularPendentes, contarPendentesPorUsuario } = require('./pendentesService')
const { auditar, emitirUsuario, emitirEmpresa } = require('./suporte')

const MAX_LOTE = 200

/** Config da empresa + módulo ligado. Desligado em qualquer nível → { ativo:false }. */
async function estadoEmpresa(companyId) {
  const ligado = moduloLigado()
  const config = await lerConfig(companyId)
  return { ligado, config, ativo: ligado && config.instalado && config.ativo }
}

async function exigirAtivo(companyId) {
  const est = await estadoEmpresa(companyId)
  if (!est.ativo) {
    throw new DisponibilidadeError('A disponibilidade inteligente não está ativada para esta empresa.', 403, 'DESATIVADO')
  }
  return est.config
}

function exigirPermissao(perms, chave) {
  if (!perms[chave]) throw new DisponibilidadeError('Sem permissão para esta ação.', 403, 'PERMISSAO_NEGADA')
}

function textosPadrao(config) {
  return Object.fromEntries(TIPO_IDS.map((t) => [t, escolherTemplate(t, { pessoal: null, config }).texto]))
}

/** Depois de gravar: se a ausência mudou no meio, a configuração JÁ está salva — não é erro. */
async function realinhar(p) {
  await sessoes.realinharAlmocoAutomatico(p).catch((e) => console.warn('[disponibilidade] realinhar:', e?.message || e))
}

/**
 * Próximo almoço de cada pessoa, para exibição (até 7 dias adiante). Pula o que já foi feito hoje
 * e mostra o novo início de quem adiou.
 * @param {Map<number, {horarios}>} atendentes
 * @returns {Promise<Map<number, {inicio, fim, adiado}|null>>}
 */
async function proximosAlmocos(company_id, atendentes, agora, timezone) {
  const candidatas = new Map()
  for (const [id, a] of atendentes) {
    candidatas.set(id, janelasProximas(a.horarios, agora, timezone, 7).filter((x) => x.fim.getTime() > agora.getTime()))
  }
  // Só as duas primeiras (hoje/amanhã) podem já estar tratadas.
  const ids = [...candidatas].filter(([, l]) => l.length).map(([id]) => id)
  const chaves = [...new Set([...candidatas.values()].flatMap((l) => l.slice(0, 2).map((j) => j.chave)))]
  const periodos = new Map()
  for (let i = 0; chaves.length && i < ids.length; i += 100) {
    const { data, error } = await supabase
      .from('disponibilidade_periodos')
      .select('usuario_id, chave, consumido_em, adiado_ate')
      .eq('company_id', company_id)
      .in('usuario_id', ids.slice(i, i + 100))
      .in('chave', chaves)
      .limit(1000)
    if (error) cfg.lancarSeNaoInstalado(error)
    for (const p of data || []) periodos.set(`${Number(p.usuario_id)}|${p.chave}`, p)
  }
  const out = new Map()
  for (const [id, lista] of candidatas) {
    const j = lista.find((x) => !periodos.get(`${id}|${x.chave}`)?.consumido_em)
    if (!j) {
      out.set(id, null)
      continue
    }
    const adiado = toMs(periodos.get(`${id}|${j.chave}`)?.adiado_ate)
    const vale = Number.isFinite(adiado) && adiado > j.inicio.getTime()
    out.set(id, { inicio: (vale ? new Date(adiado) : j.inicio).toISOString(), fim: j.fim.toISOString(), adiado: vale })
  }
  return out
}

async function proximoAlmocoDe(company_id, usuario_id, atendente, agora, timezone) {
  return (await proximosAlmocos(company_id, new Map([[Number(usuario_id), atendente]]), agora, timezone)).get(Number(usuario_id))
}

const tiposComResposta = (a) => TIPO_IDS.filter((t) => a.mensagens[t]?.ativa === true)

// ---------------------------------------------------------------------------
// Minha disponibilidade
// ---------------------------------------------------------------------------

/** Estado leve para o botão da barra (boot e realtime): poucas leituras, sem formulário. */
async function meuResumo(user) {
  const company_id = cid(user.company_id)
  const est = await estadoEmpresa(company_id)
  if (!est.ativo) return { ativo: false, instalado: est.config.instalado, agora: new Date().toISOString() }
  const perms = await permissoesDisponibilidade(user)
  if (!perms.ver) return { ativo: false, agora: new Date().toISOString() }
  const [sessao, retorno] = await Promise.all([
    sessoes.getSessaoAtiva(company_id, user.id),
    est.config.notificar_retorno ? sessoes.getRetornoNaoVisto(company_id, user.id) : null,
  ])
  const pendentes = await calcularPendentes(company_id, [user.id])
  return {
    ativo: true,
    agora: new Date().toISOString(),
    permissoes: perms,
    sessao: sessoes.formatarSessao(sessao),
    // Só saúda quem está de volta: durante uma nova ausência o aviso espera.
    retorno: !sessao && retorno ? { sessao: sessoes.formatarSessao(retorno), clientes_aguardando: pendentes.length } : null,
    pendentes: pendentes.map((p) => ({ conversa_id: p.conversa_id, desde: p.desde, ultima: p.ultima })),
  }
}

async function minhaDisponibilidade(user) {
  const resumo = await meuResumo(user)
  if (!resumo.ativo) return resumo
  const company_id = cid(user.company_id)
  const config = await lerConfig(company_id)
  const [atendente, [usuario], fuso, emp] = await Promise.all([
    cfg.carregarAtendente(company_id, user.id),
    listarUsuarios(company_id, { ids: [Number(user.id)] }),
    fusoDaEmpresa(company_id),
    supabase.from('empresas').select('nome').eq('id', company_id).maybeSingle(),
  ])
  const agora = new Date()
  return {
    ...resumo,
    usuario: usuario || { id: Number(user.id), nome: '', departamentos: [] },
    empresa_nome: emp?.data?.nome || '',
    fuso: { timezone: fuso.timezone, timezone_label: fuso.timezone_label },
    config: atendente.config,
    horarios: atendente.horarios,
    mensagens: atendente.mensagens,
    proximo_almoco: await proximoAlmocoDe(company_id, user.id, atendente, agora, fuso.timezone),
    textos_padrao: textosPadrao(config),
    variaveis: VARIAVEIS,
    max_mensagem: MAX_MENSAGEM,
    modo_filas: config.modo_filas,
    permite_mensagens_proprias: config.permite_mensagens_proprias,
    // O que a EMPRESA + o gestor deixam este atendente fazer (o backend confere de novo ao salvar).
    pode: {
      manual: config.permite_manual && resumo.permissoes.alterar,
      horarios: config.permite_horarios_proprios && resumo.permissoes.horarios && !atendente.config.bloqueado_gestor,
      automatico: config.permite_automatico,
      mensagens: config.permite_mensagens_proprias && resumo.permissoes.mensagens && !atendente.config.bloqueado_gestor,
      resposta: resumo.permissoes.horarios && !atendente.config.bloqueado_gestor,
      prorrogar: config.permite_prorrogacao && atendente.config.permite_prorrogar && resumo.permissoes.alterar,
      retorno: config.permite_alterar_retorno && resumo.permissoes.alterar,
      bloqueado_gestor: atendente.config.bloqueado_gestor,
    },
  }
}

async function salvarMinhaConfig(user, body, { io = null } = {}) {
  const company_id = cid(user.company_id)
  const config = await exigirAtivo(company_id)
  const perms = await permissoesDisponibilidade(user)
  exigirPermissao(perms, 'ver')
  const atual = await cfg.carregarAtendente(company_id, user.id)
  const patch = cfg.reduzirPatch(cfg.validarPatchAtendente(body), atual)
  if (!cfg.patchVazio(patch)) {
    cfg.exigirPermitidoAoAtendente(patch, { empresa: config, atual, permissoes: perms })
    await cfg.gravarAtendente(company_id, user.id, patch, user.id)
    await auditar({ company_id, usuario_id: user.id, autor_id: user.id, acao: 'configuracao_propria', detalhes: cfg.resumoPatch(patch) })
    if (patch.horarios) await realinhar({ company_id, usuario_id: user.id, io })
    emitirUsuario(io, user.id, EVENTOS.MINHA, { company_id, usuario_id: Number(user.id), motivo: 'config' })
    emitirEmpresa(io, company_id, EVENTOS.EQUIPE, { usuario_id: Number(user.id), motivo: 'config' })
  }
  return minhaDisponibilidade(user)
}

async function iniciarMinha(user, body, { io = null } = {}) {
  const config = await exigirAtivo(user.company_id)
  const perms = await permissoesDisponibilidade(user)
  exigirPermissao(perms, 'alterar')
  if (!config.permite_manual) throw new DisponibilidadeError('A empresa não permite iniciar ausências manualmente.', 403, 'NAO_PERMITIDO')
  const sessao = await sessoes.iniciarAusencia({
    company_id: user.company_id,
    usuario_id: user.id,
    autor_id: user.id,
    origem: 'manual',
    tipo: body.tipo,
    retorno_previsto: body.retorno_previsto,
    duracao_min: body.duracao_min,
    sem_previsao: body.sem_previsao === true,
    rotulo: body.rotulo,
    cor: body.cor,
    substituir: body.substituir === true,
    io,
  })
  if (sessao.tipo === 'personalizada' && (body.rotulo || body.cor)) {
    // O nome e a cor usados viram a sugestão da próxima vez (validados acima).
    const { config } = cfg.validarPatchAtendente({ personalizado_rotulo: body.rotulo ?? null, personalizado_cor: body.cor })
    await cfg
      .gravarAtendente(user.company_id, user.id, { config }, user.id)
      .catch((e) => console.warn('[disponibilidade] lembrar ausência personalizada:', e?.message || e))
  }
  return sessao
}

/** Voltar a atender é sempre permitido (mesmo com o módulo desligado ou sem permissão de alterar). */
async function retornarMinha(user, { io = null } = {}) {
  const sessao = await sessoes.encerrarAusencia({ company_id: user.company_id, usuario_id: user.id, autor_id: user.id, motivo: 'retorno_manual', io })
  return { encerrada: !!sessao, sessao }
}

async function prorrogarMinha(user, body, { io = null } = {}) {
  const config = await exigirAtivo(user.company_id)
  exigirPermissao(await permissoesDisponibilidade(user), 'alterar')
  const { config: pref } = await cfg.carregarAtendente(user.company_id, user.id)
  if (!config.permite_prorrogacao || !pref.permite_prorrogar) {
    throw new DisponibilidadeError('A prorrogação não está permitida.', 403, 'NAO_PERMITIDO')
  }
  return sessoes.prorrogarAusencia({ company_id: user.company_id, usuario_id: user.id, autor_id: user.id, minutos: body.minutos, io })
}

async function alterarMeuRetorno(user, body, { io = null } = {}) {
  const config = await exigirAtivo(user.company_id)
  exigirPermissao(await permissoesDisponibilidade(user), 'alterar')
  if (!config.permite_alterar_retorno) throw new DisponibilidadeError('A alteração do retorno não está permitida.', 403, 'NAO_PERMITIDO')
  return sessoes.alterarRetorno({ company_id: user.company_id, usuario_id: user.id, autor_id: user.id, retorno_previsto: body.retorno_previsto, io })
}

async function adiarMeuAlmoco(user, body, { io = null } = {}) {
  await exigirAtivo(user.company_id)
  exigirPermissao(await permissoesDisponibilidade(user), 'alterar')
  return sessoes.adiarAlmoco({ company_id: user.company_id, usuario_id: user.id, minutos: body.minutos, io })
}

// ---------------------------------------------------------------------------
// Equipe
// ---------------------------------------------------------------------------

function statusDe(sessao) {
  return sessao ? sessao.tipo : 'disponivel'
}

async function painelEquipe(user) {
  const company_id = cid(user.company_id)
  const perms = await permissoesDisponibilidade(user)
  exigirPermissao(perms, 'equipe_ver')
  const est = await estadoEmpresa(company_id)
  const base = {
    modulo_ligado: est.ligado,
    instalado: est.config.instalado,
    ativo: est.ativo,
    permissoes: perms,
    agora: new Date().toISOString(),
  }
  if (!est.config.instalado) return { ...base, indicadores: null, itens: [], departamentos: [] }

  const usuarios = await usuariosNoEscopo(user)
  const ids = usuarios.map((u) => u.id)
  const [fuso, atendentes, ativas, pendentes] = await Promise.all([
    fusoDaEmpresa(company_id),
    cfg.carregarAtendentes(company_id, ids),
    sessoes.listarSessoesAtivas(company_id),
    contarPendentesPorUsuario(company_id, ids),
  ])
  const sessaoDe = new Map(ativas.map((s) => [Number(s.usuario_id), s]))
  const agora = new Date()
  const almocos = await proximosAlmocos(company_id, atendentes, agora, fuso.timezone)

  const itens = usuarios.map((u) => {
    const a = atendentes.get(u.id)
    const s = sessoes.formatarSessao(sessaoDe.get(u.id))
    const almoco = almocos.get(u.id) || null
    const respostas = tiposComResposta(a)
    return {
      id: u.id,
      nome: u.nome,
      perfil: u.perfil,
      departamentos: u.departamentos,
      status: statusDe(s),
      status_rotulo: s ? s.rotulo : 'Disponível',
      status_cor: s ? s.cor : 'verde',
      sessao: s,
      proximo_almoco: almoco,
      almoco_inicio: almoco ? formatarHora(almoco.inicio, fuso.timezone) : null,
      retorno_previsto: s?.retorno_previsto || null,
      modo: a.config.modo,
      automacao_ativa: a.config.automacao_ativa,
      bloqueado_gestor: a.config.bloqueado_gestor,
      resposta_automatica: a.config.automacao_ativa && respostas.length > 0,
      tipos_com_resposta: respostas,
      dias_almoco: a.horarios.filter((h) => h.ativo).map((h) => ({ dia_semana: h.dia_semana, inicio: h.inicio, fim: h.fim })),
      mensagem_personalizada: Object.values(a.mensagens).some((m) => m.texto),
      clientes_aguardando: pendentes.get(u.id) || 0,
    }
  })
  const conta = (st) => itens.filter((i) => i.status === st).length
  const departamentos = new Map()
  for (const u of usuarios) for (const d of u.departamentos) departamentos.set(d.id, d.nome)
  return {
    ...base,
    fuso: { timezone: fuso.timezone, timezone_label: fuso.timezone_label },
    modo_filas: est.config.modo_filas,
    permite_automatico: est.config.permite_automatico,
    indicadores: {
      total: itens.length,
      disponiveis: conta('disponivel'),
      almoco: conta('almoco'),
      pausa: conta('pausa'),
      reuniao: conta('reuniao'),
      treinamento: conta('treinamento'),
      indisponiveis: conta('indisponivel') + conta('personalizada'),
      clientes_aguardando: itens.reduce((n, i) => n + i.clientes_aguardando, 0),
    },
    itens,
    departamentos: [...departamentos].map(([id, nome]) => ({ id, nome })).sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')),
  }
}

async function detalheAtendente(user, alvoId) {
  const perms = await permissoesDisponibilidade(user)
  exigirPermissao(perms, 'equipe_ver')
  const alvo = await exigirUsuarioNoEscopo(user, alvoId)
  const company_id = cid(user.company_id)
  const [config, atendente, sessao, fuso, emp] = await Promise.all([
    lerConfig(company_id),
    cfg.carregarAtendente(company_id, alvo.id),
    sessoes.getSessaoAtiva(company_id, alvo.id),
    fusoDaEmpresa(company_id),
    supabase.from('empresas').select('nome').eq('id', company_id).maybeSingle(),
  ])
  return {
    usuario: alvo,
    empresa_nome: emp?.data?.nome || '',
    proximo_almoco: await proximoAlmocoDe(company_id, alvo.id, atendente, new Date(), fuso.timezone),
    ativo: moduloLigado() && config.instalado && config.ativo,
    permite_automatico: config.permite_automatico,
    permite_mensagens_proprias: config.permite_mensagens_proprias,
    config: atendente.config,
    horarios: atendente.horarios,
    mensagens: atendente.mensagens,
    sessao: sessoes.formatarSessao(sessao),
    textos_padrao: textosPadrao(config),
    variaveis: VARIAVEIS,
    max_mensagem: MAX_MENSAGEM,
    fuso: { timezone: fuso.timezone, timezone_label: fuso.timezone_label },
    permissoes: perms,
  }
}

async function exigirGestaoAtiva(user) {
  const perms = await permissoesDisponibilidade(user)
  exigirPermissao(perms, 'equipe_gerenciar')
  const config = await lerConfig(user.company_id)
  if (!config.instalado) cfg.lancarSeNaoInstalado({ code: 'PGRST205' })
  if (!moduloLigado()) throw new DisponibilidadeError('A disponibilidade inteligente está desligada no servidor.', 403, 'DESATIVADO')
  return { perms, config }
}

async function salvarAtendente(user, alvoId, body, { io = null } = {}) {
  await exigirGestaoAtiva(user)
  const alvo = await exigirUsuarioNoEscopo(user, alvoId)
  const company_id = cid(user.company_id)
  const atual = await cfg.carregarAtendente(company_id, alvo.id)
  const bruto = cfg.validarPatchAtendente(body, { gestor: true })
  const patch = cfg.reduzirPatch(bruto, atual)
  if (!cfg.patchVazio(patch)) {
    await cfg.gravarAtendente(company_id, alvo.id, patch, user.id)
    await auditar({ company_id, usuario_id: alvo.id, autor_id: user.id, acao: 'configuracao_gestor', detalhes: cfg.resumoPatch(patch) })
    if (patch.horarios) await realinhar({ company_id, usuario_id: alvo.id, io })
    emitirUsuario(io, alvo.id, EVENTOS.MINHA, { company_id, usuario_id: alvo.id, motivo: 'config' })
    emitirEmpresa(io, company_id, EVENTOS.EQUIPE, { usuario_id: alvo.id, motivo: 'config' })
  }
  return detalheAtendente(user, alvo.id)
}

async function finalizarAusenciaDe(user, alvoId, { io = null } = {}) {
  await exigirGestaoAtiva(user)
  const alvo = await exigirUsuarioNoEscopo(user, alvoId)
  const sessao = await sessoes.encerrarAusencia({
    company_id: user.company_id,
    usuario_id: alvo.id,
    autor_id: user.id,
    motivo: 'encerrada_gestor',
    io,
  })
  if (!sessao) throw new DisponibilidadeError('Este atendente não está em ausência.', 409, 'SEM_SESSAO')
  return { sessao }
}

async function iniciarAusenciaDe(user, alvoId, body, { io = null } = {}) {
  await exigirGestaoAtiva(user)
  await exigirAtivo(user.company_id)
  const alvo = await exigirUsuarioNoEscopo(user, alvoId)
  return sessoes.iniciarAusencia({
    company_id: user.company_id,
    usuario_id: alvo.id,
    autor_id: user.id,
    origem: 'gestor',
    tipo: body.tipo,
    retorno_previsto: body.retorno_previsto,
    duracao_min: body.duracao_min,
    sem_previsao: body.sem_previsao === true,
    rotulo: body.rotulo,
    cor: body.cor,
    substituir: body.substituir === true,
    io,
  })
}

/**
 * Configuração em massa. `confirmar !== true` = só PRÉVIA (nada é gravado).
 * Textos personalizados só são sobrescritos com `sobrescrever_mensagens: true`.
 */
async function aplicarEmLote(user, body, { io = null } = {}) {
  await exigirGestaoAtiva(user)
  const company_id = cid(user.company_id)
  const ids = [...new Set((Array.isArray(body.usuario_ids) ? body.usuario_ids : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0)
  if (!ids.length) throw new DisponibilidadeError('Selecione pelo menos um atendente.')
  if (ids.length > MAX_LOTE) throw new DisponibilidadeError(`Selecione no máximo ${MAX_LOTE} atendentes por vez.`)
  const bruto = cfg.validarPatchAtendente(body.alteracoes || {}, { gestor: true })
  if (cfg.patchVazio(bruto)) throw new DisponibilidadeError('Escolha o que será aplicado.')

  const escopo = new Map((await usuariosNoEscopo(user)).map((u) => [u.id, u]))
  if (ids.some((id) => !escopo.has(id))) {
    throw new DisponibilidadeError('Há atendentes fora do seu alcance na seleção.', 404, 'ATENDENTE_NAO_ENCONTRADO')
  }
  const sobrescrever = body.sobrescrever_mensagens === true
  const atuais = await cfg.carregarAtendentes(company_id, ids)
  const plano = ids.map((id) => {
    const atual = atuais.get(id)
    const preservados = []
    const mensagens = (bruto.mensagens || []).map((m) => {
      if (m.texto === undefined || sobrescrever || !atual.mensagens[m.tipo]?.texto) return m
      preservados.push(m.tipo)
      const { texto: _ignorado, ...resto } = m
      return resto
    })
    const patch = cfg.reduzirPatch({ ...bruto, mensagens }, atual)
    return { id, usuario: escopo.get(id), patch, preservados, muda: !cfg.patchVazio(patch) }
  })
  const previa = plano.map((p) => ({
    id: p.id,
    nome: p.usuario.nome,
    departamentos: p.usuario.departamentos,
    muda: p.muda,
    mensagens_preservadas: p.preservados.map((t) => rotuloDoTipo(t)),
  }))
  if (body.confirmar !== true) return { previa, aplicado: false, total: previa.filter((p) => p.muda).length }

  let aplicados = 0
  const falhas = []
  for (const p of plano) {
    if (!p.muda) continue
    try {
      await cfg.gravarAtendente(company_id, p.id, p.patch, user.id)
      await auditar({ company_id, usuario_id: p.id, autor_id: user.id, acao: 'configuracao_lote', detalhes: cfg.resumoPatch(p.patch) })
      if (p.patch.horarios) await realinhar({ company_id, usuario_id: p.id, io })
      emitirUsuario(io, p.id, EVENTOS.MINHA, { company_id, usuario_id: p.id, motivo: 'config' })
      aplicados += 1
    } catch (e) {
      console.warn('[disponibilidade] lote:', { company_id, usuario_id: p.id, erro: e?.message || String(e) })
      falhas.push({ id: p.id, nome: p.usuario.nome })
    }
  }
  emitirEmpresa(io, company_id, EVENTOS.EQUIPE, { motivo: 'lote' })
  return { previa, aplicado: true, total: aplicados, falhas }
}

// ---------------------------------------------------------------------------
// Regras da empresa
// ---------------------------------------------------------------------------

async function obterRegras(user) {
  exigirPermissao(await permissoesDisponibilidade(user), 'regras')
  const config = await lerConfig(user.company_id)
  return {
    config,
    modulo_ligado: moduloLigado(),
    instalado: config.instalado,
    textos_sistema: MENSAGENS_PADRAO,
    tipos: TIPO_IDS.map((id) => ({ id, rotulo: TIPOS[id].rotulo })),
    variaveis: VARIAVEIS,
    max_mensagem: MAX_MENSAGEM,
  }
}

async function salvarRegras(user, body, { io = null } = {}) {
  exigirPermissao(await permissoesDisponibilidade(user), 'regras')
  const company_id = cid(user.company_id)
  const antes = await lerConfig(company_id)
  const depois = await cfg.salvarConfigEmpresa(company_id, user.id, body, { io })
  if (antes.ativo && !depois.ativo) {
    // Desligou: ninguém fica "preso" ausente para quando religar. Sem avisos e sem apagar nada.
    for (const s of await sessoes.listarSessoesAtivas(company_id)) {
      await sessoes
        .encerrarAusencia({ company_id, usuario_id: s.usuario_id, autor_id: user.id, motivo: 'funcionalidade_desativada', sessao: s, io, silencioso: true })
        .catch((e) => console.warn('[disponibilidade] desligar:', e?.message || e))
    }
  }
  emitirEmpresa(io, company_id, EVENTOS.EQUIPE, { motivo: 'config', ativo: depois.ativo })
  return obterRegras(user)
}

async function auditoriaDe(user, alvoId, { limit = 50 } = {}) {
  const perms = await permissoesDisponibilidade(user)
  exigirPermissao(perms, 'historico')
  const alvo = await exigirUsuarioNoEscopo(user, alvoId)
  const { data, error } = await supabase
    .from('disponibilidade_auditoria')
    .select('id, autor_id, sessao_id, acao, detalhes, criado_em')
    .eq('company_id', cid(user.company_id))
    .eq('usuario_id', alvo.id)
    .order('criado_em', { ascending: false })
    .limit(Math.max(1, Math.min(200, Number(limit) || 50)))
  if (error) cfg.lancarSeNaoInstalado(error)
  const autores = new Map((await listarUsuarios(user.company_id, { somenteAtivos: false })).map((u) => [u.id, u.nome]))
  return {
    usuario: alvo,
    itens: (data || []).map((r) => ({
      ...r,
      id: Number(r.id),
      criado_em: new Date(toMs(r.criado_em)).toISOString(),
      autor_nome: r.autor_id ? autores.get(Number(r.autor_id)) || 'Usuário' : 'Sistema',
    })),
  }
}

module.exports = {
  estadoEmpresa,
  exigirPermissao,
  meuResumo,
  minhaDisponibilidade,
  salvarMinhaConfig,
  iniciarMinha,
  retornarMinha,
  prorrogarMinha,
  alterarMeuRetorno,
  adiarMeuAlmoco,
  painelEquipe,
  detalheAtendente,
  salvarAtendente,
  finalizarAusenciaDe,
  iniciarAusenciaDe,
  aplicarEmLote,
  obterRegras,
  salvarRegras,
  auditoriaDe,
}
