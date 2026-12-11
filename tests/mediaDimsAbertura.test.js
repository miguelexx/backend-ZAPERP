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

describe('vídeo (MP4) e R2 — 11/12/2026', () => {
  const { videoDimsFromBuffer } = require('../helpers/mediaDims')

  function box(type, payload) {
    const b = Buffer.alloc(8 + payload.length)
    b.writeUInt32BE(8 + payload.length, 0); b.write(type, 4, 'latin1'); payload.copy(b, 8)
    return b
  }
  function mp4(w, h, { rot90 = false, v1 = false } = {}) {
    const head = Buffer.alloc(v1 ? 52 : 40)
    head[0] = v1 ? 1 : 0
    const matrix = Buffer.alloc(36)
    if (rot90) { matrix.writeInt32BE(0, 0); matrix.writeInt32BE(65536, 4); matrix.writeInt32BE(-65536, 12) }
    else { matrix.writeInt32BE(65536, 0); matrix.writeInt32BE(65536, 16) }
    matrix.writeInt32BE(0x40000000, 32)
    const wh = Buffer.alloc(8); wh.writeUInt32BE(w * 65536, 0); wh.writeUInt32BE(h * 65536, 4)
    const audio = box('trak', box('tkhd', Buffer.concat([Buffer.alloc(v1 ? 52 : 40), Buffer.alloc(36), Buffer.alloc(8)])))
    const video = box('trak', box('tkhd', Buffer.concat([head, matrix, wh])))
    return Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', Buffer.concat([audio, video])), box('mdat', Buffer.alloc(32))])
  }

  test('largura × altura pelo tkhd da faixa de vídeo (ignora a de áudio, 0×0)', () => {
    expect(videoDimsFromBuffer(mp4(1280, 720))).toEqual({ w: 1280, h: 720 })
    expect(videoDimsFromBuffer(mp4(720, 1280, { v1: true }))).toEqual({ w: 720, h: 1280 })
  })
  test('vídeo gravado em pé (matriz de 90°) troca largura e altura', () => {
    expect(videoDimsFromBuffer(mp4(1920, 1080, { rot90: true }))).toEqual({ w: 1080, h: 1920 })
  })
  test('sem moov no trecho, ou não-MP4, devolve null', () => {
    const semMoov = Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('mdat', Buffer.alloc(64))])
    expect(videoDimsFromBuffer(semMoov)).toBeNull()
    expect(videoDimsFromBuffer(png(10, 10))).toBeNull()
  })

  describe('enriquecimento: R2, orçamento de tempo e gravação no banco', () => {
    beforeEach(() => jest.resetModules())
    afterEach(() => { jest.resetModules(); jest.dontMock('../config/r2'); jest.dontMock('../services/storage/r2Client') })

    function fakeSupabase(linhas) {
      const updates = []
      const api = {
        updates,
        from() {
          const q = { _f: {}, _upd: null }
          q.select = () => q
          q.eq = (k, v) => { q._f[k] = v; return q }
          q.update = (v) => { q._upd = v; return q }
          q.maybeSingle = async () => ({ data: linhas.find((l) => l.id === q._f.id && l.company_id === q._f.company_id) || null, error: null })
          q.then = (res, rej) => {
            if (q._upd) updates.push({ id: q._f.id, company_id: q._f.company_id, ...q._upd })
            return Promise.resolve({ error: null }).then(res, rej)
          }
          return q
        },
      }
      return api
    }
    const esperar = (ms) => new Promise((r) => setTimeout(r, ms))

    test('foto no R2 ganha medidas (Range) e a linha é gravada com merge', async () => {
      jest.doMock('../config/r2', () => ({ ...jest.requireActual('../config/r2'), isR2Configured: () => true }))
      const pedidos = []
      jest.doMock('../services/storage/r2Client', () => ({ getObjectHead: async (k) => { pedidos.push(k); return jpeg(4000, 3000, 6) } }))
      const { enrichMediaDimsFromUploads } = require('../services/chat/presentation/mediaDimsEnrichment')
      const sb = fakeSupabase([{ id: 10, company_id: 1, reply_meta: { name: 'Ana', snippet: 'oi' } }])
      const out = await enrichMediaDimsFromUploads(
        [{ id: 10, tipo: 'imagem', url: '/media/r2/media/1/2026/12/imagem/abc.jpg', reply_meta: { name: 'Ana', snippet: 'oi' } }],
        { company_id: 1, supabase: sb }
      )
      expect(pedidos).toEqual(['media/1/2026/12/imagem/abc.jpg'])
      expect(out[0].reply_meta).toEqual({ name: 'Ana', snippet: 'oi', media_dims: { w: 3000, h: 4000 } })
      await esperar(20)
      expect(sb.updates).toEqual([{ id: 10, company_id: 1, reply_meta: { name: 'Ana', snippet: 'oi', media_dims: { w: 3000, h: 4000 } } }])
    })

    test('R2 lento: a resposta não espera além do orçamento; grava quando chegar', async () => {
      jest.doMock('../config/r2', () => ({ ...jest.requireActual('../config/r2'), isR2Configured: () => true }))
      jest.doMock('../services/storage/r2Client', () => ({ getObjectHead: async () => { await esperar(120); return png(720, 1280) } }))
      const { enrichMediaDimsFromUploads } = require('../services/chat/presentation/mediaDimsEnrichment')
      const sb = fakeSupabase([{ id: 11, company_id: 1, reply_meta: null }])
      const entrada = [{ id: 11, tipo: 'imagem', url: '/media/r2/media/1/2026/12/imagem/x.png' }]
      const t0 = Date.now()
      const out = await enrichMediaDimsFromUploads(entrada, { company_id: 1, supabase: sb, budgetMs: 30 })
      expect(Date.now() - t0).toBeLessThan(110)
      expect(out).toBe(entrada)
      await esperar(160)
      expect(sb.updates).toEqual([{ id: 11, company_id: 1, reply_meta: { media_dims: { w: 720, h: 1280 } } }])
    })

    test('R2 sem configuração, chave suspeita ou linha que já ganhou medidas: nada a fazer', async () => {
      jest.doMock('../config/r2', () => ({ ...jest.requireActual('../config/r2'), isR2Configured: () => false }))
      const { enrichMediaDimsFromUploads, chaveR2 } = require('../services/chat/presentation/mediaDimsEnrichment')
      const entrada = [{ id: 1, tipo: 'imagem', url: '/media/r2/media/1/2026/12/imagem/a.jpg' }]
      expect(await enrichMediaDimsFromUploads(entrada, { company_id: 1 })).toBe(entrada)
      expect(chaveR2('/media/r2/../segredo')).toBeNull()
      expect(chaveR2('/media/r2/media/1/a%20b.jpg')).toBe('media/1/a b.jpg')
      expect(chaveR2('/media/r2/outra/1/a.jpg')).toBeNull()
      expect(chaveR2('/media/r2/media/2/a.jpg', 1)).toBeNull()
      expect(chaveR2('/media/r2/media/12/a.jpg', 1)).toBeNull()
      expect(chaveR2('/media/r2/media/1/a.jpg', 1)).toBe('media/1/a.jpg')
    })

    test('objeto de OUTRA empresa no R2 nunca é lido', async () => {
      jest.doMock('../config/r2', () => ({ ...jest.requireActual('../config/r2'), isR2Configured: () => true }))
      const pedidos = []
      jest.doMock('../services/storage/r2Client', () => ({ getObjectHead: async (k) => { pedidos.push(k); return png(10, 10) } }))
      const { enrichMediaDimsFromUploads } = require('../services/chat/presentation/mediaDimsEnrichment')
      const entrada = [{ id: 20, tipo: 'imagem', url: '/media/r2/media/2/2026/12/imagem/z.png' }]
      expect(await enrichMediaDimsFromUploads(entrada, { company_id: 1, supabase: fakeSupabase([]) })).toBe(entrada)
      expect(pedidos).toEqual([])
    })

    test('objeto inexistente (404 → Buffer vazio) é lembrado; erro de rede (null) não', async () => {
      jest.doMock('../config/r2', () => ({ ...jest.requireActual('../config/r2'), isR2Configured: () => true }))
      const pedidos = []
      jest.doMock('../services/storage/r2Client', () => ({
        getObjectHead: async (k) => { pedidos.push(k); return k.endsWith('sumiu.png') ? Buffer.alloc(0) : null },
      }))
      const { enrichMediaDimsFromUploads } = require('../services/chat/presentation/mediaDimsEnrichment')
      const msgs = [
        { id: 21, tipo: 'imagem', url: '/media/r2/media/1/2026/12/imagem/sumiu.png' },
        { id: 22, tipo: 'imagem', url: '/media/r2/media/1/2026/12/imagem/rede.png' },
      ]
      await enrichMediaDimsFromUploads(msgs, { company_id: 1, supabase: fakeSupabase([]) })
      await enrichMediaDimsFromUploads(msgs, { company_id: 1, supabase: fakeSupabase([]) })
      expect(pedidos.filter((k) => k.endsWith('sumiu.png'))).toHaveLength(1)
      expect(pedidos.filter((k) => k.endsWith('rede.png'))).toHaveLength(2)
    })

    test('no máximo 6 leituras ao mesmo tempo', async () => {
      jest.doMock('../config/r2', () => ({ ...jest.requireActual('../config/r2'), isR2Configured: () => true }))
      let ativas = 0
      let pico = 0
      jest.doMock('../services/storage/r2Client', () => ({
        getObjectHead: async () => { ativas++; pico = Math.max(pico, ativas); await esperar(15); ativas--; return png(30, 40) },
      }))
      const { enrichMediaDimsFromUploads } = require('../services/chat/presentation/mediaDimsEnrichment')
      const msgs = Array.from({ length: 20 }, (_, i) => ({ id: 100 + i, tipo: 'imagem', url: `/media/r2/media/1/2026/12/imagem/f${i}.png` }))
      const out = await enrichMediaDimsFromUploads(msgs, { company_id: 1, supabase: fakeSupabase([]), budgetMs: 1000 })
      expect(pico).toBeLessThanOrEqual(6)
      expect(out.every((m) => m.reply_meta?.media_dims?.w === 30)).toBe(true)
    })

    test('linha que já tem media_dims no banco não é sobrescrita', async () => {
      jest.doMock('../config/r2', () => ({ ...jest.requireActual('../config/r2'), isR2Configured: () => true }))
      jest.doMock('../services/storage/r2Client', () => ({ getObjectHead: async () => png(100, 200) }))
      const { enrichMediaDimsFromUploads } = require('../services/chat/presentation/mediaDimsEnrichment')
      const sb = fakeSupabase([{ id: 12, company_id: 1, reply_meta: { media_dims: { w: 9, h: 9 } } }])
      await enrichMediaDimsFromUploads([{ id: 12, tipo: 'imagem', url: '/media/r2/media/1/2026/12/imagem/y.png' }], { company_id: 1, supabase: sb })
      await esperar(20)
      expect(sb.updates).toEqual([])
    })
  })
})

describe('r2Client.getObjectHead', () => {
  const realFetch = global.fetch
  afterEach(() => { global.fetch = realFetch; jest.resetModules(); jest.dontMock('../config/r2') })
  function corpo(bytesTotal, pedaco = 16384) {
    let enviado = 0
    let cancelado = false
    const stream = new ReadableStream({
      pull(ctrl) {
        if (cancelado || enviado >= bytesTotal) return ctrl.close()
        const n = Math.min(pedaco, bytesTotal - enviado)
        enviado += n
        ctrl.enqueue(new Uint8Array(n))
      },
      cancel() { cancelado = true },
    })
    return { stream, lidos: () => enviado }
  }
  function carregar() {
    jest.doMock('../config/r2', () => ({
      ...jest.requireActual('../config/r2'),
      getR2Config: () => ({ accountId: 'a', accessKeyId: 'k', secretAccessKey: 's', bucket: 'b', endpoint: 'https://r2.example.com', region: 'auto', service: 's3' }),
    }))
    return require('../services/storage/r2Client')
  }

  test('servidor que ignora o Range (200 com o arquivo todo): para em `bytes`, não baixa tudo', async () => {
    const c = corpo(50 * 1024 * 1024)
    let headers = null
    global.fetch = jest.fn(async (_u, opts) => { headers = opts.headers; return new Response(c.stream, { status: 200 }) })
    const { getObjectHead } = carregar()
    const buf = await getObjectHead('media/1/x.mp4', 131072)
    expect(headers.Range).toBe('bytes=0-131071')
    expect(buf.length).toBe(131072)
    expect(c.lidos()).toBeLessThan(400 * 1024)
  })
  test('404 → Buffer vazio; 500/erro → null', async () => {
    const { getObjectHead } = carregar()
    global.fetch = jest.fn(async () => new Response('nao', { status: 404 }))
    expect((await getObjectHead('media/1/a.jpg')).length).toBe(0)
    global.fetch = jest.fn(async () => new Response('x', { status: 500 }))
    expect(await getObjectHead('media/1/a.jpg')).toBeNull()
    global.fetch = jest.fn(async () => { throw new Error('rede') })
    expect(await getObjectHead('media/1/a.jpg')).toBeNull()
  })
})
