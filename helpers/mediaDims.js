'use strict'

/**
 * Largura × altura da mídia (foto, vídeo, figurinha) gravadas na mensagem — `reply_meta.media_dims`
 * `{ w, h }` (08/12/2026).
 *
 * Por que existe: sem isto a bolha só descobre a forma da foto quando o arquivo decodifica. Ao
 * abrir a conversa a moldura nascia quadrada e mudava de altura já com a conversa à vista — as
 * bolhas em volta "pulavam" (5.ª rodada do salto ao abrir; ver docs/ai-handoff do frontend, doc 14).
 * Com as dimensões na linha, o frontend desenha a moldura na forma certa no primeiro paint.
 *
 * Fontes: o Whapi manda `width`/`height` no objeto da mídia (image/video/gif/short/sticker); no
 * envio pelo sistema lemos o cabeçalho do arquivo enviado (PNG, JPEG, GIF, WebP) — sem dependência.
 *
 * `media_dims` NÃO é citação: as rotinas de citação olham `name`/`snippet`/`thumb`/`replyToId`.
 */

const fs = require('fs')

const DIM_MAX = 20000

function dimsValidas(w, h) {
  const W = Math.round(Number(w))
  const H = Math.round(Number(h))
  if (!Number.isFinite(W) || !Number.isFinite(H)) return null
  if (W <= 0 || H <= 0 || W > DIM_MAX || H > DIM_MAX) return null
  return { w: W, h: H }
}

/** `{ w, h }` do objeto de mídia do Whapi (`m.image`, `m.video`, …) ou null. */
function dimsFromWhapiMedia(obj) {
  if (!obj || typeof obj !== 'object') return null
  return dimsValidas(obj.width ?? obj.w, obj.height ?? obj.h)
}

function readU16BE(b, o) { return (b[o] << 8) | b[o + 1] }
function readU16LE(b, o) { return b[o] | (b[o + 1] << 8) }
function readU24LE(b, o) { return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) }
function readU32BE(b, o) { return ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) }

/** Orientação EXIF (1–8) num segmento APP1 de JPEG; 0 se não houver. */
function jpegExifOrientation(b, start, len) {
  // "Exif\0\0" + TIFF header
  if (len < 14 || b.toString('latin1', start, start + 4) !== 'Exif') return 0
  const tiff = start + 6
  const le = b[tiff] === 0x49 && b[tiff + 1] === 0x49
  const u16 = (o) => (le ? readU16LE(b, o) : readU16BE(b, o))
  const u32 = (o) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0 : readU32BE(b, o))
  const end = start + len
  const ifd = tiff + u32(tiff + 4)
  if (ifd + 2 > end) return 0
  const n = u16(ifd)
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12
    if (e + 12 > end) break
    if (u16(e) === 0x0112) return u16(e + 8)
  }
  return 0
}

/**
 * `{ w, h }` lidos do cabeçalho de PNG / JPEG / GIF / WebP; null se não reconhecer.
 * JPEG com EXIF de rotação 5–8 (foto de celular "em pé") troca largura e altura — é assim que o
 * navegador desenha (`image-orientation: from-image`).
 */
function imageDimsFromBuffer(buf) {
  const b = Buffer.isBuffer(buf) ? buf : null
  if (!b || b.length < 24) return null
  // PNG: assinatura + IHDR
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return dimsValidas(readU32BE(b, 16), readU32BE(b, 20))
  }
  // GIF87a/89a
  if (b.toString('latin1', 0, 3) === 'GIF') {
    return dimsValidas(readU16LE(b, 6), readU16LE(b, 8))
  }
  // WebP (RIFF....WEBP)
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' && b.length >= 30) {
    const chunk = b.toString('latin1', 12, 16)
    if (chunk === 'VP8X') return dimsValidas(readU24LE(b, 24) + 1, readU24LE(b, 27) + 1)
    if (chunk === 'VP8L' && b[20] === 0x2f) {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)
      return dimsValidas((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
    }
    if (chunk === 'VP8 ') return dimsValidas(readU16LE(b, 26) & 0x3fff, readU16LE(b, 28) & 0x3fff)
    return null
  }
  // JPEG: percorre os segmentos até o SOFn
  if (b[0] === 0xff && b[1] === 0xd8) {
    let o = 2
    let orientation = 0
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) { o++; continue }
      const marker = b[o + 1]
      if (marker === 0xff) { o++; continue }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue }
      const len = readU16BE(b, o + 2)
      if (len < 2) return null
      if (marker === 0xe1 && !orientation) orientation = jpegExifOrientation(b, o + 4, len - 2)
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof) {
        const h = readU16BE(b, o + 5)
        const w = readU16BE(b, o + 7)
        return orientation >= 5 && orientation <= 8 ? dimsValidas(h, w) : dimsValidas(w, h)
      }
      o += 2 + len
    }
  }
  return null
}

/**
 * `{ w, h }` de um MP4/MOV pelo `tkhd` da faixa de vídeo (largura/altura de exibição, 16.16), com a
 * matriz de rotação de 90°/270° (vídeo gravado em pé) trocando largura e altura. Só acha o `moov`
 * se ele estiver no trecho lido — vídeo "faststart" (o comum no WhatsApp); senão null.
 */
function videoDimsFromBuffer(buf) {
  const b = Buffer.isBuffer(buf) ? buf : null
  if (!b || b.length < 16) return null
  const boxes = (start, end, cb) => {
    let o = start
    while (o + 8 <= end) {
      let size = readU32BE(b, o)
      const type = b.toString('latin1', o + 4, o + 8)
      let header = 8
      if (size === 1) {
        if (o + 16 > end) return
        size = readU32BE(b, o + 8) * 2 ** 32 + readU32BE(b, o + 12)
        header = 16
      } else if (size === 0) size = end - o
      if (size < header) return
      if (cb(type, o + header, Math.min(end, o + size)) === false) return
      o += size
    }
  }
  if (b.toString('latin1', 4, 8) !== 'ftyp') return null
  let achado = null
  boxes(0, b.length, (type, s, e) => {
    if (type !== 'moov') return true
    boxes(s, e, (t2, s2, e2) => {
      if (t2 !== 'trak') return true
      boxes(s2, e2, (t3, s3) => {
        if (t3 !== 'tkhd') return true
        const v = b[s3]
        const m = s3 + (v === 1 ? 52 : 40)
        if (m + 44 > b.length) return false
        const w = readU32BE(b, m + 36) / 65536
        const h = readU32BE(b, m + 40) / 65536
        if (w > 0 && h > 0) {
          const a = b.readInt32BE(m)
          const bb = b.readInt32BE(m + 4)
          const gira = a === 0 && Math.abs(bb) === 65536
          achado = gira ? dimsValidas(h, w) : dimsValidas(w, h)
        }
        return false
      })
      return !achado
    })
    return false
  })
  return achado
}

/** Foto/figurinha pelo cabeçalho de imagem; vídeo pelo MP4. */
function mediaDimsFromBuffer(buf, tipo) {
  const t = String(tipo || '').toLowerCase()
  if (t === 'video' || t === 'vídeo') return videoDimsFromBuffer(buf)
  return imageDimsFromBuffer(buf)
}

/** Lê só o começo do arquivo (EXIF + SOF cabem folgados em 256 KB). Nunca lança. */
function imageDimsFromFile(filePath, maxBytes = 256 * 1024) {
  if (!filePath) return null
  let fd = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(maxBytes)
    const n = fs.readSync(fd, buf, 0, maxBytes, 0)
    return imageDimsFromBuffer(buf.subarray(0, n))
  } catch (_) {
    return null
  } finally {
    if (fd != null) { try { fs.closeSync(fd) } catch (_) { /* ignore */ } }
  }
}

/** Igual a imageDimsFromFile, escolhendo o leitor pelo tipo (vídeo → MP4). Nunca lança. */
function mediaDimsFromFile(filePath, tipo, maxBytes = 256 * 1024) {
  if (!filePath) return null
  let fd = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(maxBytes)
    const n = fs.readSync(fd, buf, 0, maxBytes, 0)
    return mediaDimsFromBuffer(buf.subarray(0, n), tipo)
  } catch (_) {
    return null
  } finally {
    if (fd != null) { try { fs.closeSync(fd) } catch (_) { /* ignore */ } }
  }
}

/** Devolve o reply_meta com `media_dims` (merge; não apaga citação/outros campos). */
function withMediaDims(replyMeta, dims) {
  const d = dims && dimsValidas(dims.w, dims.h)
  if (!d) return replyMeta
  const base = replyMeta && typeof replyMeta === 'object' ? replyMeta : {}
  return { ...base, media_dims: d }
}

module.exports = { dimsFromWhapiMedia, imageDimsFromBuffer, videoDimsFromBuffer, mediaDimsFromBuffer, imageDimsFromFile, mediaDimsFromFile, withMediaDims }
