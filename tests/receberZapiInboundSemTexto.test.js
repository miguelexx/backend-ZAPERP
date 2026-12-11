/**
 * Testes de caracterização do MIOLO de receberZapi (webhook inbound) — a rede de segurança que
 * faltava antes da Fase 5 fatiar o orquestrador (~2.800 linhas). Complementam
 * tests/receberZapiContract.test.js (que cobre só as saídas antecipadas + anti-replay).
 *
 * Congelam dois comportamentos observáveis, via SPIES (o mock global de supabase é um chain singleton
 * que devolve {id:1} em todo .single(); não dá para afirmar estado do banco, então observamos os
 * efeitos: unread, emit de socket, e se houve insert/reconcile):
 *
 *   A) Inbound NOVO (texto, !fromMe, não-replay) → persiste (insert) + incrementa unread +
 *      emite `nova_mensagem` e `atualizar_conversa`.
 *   B) Eco `fromMe` reconciliado por `crm-*` → NÃO insere eco novo, NÃO incrementa unread e
 *      NÃO emite `nova_mensagem` (o CRM já emitiu; senão duplicaria a mensagem no front).
 *
 * Se a Fase 5 quebrar qualquer um desses ao mover o insert/idempotência/reconcile, estes testes travam.
 */

process.env.ZAPERP_DISABLE_BACKGROUND_JOBS = '1'

// Resolução de instância: usamos zapiContext, mas mantemos os mocks p/ paridade com o contract test.
jest.mock('../services/whatsappInstanceService', () => ({
  ...jest.requireActual('../services/whatsappInstanceService'),
  getWhatsappInstanceByProviderInstanceId: jest.fn(),
}))
jest.mock('../services/whatsappConfigService', () => ({
  ...jest.requireActual('../services/whatsappConfigService'),
  getCompanyIdByInstanceId: jest.fn(),
}))
jest.mock('../helpers/conversationSync', () => ({
  ...jest.requireActual('../helpers/conversationSync'),
  getOrCreateCliente: jest.fn(),
  findOrCreateConversation: jest.fn(),
}))
jest.mock('../services/chatbotTriageService', () => ({
  ...jest.requireActual('../services/chatbotTriageService'),
  processIncomingMessage: jest.fn(),
}))
// Spies dos efeitos de realtime/unread (o controller importa estas duas de ./chatController).
jest.mock('../controllers/chatController', () => ({
  ...jest.requireActual('../controllers/chatController'),
  incrementarUnreadParaConversa: jest.fn().mockResolvedValue(undefined),
  // Retorna true → o fallback io.to().emit() é pulado; asseveramos sobre esta função.
  emitirParaUsuariosQuePodemVerConversa: jest.fn().mockResolvedValue(true),
}))
// Reconciliação fromMe por crm-* (sibling de webhookInbound). Default: nada reconcilia.
jest.mock('../controllers/webhookInbound/fromMeReconcile', () => ({
  ...jest.requireActual('../controllers/webhookInbound/fromMeReconcile'),
  tryReconcileFromMeByCrmReferenceId: jest.fn().mockResolvedValue(null),
}))
jest.mock('../services/ultramsgGroupsSyncService', () => ({
  syncConversationGroupOnJoin: jest.fn().mockResolvedValue(undefined),
}))
// Idempotência (inboundReentregue): aqui NÃO é replay — o pré-processo não encontra a linha.
jest.mock('../controllers/webhookInbound/whatsappIdLookup', () => {
  const actual = jest.requireActual('../controllers/webhookInbound/whatsappIdLookup')
  return {
    ...actual,
    selectSingleMensagemByWhatsappId: jest.fn(() =>
      Promise.resolve({ data: null, error: null, ambiguous: false })),
  }
})

const { _test: whapiTest } = require('../controllers/webhookWhapiController')
const { TEXTO_MENSAGEM_INDISPONIVEL } = require('../helpers/inboundPlaceholderTexts')

/**
 * Ponta a ponta (normalizador Whapi → receberZapi) das mensagens resgatadas em 11/12/2026
 * (ver tests/whapiInboundSemTextoDescartado.test.js):
 *  - `unknown` (cliente real, texto não decifrado) é GRAVADO e segue como mensagem comum
 *    (unread, nova_mensagem, chatbot);
 *  - mensagem automática de empresa (lista/botões/modelo) é GRAVADA mas NÃO aciona chatbot —
 *    antes era descartada, então nenhuma automação respondia ao robô deles.
 */

function buildRes() {
  const res = {}
  res.status = jest.fn().mockReturnValue(res)
  res.json = jest.fn().mockReturnValue(res)
  return res
}
function fakeIo() {
  const emit = jest.fn()
  const chain = { emit, to: jest.fn(() => chain) }
  return { to: jest.fn(() => chain), EVENTS: {} }
}
function reqWhapi(m) {
  const n = whapiTest.normalizeWhapiMessageToInternal(m, { channelId: 'CANAL-1' })
  return {
    body: { ...n, msgType: n.type, type: 'ReceivedCallback' },
    zapiContext: { company_id: 1, whatsapp_instance_id: 5 },
    app: { get: (k) => (k === 'io' ? fakeIo() : undefined) },
    ip: '10.0.0.1',
    socket: { remoteAddress: '10.0.0.1' },
  }
}
const BASE = {
  from_me: false,
  chat_id: '5534999999999@s.whatsapp.net',
  from: '5534999999999',
  timestamp: 1796901389,
}

const { getOrCreateCliente, findOrCreateConversation } = require('../helpers/conversationSync')
const { processIncomingMessage } = require('../services/chatbotTriageService')
const { incrementarUnreadParaConversa, emitirParaUsuariosQuePodemVerConversa } = require('../controllers/chatController')
const { tryReconcileFromMeByCrmReferenceId } = require('../controllers/webhookInbound/fromMeReconcile')
const { receberZapi } = require('../controllers/webhookZapiController')

describe('receberZapi — inbound Whapi sem texto legível (resgatado)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getOrCreateCliente.mockResolvedValue({ cliente_id: 7 })
    // Conversa sem setor e sem atendente: é aqui que o chatbot entraria.
    findOrCreateConversation.mockResolvedValue({
      conversa: { id: 10, departamento_id: null, atendente_id: null, telefone: '5534999999999' },
      created: false,
    })
    tryReconcileFromMeByCrmReferenceId.mockResolvedValue(null)
    processIncomingMessage.mockResolvedValue({ handled: false })
  })

  test('unknown (não decifrada) → gravada: unread++, nova_mensagem, e segue como mensagem comum', async () => {
    const res = buildRes()
    const req = reqWhapi({ ...BASE, id: 'WAMID-UNKNOWN-1', type: 'unknown', source: 'mobile' })
    expect(req.body.message).toBe(TEXTO_MENSAGEM_INDISPONIVEL)
    await receberZapi(req, res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(incrementarUnreadParaConversa).toHaveBeenCalledWith(1, 10)
    const eventos = emitirParaUsuariosQuePodemVerConversa.mock.calls.map((c) => c[3])
    expect(eventos).toContain('nova_mensagem')
    expect(processIncomingMessage).toHaveBeenCalled()
  })

  test('lista de robô de empresa → gravada (unread++, nova_mensagem) mas NÃO aciona chatbot', async () => {
    const res = buildRes()
    await receberZapi(reqWhapi({
      ...BASE, id: 'WAMID-LIST-1', type: 'list', source: 'business_api',
      list: { body: 'Como posso te ajudar hoje?', sections: [{ rows: [{ id: '1', title: 'Faturas' }] }] },
    }), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(incrementarUnreadParaConversa).toHaveBeenCalledWith(1, 10)
    const eventos = emitirParaUsuariosQuePodemVerConversa.mock.calls.map((c) => c[3])
    expect(eventos).toContain('nova_mensagem')
    expect(processIncomingMessage).not.toHaveBeenCalled()
  })

  test('modelo (hsm) de empresa → NÃO aciona chatbot', async () => {
    const res = buildRes()
    await receberZapi(reqWhapi({
      ...BASE, id: 'WAMID-HSM-1', type: 'hsm', source: 'business_api',
      hsm: { body: 'Seu pagamento foi confirmado.' },
    }), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(incrementarUnreadParaConversa).toHaveBeenCalledWith(1, 10)
    expect(processIncomingMessage).not.toHaveBeenCalled()
  })

  test('controle: texto comum na mesma conversa continua acionando chatbot', async () => {
    const res = buildRes()
    await receberZapi(reqWhapi({ ...BASE, id: 'WAMID-TXT-1', type: 'text', text: { body: 'oi' }, source: 'mobile' }), res)
    expect(processIncomingMessage).toHaveBeenCalled()
  })
})
