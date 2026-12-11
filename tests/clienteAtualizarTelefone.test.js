/**
 * PUT /clientes/:id — telefone editado precisa ser gravado no formato canônico.
 *
 * O formulário de Contatos sempre reenvia o telefone. Antes o valor ia cru para o banco
 * ("(34) 99999-9999"), e o inbound — que casa pelo número canônico — passava a criar um
 * contato duplicado. Telefone igual ao atual não pode ser reescrito (preserva legado).
 */
jest.mock('../config/supabase', () => {
  const state = { atual: null, updates: [] }
  const makeChain = () => {
    const ctx = { op: 'select', payload: null }
    const chain = {
      select: jest.fn(() => chain),
      eq: jest.fn(() => chain),
      update: jest.fn((p) => { ctx.op = 'update'; ctx.payload = p; return chain }),
      maybeSingle: jest.fn(async () => {
        if (ctx.op === 'update') {
          state.updates.push(ctx.payload)
          return { data: { id: 7, ...(state.atual || {}), ...ctx.payload }, error: null }
        }
        return { data: state.atual, error: null }
      }),
    }
    return chain
  }
  return { from: jest.fn(() => makeChain()), __state: state }
})

jest.mock('../services/crmSyncService', () => ({ syncContato: jest.fn(), syncEmpresa: jest.fn() }))

const supabase = require('../config/supabase')
const { atualizarCliente } = require('../controllers/clienteController')

function mockRes() {
  const res = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res
}

function run(body, atual = { id: 7, telefone: '5534999733959' }) {
  supabase.__state.atual = atual
  supabase.__state.updates = []
  const req = { params: { id: '7' }, user: { company_id: 1 }, body }
  const res = mockRes()
  return atualizarCliente(req, res).then(() => res)
}

describe('atualizarCliente — telefone', () => {
  it('telefone novo com máscara é gravado canônico', async () => {
    const res = await run({ telefone: '(11) 98765-4321', nome: 'Ana' })
    expect(res.status).toHaveBeenCalledWith(200)
    expect(supabase.__state.updates[0].telefone).toBe('5511987654321')
  })

  it('celular legado de 12 dígitos ganha o 9º ao ser trocado', async () => {
    const res = await run({ telefone: '551187654321' })
    expect(res.status).toHaveBeenCalledWith(200)
    expect(supabase.__state.updates[0].telefone).toBe('5511987654321')
  })

  it('telefone igual ao atual (mesmos dígitos) não é reescrito', async () => {
    const res = await run({ telefone: '553487654321', nome: 'Ana' }, { id: 7, telefone: '553487654321' })
    expect(res.status).toHaveBeenCalledWith(200)
    expect(supabase.__state.updates[0]).not.toHaveProperty('telefone')
    expect(supabase.__state.updates[0].nome).toBe('Ana')
  })

  it('telefone inválido devolve 400 sem gravar', async () => {
    const res = await run({ telefone: '123' })
    expect(res.status).toHaveBeenCalledWith(400)
    expect(supabase.__state.updates).toHaveLength(0)
  })

  it('cliente de outra empresa / inexistente devolve 404', async () => {
    const res = await run({ telefone: '(11) 98765-4321' }, null)
    expect(res.status).toHaveBeenCalledWith(404)
    expect(supabase.__state.updates).toHaveLength(0)
  })

  it('id não numérico devolve 400', async () => {
    supabase.__state.updates = []
    const res = mockRes()
    await atualizarCliente({ params: { id: 'abc' }, user: { company_id: 1 }, body: { nome: 'x' } }, res)
    expect(res.status).toHaveBeenCalledWith(400)
  })
})
