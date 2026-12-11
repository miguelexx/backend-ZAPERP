const supabase = require('../config/supabase')
const { invalidateColaboradoresEncaminharCache } = require('../helpers/colaboradoresEncaminharHelper')
const jwt = require('jsonwebtoken')
const bcrypt = require('bcryptjs')
const crmSync = require('../services/crmSyncService')
const { empresaModuloCrmHabilitado } = require('../helpers/moduloCrmEmpresa')
// Orçamento WM: env global WM_ORCAMENTOS_ENABLED E wm_orcamento_integracoes.ativo da empresa.
// Helper com cache de 20 s; com a env desligada nem consulta o banco. Fail-closed (doc 36, D2).
const { orcamentoWmHabilitado } = require('../helpers/orcamentoWmFlag')
// O CRM interno foi removido; hoje a flag crm_habilitado reflete a integração
// com o CRM Avançado (env CRM_AVANCADO_URL + ZAP_SSO_SECRET). Quando ativa, o
// frontend mostra o botão «Enviar ao CRM» no chat. Avaliado no carregamento do
// módulo — reinicie o processo (pm2 restart --update-env) após alterar as vars.
// Este é o interruptor MESTRE (por ambiente); o valor devolvido ao frontend é
// combinado com a flag POR EMPRESA (empresas.crm_habilitado) em getMe.
const crm_habilitado = crmSync.isEnabled()

/** GET /usuarios/me — perfil do usuário logado (inclui preferências) */
exports.getMe = async (req, res) => {
  try {
    const { id: user_id, company_id } = req.user

    const [empFlagsResult, userResult] = await Promise.allSettled([
      supabase.from('empresas').select('separar_mensagens_disparadas, atendimento_modo_simples, modulo_campanhas_ativo').eq('id', company_id).maybeSingle(),
      supabase.from('usuarios').select('id, nome, email, perfil, departamento_id, mostrar_nome_ao_cliente').eq('id', user_id).eq('company_id', company_id).maybeSingle(),
    ])

    const separar_mensagens_disparadas = empFlagsResult.status === 'fulfilled'
      ? !!empFlagsResult.value?.data?.separar_mensagens_disparadas
      : false
    const atendimento_modo_simples = empFlagsResult.status === 'fulfilled'
      ? !!empFlagsResult.value?.data?.atendimento_modo_simples
      : false
    const modulo_campanhas_ativo = empFlagsResult.status === 'fulfilled'
      ? !!empFlagsResult.value?.data?.modulo_campanhas_ativo
      : false

    // CRM efetivo = interruptor de ambiente E flag da empresa (default true se a
    // coluna ainda não existir — não derruba o CRM por leitura indisponível).
    const crm_habilitado_efetivo = crm_habilitado
      ? await empresaModuloCrmHabilitado(company_id)
      : false

    const orcamento_wm_habilitado = await orcamentoWmHabilitado(company_id)

    let { data, error } = userResult.status === 'fulfilled'
      ? userResult.value
      : { data: null, error: new Error('Falha ao buscar usuário') }
    if (error && (String(error.message || '').includes('mostrar_nome_ao_cliente') || String(error.message || '').includes('does not exist'))) {
      const res2 = await supabase.from('usuarios').select('id, nome, email, perfil, departamento_id').eq('id', user_id).eq('company_id', company_id).maybeSingle()
      data = res2.data
      error = res2.error
      if (error) { console.error('[userController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }
      if (!data) return res.status(404).json({ error: 'Usuário não encontrado' })
      return res.json({ ...data, mostrar_nome_ao_cliente: true, crm_habilitado: crm_habilitado_efetivo, separar_mensagens_disparadas, atendimento_modo_simples, modulo_campanhas_ativo, orcamento_wm_habilitado })
    }
    if (error) { console.error('[userController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }
    if (!data) return res.status(404).json({ error: 'Usuário não encontrado' })
    const { obterDepartamentoIdsDoUsuario } = require('../helpers/usuarioDepartamentosHelper')
    const departamento_ids = await obterDepartamentoIdsDoUsuario(user_id, company_id, data)
    return res.json({
      ...data,
      departamento_ids,
      mostrar_nome_ao_cliente: data.mostrar_nome_ao_cliente !== false,
      crm_habilitado: crm_habilitado_efetivo,
      separar_mensagens_disparadas,
      atendimento_modo_simples,
      modulo_campanhas_ativo,
      orcamento_wm_habilitado,
    })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao buscar perfil' })
  }
}

/** PATCH /usuarios/me — atualiza preferências do usuário logado */
exports.patchMe = async (req, res) => {
  try {
    const { id: user_id, company_id } = req.user
    const { mostrar_nome_ao_cliente } = req.body || {}
    if (typeof mostrar_nome_ao_cliente !== 'boolean') return res.status(400).json({ error: 'mostrar_nome_ao_cliente deve ser true ou false' })
    const { data, error } = await supabase
      .from('usuarios')
      .update({ mostrar_nome_ao_cliente })
      .eq('id', user_id)
      .eq('company_id', company_id)
      .select('id, nome, mostrar_nome_ao_cliente')
      .single()
    if (error) {
      if (String(error.message || '').includes('mostrar_nome_ao_cliente') || String(error.message || '').includes('does not exist')) {
        return res.status(400).json({ error: 'Preferência indisponível. Execute a migration: ALTER TABLE usuarios ADD COLUMN mostrar_nome_ao_cliente boolean DEFAULT true;' })
      }
      console.error('[userController] updatePreferencias', error?.message)
      return res.status(500).json({ error: 'Erro interno' })
    }
    if (!data) return res.status(404).json({ error: 'Usuário não encontrado' })
    return res.json(data)
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao atualizar preferências' })
  }
}

/** GET /usuarios — lista atendentes da empresa (admin vê todos inclusive inativos) */
exports.listar = async (req, res) => {
  try {
    const { company_id, perfil } = req.user
    const ativoQuery = String(req.query?.ativo ?? '').trim().toLowerCase()
    const somenteAtivos = ativoQuery === 'true' || ativoQuery === '1'
    let query = supabase
      .from('usuarios')
      .select('id, nome, email, perfil, ativo, departamento_id, criado_em')
      .eq('company_id', company_id)
      .order('nome')
    if (perfil !== 'admin' || somenteAtivos) {
      query = query.eq('ativo', true)
    }
    const { data, error } = await query
    if (error) { console.error('[userController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }

    const list = Array.isArray(data) ? data : []

    let userDepMap = new Map()
    const { data: udRows, error: errUd } = await supabase
      .from('usuario_departamentos')
      .select('usuario_id, departamento_id')
      .eq('company_id', company_id)
    if (!errUd && Array.isArray(udRows)) {
      udRows.forEach((r) => {
        const uid = Number(r.usuario_id)
        if (!userDepMap.has(uid)) userDepMap.set(uid, [])
        userDepMap.get(uid).push(Number(r.departamento_id))
      })
    }

    const depIds = new Set()
    list.forEach((u) => {
      const ids = userDepMap.get(Number(u.id)) ?? (u?.departamento_id != null ? [Number(u.departamento_id)] : [])
      ids.forEach((id) => depIds.add(id))
    })
    let depMap = {}
    if (depIds.size > 0) {
      const { data: deps } = await supabase
        .from('departamentos')
        .select('id, nome')
        .eq('company_id', company_id)
        .in('id', [...depIds])
      if (Array.isArray(deps)) deps.forEach((d) => { if (d?.id != null) depMap[String(d.id)] = d })
    }

    const out = list.map((u) => {
      const depIdsUser = userDepMap.get(Number(u.id)) ?? (u?.departamento_id != null ? [Number(u.departamento_id)] : [])
      const departamentos = depIdsUser
        .map((id) => depMap[String(id)])
        .filter(Boolean)
        .map((d) => ({ id: d.id, nome: d.nome }))
      return {
        ...u,
        departamento_ids: depIdsUser,
        departamentos: departamentos.length > 0 ? departamentos : null
      }
    })

    return res.json(out)
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao listar usuários' })
  }
}

const PERFIS_VALIDOS = ['admin', 'supervisor', 'atendente']
const LOGIN_BASE_SELECT = 'id, nome, email, perfil, departamento_id, company_id, ativo'
const LOGIN_PASSWORD_COLUMNS = ['senha_hash', 'senha', 'password', 'pass']

function isMissingColumnError(error) {
  const msg = String(error?.message || '').toLowerCase()
  const code = String(error?.code || '')
  return code === '42703' || msg.includes('does not exist') || msg.includes('could not find') || msg.includes('column')
}

async function findLoginUserByEmail(emailParaBusca, companyId) {
  let lastMissingColumnError = null

  for (const passwordColumn of LOGIN_PASSWORD_COLUMNS) {
    let query = supabase
      .from('usuarios')
      .select(`${LOGIN_BASE_SELECT}, ${passwordColumn}`)
      .ilike('email', emailParaBusca)

    if (Number.isFinite(companyId) && companyId > 0) {
      query = query.eq('company_id', companyId)
    }

    const result = await query.maybeSingle()
    if (!result.error) return { data: result.data, error: null }

    if (isMissingColumnError(result.error)) {
      lastMissingColumnError = result.error
      continue
    }

    return result
  }

  return { data: null, error: lastMissingColumnError }
}

/**
 * Mantém só setores que existem NESTA empresa (a FK usuario_departamentos → departamentos(id)
 * não olha empresa: um id de outro tenant era aceito em silêncio).
 */
async function filtrarDepartamentosDaEmpresa(company_id, depIds) {
  if (!Array.isArray(depIds) || depIds.length === 0) return depIds
  const { data, error } = await supabase
    .from('departamentos')
    .select('id')
    .eq('company_id', company_id)
    .in('id', depIds)
  if (error) return depIds // leitura falhou: não bloqueia o cadastro (comportamento anterior)
  const validos = new Set((data || []).map((r) => Number(r.id)))
  return depIds.filter((id) => validos.has(Number(id)))
}

/**
 * true quando a mudança tiraria o ÚLTIMO admin ativo da empresa (rebaixar ou desativar).
 * Sem admin ativo ninguém mais gerencia usuários/permissões — só mexendo direto no banco.
 */
async function deixariaEmpresaSemAdmin(company_id, usuario_id) {
  const { data: alvo } = await supabase
    .from('usuarios')
    .select('id, perfil, ativo')
    .eq('company_id', company_id)
    .eq('id', usuario_id)
    .maybeSingle()
  if (!alvo || String(alvo.perfil || '').toLowerCase() !== 'admin' || alvo.ativo === false) return false
  const { count, error } = await supabase
    .from('usuarios')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', company_id)
    .eq('perfil', 'admin')
    .or('ativo.is.null,ativo.eq.true') // login só barra ativo === false; null conta como ativo
    .neq('id', alvo.id)
  if (error || typeof count !== 'number') return false // na dúvida, não bloqueia
  return count === 0
}

/** POST /usuarios — criar usuário (admin) */
exports.criar = async (req, res) => {
  try {
    const { company_id } = req.user
    const { nome, email, senha, perfil, departamento_id, departamento_ids, ativo } = req.body
    if (!nome?.trim() || !email?.trim() || !senha?.trim()) {
      return res.status(400).json({ error: 'nome, email e senha são obrigatórios' })
    }
    const perfilNorm = (perfil || 'atendente').toLowerCase()
    if (!PERFIS_VALIDOS.includes(perfilNorm)) {
      return res.status(400).json({ error: `perfil deve ser: ${PERFIS_VALIDOS.join(', ')}` })
    }
    const depIds = await filtrarDepartamentosDaEmpresa(
      company_id,
      [...new Set((Array.isArray(departamento_ids) ? departamento_ids : (departamento_id != null ? [departamento_id] : [])).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))]
    )
    const primeiroDep = depIds.length > 0 ? depIds[0] : null
    const hash = await bcrypt.hash(senha, 10)
    const { data, error } = await supabase
      .from('usuarios')
      .insert({
        nome: nome.trim(),
        email: email.trim().toLowerCase(),
        senha_hash: hash,
        perfil: perfilNorm,
        company_id,
        departamento_id: primeiroDep || null,
        ativo: ativo !== false
      })
      .select('id, nome, email, perfil, ativo, departamento_id')
      .single()
    if (error) {
      console.error('[userController]', error?.message)
      // Mesma resposta do PUT: e-mail repetido não é "Erro interno".
      if (String(error?.code) === '23505' || /duplicate|unique/i.test(String(error?.message))) {
        return res.status(422).json({ error: 'Já existe um usuário com este email.' })
      }
      return res.status(500).json({ error: 'Erro interno' })
    }
    if (data?.id && depIds.length > 0) {
      await supabase.from('usuario_departamentos').insert(
        depIds.map((depId) => ({ usuario_id: data.id, departamento_id: Number(depId), company_id }))
      )
    }
    invalidateColaboradoresEncaminharCache(company_id)
    return res.status(201).json({ ...data, departamento_ids: depIds })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao criar usuário' })
  }
}

/** PUT /usuarios/:id — atualizar usuário (admin) */
exports.atualizar = async (req, res) => {
  try {
    const { company_id } = req.user
    const { id } = req.params
    const { nome, email, perfil, departamento_id, departamento_ids, ativo, mostrar_nome_ao_cliente } = req.body
    const update = {}
    if (nome !== undefined) update.nome = nome.trim()
    if (email !== undefined) update.email = email.trim().toLowerCase()
    if (perfil !== undefined) {
      const perfilNorm = (perfil || 'atendente').toLowerCase()
      if (!PERFIS_VALIDOS.includes(perfilNorm)) {
        return res.status(400).json({ error: `perfil deve ser: ${PERFIS_VALIDOS.join(', ')}` })
      }
      update.perfil = perfilNorm
    }
    let depIds = departamento_ids !== undefined
      ? (Array.isArray(departamento_ids) ? departamento_ids : (departamento_ids != null ? [departamento_ids] : []))
      : (departamento_id !== undefined ? (departamento_id != null ? [departamento_id] : []) : undefined)
    if (depIds !== undefined) depIds = [...new Set(depIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))]
    if (depIds !== undefined) depIds = await filtrarDepartamentosDaEmpresa(company_id, depIds)
    if (depIds !== undefined) {
      update.departamento_id = depIds.length > 0 ? depIds[0] : null
    }
    if (ativo !== undefined) update.ativo = !!ativo
    if (typeof mostrar_nome_ao_cliente === 'boolean') update.mostrar_nome_ao_cliente = mostrar_nome_ao_cliente

    const tiraAdmin = (update.perfil !== undefined && update.perfil !== 'admin') || update.ativo === false
    if (tiraAdmin && await deixariaEmpresaSemAdmin(company_id, id)) {
      return res.status(422).json({ error: 'Este é o único administrador ativo da empresa. Promova outro usuário a administrador antes.' })
    }

    const { data, error } = await supabase
      .from('usuarios')
      .update(update)
      .eq('id', id)
      .eq('company_id', company_id)
      .select('id, nome, email, perfil, ativo, departamento_id, mostrar_nome_ao_cliente')
      .single()
    if (error) {
      console.error('[userController]', error?.message)
      if (String(error?.code) === '23505' || /duplicate|unique/i.test(String(error?.message))) {
        return res.status(422).json({ error: 'Já existe um usuário com este email.' })
      }
      return res.status(500).json({ error: 'Erro interno' })
    }
    if (!data) return res.status(404).json({ error: 'Usuário não encontrado' })
    invalidateColaboradoresEncaminharCache(company_id)
    if (depIds !== undefined) {
      await supabase.from('usuario_departamentos').delete().eq('usuario_id', id).eq('company_id', company_id)
      if (depIds.length > 0) {
        await supabase.from('usuario_departamentos').insert(
          depIds.map((depId) => ({ usuario_id: Number(id), departamento_id: Number(depId), company_id }))
        )
      }
    }
    let finalDepIds = depIds
    if (finalDepIds === undefined) {
      const { data: ud } = await supabase.from('usuario_departamentos').select('departamento_id').eq('usuario_id', id).eq('company_id', company_id)
      finalDepIds = Array.isArray(ud) && ud.length > 0 ? ud.map((r) => r.departamento_id) : (data.departamento_id != null ? [data.departamento_id] : [])
    }
    return res.json({ ...data, departamento_ids: finalDepIds })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao atualizar usuário' })
  }
}

/** POST /usuarios/resetar-senha-email — resetar senha por email (admin da empresa) */
exports.resetarSenhaPorEmail = async (req, res) => {
  try {
    const { company_id } = req.user
    const { email, nova_senha } = req.body
    if (!email?.trim() || !nova_senha?.trim()) {
      return res.status(400).json({ error: 'email e nova_senha são obrigatórios' })
    }
    if (nova_senha.length < 6) {
      return res.status(400).json({ error: 'Senha deve ter no mínimo 6 caracteres' })
    }
    const emailNorm = String(email).trim().toLowerCase()
    const hash = await bcrypt.hash(nova_senha, 10)
    const { data: usuario, error: errFind } = await supabase
      .from('usuarios')
      .select('id')
      .eq('email', emailNorm)
      .eq('company_id', company_id)
      .maybeSingle()
    if (errFind) return res.status(500).json({ error: errFind.message })
    if (!usuario) return res.status(404).json({ error: 'Usuário não encontrado nesta empresa' })
    const { error } = await supabase
      .from('usuarios')
      .update({ senha_hash: hash })
      .eq('id', usuario.id)
      .eq('company_id', company_id)
    if (error) { console.error('[userController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }
    return res.json({ ok: true })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao redefinir senha' })
  }
}

/** POST /usuarios/:id/redefinir-senha — redefinir senha (admin) */
exports.redefinirSenha = async (req, res) => {
  try {
    const { company_id } = req.user
    const { id } = req.params
    const { nova_senha } = req.body
    if (!nova_senha?.trim() || nova_senha.length < 6) {
      return res.status(400).json({ error: 'Senha deve ter no mínimo 6 caracteres' })
    }
    const hash = await bcrypt.hash(nova_senha, 10)
    const { error } = await supabase
      .from('usuarios')
      .update({ senha_hash: hash })
      .eq('id', id)
      .eq('company_id', company_id)
    if (error) { console.error('[userController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }
    return res.json({ ok: true })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao redefinir senha' })
  }
}

/** DELETE /usuarios/:id — desativar (soft) ou excluir (admin) */
exports.excluir = async (req, res) => {
  try {
    const { company_id } = req.user
    const { id } = req.params
    const { data: usuario } = await supabase
      .from('usuarios')
      .select('id')
      .eq('id', id)
      .eq('company_id', company_id)
      .single()
    if (!usuario) return res.status(404).json({ error: 'Usuário não encontrado' })
    if (await deixariaEmpresaSemAdmin(company_id, id)) {
      return res.status(422).json({ error: 'Este é o único administrador ativo da empresa. Promova outro usuário a administrador antes.' })
    }
    const { error } = await supabase
      .from('usuarios')
      .update({ ativo: false })
      .eq('id', id)
      .eq('company_id', company_id)
    if (error) { console.error('[userController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }
    invalidateColaboradoresEncaminharCache(company_id)
    return res.json({ ok: true })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao excluir usuário' })
  }
}

exports.login = async (req, res) => {
  try {
    const { email, senha, company_id: companyIdBody } = req.body

    // Validação e sanitização de entrada
    if (!email || !senha) {
      return res.status(400).json({ error: 'Email e senha obrigatórios' })
    }
    const emailNorm = String(email).trim().toLowerCase().slice(0, 320)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailNorm)) {
      return res.status(400).json({ error: 'Email inválido' })
    }
    if (String(senha).length > 200) {
      return res.status(400).json({ error: 'Credenciais inválidas' })
    }

    // Busca usuário pelo email (case-insensitive: aceita User@Email.com mesmo se no banco estiver user@email.com)
    // Multi-tenant: company_id opcional — quando o mesmo email existe em várias empresas, obriga escolher qual
    const emailParaBusca = emailNorm.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
    const cidLogin = companyIdBody != null ? Number(companyIdBody) : null
    const { data: usuario, error } = await findLoginUserByEmail(emailParaBusca, cidLogin)

    const isDev = String(process.env.NODE_ENV || '').toLowerCase() !== 'production'
    function logDevLoginFail(reason) {
      if (isDev) console.log('[LOGIN_DEV]', reason, '| email:', emailNorm?.slice(0, 20) + '***')
    }

    if (error) {
      // PGRST116: múltiplas linhas — mesmo email em várias empresas; exige company_id
      if (String(error.code || '') === 'PGRST116' || String(error.message || '').includes('0 or more than 1')) {
        return res.status(400).json({
          error: 'Este email está cadastrado em mais de uma empresa. Informe company_id no login.',
          code: 'MULTIPLE_COMPANIES'
        })
      }
      logDevLoginFail('query_error')
      return res.status(401).json({ error: 'Credenciais inválidas' })
    }
    if (!usuario) {
      logDevLoginFail('user_not_found')
      return res.status(401).json({ error: 'Credenciais inválidas' })
    }
    if (usuario.ativo === false) {
      logDevLoginFail('inactive')
      return res.status(401).json({ error: 'Credenciais inválidas' })
    }

    const senhaBanco =
      usuario.senha_hash || usuario.senha || usuario.password || usuario.pass
    if (!senhaBanco || typeof senhaBanco !== 'string') {
      logDevLoginFail('hash_invalid')
      return res.status(401).json({ error: 'Credenciais inválidas' })
    }
    if (!senhaBanco.startsWith('$2')) {
      logDevLoginFail('hash_invalid')
      return res.status(401).json({ error: 'Credenciais inválidas' })
    }

    const senhaOk = await bcrypt.compare(senha, senhaBanco)
    if (!senhaOk) {
      logDevLoginFail('bcrypt_mismatch')
      return res.status(401).json({ error: 'Credenciais inválidas' })
    }
    if (!usuario.company_id) {
      logDevLoginFail('no_company_id')
      return res.status(401).json({ error: 'Credenciais inválidas' })
    }

    // Múltiplos departamentos + flags da empresa: busca em paralelo
    const { obterDepartamentoIdsDoUsuario } = require('../helpers/usuarioDepartamentosHelper')
    const [departamento_ids, empFlagsResult] = await Promise.allSettled([
      obterDepartamentoIdsDoUsuario(usuario.id, usuario.company_id, usuario),
      supabase.from('empresas').select('separar_mensagens_disparadas, atendimento_modo_simples, modulo_campanhas_ativo').eq('id', usuario.company_id).maybeSingle(),
    ])
    const depIds = departamento_ids.status === 'fulfilled' ? departamento_ids.value : []
    const departamento_id = depIds.length > 0 ? depIds[0] : null
    const separar_mensagens_disparadas = empFlagsResult.status === 'fulfilled'
      ? !!empFlagsResult.value?.data?.separar_mensagens_disparadas
      : false
    const atendimento_modo_simples = empFlagsResult.status === 'fulfilled'
      ? !!empFlagsResult.value?.data?.atendimento_modo_simples
      : false
    const modulo_campanhas_ativo = empFlagsResult.status === 'fulfilled'
      ? !!empFlagsResult.value?.data?.modulo_campanhas_ativo
      : false
    // CRM efetivo = interruptor de ambiente E flag da empresa (default true).
    const crm_habilitado_efetivo = crm_habilitado
      ? await empresaModuloCrmHabilitado(usuario.company_id)
      : false
    const orcamento_wm_habilitado = await orcamentoWmHabilitado(usuario.company_id)

    // Gera JWT com dados essenciais (user_id/company_id obrigatórios p/ multi-tenant)
    const jwtExpiresIn = String(process.env.JWT_EXPIRES_IN || '30d').trim() || '30d'
    const token = jwt.sign(
      {
        user_id: usuario.id,
        id: usuario.id,
        company_id: Number(usuario.company_id),
        email: usuario.email,
        perfil: usuario.perfil || 'atendente',
        departamento_id,
        departamento_ids: depIds
      },
      process.env.JWT_SECRET,
      { expiresIn: jwtExpiresIn }
    )

    // Retorna token e dados do usuário (nome para exibição no cabeçalho)
    return res.json({
      token,
      usuario: {
        id: usuario.id,
        nome: usuario.nome || usuario.email?.split('@')[0] || 'Usuário',
        email: usuario.email,
        company_id: usuario.company_id,
        perfil: usuario.perfil || 'atendente',
        departamento_id,
        departamento_ids: depIds,
        crm_habilitado: crm_habilitado_efetivo,
        separar_mensagens_disparadas,
        atendimento_modo_simples,
        modulo_campanhas_ativo,
        orcamento_wm_habilitado,
      },
    })
  } catch (err) {
    console.error('ERRO LOGIN:', err)
    return res.status(500).json({ error: 'Erro no login' })
  }
}
