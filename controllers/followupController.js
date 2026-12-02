'use strict'

/** HTTP do Follow-up Inteligente (doc 45). company_id SEMPRE do JWT; permissão e escopo nos serviços. */

const painel = require('../services/followup/painelService')
const { tabelaAusente } = require('../services/followup/gate')

function acao(nome, fn) {
  return async (req, res) => {
    try {
      res.json(await fn(req, { io: req.app.get('io') || null }))
    } catch (e) {
      const status = Number(e?.statusCode) || (tabelaAusente(e) ? 503 : 500)
      if (status === 500) console.error(`[followup][${nome}]`, e?.message || e)
      res.status(status).json({
        error: e?.statusCode ? e.message : status === 503 ? 'O Follow-up Inteligente ainda não está instalado.' : 'Não foi possível concluir. Tente novamente.',
        code: e?.statusCode && typeof e.code === 'string' ? e.code : undefined,
      })
    }
  }
}

exports.estado = acao('estado', (req) => painel.estado(req.user))
exports.salvarConfig = acao('salvarConfig', (req, o) => painel.salvarConfig(req.user, req.body, o))
exports.atendentes = acao('atendentes', (req) => painel.listarAtendentes(req.user))
exports.salvarAtendentes = acao('salvarAtendentes', (req, o) => painel.salvarAtendentes(req.user, req.body, o))
exports.previa = acao('previa', (req) => painel.previsualizar(req.user, req.body))
exports.painel = acao('painel', (req) => painel.painel(req.user, req.query))
exports.detalhe = acao('detalhe', (req) => painel.detalhe(req.user, req.params.id))
exports.cancelar = acao('cancelar', (req, o) => painel.cancelarManual(req.user, req.params.id, o))
exports.reprogramar = acao('reprogramar', (req, o) => painel.reprogramar(req.user, req.params.id, req.body, o))
exports.pendentes = acao('pendentes', (req) => painel.listarPendentes(req.user, req.query))
exports.candidatas = acao('candidatas', (req) => painel.candidatas(req.user, req.params.operacaoId))
exports.vincular = acao('vincular', (req, o) => painel.vincular(req.user, req.params.operacaoId, req.body, o))
exports.avisos = acao('avisos', (req) => painel.avisos(req.user))
exports.avisoVisto = acao('avisoVisto', (req) => painel.avisoVisto(req.user, req.body))
