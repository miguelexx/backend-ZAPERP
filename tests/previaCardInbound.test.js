/**
 * Prévia do card quando o cliente escreve numa conversa encerrada (reabertura) ou nova: sai ANTES do
 * chatbot e do insert, só para quem pode ver a conversa. Sem ela o card nascia "Sem mensagens", com
 * a data de criação da conversa.
 */
process.env.ZAPERP_DISABLE_BACKGROUND_JOBS = '1'

jest.mock('../services/chat/realtime/chatRealtimeGateway', () => ({
  ...jest.requireActual('../services/chat/realtime/chatRealtimeGateway'),
  emitirParaUsuariosQuePodemVerConversa: jest.fn().mockResolvedValue(true),
}))
jest.mock('../services/chat/access/conversationVisibilityService', () => ({
  ...jest.requireActual('../services/chat/access/conversationVisibilityService'),
  invalidateConversaVisibilityCache: jest.fn(),
}))
jest.mock('../helpers/conversationSync', () => ({
  ...jest.requireActual('../helpers/conversationSync'),
  getOrCreateCliente: jest.fn(),
  findOrCreateConversation: jest.fn(),
}))
jest.mock('../controllers/chatController', () => ({
  ...jest.requireActual('../controllers/chatController'),
  incrementarUnreadParaConversa: jest.fn().mockResolvedValue(undefined),
  emitirParaUsuariosQuePodemVerConversa: jest.fn().mockResolvedValue(false),
}))
jest.mock('../controllers/webhookInbound/whatsappIdLookup', () => ({
  ...jest.requireActual('../controllers/webhookInbound/whatsappIdLookup'),
  selectSingleMensagemByWhatsappId: jest.fn().mockResolvedValue({ data: null, error: null, ambiguous: false }),
}))

const gateway = require('../services/chat/realtime/chatRealtimeGateway')
const visibilidade = require('../services/chat/access/conversationVisibilityService')
const { buildPreviaInbound, buildPreviaReaberturaPayload } = require('../controllers/webhookInbound/realtimePayload')
const { emitirPreviaReabertura } = require('../controllers/webhookInbound/previaReabertura')

const CRIADO = '2026-12-01T18:35:00.000Z'
const conversaRow = {
  id: 33, company_id: 7, status_atendimento: 'aberta', atendente_id: null, departamento_id: null,
  criado_em: '2026-09-03T14:00:00Z', nome_contato_cache: 'Nicolas', foto_perfil_contato_cache: 'https://x/f.jpg',
}

describe('buildPreviaInbound', () => {
  test('texto: prévia de mensagem RECEBIDA, sem id (não é a mensagem)', () => {
    const p = buildPreviaInbound({ texto: ' Boa tarde ', type: 'text', criado_em: CRIADO })
    expect(p).toMatchObject({ texto: 'Boa tarde', tipo: 'texto', direcao: 'in', fromMe: false })
    expect(new Date(p.criado_em).toISOString()).toBe(CRIADO)
    expect(p).not.toHaveProperty('id')
  })

  test.each([
    ['image', 'imagem'], ['document', 'arquivo'], ['audio', 'audio'], ['ptt', 'voice'],
    ['video', 'video'], ['sticker', 'sticker'], ['location', 'location'], ['contact', 'contact'],
  ])('%s usa o mesmo tipo que o banco grava (%s)', (type, tipo) => {
    expect(buildPreviaInbound({ texto: '', type, criado_em: CRIADO }).tipo).toBe(tipo)
  })

  test('nada para mostrar → null (reação, vazio e "(mídia)" sem arquivo não viram card)', () => {
    expect(buildPreviaInbound({ texto: '👍', type: 'reaction' })).toBeNull()
    expect(buildPreviaInbound({ texto: '  ', type: 'text' })).toBeNull()
    expect(buildPreviaInbound({ texto: '(mídia)', type: 'text' })).toBeNull()
  })
})

describe('reabertura', () => {
  const previa = buildPreviaInbound({ texto: 'Boa tarde', type: 'text', criado_em: CRIADO })
  beforeEach(() => jest.clearAllMocks())

  test('payload leva prévia, nome, foto e status — e nunca a data de criação da conversa', () => {
    const p = buildPreviaReaberturaPayload({ conversaRow, previa })
    expect(p).toMatchObject({
      id: 33, status_atendimento: 'aberta', exibir_badge_aberta: true, atendente_id: null, departamento_id: null,
      contato_nome: 'Nicolas', foto_perfil: 'https://x/f.jpg', ultima_mensagem_preview: previa, lida: false,
    })
    expect(p).not.toHaveProperty('criado_em')
  })

  test('emite só para quem pode ver, com o cache de visibilidade renovado antes', async () => {
    const io = { EVENTS: {}, to: jest.fn() }
    await expect(emitirPreviaReabertura({ io, company_id: 7, conversaRow, previa })).resolves.toBe(true)
    expect(visibilidade.invalidateConversaVisibilityCache).toHaveBeenCalledWith(7, 33)
    expect(gateway.emitirParaUsuariosQuePodemVerConversa).toHaveBeenCalledWith(
      io, 7, 33, 'conversa_atualizada', expect.objectContaining({ ultima_mensagem_preview: previa })
    )
    expect(io.to).not.toHaveBeenCalled()
  })

  test('sem destinatário resolvido não cai na sala da empresa; erro não derruba o webhook', async () => {
    const io = { EVENTS: {}, to: jest.fn() }
    gateway.emitirParaUsuariosQuePodemVerConversa.mockResolvedValueOnce(false)
    await expect(emitirPreviaReabertura({ io, company_id: 7, conversaRow, previa })).resolves.toBe(false)
    gateway.emitirParaUsuariosQuePodemVerConversa.mockRejectedValueOnce(new Error('banco fora'))
    await expect(emitirPreviaReabertura({ io, company_id: 7, conversaRow, previa })).resolves.toBe(false)
    await expect(emitirPreviaReabertura({ io, company_id: 7, conversaRow, previa: null })).resolves.toBe(false)
    expect(io.to).not.toHaveBeenCalled()
  })
})

describe('conversa nova (webhook)', () => {
  test('prévia vai no emit escopado e NÃO no fallback da empresa inteira', async () => {
    const { getOrCreateCliente, findOrCreateConversation } = require('../helpers/conversationSync')
    const { emitirParaUsuariosQuePodemVerConversa } = require('../controllers/chatController')
    const { receberZapi } = require('../controllers/webhookZapiController')
    getOrCreateCliente.mockResolvedValue({ cliente_id: 7 })
    findOrCreateConversation.mockResolvedValue({
      conversa: { id: 10, departamento_id: 1, atendente_id: null, telefone: '5534999999999' }, created: true,
    })
    const emit = jest.fn()
    const chain = { emit, to: jest.fn(() => chain) }
    const io = { EVENTS: {}, to: jest.fn(() => chain) }
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) }
    await receberZapi({
      body: { instanceId: 'inst-1', phone: '5534999999999', messageId: 'W-1', text: { message: 'segredo do cliente' }, fromMe: false },
      zapiContext: { company_id: 1, whatsapp_instance_id: 5 },
      app: { get: (k) => (k === 'io' ? io : undefined) }, ip: '10.0.0.1', socket: { remoteAddress: '10.0.0.1' },
    }, res)

    const escopado = emitirParaUsuariosQuePodemVerConversa.mock.calls.find((c) => c[3] === 'nova_conversa')
    expect(escopado[4].ultima_mensagem_preview).toMatchObject({ texto: 'segredo do cliente', direcao: 'in' })
    const fallback = emit.mock.calls.find((c) => c[0] === 'nova_conversa')
    expect(JSON.stringify(fallback[1])).not.toContain('segredo do cliente')
  })
})
