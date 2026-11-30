/**
 * Responder (citar) com foto, vídeo, documento, áudio ou figurinha (29/11/2026).
 *
 * Antes só o texto citava: o POST /chats/:id/arquivo ignorava a resposta e os envios de mídia da
 * UltraMSG não mandavam `msgId`. Aqui:
 *  1. normalização do reply_meta (multipart = string JSON) e busca do id restrita à empresa/conversa;
 *  2. Whapi manda `quoted` e UltraMSG manda `msgId` em TODOS os endpoints de mídia;
 *  3. recusa definitiva por causa da citação → reenvia sem ela, e SÓ nesse caso (nunca duplica);
 *  4. POST /arquivo grava a citação, despacha citando, e no lote cita só o 1.º arquivo;
 *  5. reenvio manual e varredura automática levam a citação gravada.
 */

const path = require('path')
const os = require('os')

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
}

afterEach(() => {
  jest.resetModules()
  jest.restoreAllMocks()
})

describe('outboundReply — normalização e resolução', () => {
  const carregar = () => {
    jest.doMock('../config/supabase', () => ({ from: () => ({}) }))
    return require('../services/chat/outbound/outboundReply')
  }

  test('aceita objeto e string JSON (multipart) com o mesmo resultado', () => {
    const { normalizarReplyMeta } = carregar()
    const meta = { name: 'Ana', snippet: 'Qual o preço?', ts: 1700000000000, replyToId: 'WAID.1', reply_kind: 'imagem', thumb: '/uploads/a.jpg' }
    expect(normalizarReplyMeta(meta)).toEqual(meta)
    expect(normalizarReplyMeta(JSON.stringify(meta))).toEqual(meta)
  })

  test('citação malformada vira null (nunca impede o envio)', () => {
    const { normalizarReplyMeta } = carregar()
    for (const ruim of [undefined, null, '', '   ', '{quebrado', '"texto"', '[]', [], 42, true]) {
      expect(normalizarReplyMeta(ruim)).toBeNull()
    }
  })

  test('só os campos da citação são gravados, com os cortes do texto', () => {
    const { normalizarReplyMeta } = carregar()
    const r = normalizarReplyMeta({
      name: 'n'.repeat(200), snippet: 's'.repeat(400), replyToId: 77, thumb: 't'.repeat(900),
      poll: { title: 'x' }, pix: { chave_pix: 'y' }, product: { id: 1 }, company_id: 999,
    })
    expect(r.name).toHaveLength(80)
    expect(r.snippet).toHaveLength(180)
    expect(r.thumb).toHaveLength(500)
    expect(r.replyToId).toBe('77')
    for (const proibida of ['poll', 'pix', 'product', 'company_id']) expect(r).not.toHaveProperty(proibida)
  })

  test('emoji cortado ao meio e NUL saem: o jsonb recusaria a linha inteira e a mídia nunca iria', () => {
    const { normalizarReplyMeta } = carregar()
    const solto = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\u0000/
    const r = normalizarReplyMeta(JSON.stringify({
      name: 'n'.repeat(79) + '😀', snippet: 'x'.repeat(79) + '\ud83d…', replyToId: 'WAID\u0000.1', thumb: 't'.repeat(499) + '😀',
    }))
    for (const campo of ['name', 'snippet', 'replyToId', 'thumb']) expect(r[campo]).not.toMatch(solto)
    expect(r.snippet).toBe('x'.repeat(79) + '…')
    expect(normalizarReplyMeta({ snippet: 'x'.repeat(179) + '😀' }).snippet).toBe('x'.repeat(179))
    // Emoji inteiro continua.
    expect(normalizarReplyMeta({ snippet: 'Oi 😀!' }).snippet).toBe('Oi 😀!')
  })

  test('campo que não vira texto não derruba o envio', () => {
    const { normalizarReplyMeta } = carregar()
    expect(normalizarReplyMeta({ name: { toString: 1 } })).toBeNull()
    expect(normalizarReplyMeta({ replyToId: 'a'.repeat(5000) }).replyToId).toHaveLength(256)
  })

  test('a busca do id citado filtra por empresa E conversa', async () => {
    const { resolverIdDaCitacao } = carregar()
    const filtros = []
    const supabase = {
      from: () => {
        const atual = {}
        filtros.push(atual)
        const q = {
          select: () => q,
          eq: (col, val) => { atual[col] = val; return q },
          maybeSingle: async () => ({ data: 'id' in atual ? { whatsapp_id: 'WAID.REAL' } : null, error: null }),
        }
        return q
      },
    }
    const id = await resolverIdDaCitacao({ supabase, company_id: 3, conversa_id: 9, replyMeta: { replyToId: '501' } })
    expect(id).toBe('WAID.REAL')
    expect(filtros.length).toBeGreaterThan(0)
    for (const f of filtros) expect(f).toMatchObject({ company_id: 3, conversa_id: 9 })
  })

  test('id interno sem whatsapp_id não vira citação (mandar o id interno não cita nada)', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    const { resolverIdDaCitacao } = carregar()
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: null, error: null }) }
    const supabase = { from: () => q }
    expect(await resolverIdDaCitacao({ supabase, company_id: 1, conversa_id: 9, replyMeta: { replyToId: '501' } })).toBeNull()
    expect(await resolverIdDaCitacao({ supabase, company_id: 1, conversa_id: 9, replyMeta: {} })).toBeNull()
    expect(await resolverIdDaCitacao({ supabase, company_id: 1, conversa_id: 9, replyMeta: null })).toBeNull()
  })
})

describe('enviarComCitacao — degrada sem duplicar', () => {
  const carregar = () => {
    jest.doMock('../config/supabase', () => ({ from: () => ({}) }))
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    return require('../services/chat/outbound/outboundReply')
  }

  test('sem citação: um envio só, sem id', async () => {
    const { enviarComCitacao } = carregar()
    const enviar = jest.fn(async () => ({ ok: true, messageId: 'A' }))
    await enviarComCitacao({ enviar, replyMessageId: null })
    expect(enviar.mock.calls).toEqual([[undefined]])
  })

  test('aceito com a citação: não reenvia', async () => {
    const { enviarComCitacao } = carregar()
    const enviar = jest.fn(async () => ({ ok: true, messageId: 'A' }))
    await enviarComCitacao({ enviar, replyMessageId: 'WAID' })
    expect(enviar.mock.calls).toEqual([['WAID']])
  })

  test.each([
    ['Whapi 400 cita `quoted`', { ok: false, messageId: null, httpStatus: 400, error: 'quoted message not found' }],
    ['UltraMSG 200 com erro em array', { ok: false, messageId: null, httpStatus: 200, error: '[object Object]', rawResponse: { error: [{ msgId: 'invalid msgId' }] } }],
    ['citada que o canal não conhece', { ok: false, messageId: null, httpStatus: 404, error: 'not found', rawResponse: { error: { code: 404, details: 'message not found' } } }],
    ['quotedMessageId', { ok: false, messageId: null, httpStatus: 400, error: 'quotedMessageId invalid' }],
    ['quoted_message_id', { ok: false, messageId: null, httpStatus: 400, error: 'invalid quoted_message_id' }],
    ['corpo cita quoted_id', { ok: false, messageId: null, httpStatus: 404, error: 'not found', rawResponse: '{"details":"quoted_id"}' }],
  ])('recusa definitiva por causa da citação (%s): reenvia UMA vez sem ela', async (_n, recusa) => {
    const { enviarComCitacao } = carregar()
    const enviar = jest.fn()
      .mockResolvedValueOnce(recusa)
      .mockResolvedValueOnce({ ok: true, messageId: 'B' })
    const r = await enviarComCitacao({ enviar, replyMessageId: 'WAID' })
    expect(enviar.mock.calls).toEqual([['WAID'], [undefined]])
    expect(r).toMatchObject({ ok: true, messageId: 'B' })
  })

  test.each([
    ['timeout/rede', { ok: false, messageId: null, transportError: true, error: 'quoted timeout' }],
    ['5xx', { ok: false, messageId: null, httpStatus: 503, error: 'quoted unavailable' }],
    ['429', { ok: false, messageId: null, httpStatus: 429, error: 'quoted rate' }],
    ['provedor já deu id', { ok: false, messageId: 'JA-SAIU', httpStatus: 400, error: 'quoted invalid' }],
    ['recusa por outro motivo', { ok: false, messageId: null, httpStatus: 400, error: 'invalid media' }],
    ['página de erro com &quot;', { ok: false, messageId: null, httpStatus: 403, error: 'Forbidden', rawResponse: '<a href=&quot;x&quot;>' }],
    ['retorno booleano', false],
  ])('NÃO reenvia em %s (a mensagem pode ter saído)', async (_n, falha) => {
    const { enviarComCitacao } = carregar()
    const enviar = jest.fn(async () => falha)
    expect(await enviarComCitacao({ enviar, replyMessageId: 'WAID' })).toEqual(falha)
    expect(enviar).toHaveBeenCalledTimes(1)
  })
})

describe('"Tentar novamente" nunca fica preso na citação', () => {
  const tentar = async (recusa) => {
    jest.doMock('../config/supabase', () => ({ from: () => ({}) }))
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    const { enviarComCitacao } = require('../services/chat/outbound/outboundReply')
    const enviar = jest.fn().mockResolvedValueOnce(recusa).mockResolvedValueOnce({ ok: true, messageId: 'B' })
    await enviarComCitacao({ enviar, replyMessageId: 'WAID', tentarSemEm4xx: true })
    return enviar.mock.calls.length
  }
  test.each([400, 404, 422])('recusa %s sem citar o campo: uma tentativa sem a citação', async (httpStatus) => {
    expect(await tentar({ ok: false, messageId: null, httpStatus, error: 'bad request' })).toBe(2)
  })
  test.each([
    ['401', { ok: false, messageId: null, httpStatus: 401, error: 'x' }],
    ['409', { ok: false, messageId: null, httpStatus: 409, error: 'x' }],
    ['429', { ok: false, messageId: null, httpStatus: 429, error: 'x' }],
    ['5xx', { ok: false, messageId: null, httpStatus: 502, error: 'x' }],
    ['rede', { ok: false, messageId: null, httpStatus: 400, transportError: true, error: 'x' }],
    ['já tem id', { ok: false, messageId: 'SAIU', httpStatus: 400, error: 'x' }],
    ['sem status', { ok: false, messageId: null, error: 'x' }],
  ])('%s: não repete', async (_n, recusa) => {
    expect(await tentar(recusa)).toBe(1)
  })
})

describe('provedores — a citação sai no corpo de todo envio de mídia', () => {
  const ENVIOS = [
    ['image', (p, o) => p.sendImage('5534988887777', 'https://cdn/x.jpg', 'legenda', o)],
    ['video', (p, o) => p.sendVideo('5534988887777', 'https://cdn/x.mp4', 'legenda', o)],
    ['document', (p, o) => p.sendFile('5534988887777', 'https://cdn/x.pdf', 'x.pdf', o)],
    ['audio', (p, o) => p.sendAudio('5534988887777', 'https://cdn/x.mp3', o)],
    ['voice', (p, o) => p.sendVoice('5534988887777', 'https://cdn/x.ogg', o)],
    ['sticker', (p, o) => p.sendSticker('5534988887777', 'https://cdn/x.webp', o)],
  ]

  function mockHttp(corpos, lerCorpo) {
    jest.doMock('../services/whatsappSendGuardService', () => ({
      beforeWhatsAppSend: jest.fn(async () => ({ allow: true })),
      afterWhatsAppSend: jest.fn(),
      buildSendMeta: jest.fn(() => ({})),
    }))
    jest.doMock('../helpers/retryWithBackoff', () => ({
      fetchWithRetry: jest.fn(async (url, init) => {
        corpos.push({ url: String(url), body: lerCorpo(init?.body) })
        return { ok: true, status: 200, text: async () => JSON.stringify({ sent: true, message: { id: 'wamid.OK' }, id: 'ABCDEF1234567890' }) }
      }),
      sleep: jest.fn(async () => {}),
      isConnectionLevelError: jest.fn(() => false),
    }))
    jest.doMock('../config/supabase', () => ({ from: () => ({}) }))
    jest.spyOn(console, 'log').mockImplementation(() => {})
  }

  describe.each(ENVIOS)('%s', (endpoint, enviar) => {
    test('Whapi → `quoted`', async () => {
      process.env.WHAPI_BASE_URL = 'https://gate.whapi.test'
      const corpos = []
      mockHttp(corpos, (b) => JSON.parse(b))
      const instancia = { id: 10, company_id: 1, provider: 'whapi', instance_id: 'CANAL', instance_token: 'TESTE', ativo: true }
      jest.doMock('../services/whatsappInstanceService', () => ({
        getWhatsappInstanceById: jest.fn(async () => ({ instance: instancia, error: null })),
        getDefaultWhatsappInstance: jest.fn(async () => ({ instance: instancia, error: null })),
      }))
      jest.doMock('../services/whapiRecipientResolverService', () => ({
        resolveWhapiSendRecipient: jest.fn(async (p) => String(p).replace(/\D/g, '')),
        listWhapiIdentityDigits: jest.fn(() => []),
      }))
      const whapi = require('../services/providers/whapi')
      const base = { companyId: 1, whatsappInstanceId: 10, returnDetails: true }
      await enviar(whapi, { ...base, replyMessageId: 'PsqX.citada-1' })
      await enviar(whapi, base)
      expect(corpos).toHaveLength(2)
      expect(corpos[0].url).toContain(`/messages/${endpoint}`)
      expect(corpos[0].body.quoted).toBe('PsqX.citada-1')
      expect(corpos[1].body).not.toHaveProperty('quoted')
      delete process.env.WHAPI_BASE_URL
    })

    test('UltraMSG → `msgId`', async () => {
      const corpos = []
      mockHttp(corpos, (b) => Object.fromEntries(new URLSearchParams(String(b))))
      jest.doMock('../services/providers/ultramsg/delay', () => ({ awaitSendDelay: jest.fn(async () => {}) }))
      jest.doMock('../services/providers/ultramsg/config', () => ({
        resolveConfig: jest.fn(async () => ({ basePath: 'https://api.ultramsg.test/instance1', token: 'TESTE', companyId: 1, whatsappInstanceId: 7 })),
      }))
      const send = require('../services/providers/ultramsg/send')
      const audio = require('../services/providers/ultramsg/audio')
      const ultramsg = { ...send, sendAudio: audio.sendAudio, sendVoice: audio.sendVoice }
      const base = { companyId: 1, whatsappInstanceId: 7, returnDetails: true, referenceId: 'crm-1' }
      await enviar(ultramsg, { ...base, replyMessageId: 'false_5534988887777@c.us_3EB0' })
      await enviar(ultramsg, base)
      expect(corpos).toHaveLength(2)
      expect(corpos[0].url).toContain(`/messages/${endpoint}`)
      expect(corpos[0].body.msgId).toBe('false_5534988887777@c.us_3EB0')
      // A correlação com a linha do CRM continua indo junto.
      expect(corpos[0].body.referenceId).toBe('crm-1')
      expect(corpos[1].body).not.toHaveProperty('msgId')
    })
  })
})

describe('POST /chats/:id/arquivo com citação', () => {
  let inserts
  let provider
  let eventos

  function carregarController({ citada = { id: 501, whatsapp_id: 'WAID.CITADA' }, instanceProvider = 'whapi', insertError = null } = {}) {
    jest.resetModules()
    inserts = []
    eventos = []
    let proximoId = 900
    const supabase = {
      from(table) {
        const st = { op: 'select', payload: null, eq: {} }
        const b = {
          select() { return b },
          insert(p) { st.op = 'insert'; st.payload = { ...p }; if (table === 'mensagens') inserts.push(st.payload); return b },
          update(p) { st.op = 'update'; st.payload = p; return b },
          eq(c, v) { st.eq[c] = v; return b },
          in() { return b },
          order() { return b },
          limit() { return b },
          maybeSingle() { return b.single() },
          async single() {
            if (table === 'conversas' && st.op === 'select') {
              return { data: { id: 9, telefone: '5534988887777', cliente_id: null, tipo: 'cliente', chat_lid: null, whatsapp_instance_id: 7 }, error: null }
            }
            if (table === 'mensagens' && st.op === 'insert') {
              const erro = insertError?.(st.payload)
              if (erro) return { data: null, error: erro }
              return { data: { ...st.payload, id: ++proximoId, criado_em: new Date().toISOString() }, error: null }
            }
            if (table === 'mensagens' && st.op === 'select' && citada) {
              // Só responde dentro da empresa e da conversa certas.
              if (st.eq.company_id !== 1 || st.eq.conversa_id !== 9) return { data: null, error: null }
              if (st.eq.whatsapp_id === citada.whatsapp_id) return { data: { id: citada.id }, error: null }
              if (String(st.eq.id) === String(citada.id)) return { data: { whatsapp_id: citada.whatsapp_id }, error: null }
            }
            return { data: null, error: null }
          },
          then(res, rej) { return Promise.resolve({ data: [{ id: 1 }], error: null }).then(res, rej) },
        }
        return b
      },
    }
    jest.doMock('../config/supabase', () => supabase)
    const aceite = async () => ({ ok: true, messageId: 'WAID.ENVIADA.ABCDEF' })
    provider = {
      uploadMedia: jest.fn(async () => ({ ok: true, url: 'https://cdn.example/file' })),
      sendImage: jest.fn(aceite),
      sendFile: jest.fn(aceite),
      sendVideo: jest.fn(aceite),
      sendVoice: jest.fn(aceite),
      sendAudio: jest.fn(aceite),
      sendSticker: jest.fn(aceite),
    }
    jest.doMock('../services/providers', () => ({ getProvider: jest.fn(() => provider) }))
    jest.doMock('../services/absenceFinalizationService', () => ({ tryMarkWaitingAfterHumanOutbound: jest.fn(async () => null) }))
    jest.doMock('../helpers/empresaModoSimplesFlag', () => ({ empresaModoSimplesAtivo: jest.fn(async () => false) }))
    jest.doMock('../services/pendingOutboundReconciliationService', () => ({ schedulePendingOutboundReconciliation: jest.fn() }))
    jest.doMock('../services/mediaR2MirrorService', () => ({ scheduleR2MirrorIfNeeded: jest.fn() }))
    jest.doMock('../services/chat/identity/conversationAddressService', () => ({
      resolveTelefoneFromLidSiblingConversation: jest.fn(async () => null),
      resolveConversationWhatsappInstance: jest.fn(async () => 7),
      resolveConversationProvider: jest.fn(async () => instanceProvider),
    }))
    jest.doMock('../services/chat/realtime/chatRealtimeGateway', () => ({
      emitirConversaAtualizada: jest.fn(),
      emitirEventoEmpresaConversa: jest.fn((_io, _c, _v, ev, payload) => eventos.push({ ev, payload })),
    }))
    jest.doMock('../services/chat/access/conversationPolicy', () => ({ assertPodeEnviarMensagem: jest.fn(async () => ({ ok: true })) }))
    jest.doMock('../services/chat/presentation/messageAuthorEnrichment', () => ({
      getUsuarioParaEnvioCliente: jest.fn(async () => ({ nome: 'Atendente' })),
      enrichMensagemComAutorUsuario: jest.fn(async (_s, _c, p) => p),
    }))
    jest.doMock('../services/chat/outbound/modoSimplesOutbound', () => ({
      aplicarAguardandoClienteNoPayload: jest.fn((p) => p),
      anexarAssumirNoPayloadLista: jest.fn((p) => p),
      recalcularEMesclarModoSimples: jest.fn(async () => null),
    }))
    const igual = async (file) => ({ file, converted: false, required: false, error: null })
    jest.doMock('../services/chat/media/mediaNormalizers', () => ({
      normalizeAudioForUltraMsg: jest.fn(igual),
      probeAudioDurationSec: jest.fn(async () => null),
      normalizeVideoForUltraMsg: jest.fn(igual),
      normalizeImageForWhatsapp: jest.fn(igual),
    }))
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    return require('../controllers/chat/mediaMessageController')
  }

  const arquivo = (originalname, mimetype) => ({
    fieldname: 'file', originalname, mimetype, filename: `up-${originalname}`, path: path.join(os.tmpdir(), `nao-existe-${originalname}`), size: 10,
  })
  const FOTO = () => arquivo('foto.jpg', 'image/jpeg')
  const PDF = () => arquivo('nota.pdf', 'application/pdf')

  const META = { name: 'Cliente', snippet: 'Tem no estoque?', ts: 1700000000000, replyToId: 'WAID.CITADA' }

  async function post(ctrl, files, body = {}) {
    const alvo = { to() { return alvo }, emit() {} }
    const io = { EVENTS: {}, to: () => alvo }
    const req = {
      params: { id: '9' }, user: { company_id: 1, id: 3, perfil: 'atendente', departamento_ids: [] },
      body, files, app: { get: (k) => (k === 'io' ? io : null) },
    }
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this }, json(o) { this.body = o; return this } }
    await ctrl.enviarArquivo(req, res)
    await flush()
    return res
  }

  test.each([
    ['foto', FOTO, 'sendImage', 3, {}],
    ['documento', PDF, 'sendFile', 3, {}],
    ['vídeo', () => arquivo('v.mp4', 'video/mp4'), 'sendVideo', 3, { tipo: 'video' }],
    ['áudio gravado', () => arquivo('a.ogg', 'audio/ogg'), 'sendVoice', 2, { tipo: 'voice' }],
    ['figurinha', () => arquivo('s.webp', 'image/webp'), 'sendSticker', 2, { tipo: 'sticker' }],
  ])('%s: grava reply_meta, despacha citando e devolve/emite a citação', async (_n, criar, metodo, posOpts, extra) => {
    const ctrl = carregarController()
    const res = await post(ctrl, [criar()], { ...extra, client_temp_id: 'temp-1', reply_meta: JSON.stringify(META) })
    expect(res.statusCode).toBe(200)
    expect(inserts).toHaveLength(1)
    expect(inserts[0].reply_meta).toEqual(META)
    expect(inserts[0].client_temp_id).toBe('temp-1')
    expect(provider[metodo]).toHaveBeenCalledTimes(1)
    expect(provider[metodo].mock.calls[0][posOpts]).toMatchObject({ replyMessageId: 'WAID.CITADA' })
    expect(res.body.results[0]).toMatchObject({ ok: true, client_temp_id: 'temp-1', reply_meta: META })
    const nova = eventos.find((e) => e.ev === 'nova_mensagem')
    expect(nova.payload).toMatchObject({ client_temp_id: 'temp-1', reply_meta: META })
    expect(res.body).not.toHaveProperty('citacao_enviada')
    expect(res.body).not.toHaveProperty('aviso_whatsapp')
  })

  test('id interno da mensagem citada é traduzido para o id do WhatsApp', async () => {
    const ctrl = carregarController()
    await post(ctrl, [FOTO()], { reply_meta: JSON.stringify({ ...META, replyToId: '501' }) })
    expect(provider.sendImage.mock.calls[0][3]).toMatchObject({ replyMessageId: 'WAID.CITADA' })
  })

  test('sem citação: nada muda no insert, no envio nem na resposta', async () => {
    const ctrl = carregarController()
    const res = await post(ctrl, [FOTO()], { client_temp_id: 'temp-1' })
    expect(inserts[0]).not.toHaveProperty('reply_meta')
    expect(provider.sendImage.mock.calls[0][3]).not.toHaveProperty('replyMessageId')
    expect(res.body.results[0]).not.toHaveProperty('reply_meta')
    expect(res.body).not.toHaveProperty('aviso_whatsapp')
  })

  test('citação malformada não derruba o envio', async () => {
    const ctrl = carregarController()
    const res = await post(ctrl, [PDF()], { reply_meta: '{quebrado' })
    expect(res.statusCode).toBe(200)
    expect(inserts[0]).not.toHaveProperty('reply_meta')
    expect(provider.sendFile).toHaveBeenCalledTimes(1)
  })

  test('mensagem citada sem id do WhatsApp: envia sem citar e AVISA', async () => {
    const ctrl = carregarController({ citada: null })
    const res = await post(ctrl, [FOTO()], { reply_meta: JSON.stringify({ ...META, replyToId: '501' }) })
    expect(res.statusCode).toBe(200)
    expect(provider.sendImage).toHaveBeenCalledTimes(1)
    expect(provider.sendImage.mock.calls[0][3]).not.toHaveProperty('replyMessageId')
    expect(res.body.citacao_enviada).toBe(false)
    expect(res.body.aviso_whatsapp).toMatch(/sem a citação/i)
  })

  test('lote: só o 1.º arquivo cita (linha, envio e resposta)', async () => {
    const ctrl = carregarController()
    const res = await post(ctrl, [FOTO(), arquivo('b.jpg', 'image/jpeg'), PDF()], {
      client_temp_ids: JSON.stringify(['t-a', 't-b', 't-c']), reply_meta: JSON.stringify(META),
    })
    await flush()
    expect(inserts.map((i) => !!i.reply_meta)).toEqual([true, false, false])
    expect(provider.sendImage).toHaveBeenCalledTimes(2)
    expect(provider.sendImage.mock.calls[0][3].replyMessageId).toBe('WAID.CITADA')
    expect(provider.sendImage.mock.calls[1][3]).not.toHaveProperty('replyMessageId')
    expect(provider.sendFile.mock.calls[0][3]).not.toHaveProperty('replyMessageId')
    expect(res.body.results.map((r) => !!r.reply_meta)).toEqual([true, false, false])
  })

  test('provedor recusa a citação: o arquivo vai sem ela, uma vez só', async () => {
    const ctrl = carregarController()
    provider.sendImage
      .mockResolvedValueOnce({ ok: false, messageId: null, httpStatus: 400, error: 'quoted message not found' })
      .mockResolvedValueOnce({ ok: true, messageId: 'WAID.SEM.CITACAO' })
    await post(ctrl, [FOTO()], { reply_meta: JSON.stringify(META) })
    expect(provider.sendImage).toHaveBeenCalledTimes(2)
    expect(provider.sendImage.mock.calls[0][3].replyMessageId).toBe('WAID.CITADA')
    expect(provider.sendImage.mock.calls[1][3]).not.toHaveProperty('replyMessageId')
  })

  test('timeout do provedor com citação NÃO gera 2.º envio', async () => {
    const ctrl = carregarController()
    provider.sendImage.mockResolvedValue({ ok: false, messageId: null, transportError: true, error: 'timeout' })
    await post(ctrl, [FOTO()], { reply_meta: JSON.stringify(META) })
    expect(provider.sendImage).toHaveBeenCalledTimes(1)
  })

  test('banco sem a coluna reply_meta: grava sem ela e mantém client_temp_id e duração do áudio', async () => {
    const ctrl = carregarController({
      insertError: (p) => ('reply_meta' in p
        ? { code: 'PGRST204', message: "Could not find the 'reply_meta' column of 'mensagens' in the schema cache" }
        : null),
    })
    const res = await post(ctrl, [arquivo('a.ogg', 'audio/ogg')], {
      tipo: 'voice', client_temp_id: 'temp-1', audio_duration_ms: '4000', reply_meta: JSON.stringify(META),
    })
    expect(res.statusCode).toBe(200)
    expect(inserts).toHaveLength(2)
    expect(inserts[1]).not.toHaveProperty('reply_meta')
    expect(inserts[1].client_temp_id).toBe('temp-1')
    expect(inserts[1].audio_duracao_sec).toBe(4)
  })
})

describe('reenvios levam a citação gravada', () => {
  const REPLY_META = { name: 'Cliente', snippet: 'oi', ts: 1, replyToId: 'WAID.CITADA' }

  function mockSupabase({ replyMeta, status = 'erro' }) {
    const linha = {
      id: 55, conversa_id: 10, company_id: 1, direcao: 'out', tipo: 'imagem', texto: '(imagem)',
      url: 'https://cdn.example/x.jpg', nome_arquivo: 'x.jpg', status, status_mensagem: status,
      whatsapp_id: null, provider_queue_id: null, client_temp_id: 'tmp-1', criado_em: new Date().toISOString(), whatsapp_instance_id: null,
    }
    return {
      from: (table) => {
        const st = { eq: {}, cols: '' }
        const q = {
          select: (c) => { st.cols = String(c || ''); return q },
          update: () => q,
          eq: (c, v) => { st.eq[c] = v; return q },
          in: () => q,
          is: () => q,
          maybeSingle: async () => {
            if (table === 'conversas') return { data: { id: 10, telefone: '5588999990000', cliente_id: 7 }, error: null }
            if (table === 'usuarios') return { data: { nome: 'Atendente', mostrar_nome_ao_cliente: true }, error: null }
            if (table !== 'mensagens') return { data: null, error: null }
            if (st.cols === 'reply_meta') {
              return { data: st.eq.company_id === 1 && Number(st.eq.id) === 55 ? { reply_meta: replyMeta } : null, error: null }
            }
            if ('whatsapp_id' in st.eq) return { data: { id: 501 }, error: null }
            return { data: linha, error: null }
          },
          then: (res) => res({ data: [{ id: 55 }], error: null }),
        }
        return q
      },
    }
  }

  function carregarRetry({ replyMeta }) {
    jest.resetModules()
    const provider = { sendImage: jest.fn(async () => ({ ok: true, messageId: 'A1B2C3D4E5F6A1B2C3D4E5F6' })) }
    jest.doMock('../config/supabase', () => mockSupabase({ replyMeta }))
    jest.doMock('../services/pendingOutboundReconciliationService', () => ({ schedulePendingOutboundReconciliation: jest.fn() }))
    jest.doMock('../services/chat/identity/conversationAddressService', () => ({
      resolveConversationWhatsappInstance: async () => null,
      resolverTelefoneEnvioDaConversa: async () => ({ telefone: '5588999990000', erro: null }),
      resolveConversationProvider: async () => 'whapi',
    }))
    jest.doMock('../services/chat/presentation/messageAuthorEnrichment', () => ({
      getUsuarioParaEnvioCliente: async () => ({ nome: 'Atendente' }),
      textoParaEnvioWhatsapp: (t) => t,
    }))
    jest.doMock('../services/chat/outbound/forwardMediaResolver', () => ({
      resolveForwardMediaForProvider: async () => ({ ok: true, url: 'https://cdn.example/x.jpg' }),
    }))
    jest.doMock('../services/providers', () => ({ getProvider: () => provider }))
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    return { ctrl: require('../controllers/chat/retryController'), provider }
  }

  async function reenviar(ctrl) {
    const io = { EVENTS: {}, emit() {}, to() { return io } }
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this }, json(o) { this.body = o; return this } }
    await ctrl.reenviarMidiaMensagem(
      { user: { company_id: 1, id: 9 }, params: { id: '10', mensagem_id: '55' }, app: { get: () => io } }, res
    )
    return res
  }

  test('"Tentar novamente" (retry-media) cita a mesma mensagem', async () => {
    const { ctrl, provider } = carregarRetry({ replyMeta: REPLY_META })
    const res = await reenviar(ctrl)
    expect(res.body.ok).toBe(true)
    expect(provider.sendImage).toHaveBeenCalledTimes(1)
    expect(provider.sendImage.mock.calls[0][3]).toMatchObject({ replyMessageId: 'WAID.CITADA', referenceId: 'crm-55' })
  })

  test.each([['sem reply_meta', null], ['reply_meta especial (sem replyToId)', { product: { id: 1 } }]])(
    '"Tentar novamente" %s não inventa citação', async (_n, replyMeta) => {
      const { ctrl, provider } = carregarRetry({ replyMeta })
      await reenviar(ctrl)
      expect(provider.sendImage.mock.calls[0][3]).not.toHaveProperty('replyMessageId')
    }
  )

  test('"Tentar novamente" recusado por causa da citação vai sem ela (não fica preso na mesma recusa)', async () => {
    const { ctrl, provider } = carregarRetry({ replyMeta: REPLY_META })
    provider.sendImage.mockResolvedValueOnce({ ok: false, messageId: null, httpStatus: 400, error: 'quoted not found' })
    const res = await reenviar(ctrl)
    expect(res.body.ok).toBe(true)
    expect(provider.sendImage).toHaveBeenCalledTimes(2)
    expect(provider.sendImage.mock.calls[1][3]).not.toHaveProperty('replyMessageId')
  })

  test.each([['com citação', REPLY_META, 'WAID.CITADA'], ['sem citação', null, undefined]])(
    'varredura automática %s', async (_n, replyMeta, esperado) => {
      jest.resetModules()
      // `doMock` sobrevive ao resetModules: os testes acima trocaram o serviço por um falso.
      jest.dontMock('../services/pendingOutboundReconciliationService')
      const sendImage = jest.fn(async () => ({ ok: true, messageId: '35097' }))
      jest.doMock('../config/supabase', () => mockSupabase({ replyMeta, status: 'pending' }))
      jest.doMock('../services/providers', () => ({
        getProvider: () => ({
          getMessages: jest.fn(async () => ({ ok: true, data: [] })), sendImage, sendText: jest.fn(),
          getConnectionStatus: async () => ({ configured: true, connected: true }),
        }),
      }))
      jest.doMock('../services/chat/identity/conversationAddressService', () => ({ resolveConversationProvider: jest.fn(async () => 'ultramsg') }))
      jest.spyOn(console, 'log').mockImplementation(() => {})
      const svc = require('../services/pendingOutboundReconciliationService')
      const res = await svc.reconcilePendingOutboundMessage({
        id: 55, company_id: 1, conversa_id: 10, autor_usuario_id: 9, direcao: 'out', tipo: 'imagem', texto: '(imagem)',
        url: 'https://cdn.example/x.jpg', nome_arquivo: 'x.jpg', status: 'pending', status_mensagem: 'sending',
        whatsapp_id: null, provider_queue_id: null, criado_em: new Date(Date.now() - 10 * 60_000).toISOString(),
      }, { io: null })
      expect(res.action).toBe('reenviada')
      expect(sendImage).toHaveBeenCalledTimes(1)
      expect(sendImage.mock.calls[0][3].replyMessageId).toBe(esperado)
      expect(sendImage.mock.calls[0][3].referenceId).toBe('crm-55')
    }
  )
})
