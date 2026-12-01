'use strict'

/**
 * Smart Status — quem pode ver/gerenciar quem.
 *
 * - admin: todos os usuários da empresa.
 * - demais (com a permissão de equipe): quem divide pelo menos um setor com ele. Sem setor:
 *   quem também não tem setor. Sempre inclui ele mesmo.
 *
 * Setores lidos do BANCO, não do JWT: quem acabou de sair de um setor perde o acesso na hora.
 */

const supabase = require('../../config/supabase')
const { carregarPermissoesUsuario, usuarioTemPermissao } = require('../../helpers/permissoesService')
const { PERMISSOES, DisponibilidadeError } = require('./constantes')
const { cid } = require('./gate')

function ehAdmin(perfil) {
  return ['admin', 'administrador'].includes(String(perfil || '').toLowerCase())
}

/** Usuários da empresa com setores resolvidos (tabela N:N, com fallback do campo legado). */
async function listarUsuarios(companyId, { somenteAtivos = true, ids = null } = {}) {
  const company_id = cid(companyId)
  let q = supabase.from('usuarios').select('id, nome, perfil, ativo, departamento_id').eq('company_id', company_id)
  if (somenteAtivos) q = q.eq('ativo', true)
  if (ids) q = q.in('id', ids)
  const { data: usuarios, error } = await q.order('nome', { ascending: true }).limit(1000)
  if (error) throw error

  const [{ data: vinculos, error: e2 }, { data: deps, error: e3 }] = await Promise.all([
    supabase.from('usuario_departamentos').select('usuario_id, departamento_id').eq('company_id', company_id).limit(5000),
    supabase.from('departamentos').select('id, nome').eq('company_id', company_id),
  ])
  if (e2) throw e2
  if (e3) throw e3

  const nomeDep = new Map((deps || []).map((d) => [Number(d.id), d.nome || '']))
  const porUsuario = new Map()
  for (const v of vinculos || []) {
    const u = Number(v.usuario_id)
    const d = Number(v.departamento_id)
    if (!nomeDep.has(d)) continue
    if (!porUsuario.has(u)) porUsuario.set(u, [])
    porUsuario.get(u).push(d)
  }
  return (usuarios || []).map((u) => {
    const id = Number(u.id)
    let depIds = porUsuario.get(id) || []
    if (depIds.length === 0 && u.departamento_id != null && nomeDep.has(Number(u.departamento_id))) {
      depIds = [Number(u.departamento_id)]
    }
    return {
      id,
      nome: String(u.nome || '').trim() || `Usuário ${id}`,
      perfil: String(u.perfil || '').toLowerCase(),
      ativo: u.ativo !== false,
      departamentos: depIds.map((d) => ({ id: d, nome: nomeDep.get(d) })),
    }
  })
}

function dividemSetor(a, b) {
  if (a.departamentos.length === 0) return b.departamentos.length === 0
  const ids = new Set(a.departamentos.map((d) => d.id))
  return b.departamentos.some((d) => ids.has(d.id))
}

/** Usuários visíveis para quem pede (não verifica permissão: só o recorte). */
async function usuariosNoEscopo(user, opts = {}) {
  const todos = await listarUsuarios(user.company_id, opts)
  if (ehAdmin(user.perfil)) return todos
  const eu = todos.find((u) => u.id === Number(user.id))
  if (!eu) return []
  return todos.filter((u) => u.id === eu.id || dividemSetor(eu, u))
}

/**
 * Garante que `alvoId` pertence à empresa e ao escopo de quem pede. Fora do escopo e
 * inexistente respondem o MESMO 404: não dá para descobrir ids de outra empresa.
 */
async function exigirUsuarioNoEscopo(user, alvoId) {
  const id = Number(alvoId)
  const alvo = Number.isInteger(id) && id > 0 ? (await usuariosNoEscopo(user)).find((u) => u.id === id) : null
  if (!alvo) throw new DisponibilidadeError('Atendente não encontrado.', 404, 'ATENDENTE_NAO_ENCONTRADO')
  return alvo
}

/** Mapa das permissões de disponibilidade efetivas do usuário (1 query). */
async function permissoesDisponibilidade(user) {
  const overrides = ehAdmin(user.perfil) ? {} : await carregarPermissoesUsuario(user.id, user.company_id)
  const perfil = ehAdmin(user.perfil) ? 'admin' : String(user.perfil || '').toLowerCase()
  const out = {}
  for (const [nome, codigo] of Object.entries(PERMISSOES)) {
    out[nome.toLowerCase()] = await usuarioTemPermissao(
      { usuario_id: user.id, company_id: user.company_id, perfil, permissao_codigo: codigo },
      overrides
    )
  }
  return out
}

module.exports = { ehAdmin, listarUsuarios, usuariosNoEscopo, exigirUsuarioNoEscopo, permissoesDisponibilidade, dividemSetor }
