/**
 * Largura × altura da mídia na mensagem (reply_meta.media_dims, 08/12/2026).
 * Sem isto a bolha de foto/vídeo nascia quadrada ao abrir a conversa e mudava de altura já à
 * vista quando o arquivo decodificava — as bolhas em volta "pulavam". Ver helpers/mediaDims.js.
 */
const { imageDimsFromBuffer, dimsFromWhapiMedia, withMediaDims } = require('../helpers/mediaDims')

function png(w, h) {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return b
}

function jpeg(w, h, orientation) {
  const parts = [Buffer.from([0xff, 0xd8])]
  if (orientation) {
    const t = Buffer.alloc(26)
    t.write('II', 0, 'latin1'); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4)
    t.writeUInt16LE(1, 8); t.writeUInt16LE(0x0112, 10); t.writeUInt16LE(3, 12)
    t.writeUInt32LE(1, 14); t.writeUInt16LE(orientation, 18)
    const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t])
    const seg = Buffer.alloc(4); seg[0] = 0xff; seg[1] = 0xe1; seg.writeUInt16BE(payload.length + 2, 2)
    parts.push(seg, payload)
  }
  const sof = Buffer.alloc(19)
  sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2); sof[4] = 8
  sof.writeUInt16BE(h, 5); sof.writeUInt16BE(w, 7)
  parts.push(sof, Buffer.alloc(16))
  return Buffer.concat(parts)
}

describe('helpers/mediaDims', () => {
  test('PNG e JPEG pelo cabeçalho', () => {
    expect(imageDimsFromBuffer(png(360, 560))).toEqual({ w: 360, h: 560 })
    expect(imageDimsFromBuffer(jpeg(640, 360))).toEqual({ w: 640, h: 360 })
  })

  test('JPEG de celular "em pé" (EXIF 6/8) troca largura e altura, como o navegador desenha', () => {
    expect(imageDimsFromBuffer(jpeg(4000, 3000, 6))).toEqual({ w: 3000, h: 4000 })
    expect(imageDimsFromBuffer(jpeg(4000, 3000, 8))).toEqual({ w: 3000, h: 4000 })
    expect(imageDimsFromBuffer(jpeg(4000, 3000, 1))).toEqual({ w: 4000, h: 3000 })
  })

  test('arquivo desconhecido/curto e dimensões absurdas devolvem null', () => {
    expect(imageDimsFromBuffer(Buffer.from('nao e imagem nenhuma, so texto'))).toBeNull()
    expect(imageDimsFromBuffer(null)).toBeNull()
    expect(imageDimsFromBuffer(png(0, 10))).toBeNull()
    expect(dimsFromWhapiMedia({ width: 'x', height: 10 })).toBeNull()
    expect(dimsFromWhapiMedia({ width: 1080, height: 1920 })).toEqual({ w: 1080, h: 1920 })
  })

  test('withMediaDims faz merge: não apaga citação nem outros metas', () => {
    expect(withMediaDims({ name: 'Ana', snippet: 'oi', replyToId: '9' }, { w: 10, h: 20 }))
      .toEqual({ name: 'Ana', snippet: 'oi', replyToId: '9', media_dims: { w: 10, h: 20 } })
    expect(withMediaDims(undefined, { w: 10, h: 20 })).toEqual({ media_dims: { w: 10, h: 20 } })
    const sem = { name: 'x' }
    expect(withMediaDims(sem, null)).toBe(sem)
  })
})

describe('Whapi inbound → reply_meta.media_dims', () => {
  const CTX = { channelId: 'NEBULA-AER3B', connectedPhone: '553433334444' }
  afterEach(() => jest.resetModules())

  function normalize(m) {
    const controller = require('../controllers/webhookWhapiController')
    return controller._test.normalizeWhapiMessageToInternal(m, CTX)
  }
  const base = { from_me: false, chat_id: '5534988887777@s.whatsapp.net', from_name: 'Cliente', timestamp: 1700000000 }

  test('foto e vídeo levam largura × altura do Whapi até a linha gravada', () => {
    const { extractMessage } = require('../controllers/webhookInbound/payload')
    const { applyInboundMediaFields } = require('../controllers/webhookInbound/persistMensagem')

    const foto = normalize({ ...base, id: 'w.img', type: 'image', image: { link: 'https://x/a.jpg', width: 1080, height: 1920 } })
    expect(foto.mediaDims).toEqual({ w: 1080, h: 1920 })
    const ex = extractMessage(foto)
    expect(ex.mediaDims).toEqual({ w: 1080, h: 1920 })
    const row = {}
    applyInboundMediaFields(row, { type: ex.type, imageUrl: ex.imageUrl, mediaDims: ex.mediaDims })
    expect(row.tipo).toBe('imagem')
    expect(row.reply_meta).toEqual({ media_dims: { w: 1080, h: 1920 } })

    const video = normalize({ ...base, id: 'w.vid', type: 'video', video: { link: 'https://x/a.mp4', width: 720, height: 1280 } })
    expect(video.mediaDims).toEqual({ w: 720, h: 1280 })
    const gif = normalize({ ...base, id: 'w.gif', type: 'gif', gif: { link: 'https://x/a.mp4', width: 480, height: 270 } })
    expect(gif.mediaDims).toEqual({ w: 480, h: 270 })
  })

  test('citação já resolvida é preservada; texto e mídia sem dimensões não ganham media_dims', () => {
    const { applyInboundMediaFields } = require('../controllers/webhookInbound/persistMensagem')
    const row = { reply_meta: { name: 'Ana', snippet: 'oi', replyToId: '7' } }
    applyInboundMediaFields(row, { type: 'image', imageUrl: 'https://x/a.jpg', mediaDims: { w: 800, h: 600 } })
    expect(row.reply_meta).toEqual({ name: 'Ana', snippet: 'oi', replyToId: '7', media_dims: { w: 800, h: 600 } })

    const texto = normalize({ ...base, id: 'w.txt', type: 'text', text: { body: 'oi' } })
    expect(texto.mediaDims).toBeUndefined()
    const semDims = normalize({ ...base, id: 'w.img2', type: 'image', image: { link: 'https://x/b.jpg' } })
    expect(semDims.mediaDims).toBeUndefined()
    const row2 = {}
    applyInboundMediaFields(row2, { type: 'audio', audioUrl: 'https://x/a.ogg', mediaDims: { w: 1, h: 1 } })
    expect(row2.reply_meta).toBeUndefined()
  })
})

describe('detalhe da conversa: fotos antigas ganham media_dims pelo arquivo em /uploads', () => {
  const fs = require('fs')
  const os = require('os')
  const path = require('path')
  let dir
  const envAntes = process.env.UPLOADS_DIR

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zap-dims-'))
    process.env.UPLOADS_DIR = dir
    fs.writeFileSync(path.join(dir, 'retrato.png'), png(720, 1280))
    fs.writeFileSync(path.join(dir, 'paisagem.jpg'), jpeg(1600, 900))
    fs.writeFileSync(path.join(dir, 'quebrada.jpg'), Buffer.from('nao e imagem'))
    require('../services/chat/presentation/mediaDimsEnrichment').__resetMediaDimsCacheForTests()
  })
  afterEach(() => {
    if (envAntes == null) delete process.env.UPLOADS_DIR
    else process.env.UPLOADS_DIR = envAntes
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('só foto/figurinha local sem medidas; não muta a entrada; preserva citação', async () => {
    const { enrichMediaDimsFromUploads } = require('../services/chat/presentation/mediaDimsEnrichment')
    const entrada = [
      { id: 1, tipo: 'texto', texto: 'oi' },
      { id: 2, tipo: 'imagem', url: '/uploads/retrato.png' },
      { id: 3, tipo: 'imagem', url: '/uploads/paisagem.jpg', reply_meta: { name: 'Ana', snippet: 'oi' } },
      { id: 4, tipo: 'imagem', url: '/uploads/retrato.png', reply_meta: { media_dims: { w: 1, h: 2 } } },
      { id: 5, tipo: 'imagem', url: '/uploads/quebrada.jpg' },
      { id: 6, tipo: 'imagem', url: '/uploads/nao-existe.jpg' },
      { id: 7, tipo: 'imagem', url: '/uploads/../segredo.png' },
      { id: 8, tipo: 'imagem', url: 'https://cdn.exemplo/x.jpg' },
      { id: 9, tipo: 'audio', url: '/uploads/retrato.png' },
    ]
    const copia = JSON.parse(JSON.stringify(entrada))
    const out = await enrichMediaDimsFromUploads(entrada)
    expect(entrada).toEqual(copia)
    expect(out[1].reply_meta).toEqual({ media_dims: { w: 720, h: 1280 } })
    expect(out[2].reply_meta).toEqual({ name: 'Ana', snippet: 'oi', media_dims: { w: 1600, h: 900 } })
    expect(out[3].reply_meta).toEqual({ media_dims: { w: 1, h: 2 } })
    for (const i of [0, 4, 5, 6, 7, 8]) expect(out[i]).toBe(entrada[i])
  })

  test('nada para enriquecer devolve o mesmo array', async () => {
    const { enrichMediaDimsFromUploads } = require('../services/chat/presentation/mediaDimsEnrichment')
    const entrada = [{ id: 1, tipo: 'texto', texto: 'oi' }]
    expect(await enrichMediaDimsFromUploads(entrada)).toBe(entrada)
  })
})
