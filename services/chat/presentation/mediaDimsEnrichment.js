'use strict'

/**
 * Largura × altura das fotos ANTIGAS no detalhe da conversa (08/12/2026).
 *
 * As mensagens gravadas antes de `reply_meta.media_dims` existir (helpers/mediaDims.js) não têm as
 * dimensões: ao abrir a conversa a moldura da foto nascia quadrada e mudava de altura já à vista
 * ("pulo ao entrar"). Quase toda foto vive em /uploads (o inbound copia para lá), então lemos o
 * cabeçalho do arquivo local na hora de responder — só leitura, nada é gravado no banco.
 *
 * Barato: só fotos/figurinhas sem `media_dims` com URL `/uploads/…`; lê os primeiros 128 KB; cache em
 * memória por nome de arquivo (arquivo em /uploads não muda de conteúdo). Best-effort: qualquer
 * falha devolve a mensagem como veio.
 */

const fs = require('fs')
const path = require('path')
const { getUploadsRoot } = require('../../../config/uploadsRoot')
const { imageDimsFromBuffer, withMediaDims } = require('../../../helpers/mediaDims')

const HEAD_BYTES = 128 * 1024
const CACHE_MAX = 5000
const MAX_POR_PAGINA = 80
const cache = new Map() // nome do arquivo → { w, h } | null

const TIPOS = new Set(['imagem', 'image', 'sticker', 'figurinha'])

function lembrar(nome, dims) {
  if (cache.has(nome)) cache.delete(nome)
  cache.set(nome, dims)
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
}

/** Nome do arquivo de uma URL `/uploads/<nome>` (sem subpasta, sem `..`); null se não servir. */
function nomeUploadLocal(url) {
  const u = String(url || '').trim()
  if (!u.startsWith('/uploads/')) return null
  const nome = decodeURIComponent(u.slice('/uploads/'.length).split(/[?#]/)[0] || '')
  if (!nome || nome.includes('/') || nome.includes('\\') || nome.includes('..')) return null
  return nome
}

async function lerDims(nome) {
  if (cache.has(nome)) return cache.get(nome)
  let fh = null
  let dims = null
  try {
    fh = await fs.promises.open(path.join(getUploadsRoot(), nome), 'r')
    const buf = Buffer.alloc(HEAD_BYTES)
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0)
    dims = imageDimsFromBuffer(buf.subarray(0, bytesRead))
  } catch (_) {
    dims = null
  } finally {
    if (fh) { try { await fh.close() } catch (_) { /* ignore */ } }
  }
  lembrar(nome, dims)
  return dims
}

function precisaDims(m) {
  if (!m || typeof m !== 'object') return false
  if (!TIPOS.has(String(m.tipo || '').toLowerCase())) return false
  const rm = m.reply_meta
  if (rm && typeof rm === 'object' && rm.media_dims) return false
  return !!nomeUploadLocal(m.url)
}

/** Devolve um NOVO array com `reply_meta.media_dims` nas fotos/figurinhas locais que não tinham. */
async function enrichMediaDimsFromUploads(mensagens) {
  if (!Array.isArray(mensagens) || mensagens.length === 0) return mensagens
  const alvos = []
  for (let i = mensagens.length - 1; i >= 0 && alvos.length < MAX_POR_PAGINA; i--) {
    if (precisaDims(mensagens[i])) alvos.push(i)
  }
  if (alvos.length === 0) return mensagens
  const dims = await Promise.all(alvos.map((i) => lerDims(nomeUploadLocal(mensagens[i].url))))
  const out = mensagens.slice()
  alvos.forEach((i, k) => {
    if (dims[k]) out[i] = { ...out[i], reply_meta: withMediaDims(out[i].reply_meta, dims[k]) }
  })
  return out
}

function __resetMediaDimsCacheForTests() { cache.clear() }

module.exports = { enrichMediaDimsFromUploads, nomeUploadLocal, __resetMediaDimsCacheForTests }
