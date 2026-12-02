require('express-async-errors')
const express = require('express')
const cors = require('cors')
const helmet = require('helmet')
const path = require('path')
const fs = require('fs')
const { randomUUID } = require('crypto')
const { loadEnv, isProduction } = require('./config/env')
loadEnv()
const { getUploadsRoot, ensureUploadsRootExists } = require('./config/uploadsRoot')
const { contentTypeForAudioPath } = require('./helpers/audioFormatSniffer')
const { redactedRequestUrl } = require('./helpers/redactUrlSecrets')
const { sanitizeDownloadFilename, buildContentDisposition, storedFileExt } = require('./helpers/contentDisposition')
const tagsRoutes = require('./routes/tagRoutes')
const labelsRoutes = require('./routes/labelsRoutes')
ensureUploadsRootExists()

const isProd = isProduction()
const {
  getAllowedOrigins,
  isOriginAllowed,
  applyCorsHeaders,
} = require('./helpers/corsOrigins')

// Origens CORS (definidas antes do Helmet: também alimentam CSP frame-ancestors
// para o SPA em outro host poder exibir PDFs/arquivos de GET /uploads em <iframe>.)
const allowedOrigins = getAllowedOrigins()

function buildFrameAncestorsDirective() {
  const s = new Set(["'self'"])
  allowedOrigins.forEach((o) => {
    if (typeof o === 'string' && /^https?:\/\//i.test(o)) s.add(o)
  })
  ;['https://*.wmsistemas.inf.br', 'http://*.wmsistemas.inf.br', 'https://*.wmsistemas.ats', 'http://*.wmsistemas.ats'].forEach((h) => s.add(h))
  return Array.from(s)
}

const app = express()

// =====================================================
// 🔐 Security headers (sempre ativos — não dependem de NODE_ENV)
// - CSP mínimo seguro p/ React SPA + Socket.IO + uploads/mídia
// - frame-ancestors inclui frontends (SPA em outro subdomínio pode iframe /uploads)
// - X-Frame-Options desativado aqui: combinado com frame-ancestors evita bloquear PDF no painel
// - Referrer-Policy
// - Permissions-Policy (Helmet não cobre nativamente)
// =====================================================
const defaultDirectives = helmet.contentSecurityPolicy.getDefaultDirectives()

// Correlaciona logs e respostas sem expor dados sensíveis.
app.use((req, res, next) => {
  req.requestId = req.get('X-Request-Id') || randomUUID()
  res.setHeader('X-Request-Id', req.requestId)
  next()
})

// Ajustes para este projeto (SPA + mídia blob + WS)
defaultDirectives['frame-ancestors'] = buildFrameAncestorsDirective()
// img-src: inclui o host do Cloudflare R2 (mídia da empresa 1 é servida via 302 → presigned R2).
// Sem isto, imagens do R2 embutidas em páginas servidas pelo backend seriam bloqueadas pela CSP.
defaultDirectives['img-src'] = [...new Set([...(defaultDirectives['img-src'] || []), 'blob:', 'https://*.r2.cloudflarestorage.com'])]
defaultDirectives['media-src'] = ["'self'", 'blob:', 'https:']
defaultDirectives['connect-src'] = ["'self'", 'https:', 'wss:', 'ws:']
// O visualizador baixa o PDF autenticado e o exibe em <iframe src="blob:...">.
// Sem blob: em frame-src o download termina, mas o navegador bloqueia a renderização.
defaultDirectives['frame-src'] = ["'self'", 'blob:']
defaultDirectives['worker-src'] = ["'self'", 'blob:']

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: defaultDirectives,
    },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    xFrameOptions: false,
    // HSTS: apenas em produção (HTTPS obrigatório). 1 ano + subdomínios.
    hsts: isProd
      ? { maxAge: 31536000, includeSubDomains: true, preload: true }
      : false,
  })
)

// Helmet não implementa Permissions-Policy; setamos manualmente.
// Mantém microfone/câmera para o próprio origin; desabilita APIs não usadas.
app.use((req, res, next) => {
  res.setHeader(
    'Permissions-Policy',
    [
      'camera=(self)',
      'microphone=(self)',
      'geolocation=()',
      'payment=()',
      'usb=()',
      'bluetooth=()',
      'serial=()',
      'hid=()',
    ].join(', ')
  )
  next()
})

// Em produção, normalmente o app fica atrás de Nginx/Cloudflare (HTTPS).
// Isso melhora req.ip/req.protocol e evita problemas com redirects/URLs.
if (process.env.TRUST_PROXY === '1' || process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1)
}

// =====================================================
// Compressão gzip das respostas (JSON das rotas é o grande beneficiado — /chats em
// mobile cai ~80-90% no ar). Proxy da frente (Traefik/Coolify) não comprime por padrão.
// FORA do gzip, de propósito:
//  - /media/* e /uploads: áudio/imagem/vídeo já são comprimidos; o /media/proxy serve
//    Range 206 e streaming — comprimir quebraria byte-range e bufferizaria o corpo;
//  - text/event-stream (SSE): compressão segura o flush dos eventos.
// Desligável sem deploy via COMPRESSION_DISABLED=1.
// =====================================================
if (process.env.COMPRESSION_DISABLED !== '1') {
  const compression = require('compression')
  app.use(compression({
    level: 5,
    threshold: 1024,
    filter: (req, res) => {
      // originalUrl: o filtro roda na hora da resposta, quando req.path já está sem o prefixo
      // do router montado. Mídia e respostas parciais (Range/206) nunca são comprimidas.
      const p = String(req.originalUrl || req.url || '')
      if (p.startsWith('/media/') || p.startsWith('/uploads')) return false
      if (req.headers && req.headers.range) return false
      if (String(res.getHeader('Content-Type') || '').includes('text/event-stream')) return false
      return compression.filter(req, res)
    },
  }))
}

// =====================================================
// JSON + urlencoded parsers — UltraMSG pode enviar application/json ou form-urlencoded
// verify: mantém rawBody em Buffer (útil para verificação HMAC de webhooks, se aplicável)
// limit: webhook payload bound — evita bodies JSON excessivamente grandes
// =====================================================
app.use(express.json({
  limit: '512kb',
  verify: (req, res, buf) => {
    try { req.rawBody = buf } catch (_) {}
  }
}))
app.use(express.urlencoded({ extended: false, limit: '1mb' }))

// =====================================================
// WEBHOOKS — registrados ANTES do CORS (provedores como UltraMSG enviam Origin).
// =====================================================
const webhookUltramsgRoutes = require('./routes/webhookUltramsgRoutes')
const { webhookLimiter } = require('./middleware/rateLimit')
// webhookLogger ANTES do limiter: 429/4xx do limiter também deixam rastro em webhook_logs
// (antes, requisições barradas sumiam sem registro — impossível de auditar perda de mensagem).
const webhookLogger = require('./middleware/webhookLogger')

// UltraMSG: webhook principal (Meta Cloud API removido — usamos apenas UltraMSG)
app.use('/webhooks/ultramsg', webhookLogger('ultramsg'), webhookLimiter, webhookUltramsgRoutes)
app.use('/webhooks/whatsapp', webhookLogger('ultramsg'), webhookLimiter, webhookUltramsgRoutes)

// Whapi Cloud: 2º provider WhatsApp (opcional por instância, provider='whapi'). Rota NOVA e
// isolada — NÃO toca /webhooks/ultramsg nem o alias /webhooks/whatsapp. Ver docs/ai-handoff/25.
const webhookWhapiRoutes = require('./routes/webhookWhapiRoutes')
app.use('/webhooks/whapi', webhookLogger('whapi'), webhookLimiter, webhookWhapiRoutes)

// =====================================================
// CORS — aplicado APÓS os webhooks.
// Só as rotas da API/frontend passam por aqui.
// (allowedOrigins definidos no topo do arquivo; ver helpers/corsOrigins.js.)
// =====================================================

const corsOptions = {
  origin(origin, callback) {
    // Requisições sem origin (Postman, apps mobile) → sempre permitir
    if (isOriginAllowed(origin)) return callback(null, true)
    return callback(new Error('CORS não permitido para esta origem: ' + origin))
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  // Inclui headers usados pelo frontend para controle de cache (preflight CORS).
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'x-company-id',
    'Cache-Control',
    'Pragma',
    'Expires',
  ],
  exposedHeaders: [
    'X-Request-Id',
    'X-Chat-List-Limit',
    'X-Chat-List-Has-More',
    'X-Chat-List-Next-Cursor',
    'X-Chat-List-Next-Cursor-Id',
    'X-Chat-List-Sem-Conversa-Included',
  ],
  credentials: true,
}

app.use(cors(corsOptions))
app.options('*', cors(corsOptions))

// Logging de requisições (após CORS para ter req.user disponível nos handlers)
const requestLogger = require('./middleware/logger')
app.use(requestLogger)

// Arquivos estáticos (uploads: imagens, áudios, etc.)
// Segurança:
// - X-Content-Type-Options: nosniff
// - Força download para não-imagens (evita execução/XSS)
app.use(
  '/uploads',
  express.static(getUploadsRoot(), {
    index: false,
    dotfiles: 'deny',
    // Nomes incluem hex aleatório (ex.: inbound-c1-m123-a4b5c6.ogg) → conteúdo imutável.
    // immutable + 365d = browser não revalida; 206 nativo do express.static funciona normalmente.
    maxAge: '365d',
    immutable: true,
    setHeaders(res, filePath) {
      res.setHeader('X-Content-Type-Options', 'nosniff')
      const p = String(filePath || '').toLowerCase()
      const isImage = p.endsWith('.jpg') || p.endsWith('.jpeg') || p.endsWith('.png') || p.endsWith('.webp')
      const isAudio = p.endsWith('.mp3') || p.endsWith('.ogg') || p.endsWith('.oga') || p.endsWith('.aac') || p.endsWith('.m4a') || p.endsWith('.wav') || p.endsWith('.opus') || p.endsWith('.amr') || p.endsWith('.webm')
      const isVideo = p.endsWith('.mp4') || p.endsWith('.mov') || p.endsWith('.avi') || p.endsWith('.3gp')
      const isPdf = p.endsWith('.pdf')
      const isMedia = isImage || isAudio || isVideo || isPdf
      // "Salvar como…" do painel: o arquivo em disco tem nome técnico (hex). `?filename=` traz o nome
      // real (nome_arquivo) e `?disposition=attachment` força download. Sem os parâmetros = idêntico.
      const q = res.req?.query || {}
      const requestedName = typeof q.filename === 'string'
        ? sanitizeDownloadFilename(q.filename, { fallbackExt: storedFileExt(p) })
        : null
      const wantsAttachment = String(q.disposition || '').toLowerCase() === 'attachment'
      // Para mídia (imagem/áudio/vídeo/PDF), manter Content-Type adequado para provedores
      // e para o painel exibir PDF em iframe. Demais arquivos: download + octet-stream.
      if (!isMedia) {
        const name = p.split(/[\\/]/).pop() || 'download'
        res.setHeader(
          'Content-Disposition',
          requestedName
            ? buildContentDisposition('attachment', requestedName)
            : `attachment; filename="${name.replace(/"/g, '')}"`
        )
        // força um tipo genérico para não permitir renderização ativa
        res.setHeader('Content-Type', 'application/octet-stream')
        return
      }
      if (requestedName) {
        res.setHeader('Content-Disposition', buildContentDisposition(wantsAttachment ? 'attachment' : 'inline', requestedName))
      } else if (wantsAttachment) {
        // `?disposition=attachment` sem `?filename=` (mídia do WhatsApp quase nunca tem nome)
        // não emitia header nenhum e o navegador exibia o arquivo em vez de baixar.
        const name = p.split(/[\\/]/).pop() || 'download'
        res.setHeader('Content-Disposition', buildContentDisposition('attachment', name))
      }
      // O mime padrão do express.static devolve octet-stream para .opus/.amr e audio/x-aac para .aac.
      // Com nosniff, tipo genérico deixa o <audio> sem dica alguma do formato. Só extensões que não
      // existem como vídeo entram aqui — .webm/.3gp seguem com o tipo do container.
      const audioContentType = contentTypeForAudioPath(p)
      if (audioContentType) res.setHeader('Content-Type', audioContentType)
    },
  })
)

// Fallback 404 para /uploads: loga o path resolvido para facilitar diagnóstico de arquivos perdidos.
app.use('/uploads', (req, res) => {
  const resolvedPath = path.join(getUploadsRoot(), req.path)
  console.warn('[uploads] 404 - arquivo não encontrado:', {
    request_path: req.path,
    resolved: resolvedPath,
    uploads_root: getUploadsRoot(),
    uploads_dir_env: process.env.UPLOADS_DIR || '(padrão — UPLOADS_DIR não configurado)',
  })
  res.status(404).json({ error: 'Arquivo não encontrado' })
})

// Entrega de mídia no Cloudflare R2 (rollout por empresa; ver config/r2.js).
// Pública como o /uploads (imutável + hex no nome). Redireciona 302 para presigned R2.
const mediaR2Controller = require('./controllers/mediaR2Controller')
app.get('/media/r2/*', mediaR2Controller.redirectToR2)

// Health check: básico (LB) e detalhado (Supabase)
const healthController = require('./controllers/healthController')
app.get('/health', healthController.basic)
app.get('/health/detailed', healthController.detailed)

// Página de Permissões (admin) — HTML standalone que consome as APIs
// Permite iframe same-origin para embed na aba Configurações → Permissões
app.get('/permissoes', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.sendFile(path.join(__dirname, 'public', 'permissoes.html'))
})

// Supervisão — painel HTML autônomo (tema claro; pode ser embed same-origin)
app.get('/painel-supervisao', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.sendFile(path.join(__dirname, 'public', 'supervisao.html'))
})

// Diagnóstico de ambiente — apenas em desenvolvimento (nunca expor em produção)
if (process.env.NODE_ENV !== 'production') {
  app.get('/debug/env', (req, res) => {
    res.json({
      APP_URL: process.env.APP_URL || null,
      NODE_ENV: process.env.NODE_ENV || null,
      WEBHOOK_TOKEN_SET: !!String(process.env.WHATSAPP_WEBHOOK_TOKEN || '').trim(),
    })
  })
}

const userRoutes = require('./routes/userRoutes')
const chatRoutes = require('./routes/chatRoutes')
const dashboardRoutes = require('./routes/dashboardRoutes')
const iaRoutes = require('./routes/iaRoutes')
const configRoutes = require('./routes/configRoutes')
const whatsappIntegrationRoutes = require('./routes/whatsappIntegrationRoutes')
const clienteRoutes = require('./routes/clienteRoutes')
const jobsRoutes = require('./routes/jobsRoutes')
const { optInRouter, optOutRouter } = require('./routes/optInOptOutRoutes')
const { apiLimiter } = require('./middleware/rateLimit')
const aiRoutes = require('./routes/aiRoutes')
const chatbotDebugRoutes = require('./routes/chatbotDebugRoutes')
const chatbotManagementRoutes = require('./routes/chatbotManagementRoutes')
const whapiTriageRoutes = require('./routes/whapiTriageRoutes')
const internalChatRoutes = require('./routes/internalChatRoutes')
const supervisaoRoutes = require('./routes/supervisaoRoutes')
const produtosRoutes = require('./routes/produtosRoutes')
// Orçamento manual × API WM (ERP Icthus) — doc 36. Fechado por `requireOrcamentoWm`
// (fail-closed): com WM_ORCAMENTOS_ENABLED=false toda requisição responde 403.
const wmOrcamentosRoutes = require('./routes/wmOrcamentosRoutes')
const printRoutes = require('./routes/printRoutes')
const mediaProxyRoutes = require('./routes/mediaProxyRoutes')
const pushRoutes = require('./routes/pushRoutes')
const minhasPendenciasRoutes = require('./routes/minhasPendenciasRoutes')
const helpDeskRoutes = require('./routes/helpDeskRoutes')
// Hand-off (SSO) para o CRM Avançado — substitui o CRM interno removido.
const crmSsoRoutes = require('./routes/crmSsoRoutes')
const disparoRoutes = require('./routes/disparoRoutes')
const comunidadeRoutes = require('./routes/comunidadeRoutes')
// Ranking gamificado de atendentes (doc 42) — só sob /api (rota nova, sem alias legado).
const rankingRoutes = require('./routes/rankingRoutes')
// Smart Status — disponibilidade dos atendentes (doc 44) — só sob /api.
const disponibilidadeRoutes = require('./routes/disponibilidadeRoutes')
// Follow-up Inteligente de orçamentos (doc 45) — só sob /api.
const followupRoutes = require('./routes/followupRoutes')

// Webhooks já registrados antes do CORS (evita 403 Origin)
app.use('/dashboard', apiLimiter, dashboardRoutes)
app.use('/jobs', apiLimiter, jobsRoutes)
app.use('/ia', apiLimiter, iaRoutes)
app.use('/config', apiLimiter, configRoutes)
app.use('/integrations/whatsapp', apiLimiter, whatsappIntegrationRoutes)
// Alias legado: o frontend historicamente chama /integrations/zapi.
// O provider atual e o contrato real são UltraMsg/WhatsApp, mas as rotas são equivalentes.
app.use('/integrations/zapi', apiLimiter, whatsappIntegrationRoutes)
app.use('/clientes', apiLimiter, clienteRoutes)
app.use('/usuarios', apiLimiter, userRoutes)
app.use('/chats', apiLimiter, chatRoutes)
app.use('/tags', apiLimiter, tagsRoutes)
app.use('/labels', apiLimiter, labelsRoutes)
app.use('/ai', apiLimiter, aiRoutes)
app.use('/opt-in', apiLimiter, optInRouter)
app.use('/opt-out', apiLimiter, optOutRouter)
app.use('/chatbot/debug', apiLimiter, chatbotDebugRoutes)
app.use('/chatbot', apiLimiter, chatbotManagementRoutes)
app.use('/whapi/triagem', apiLimiter, whapiTriageRoutes)
app.use('/internal-chat', apiLimiter, internalChatRoutes)
app.use('/supervisao', apiLimiter, supervisaoRoutes)
app.use('/produtos', apiLimiter, produtosRoutes)
app.use('/orcamentos', apiLimiter, wmOrcamentosRoutes)
app.use('/print', apiLimiter, printRoutes)
app.use('/media', apiLimiter, mediaProxyRoutes)
app.use('/push', apiLimiter, pushRoutes)
app.use('/conversas', apiLimiter, minhasPendenciasRoutes)
app.use('/helpdesk', apiLimiter, helpDeskRoutes)
app.use('/crm', apiLimiter, crmSsoRoutes)
app.use('/disparo', apiLimiter, disparoRoutes)
app.use('/comunidades', apiLimiter, comunidadeRoutes)

// /api — prefixo opcional para SaaS; mantém compatibilidade com rotas antigas
// Aplica apiLimiter globalmente para "rotas de API"
const api = express.Router()
api.use('/dashboard', dashboardRoutes)
api.use('/jobs', jobsRoutes)
api.use('/ia', iaRoutes)
api.use('/ai', aiRoutes)
api.use('/config', configRoutes)
api.use('/integrations/whatsapp', whatsappIntegrationRoutes)
api.use('/integrations/zapi', whatsappIntegrationRoutes)
api.use('/clientes', clienteRoutes)
api.use('/usuarios', userRoutes)
api.use('/chats', chatRoutes)
api.use('/tags', tagsRoutes)
api.use('/labels', labelsRoutes)
api.use('/opt-in', optInRouter)
api.use('/opt-out', optOutRouter)
api.use('/chatbot/debug', chatbotDebugRoutes)
api.use('/chatbot', chatbotManagementRoutes)
api.use('/whapi/triagem', whapiTriageRoutes)
api.use('/internal-chat', internalChatRoutes)
api.use('/supervisao', supervisaoRoutes)
api.use('/produtos', produtosRoutes)
api.use('/orcamentos', wmOrcamentosRoutes)
api.use('/print', printRoutes)
api.use('/media', mediaProxyRoutes)
api.use('/push', pushRoutes)
api.use('/conversas', minhasPendenciasRoutes)
api.use('/helpdesk', helpDeskRoutes)
api.use('/crm', crmSsoRoutes)
api.use('/disparo', disparoRoutes)
api.use('/ranking', rankingRoutes)
api.use('/disponibilidade', disponibilidadeRoutes)
api.use('/followup', followupRoutes)
app.use('/api', apiLimiter, api)

// =====================================================
// PROD: servir frontend (Vite build) pelo backend
// - 1 processo só (backend + SPA)
// - evita precisar "subir frontend" separado
// =====================================================
const frontendDist = path.join(__dirname, '..', 'frontend', 'dist')
const hasFrontendDist = fs.existsSync(frontendDist) && fs.existsSync(path.join(frontendDist, 'index.html'))

if (hasFrontendDist) {
  // CSS de overrides para melhorar legibilidade/visual sem rebuild do frontend
  const uiOverridesPath = path.join(__dirname, 'public', 'ui-overrides.css')
  const uiOverridesHref = '/ui-overrides.css'
  const indexHtmlPath = path.join(frontendDist, 'index.html')
  const indexHtmlRaw = fs.readFileSync(indexHtmlPath, 'utf8')
  let indexHtmlInjected = indexHtmlRaw.includes(uiOverridesHref)
    ? indexHtmlRaw
    : indexHtmlRaw.replace(
        '</head>',
        `  <link rel="stylesheet" href="${uiOverridesHref}" />\n  </head>`
      )
  // Nunca injetar location.reload() no SPA. AUTO_REFRESH_MINUTES (se existir no .env)
  // é ignorado de propósito: o timer apagava o texto que o atendente ainda digitava.

  app.get(uiOverridesHref, (req, res) => {
    try {
      const css = fs.readFileSync(uiOverridesPath, 'utf8')
      res.setHeader('Content-Type', 'text/css; charset=utf-8')
      res.setHeader('Cache-Control', 'public, max-age=300')
      return res.status(200).send(css)
    } catch (e) {
      return res.status(404).send('/* ui-overrides.css não encontrado */')
    }
  })

  app.use(express.static(frontendDist, { index: false }))

  // SPA fallback somente para rotas de frontend (não APIs)
  const apiPrefixes = [
    '/api',
    '/health',
    '/uploads',
    '/dashboard',
    '/jobs',
    '/ia',
    '/ai',
    '/config',
    '/integrations',
    '/clientes',
    '/webhook',
    '/webhooks',
    '/usuarios',
    '/chats',
    '/tags',
    '/labels',
    '/opt-in',
    '/opt-out',
    '/chatbot',
    '/internal-chat',
    '/supervisao',
    '/print',
    '/media',
    '/produtos',
    '/push',
  ]

  app.get('*', (req, res, next) => {
    try {
      if (req.method !== 'GET') return next()
      const accept = String(req.headers.accept || '')
      if (!accept.includes('text/html')) return next()
      const p = String(req.path || '/')
      if (apiPrefixes.some((pre) => p === pre || p.startsWith(pre + '/'))) return next()
      return res.status(200).type('html').send(indexHtmlInjected)
    } catch (e) {
      return next(e)
    }
  })
}

// =====================================================
// Global error handler (DEVE ser o último middleware)
// Converte erros do Multer (fileFilter, fileSize) em JSON 400.
// Evita que o Express devolva HTML 500 para erros de upload.
// =====================================================
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  // Erros Express (500/403) sem ACAO viram "CORS" no browser em SPA cross-origin.
  applyCorsHeaders(req, res)
  // Multer: tipo não permitido, tamanho excedido ou campo inesperado
  if (err && (err.code === 'LIMIT_FILE_SIZE' || err.code === 'LIMIT_UNEXPECTED_FILE' || (err.message && err.message.includes('não permitido')))) {
    const msg = err.code === 'LIMIT_FILE_SIZE'
      ? (err.uploadLimitMessage || 'Vídeo maior que 128 MB. Reduza o arquivo original e tente novamente.')
      : err.code === 'LIMIT_UNEXPECTED_FILE'
        ? 'Use multipart/form-data com campo "file" ou "audio"'
        : (err.message || 'Arquivo inválido')
    return res.status(400).json({ error: msg })
  }
  // CORS
  if (err && String(err.message || '').startsWith('CORS não permitido para esta origem:')) {
    return res.status(403).json({ error: 'CORS: origem não permitida' })
  }
  // Outros erros: log + 500 JSON (nunca HTML)
  const status = Number(err?.status) || 500
  if (status < 500) {
    return res.status(status).json({ error: err?.message || 'Erro na requisição', requestId: req?.requestId || null })
  }
  const safeMessage = isProd ? 'Erro interno' : (err?.message || 'Erro interno')
  console.error('[APP_ERROR]', {
    requestId: req?.requestId || null,
    method: req?.method || null,
    path: redactedRequestUrl(req) || null,
    status,
    message: err?.message || String(err || ''),
  })
  return res.status(status).json({ error: safeMessage, requestId: req?.requestId || null })
})

// =====================================================
// 🤖 Inicialização automática do chatbot para todas as empresas
// =====================================================
const { initializeChatbotForAllCompanies } = require('./middleware/autoChatbotSetup')

// Executar inicialização em background após startup.
// Em teste, desativamos para evitar handles pendentes no Jest.
const isAutomatedTest = process.env.NODE_ENV === 'test' || !!process.env.JEST_WORKER_ID
if (!isAutomatedTest) {
  setImmediate(async () => {
    try {
      console.log('[APP] 🤖 Inicializando chatbot para todas as empresas...')
      await initializeChatbotForAllCompanies()
    } catch (error) {
      console.error('[APP] ❌ Erro na inicialização do chatbot:', error.message)
    }
  })
}

module.exports = app
