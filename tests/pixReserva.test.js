/** Reserva em texto do cartão Pix + normalização/validação da chave (01/12/2026). */

let mockLinhas = {}
let mockProvider
let mockClaimOk = true
const mockInserts = []
const mockUpdates = []

jest.mock('../config/supabase', () => ({
  from(tabela) {
    const q = { tabela, op: 'select', filtros: [] }
    const api = {}
    for (const m of ['select', 'eq', 'is', 'in', 'not', 'gt', 'gte', 'lte', 'order', 'limit']) {
      api[m] = (...a) => { q.filtros.push([m, ...a]); return api }
    }
    api.insert = (v) => { q.op = 'insert'; q.valor = v; mockInserts.push(v); return api }
    api.update = (v) => { q.op = 'update'; q.valor = v; mockUpdates.push({ tabela, v, filtros: q.filtros }); return api }
    const resolver = () => {
      if (q.op === 'insert') return { data: { id: 999, ...q.valor }, error: null }
      if (q.op === 'update') {
        return { data: q.valor.reply_meta && !mockClaimOk ? [] : [{ id: 1 }], error: null }
      }
      if (tabela === 'conversas') return { data: { id: 10, telefone: '553499999999' }, error: null }
      const posteriores = q.filtros.some(([m, c]) => m === 'gt' && c === 'id')
      return { data: posteriores ? (mockLinhas.depois || []) : (mockLinhas.lista || mockLinhas.row || null), error: null }
    }
    api.maybeSingle = async () => resolver()
    api.single = async () => resolver()
    api.then = (ok, err) => Promise.resolve(resolver()).then(ok, err)
    return api
  },
}))
jest.mock('../services/providers', () => ({ getProvider: () => mockProvider }))
jest.mock('../services/chat/identity/conversationAddressService', () => ({
  resolveConversationProvider: async () => 'whapi',
  resolverTelefoneEnvioDaConversa: async () => ({ telefone: '553499999999', erro: null }),
}))
jest.mock('../services/chat/realtime/chatRealtimeGateway', () => ({
  emitirConversaAtualizada: jest.fn(), emitirEventoEmpresaConversa: jest.fn(),
}))
jest.mock('../services/chat/presentation/messageAuthorEnrichment', () => ({
  enrichMensagemComAutorUsuario: async (_s, _c, m) => m,
  getUsuarioParaEnvioCliente: async () => ({ nome: 'Ana' }),
  textoParaEnvioWhatsapp: (t, n) => (n ? `*${n}:*\n${t}` : t),
}))
jest.mock('../services/pendingOutboundReconciliationService', () => ({ schedulePendingOutboundReconciliation: jest.fn() }))

const {
  canonizarChavePix, erroChavePix, sanitizePixConfigPayload,
  buildPixInteractivePayload, buildPixMessageFromConfig, buildPixReplyMeta, buildPixTextoReserva,
} = require('../services/chat/outbound/pixConfig')
const { conferirCartaoPix, contatoNaoRecebeCartaoPix, buscarPixRecente } = require('../services/chat/outbound/pixReservaService')

const PIX = { tipo_chave: 'cnpj', chave_pix: '11.222.333/0001-81', nome_recebedor: 'Loja' }
const cartao = (extra = {}) => ({
  id: 1, company_id: 28, conversa_id: 10, tipo: 'interactive', status: 'sent', status_mensagem: 'sent',
  whatsapp_id: 'PsABCDEF123456', whatsapp_instance_id: 5, autor_usuario_id: 7,
  criado_em: new Date(Date.now() - 120_000).toISOString(), reply_meta: buildPixReplyMeta(PIX), ...extra,
})
const conferir = (o = {}) => conferirCartaoPix({ company_id: 28, mensagem_id: 1, ...o })

beforeEach(() => {
  mockLinhas = { row: cartao() }
  mockClaimOk = true
  mockInserts.length = 0
  mockUpdates.length = 0
  delete process.env.PIX_RESERVA_TEXTO_ENABLED
  mockProvider = {
    sendText: jest.fn(async () => ({ ok: true, messageId: 'PsTEXTO1234567', provider: 'whapi', ackConfirmed: false })),
    getMessages: jest.fn(async () => ({ ok: true, data: [{ status: 'sent' }] })),
  }
})

describe('conferirCartaoPix', () => {
  test('cartão preso em "sent" → envia a chave em texto, uma vez, com o nome do atendente', async () => {
    const r = await conferir()
    expect(r.enviado).toBe(true)
    expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    const [, texto] = mockProvider.sendText.mock.calls[0]
    expect(texto).toMatch(/^\*Ana:\*\n/)
    expect(texto).toContain('11.222.333/0001-81')
    expect(mockInserts).toHaveLength(1)
    expect(mockInserts[0]).toMatchObject({ company_id: 28, conversa_id: 10, tipo: 'texto', autor_usuario_id: 7 })
    expect(mockInserts[0].reply_meta.pix).toMatchObject({ enviado_como: 'texto', reserva_de: 1 })
  })

  test('a reivindicação é condicional: sem reserva anterior e ainda sem entrega', async () => {
    await conferir()
    const claim = mockUpdates.find((u) => u.v.reply_meta)
    expect(claim.filtros).toEqual(expect.arrayContaining([
      ['eq', 'company_id', 28],
      ['is', 'reply_meta->pix->>reserva_em', null],
      ['in', 'status', ['pending', 'sending', 'sent', 'erro', 'failed']],
    ]))
  })

  test('perdeu a reivindicação (outro processo / entregou agora) → não envia', async () => {
    mockClaimOk = false
    expect((await conferir()).enviado).toBeUndefined()
    expect(mockProvider.sendText).not.toHaveBeenCalled()
    expect(mockInserts).toHaveLength(0)
  })

  test.each([
    ['delivered', cartao({ status: 'delivered', status_mensagem: 'delivered' })],
    ['read', cartao({ status: 'read', status_mensagem: 'read' })],
    ['apagada', cartao({ apagada_para_todos: true })],
    ['já enviada', cartao({ reply_meta: buildPixReplyMeta(PIX, { reserva_em: 'x' }) })],
    ['não é cartão', cartao({ tipo: 'texto' })],
  ])('%s → não envia', async (_n, row) => {
    mockLinhas = { row }
    await conferir({ ultima: true })
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })

  test('webhook perdido: o provedor diz entregue → não envia', async () => {
    mockProvider.getMessages = async () => ({ ok: true, data: [{ status: 'delivered' }] })
    expect((await conferir()).motivo).toBe('entregue_no_provedor')
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })

  test('atendente já digitou a chave (com outra pontuação) → não repete', async () => {
    mockLinhas.depois = [{ texto: 'o pix é 11222333000181' }]
    expect((await conferir()).motivo).toBe('atendente_ja_mandou')
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })

  test('ACK de falha → envia', async () => {
    mockLinhas = { row: cartao({ status: 'erro', status_mensagem: 'erro' }) }
    expect((await conferir()).enviado).toBe(true)
  })

  test('relógio: reconfere; no fim, com id fica na fila e sem id envia', async () => {
    const pend = { status: 'pending', status_mensagem: 'sending' }
    mockLinhas = { row: cartao(pend) }
    expect((await conferir()).reconferir).toBe(true)
    expect((await conferir({ ultima: true })).motivo).toBe('na_fila')
    mockLinhas = { row: cartao({ ...pend, whatsapp_id: null }) }
    expect((await conferir({ ultima: true })).enviado).toBe(true)
  })

  test('PIX_RESERVA_TEXTO_ENABLED=false desliga', async () => {
    process.env.PIX_RESERVA_TEXTO_ENABLED = 'false'
    expect((await conferir()).motivo).toBe('desligada')
    expect(await contatoNaoRecebeCartaoPix({ company_id: 28, conversa_id: 10 })).toBe(false)
  })
})

describe('memória por contato e toque duplo', () => {
  const naoRecebe = (row) => { mockLinhas = { lista: row ? [row] : [] }; return contatoNaoRecebeCartaoPix({ company_id: 28, conversa_id: 10 }) }
  test('último cartão sem entrega → próximo sai em texto; entregue, recente ou nenhum → cartão', async () => {
    expect(await naoRecebe(cartao())).toBe(true)
    expect(await naoRecebe(cartao({ status: 'read', status_mensagem: 'read' }))).toBe(false)
    expect(await naoRecebe(cartao({ criado_em: new Date().toISOString() }))).toBe(false)
    expect(await naoRecebe(null)).toBe(false)
  })
  test('Pix recente dedupa, mas um que FALHOU não bloqueia nova tentativa', async () => {
    const p = { company_id: 28, conversa_id: 10, janelaMs: 8000 }
    mockLinhas = { lista: [cartao()] }
    expect((await buscarPixRecente(p)).id).toBe(1)
    mockLinhas = { lista: [cartao({ status: 'erro', status_mensagem: 'erro' })] }
    expect(await buscarPixRecente(p)).toBeNull()
  })
})

describe('chave Pix', () => {
  test.each([
    ['telefone', '(34) 99999-8888', '+5534999998888'],
    ['telefone', '034 99999-8888', '+5534999998888'],
    ['telefone', '+55 34 99999-8888', '+5534999998888'],
    ['telefone', '55999998888', '+5555999998888'],
    ['cnpj', '11.222.333/0001-81', '11222333000181'],
    ['cpf', '529.982.247-25', '52998224725'],
    ['email', ' Loja@Ex.com ', 'loja@ex.com'],
    ['aleatoria', '123E4567-E12B-12D1-A456-426655440000', '123e4567-e12b-12d1-a456-426655440000'],
  ])('%s %s → %s (idempotente)', (tipo, chave, esperado) => {
    expect(canonizarChavePix(tipo, chave)).toBe(esperado)
    expect(canonizarChavePix(tipo, esperado)).toBe(esperado)
    expect(erroChavePix(tipo, chave)).toBeNull()
  })

  test('CNPJ alfanumérico oficial é aceito', () => {
    expect(erroChavePix('cnpj', '12.ABC.345/01DE-35')).toBeNull()
  })

  test.each([
    ['cpf', '11222333000181'], ['cpf', '11111111111'], ['cpf', '52998224724'], ['cnpj', '11222333000180'],
    ['email', 'loja'], ['telefone', '999998888'], ['aleatoria', '123'],
  ])('recusa ao salvar: %s %s', (tipo_chave, chave_pix) => {
    const r = sanitizePixConfigPayload({ tipo_chave, chave_pix, nome_recebedor: 'X' })
    expect(r).toMatchObject({ ok: false, status: 400 })
  })

  test('botão copia a chave canônica; telefone já aparece com +55 no texto', () => {
    const cfg = { tipo_chave: 'telefone', chave_pix: '34999998888', nome_recebedor: 'X' }
    expect(buildPixInteractivePayload(cfg).action.buttons[0].copy_code).toBe('+5534999998888')
    expect(buildPixMessageFromConfig(cfg)).toContain('Chave Pix: +5534999998888')
    expect(buildPixInteractivePayload(PIX).action.buttons[0].copy_code).toBe('11222333000181')
  })

  test('texto sem linhas em branco dobradas, com e sem mensagem padrão', () => {
    for (const mensagem_padrao of ['', 'Agência 0001']) {
      expect(buildPixMessageFromConfig({ ...PIX, mensagem_padrao })).not.toMatch(/\n{3,}/)
    }
  })

  test('texto da reserva difere do texto do cartão (o eco é casado pelo texto)', () => {
    expect(buildPixTextoReserva(PIX)).not.toBe(buildPixMessageFromConfig(PIX))
  })
})
