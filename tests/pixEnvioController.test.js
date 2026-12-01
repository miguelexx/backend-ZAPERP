/** POST /chats/:id/pix pela Whapi: ordem dos eventos, cartão × texto, toque duplo e erros (01/12/2026). */

const mockOrdem = []
let mockProvider
let mockConversa
const mockInserts = []
const mockConversaUpdates = []

jest.mock('../config/supabase', () => ({
  from(tabela) {
    let op = 'select'
    let valor = null
    const api = {}
    for (const m of ['select', 'eq', 'is', 'in', 'not', 'order', 'limit']) api[m] = () => api
    api.insert = (v) => { op = 'insert'; valor = v; mockInserts.push(v); return api }
    api.update = (v) => { op = 'update'; valor = v; if (tabela === 'conversas') mockConversaUpdates.push(v); return api }
    const r = () => {
      if (tabela === 'empresa_pix_config') {
        return { data: { tipo_chave: 'cnpj', chave_pix: '11.222.333/0001-81', nome_recebedor: 'Loja', mensagem_padrao: null }, error: null }
      }
      if (op === 'insert') return { data: { id: 77, ...valor }, error: null }
      if (tabela === 'conversas' && op === 'select') return { data: mockConversa, error: null }
      return { data: null, error: null }
    }
    api.maybeSingle = async () => r()
    api.single = async () => r()
    api.then = (a, b) => Promise.resolve(r()).then(a, b)
    return api
  },
}))
jest.mock('../services/providers', () => ({ getProvider: () => mockProvider }))
jest.mock('../controllers/chat/textMessageController', () => ({ enviarMensagemChat: jest.fn() }))
jest.mock('../services/absenceFinalizationService', () => ({ tryMarkWaitingAfterHumanOutbound: jest.fn(async () => null) }))
jest.mock('../services/chat/identity/conversationAddressService', () => ({
  resolveTelefoneFromLidSiblingConversation: async () => null,
  resolveConversationWhatsappInstance: async () => 5,
  resolveConversationProvider: async () => 'whapi',
}))
jest.mock('../services/chat/realtime/chatRealtimeGateway', () => ({
  emitirConversaAtualizada: jest.fn(),
  emitirEventoEmpresaConversa: (_io, _c, _cv, evento, p) => mockOrdem.push([evento, p.status, p.tipo]),
}))
jest.mock('../services/chat/access/conversationPolicy', () => ({ assertPodeEnviarMensagem: async () => ({ ok: true }) }))
jest.mock('../services/chat/presentation/messageAuthorEnrichment', () => ({
  enrichMensagemComAutorUsuario: async (_s, _c, m) => m,
  getUsuarioParaEnvioCliente: async () => ({ nome: 'Ana' }),
  textoParaEnvioWhatsapp: (t, n) => `*${n}:*\n${t}`,
}))
jest.mock('../services/chat/outbound/modoSimplesOutbound', () => ({
  aplicarAguardandoClienteNoPayload: (p) => p,
  anexarAssumirNoPayloadLista: (p) => p,
  recalcularEMesclarModoSimples: jest.fn(async () => null),
}))
jest.mock('../services/chat/outbound/outboundResultPersistence', () => ({ gravarResultadoDoEnvio: jest.fn(async () => ({ ok: true })) }))
jest.mock('../services/pendingOutboundReconciliationService', () => ({ schedulePendingOutboundReconciliation: jest.fn() }))
jest.mock('../helpers/empresaModoSimplesFlag', () => ({ empresaModoSimplesAtivo: async () => false }))
jest.mock('../services/chat/outbound/pixReservaService', () => ({
  agendarConferenciaCartaoPix: jest.fn(),
  contatoNaoRecebeCartaoPix: jest.fn(async () => false),
  buscarPixRecente: jest.fn(async () => null),
}))

const reserva = require('../services/chat/outbound/pixReservaService')
const { gravarResultadoDoEnvio } = require('../services/chat/outbound/outboundResultPersistence')
const { enviarMensagemPix } = require('../controllers/chat/pixController')

function requisicao() {
  const io = { EVENTS: {}, to() { return io }, emit(ev, p) { mockOrdem.push([ev, p.status]) } }
  const res = { code: 200, status(c) { res.code = c; return res }, json(b) { res.body = b; return res } }
  const req = { user: { company_id: 28, id: 7, perfil: 'atendente' }, params: { id: '10' }, body: {}, app: { get: () => io } }
  return { req, res }
}
const enviar = async () => { const { req, res } = requisicao(); await enviarMensagemPix(req, res); return res }

beforeEach(() => {
  jest.clearAllMocks()
  mockOrdem.length = 0
  mockInserts.length = 0
  mockConversaUpdates.length = 0
  mockConversa = { id: 10, tipo: 'cliente', telefone: '553499999999', cliente_id: null }
  reserva.contatoNaoRecebeCartaoPix.mockResolvedValue(false)
  reserva.buscarPixRecente.mockResolvedValue(null)
  gravarResultadoDoEnvio.mockResolvedValue({ ok: true })
  const aceito = { ok: true, messageId: 'PsABCDEF123456', provider: 'whapi', ackConfirmed: false }
  mockProvider = {
    sendInteractive: jest.fn(async () => { mockOrdem.push(['PROVEDOR']); return aceito }),
    sendText: jest.fn(async () => aceito),
  }
})

test('cartão: bolha sai ANTES do provedor, status depois, conferência agendada e conversa sobe na lista', async () => {
  const res = await enviar()
  expect(res.body).toMatchObject({ ok: true, id: 77, tipo: 'interactive' })
  expect(mockOrdem.map((o) => o[0])).toEqual(['nova_mensagem', 'PROVEDOR', 'status_mensagem'])
  expect(reserva.agendarConferenciaCartaoPix).toHaveBeenCalledWith(expect.objectContaining({ company_id: 28, mensagem_id: 77 }))
  expect(mockProvider.sendText).not.toHaveBeenCalled()
  expect(mockConversaUpdates[0]).toMatchObject({ lida: true })
})

test.each([
  ['contato que não recebeu o cartão anterior', () => reserva.contatoNaoRecebeCartaoPix.mockResolvedValue(true)],
  ['grupo', () => { mockConversa = { id: 10, tipo: 'grupo', telefone: '123@g.us' } }],
])('%s → vai direto em texto, sem conferência', async (_n, preparar) => {
  preparar()
  const res = await enviar()
  expect(res.body).toMatchObject({ ok: true, tipo: 'texto' })
  expect(mockProvider.sendInteractive).not.toHaveBeenCalled()
  expect(mockProvider.sendText.mock.calls[0][1]).toMatch(/^\*Ana:\*\nSegue a chave Pix/)
  expect(mockInserts[0]).toMatchObject({ tipo: 'texto', reply_meta: { pix: { enviado_como: 'texto' } } })
  expect(reserva.agendarConferenciaCartaoPix).not.toHaveBeenCalled()
})

test('Pix repetido em segundos não envia de novo', async () => {
  reserva.buscarPixRecente.mockResolvedValue({ id: 70, status: 'sent' })
  const res = await enviar()
  expect(res.body).toMatchObject({ ok: true, deduplicated: true, id: 70 })
  expect(mockInserts).toHaveLength(0)
})

test('dois toques simultâneos → um envio; a trava solta no fim', async () => {
  const [a, b] = await Promise.all([enviar(), enviar()])
  expect([a.body.deduplicated, b.body.deduplicated].filter(Boolean)).toHaveLength(1)
  expect(mockProvider.sendInteractive).toHaveBeenCalledTimes(1)
  await enviar()
  expect(mockProvider.sendInteractive).toHaveBeenCalledTimes(2)
})

test('recusa definitiva do cartão → mesmo registro vai em texto', async () => {
  mockProvider.sendInteractive = jest.fn(async () => ({ ok: false, httpStatus: 400, error: 'x' }))
  const res = await enviar()
  expect(res.body).toMatchObject({ ok: true, tipo: 'texto' })
  expect(mockInserts).toHaveLength(1)
})

test('timeout do cartão → NÃO manda texto agora; a conferência decide depois', async () => {
  mockProvider.sendInteractive = jest.fn(async () => { throw new Error('timeout') })
  const res = await enviar()
  expect(res.body.ok).toBe(true)
  expect(mockProvider.sendText).not.toHaveBeenCalled()
  expect(reserva.agendarConferenciaCartaoPix).toHaveBeenCalled()
})

test('401 do provedor não vira 401 nosso (a tela deslogaria o atendente)', async () => {
  const recusa = async () => ({ ok: false, httpStatus: 401, error: 'token' })
  mockProvider = { sendInteractive: jest.fn(recusa), sendText: jest.fn(recusa) }
  const res = await enviar()
  expect(res.code).toBe(422)
  expect(res.body.ok).toBe(false)
})

test('ACK chegou antes: não rebaixa o tique na tela', async () => {
  gravarResultadoDoEnvio.mockResolvedValue({ ok: true, jaAvancada: true })
  await enviar()
  expect(mockOrdem.map((o) => o[0])).not.toContain('status_mensagem')
})
