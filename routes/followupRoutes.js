'use strict'

const express = require('express')
const auth = require('../middleware/auth')
const requireOrcamentoWm = require('../middleware/requireOrcamentoWm')
const c = require('../controllers/followupController')

/**
 * Follow-up Inteligente (doc 45) — `/api/followup`, sem alias legado.
 * Mesmo gate do módulo de orçamento (fail-closed); permissão por código dentro de cada serviço.
 * Rotas fixas antes de `/:id`.
 */
const router = express.Router()

router.use(auth)
router.use(requireOrcamentoWm)

router.get('/', c.estado)
router.put('/config', c.salvarConfig)
router.get('/atendentes', c.atendentes)
router.put('/atendentes', c.salvarAtendentes)
router.post('/previa', c.previa)
router.get('/painel', c.painel)
router.get('/pendentes', c.pendentes)
router.get('/pendentes/:operacaoId/mensagens', c.candidatas)
router.post('/pendentes/:operacaoId/vincular', c.vincular)
router.get('/avisos', c.avisos)
router.post('/avisos/vistos', c.avisoVisto)
router.get('/:id', c.detalhe)
router.post('/:id/cancelar', c.cancelar)
router.post('/:id/reprogramar', c.reprogramar)

module.exports = router
