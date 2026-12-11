/**
 * Gestão de usuários — a empresa nunca pode ficar sem administrador ativo, e e-mail repetido
 * no cadastro responde 422 (igual ao PUT), não 500.
 */
jest.mock('../config/supabase', () => {
  const state = { alvo: null, outrosAdmins: 0, updates: [], insertError: null }
  const makeChain = () => {
    const ctx = { op: 'select', head: false }
    const chain = {
      select: jest.fn((_cols, opts) => { if (opts?.head) ctx.head = true; return chain }),
      eq: jest.fn(() => chain),
      neq: jest.fn(() => chain),
      or: jest.fn(() => chain),
      in: jest.fn(() => chain),
      update: jest.fn((p) => { ctx.op = 'update'; state.updates.push(p); return chain }),
      insert: jest.fn(() => { ctx.op = 'insert'; return chain }),
      delete: jest.fn(() => chain),
      single: jest.fn(async () => {
        if (ctx.op === 'insert') return { data: null, error: state.insertError }
        if (ctx.op === 'update') return { data: { id: 5, ...state.alvo }, error: null }
        return { data: state.alvo, error: null }
      }),
      maybeSingle: jest.fn(async () => ({ data: state.alvo, error: null })),
      then: (resolve, reject) => {
        const r = ctx.head ? { count: state.outrosAdmins, error: null } : { data: [], error: null }
        return Promise.resolve(r).then(resolve, reject)
      },
    }
    return chain
  }
  return { from: jest.fn(() => makeChain()), __state: state }
})

const supabase = require('../config/supabase')
const userController = require('../controllers/userController')

function mockRes() {
  const res = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res
}

function setup({ alvo, outrosAdmins = 0, insertError = null }) {
  Object.assign(supabase.__state, { alvo, outrosAdmins, insertError, updates: [] })
}

const ADMIN_ATIVO = { id: 5, perfil: 'admin', ativo: true }

describe('último admin ativo', () => {
  it('não desativa (DELETE) o único admin', async () => {
    setup({ alvo: ADMIN_ATIVO, outrosAdmins: 0 })
    const res = mockRes()
    await userController.excluir({ user: { company_id: 1, id: 5 }, params: { id: '5' } }, res)
    expect(res.status).toHaveBeenCalledWith(422)
    expect(supabase.__state.updates).toHaveLength(0)
  })

  it('desativa admin quando existe outro admin ativo', async () => {
    setup({ alvo: ADMIN_ATIVO, outrosAdmins: 1 })
    const res = mockRes()
    await userController.excluir({ user: { company_id: 1, id: 9 }, params: { id: '5' } }, res)
    expect(res.status).not.toHaveBeenCalledWith(422)
    expect(supabase.__state.updates).toEqual([{ ativo: false }])
  })

  it('não rebaixa o único admin para atendente', async () => {
    setup({ alvo: ADMIN_ATIVO, outrosAdmins: 0 })
    const res = mockRes()
    await userController.atualizar({ user: { company_id: 1, id: 5 }, params: { id: '5' }, body: { perfil: 'atendente' } }, res)
    expect(res.status).toHaveBeenCalledWith(422)
    expect(supabase.__state.updates).toHaveLength(0)
  })

  it('editar nome do único admin segue permitido', async () => {
    setup({ alvo: ADMIN_ATIVO, outrosAdmins: 0 })
    const res = mockRes()
    await userController.atualizar({ user: { company_id: 1, id: 5 }, params: { id: '5' }, body: { nome: 'Novo' } }, res)
    expect(res.status).not.toHaveBeenCalledWith(422)
    expect(supabase.__state.updates[0]).toMatchObject({ nome: 'Novo' })
  })

  it('desativar atendente não consulta guarda de admin', async () => {
    setup({ alvo: { id: 5, perfil: 'atendente', ativo: true }, outrosAdmins: 0 })
    const res = mockRes()
    await userController.excluir({ user: { company_id: 1, id: 9 }, params: { id: '5' } }, res)
    expect(res.status).not.toHaveBeenCalledWith(422)
    expect(supabase.__state.updates).toEqual([{ ativo: false }])
  })
})

describe('criar usuário', () => {
  it('e-mail repetido responde 422 (não 500)', async () => {
    setup({ alvo: null, insertError: { code: '23505', message: 'duplicate key value violates unique constraint' } })
    const res = mockRes()
    await userController.criar({
      user: { company_id: 1, id: 9 },
      body: { nome: 'Ana', email: 'ana@x.com', senha: '123456', perfil: 'atendente' },
    }, res)
    expect(res.status).toHaveBeenCalledWith(422)
  })
})
