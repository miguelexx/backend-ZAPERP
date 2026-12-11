/**
 * Inbound do Whapi que chegava SEM texto legível e era DESCARTADO em silêncio ('(mídia)' →
 * soPlaceholderMidia), ou gravado com lixo. Auditoria de produção 11/12/2026 (webhook_logs):
 *
 *  (1) `type: "unknown"` — o aparelho vinculado não decifrou a mensagem ("Aguardando mensagem"
 *      do WhatsApp Web). Caso Kimberly/CCAA 10/12 08:16: o celular mostrava, o ZapERP não.
 *  (2) Mensagens de EMPRESA (robô/modelo, source business_api): `list`, `buttons`, `hsm` —
 *      texto em list.body / buttons.text / hsm.body, que ninguém lia.
 *  (3) `interactive` de empresa (`interactive: { id: 'jpeg-…', body }`) virava a bolha
 *      "jpeg-6c6d-696869-…" (o id da mídia do cabeçalho tomado como id de resposta).
 *  (4) `system` / biz_content_placeholder (OTP de empresa).
 *
 * Payloads abaixo têm o shape real dos logs (textos encurtados).
 */

const { _test: whapiTest } = require('../controllers/webhookWhapiController')
const { extractMessage } = require('../controllers/webhookInbound/payload')
const {
  TEXTO_MENSAGEM_INDISPONIVEL,
  isTextoPlaceholderInbound,
} = require('../helpers/inboundPlaceholderTexts')

const CTX = { channelId: 'CANAL-1', connectedPhone: '5534999990000' }
const BASE = {
  id: 'MSG-1',
  from_me: false,
  chat_id: '553488887777@s.whatsapp.net',
  from: '553488887777',
  timestamp: 1796901389,
  source: 'mobile',
}

/** Igual ao handleWebhookWhapi: normaliza, embrulha em ReceivedCallback e roda extractMessage. */
function pipeline(m) {
  const n = whapiTest.normalizeWhapiMessageToInternal(m, CTX)
  if (!n) return { normalizado: null, ex: null, descartado: true }
  const env = { ...n, msgType: n.type, type: 'ReceivedCallback' }
  const ex = extractMessage(env)
  const temUrl = [ex.imageUrl, ex.documentUrl, ex.audioUrl, ex.videoUrl, ex.stickerUrl, ex.locationUrl].some(Boolean)
  // Mesma condição do webhookZapiController (soPlaceholderMidia && !fromMe → continue).
  return { normalizado: n, ex, descartado: ex.texto === '(mídia)' && !temUrl && !n.fromMe }
}

describe('(1) mensagem que o Whapi não decifrou (type unknown)', () => {
  test('é gravada com aviso legível em vez de descartada', () => {
    const r = pipeline({ ...BASE, id: 'rKdIfjUCpRqyuBanoV21Gg-heSncwQAICs', type: 'unknown', from_name: 'Kimberly Duarte' })
    expect(r.descartado).toBe(false)
    expect(r.ex.texto).toBe(TEXTO_MENSAGEM_INDISPONIVEL)
    expect(r.normalizado.type).toBe('chat')
    expect(r.normalizado.messageId).toBe('rKdIfjUCpRqyuBanoV21Gg-heSncwQAICs')
    // Cliente real: NÃO é marcado como robô (reabre e passa pela triagem como qualquer mensagem).
    expect(r.normalizado.inboundRoboEmpresa).toBeUndefined()
  })

  test('unknown from_me (eco de sistema) segue como antes — sem aviso', () => {
    const n = whapiTest.normalizeWhapiMessageToInternal({ ...BASE, from_me: true, source: 'system', type: 'unknown' }, CTX)
    expect(n.body).toBe('')
    expect(n.type).toBe('unknown')
  })

  test('o aviso é placeholder substituível; texto real não é', () => {
    expect(isTextoPlaceholderInbound(TEXTO_MENSAGEM_INDISPONIVEL)).toBe(true)
    expect(isTextoPlaceholderInbound('(mensagem)')).toBe(true)
    expect(isTextoPlaceholderInbound('(mídia)')).toBe(true)
    expect(isTextoPlaceholderInbound('Oii, bom dia, tudo bem?')).toBe(false)
    expect(isTextoPlaceholderInbound('')).toBe(false)
    expect(isTextoPlaceholderInbound(null)).toBe(false)
  })
})

describe('(2) mensagens de empresa: lista, botões, modelo', () => {
  test('list → corpo + opções', () => {
    const r = pipeline({
      ...BASE, source: 'business_api', type: 'list',
      list: {
        body: 'Vi que esse telefone está vinculado a alguns imóveis.',
        label: 'Ver imóveis', footer: null, header: null,
        sections: [{ title: null, rows: [
          { id: '0', title: '🏠 1.386.924.017-96', description: '(Código…)' },
          { id: '1', title: '🏠 2.104.715.017-36', description: '(Código…)' },
        ] }],
      },
    })
    expect(r.descartado).toBe(false)
    expect(r.ex.texto).toBe('Vi que esse telefone está vinculado a alguns imóveis.\n\n• 🏠 1.386.924.017-96\n• 🏠 2.104.715.017-36')
    expect(r.normalizado.inboundRoboEmpresa).toBe(true)
  })

  test('buttons → texto + botões', () => {
    const r = pipeline({
      ...BASE, source: 'business_api', type: 'buttons',
      buttons: { text: 'Qual tipo de segunda via você quer emitir?', footer: null, buttons: [
        { id: 'Simplificada', text: 'Simplificada', type: 'RESPONSE' },
        { id: 'Completa', text: 'Completa', type: 'RESPONSE' },
      ] },
    })
    expect(r.descartado).toBe(false)
    expect(r.ex.texto).toBe('Qual tipo de segunda via você quer emitir?\n\n• Simplificada\n• Completa')
  })

  test('hsm só com corpo (Mapfre: pagamento confirmado)', () => {
    const r = pipeline({
      ...BASE, source: 'business_api', type: 'hsm',
      hsm: { body: 'Olá, Jj\n\nSeu pagamento do Seguro Automóvel foi confirmado com sucesso.' },
    })
    expect(r.descartado).toBe(false)
    expect(r.ex.texto).toBe('Olá, Jj\n\nSeu pagamento do Seguro Automóvel foi confirmado com sucesso.')
  })

  test('hsm com cabeçalho de imagem e botões: imagem ignorada, botões listados', () => {
    const r = pipeline({
      ...BASE, source: 'business_api', type: 'hsm',
      hsm: {
        body: 'Quer agendar com um dos nossos atendentes?',
        footer: 'Envie SAIR para deixar de receber',
        header: { type: 'image', image: { id: 'jpeg-x', preview: 'data:image/jpeg;base64,AAA' } },
        buttons: [{ id: 'sim', text: 'Quero agendar', type: 'reply' }, { id: 'não', text: 'Não tenho interesse', type: 'reply' }],
      },
    })
    expect(r.ex.texto).toBe('Quer agendar com um dos nossos atendentes?\n\n• Quero agendar\n• Não tenho interesse')
  })

  test('hsm com cabeçalho de texto vira negrito no topo', () => {
    const t = whapiTest.extractBusinessMessageText({ hsm: { header: { type: 'text', text: 'Aviso' }, body: 'Corpo' } }, 'hsm')
    expect(t).toBe('*Aviso*\n\nCorpo')
  })

  test('from_me de lista (eco do NOSSO menu) não é tocado', () => {
    const n = whapiTest.normalizeWhapiMessageToInternal({
      ...BASE, from_me: true, source: 'api', type: 'list',
      list: { body: 'Escolha o setor', sections: [{ rows: [{ id: '1', title: 'Vendas' }] }] },
    }, CTX)
    expect(n.body).toBe('')
    expect(n.type).toBe('list')
  })
})

describe('(3) interactive de empresa não vira "jpeg-…"', () => {
  const porto = {
    ...BASE, source: 'business_api', type: 'interactive',
    interactive: {
      id: 'jpeg-6c6d-696869-55f26ae01e6834c689-8565dc1004007055',
      body: '*Cliente Porto, últimos dias para liberar seu cashback*',
      footer: 'Mensagem automática. Por favor, não responda.',
      width: 720, height: 720,
      buttons: [{ url: 'https://porto.vc/x', text: 'Gerar cartão virtual', type: 'cta_url' }],
    },
  }

  test('extractInteractiveReply devolve null (não é resposta)', () => {
    expect(whapiTest.extractInteractiveReply(porto)).toBeNull()
  })

  test('texto = corpo + botão; sem id de resposta', () => {
    const r = pipeline(porto)
    expect(r.descartado).toBe(false)
    expect(r.ex.texto).toBe('*Cliente Porto, últimos dias para liberar seu cashback*\n\n• Gerar cartão virtual')
    expect(r.ex.texto).not.toMatch(/jpeg-/)
    expect(r.normalizado.interactiveReplyId).toBeUndefined()
  })

  test('interactive sem id (Tokio: Help Desk) também lê o corpo', () => {
    const r = pipeline({
      ...BASE, source: 'business_api', type: 'interactive',
      interactive: { body: 'Abra um chamado no *Help Desk Corretor*.', buttons: [{ url: 'https://x', text: 'PORTAL', type: 'cta_url' }] },
    })
    expect(r.ex.texto).toBe('Abra um chamado no *Help Desk Corretor*.\n\n• PORTAL')
  })

  test('resposta a NOSSO menu em m.interactive continua resposta', () => {
    const r = whapiTest.extractInteractiveReply({ interactive: { type: 'list_reply', list_reply: { id: 'l2', title: 'Financeiro' } } })
    expect(r).toEqual({ id: 'l2', title: 'Financeiro', description: null })
    const b = whapiTest.extractInteractiveReply({ interactive: { type: 'button_reply', button_reply: { id: 'b1', title: 'Sim' } } })
    expect(b).toEqual({ id: 'b1', title: 'Sim', description: null })
  })
})

describe('(4) system', () => {
  test('biz_content_placeholder (OTP) aparece com cadeado', () => {
    const r = pipeline({
      ...BASE, source: 'business_api', type: 'system', subtype: 'biz_content_placeholder',
      system: { body: 'You received a one-time passcode. For your security, you can only view it in WhatsApp on your primary device.' },
    })
    expect(r.descartado).toBe(false)
    expect(r.ex.texto).toBe('🔒 Você recebeu um código de uso único. Por segurança, ele só aparece no WhatsApp do celular principal.')
    expect(r.normalizado.inboundRoboEmpresa).toBe(true)
  })

  test('outro subtipo de system continua fora (não vira bolha)', () => {
    const r = pipeline({ ...BASE, type: 'system', subtype: 'e2e_notification', system: { body: 'Código de segurança mudou' } })
    expect(r.descartado).toBe(true)
  })
})

describe('nada muda no que já funcionava', () => {
  test('texto comum', () => {
    const r = pipeline({ ...BASE, type: 'text', text: { body: 'Consigo sim' } })
    expect(r.ex.texto).toBe('Consigo sim')
    expect(r.descartado).toBe(false)
    expect(r.normalizado.inboundRoboEmpresa).toBeUndefined()
  })

  test('album (contêiner, as fotos chegam em seguida) continua descartado', () => {
    const r = pipeline({ ...BASE, type: 'album', album: { expectedImageCount: 3, expectedVideoCount: 0 } })
    expect(r.descartado).toBe(true)
  })

  test('resposta de botão (type reply) intacta', () => {
    const r = pipeline({ ...BASE, type: 'reply', reply: { type: 'buttons_reply', buttons_reply: { id: 'menu_suporte', title: 'Suporte' } } })
    expect(r.ex.texto).toBe('Suporte')
    expect(r.normalizado.interactiveReplyId).toBe('menu_suporte')
  })
})
