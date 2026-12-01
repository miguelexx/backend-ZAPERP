'use strict'

/**
 * HTTP do Smart Status (doc 44). company_id SEMPRE do JWT; permissões e escopo são conferidos
 * nos serviços (nunca só na tela).
 */

const painel = require('../services/disponibilidade/painelService')
const relatorio = require('../services/disponibilidade/relatorioService')
const pendentes = require('../services/disponibilidade/pendentesService')
const sessoes = require('../services/disponibilidade/sessaoService')
const { permissoesDisponibilidade } = require('../services/disponibilidade/acesso')
const { tabelaAusente } = require('../services/disponibilidade/gate')

function acao(nome, fn) {
  return async (req, res) => {
    try {
      const io = req.app.get('io') || null
      const data = await fn(req, { io }, res)
      if (!res.headersSent) res.json(data)
    } catch (e) {
      const status = Number(e?.statusCode) || (tabelaAusente(e) ? 503 : 500)
      if (status >= 500 && status !== 503) console.error(`[disponibilidade][${nome}]`, e?.message || e)
      if (res.headersSent) return
      res.status(status).json({
        error: e?.statusCode ? e.message : status === 503 ? 'A disponibilidade inteligente ainda não está instalada.' : 'Não foi possível concluir. Tente novamente.',
        code: e?.code && typeof e.code === 'string' && e.statusCode ? e.code : undefined,
      })
    }
  }
}

exports.resumo = acao('resumo', (req) => painel.meuResumo(req.user))
exports.minha = acao('minha', (req) => painel.minhaDisponibilidade(req.user))
exports.salvarMinha = acao('salvarMinha', (req, o) => painel.salvarMinhaConfig(req.user, req.body || {}, o))
exports.iniciar = acao('iniciar', async (req, o) => ({ sessao: await painel.iniciarMinha(req.user, req.body || {}, o) }))
exports.retornar = acao('retornar', (req, o) => painel.retornarMinha(req.user, o))
exports.prorrogar = acao('prorrogar', async (req, o) => ({ sessao: await painel.prorrogarMinha(req.user, req.body || {}, o) }))
exports.alterarRetorno = acao('alterarRetorno', async (req, o) => ({ sessao: await painel.alterarMeuRetorno(req.user, req.body || {}, o) }))
exports.adiarAlmoco = acao('adiarAlmoco', (req, o) => painel.adiarMeuAlmoco(req.user, req.body || {}, o))
exports.retornoVisto = acao('retornoVisto', async (req) => {
  await sessoes.marcarRetornoVisto(req.user.company_id, req.user.id, req.body?.sessao_id)
  return { ok: true }
})
exports.meusPendentes = acao('meusPendentes', async (req) => {
  painel.exigirPermissao(await permissoesDisponibilidade(req.user), 'ver')
  return { agora: new Date().toISOString(), itens: await pendentes.listarMeusPendentes(req.user.company_id, req.user.id) }
})

exports.equipe = acao('equipe', (req) => painel.painelEquipe(req.user))
exports.atendente = acao('atendente', (req) => painel.detalheAtendente(req.user, req.params.id))
exports.salvarAtendente = acao('salvarAtendente', (req, o) => painel.salvarAtendente(req.user, req.params.id, req.body || {}, o))
exports.finalizarAtendente = acao('finalizarAtendente', (req, o) => painel.finalizarAusenciaDe(req.user, req.params.id, o))
exports.iniciarAtendente = acao('iniciarAtendente', async (req, o) => ({
  sessao: await painel.iniciarAusenciaDe(req.user, req.params.id, req.body || {}, o),
}))
exports.auditoria = acao('auditoria', (req) => painel.auditoriaDe(req.user, req.params.id, { limit: req.query.limit }))
exports.lote = acao('lote', (req, o) => painel.aplicarEmLote(req.user, req.body || {}, o))

exports.regras = acao('regras', (req) => painel.obterRegras(req.user))
exports.salvarRegras = acao('salvarRegras', (req, o) => painel.salvarRegras(req.user, req.body || {}, o))

function filtros(query) {
  const { de, ate, usuario_id, departamento_id, tipo, pagina, por_pagina } = query
  return { de, ate, usuario_id, departamento_id, tipo, pagina, por_pagina }
}
exports.historico = acao('historico', (req) => relatorio.listarHistorico(req.user, filtros(req.query)))
exports.indicadores = acao('indicadores', (req) => relatorio.indicadores(req.user, filtros(req.query)))
exports.exportar = acao('exportar', async (req, _o, res) => {
  const csv = await relatorio.exportarCsv(req.user, filtros(req.query))
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', 'attachment; filename="historico-disponibilidade.csv"')
  res.send(csv)
})
