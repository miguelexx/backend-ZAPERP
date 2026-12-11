'use strict'

/**
 * Largura × altura das fotos/vídeos ANTIGOS no detalhe da conversa (08/12 e 11/12/2026).
 *
 * As mensagens gravadas antes de `reply_meta.media_dims` existir (helpers/mediaDims.js) não têm as
 * dimensões: ao abrir a conversa a moldura nascia na forma padrão e mudava de altura já à vista
 * ("pulo ao entrar"). Aqui lemos SÓ o cabeçalho do arquivo na hora de responder:
 *   - `/uploads/<nome>` → arquivo local (leitura de 128 KB);
 *   - `/media/r2/<chave>` → GET com Range dos primeiros 128 KB no R2 (empresa 1 e rollout R2: o
 *     arquivo local é purgado ~5 min depois do espelhamento, então a 1.ª versão — só /uploads — não
 *     cobria essas empresas; 11/12/2026).
 * Foto/figurinha pelo cabeçalho de imagem; vídeo pelo `tkhd` do MP4 (faststart).
 *
 * Tempo: a resposta espera no máximo `BUDGET_MS` pelas leituras; o que chegar depois continua em
 * segundo plano. O que for achado é GRAVADO na linha (merge em `reply_meta`, só se ainda não tinha
 * `media_dims`), então cada mensagem paga isto uma vez — na próxima abertura vem direto do banco.
 * Cache em memória por arquivo/chave (conteúdo não muda). Best-effort: falha devolve como veio.
 */

const fs = require('fs')
const path = require('path')
const supabaseDefault = require('../../../config/supabase')
const { getUploadsRoot } = require('../../../config/uploadsRoot')
const { isR2Configured } = require('../../../config/r2')
const { mediaDimsFromBuffer, withMediaDims } = require('../../../helpers/mediaDims')

const HEAD_BYTES = 128 * 1024
const CACHE_MAX = 5000
const MAX_POR_PAGINA = 80
const BUDGET_MS = 350
const R2_PREFIX = '/media/r2/'
const cache = new Map() // fonte → { w, h } | null
const emVoo = new Map() // fonte → Promise
const gravando = new Set() // id da mensagem com gravação em curso

const TIPOS = new Set(['imagem', 'image', 'sticker', 'figurinha', 'video', 'vídeo'])

function lembrar(fonte, dims) {
  if (cache.has(fonte)) cache.delete(fonte)
  cache.set(fonte, dims)
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
}

/** Nome do arquivo de uma URL `/uploads/<nome>` (sem subpasta, sem `..`); null se não servir. */
function nomeUploadLocal(url) {
  const u = String(url || '').trim()
  if (!u.startsWith('/uploads/')) return null
  let nome = ''
  try { nome = decodeURIComponent(u.slice('/uploads/'.length).split(/[?#]/)[0] || '') } catch (_) { return null }
  if (!nome || nome.includes('/') || nome.includes('\\') || nome.includes('..')) return null
  return nome
}

/**
 * Chave do objeto de uma URL `/media/r2/<chave>`; null se não servir. O espelhamento só grava
 * chaves `media/<company_id>/…` (mediaR2MirrorService.buildStorageKey); com `company_id` exige o
 * prefixo DA empresa — defesa extra além do filtro da consulta (nunca ler objeto de outro tenant).
 */
function chaveR2(url, company_id = null) {
  const u = String(url || '').trim()
  if (!u.startsWith(R2_PREFIX)) return null
  let chave = ''
  try { chave = decodeURIComponent(u.slice(R2_PREFIX.length).split(/[?#]/)[0] || '') } catch (_) { return null }
  if (!chave || chave.includes('..') || chave.includes('\\') || chave.startsWith('/')) return null
  if (!chave.startsWith('media/')) return null
  if (company_id != null && !chave.startsWith(`media/${Number(company_id)}/`)) return null
  return chave
}

/** De onde ler o cabeçalho desta mensagem: { fonte, local? , r2? } ou null. */
function fonteDaMensagem(m, company_id) {
  const nome = nomeUploadLocal(m.url)
  if (nome) return { fonte: `u:${nome}`, local: nome }
  const chave = chaveR2(m.url, company_id)
  if (chave && isR2Configured()) return { fonte: `r:${chave}`, r2: chave }
  return null
}

async function lerLocal(nome) {
  let fh = null
  try {
    fh = await fs.promises.open(path.join(getUploadsRoot(), nome), 'r')
    const buf = Buffer.alloc(HEAD_BYTES)
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0)
    return buf.subarray(0, bytesRead)
  } catch (_) {
    return null
  } finally {
    if (fh) { try { await fh.close() } catch (_) { /* ignore */ } }
  }
}

async function lerR2(chave) {
  try {
    const { getObjectHead } = require('../../storage/r2Client')
    return await getObjectHead(chave, HEAD_BYTES)
  } catch (_) {
    return null
  }
}

/* No máximo LEITURAS_MAX leituras ao mesmo tempo (no processo todo): uma conversa com 80 fotos
   antigas no R2 não abre 80 downloads de uma vez. As mais recentes entram primeiro na fila. */
const LEITURAS_MAX = 6
let leiturasAtivas = 0
const filaLeituras = []
function comVaga(fn) {
  return new Promise((resolve) => {
    const rodar = () => {
      leiturasAtivas++
      Promise.resolve()
        .then(fn)
        .catch(() => null)
        .then((v) => {
          leiturasAtivas--
          const prox = filaLeituras.shift()
          if (prox) prox()
          resolve(v)
        })
    }
    if (leiturasAtivas < LEITURAS_MAX) rodar()
    else filaLeituras.push(rodar)
  })
}

function lerDims(src, tipo) {
  if (cache.has(src.fonte)) return Promise.resolve(cache.get(src.fonte))
  if (emVoo.has(src.fonte)) return emVoo.get(src.fonte)
  const p = (async () => {
    const buf = await comVaga(() => (src.local ? lerLocal(src.local) : lerR2(src.r2)))
    const dims = buf && buf.length ? mediaDimsFromBuffer(buf, tipo) : null
    // Falha de rede no R2 (buf null) não fica em cache: tenta de novo na próxima abertura. Objeto
    // inexistente (Buffer vazio) e arquivo local ausente ficam lembrados como "sem medidas".
    if (buf || src.local) lembrar(src.fonte, dims)
    return dims
  })().finally(() => emVoo.delete(src.fonte))
  emVoo.set(src.fonte, p)
  return p
}

function precisaDims(m) {
  if (!m || typeof m !== 'object') return false
  if (!TIPOS.has(String(m.tipo || '').toLowerCase())) return false
  const rm = m.reply_meta
  if (rm && typeof rm === 'object' && rm.media_dims) return false
  return true
}

/** Grava `media_dims` na linha (merge, só se ainda não tinha). Segundo plano, nunca lança. */
function gravarDims(supabase, company_id, msg, dims) {
  const id = msg && msg.id
  if (!supabase || company_id == null || id == null || !dims || gravando.has(id)) return
  if (typeof id !== 'number' && !/^\d+$/.test(String(id))) return
  gravando.add(id)
  Promise.resolve()
    .then(async () => {
      const { data: row, error } = await supabase
        .from('mensagens')
        .select('id, reply_meta')
        .eq('company_id', company_id)
        .eq('id', id)
        .maybeSingle()
      if (error || !row) return
      const rm = row.reply_meta && typeof row.reply_meta === 'object' ? row.reply_meta : null
      if (rm && rm.media_dims) return
      await supabase
        .from('mensagens')
        .update({ reply_meta: withMediaDims(rm, dims) })
        .eq('company_id', company_id)
        .eq('id', id)
    })
    .catch(() => {})
    .finally(() => gravando.delete(id))
}

/**
 * Devolve um NOVO array com `reply_meta.media_dims` nas fotos/figurinhas/vídeos que não tinham.
 * @param {object[]} mensagens
 * @param {{ company_id?: number|string, supabase?: object, budgetMs?: number }} [opts]
 *   sem `company_id` não grava no banco (só enriquece a resposta).
 */
async function enrichMediaDimsFromUploads(mensagens, opts = {}) {
  if (!Array.isArray(mensagens) || mensagens.length === 0) return mensagens
  const company_id = opts.company_id ?? null
  const supabase = opts.supabase || supabaseDefault
  const budgetMs = Number.isFinite(opts.budgetMs) ? opts.budgetMs : BUDGET_MS
  const alvos = []
  for (let i = mensagens.length - 1; i >= 0 && alvos.length < MAX_POR_PAGINA; i--) {
    const m = mensagens[i]
    if (!precisaDims(m)) continue
    const src = fonteDaMensagem(m, company_id)
    if (src) alvos.push({ i, src })
  }
  if (alvos.length === 0) return mensagens

  const resultados = new Array(alvos.length).fill(null)
  const tarefas = alvos.map(({ i, src }, k) =>
    lerDims(src, mensagens[i].tipo).then((dims) => {
      resultados[k] = dims
      if (dims && company_id != null) gravarDims(supabase, company_id, mensagens[i], dims)
      return dims
    })
  )
  let timer = null
  await Promise.race([
    Promise.all(tarefas),
    new Promise((resolve) => { timer = setTimeout(resolve, budgetMs) }),
  ])
  if (timer) clearTimeout(timer)

  let out = null
  alvos.forEach(({ i }, k) => {
    const dims = resultados[k]
    if (!dims) return
    if (!out) out = mensagens.slice()
    out[i] = { ...out[i], reply_meta: withMediaDims(out[i].reply_meta, dims) }
  })
  return out || mensagens
}

function __resetMediaDimsCacheForTests() { cache.clear(); emVoo.clear(); gravando.clear(); filaLeituras.length = 0; leiturasAtivas = 0 }

module.exports = { enrichMediaDimsFromUploads, nomeUploadLocal, chaveR2, __resetMediaDimsCacheForTests }
