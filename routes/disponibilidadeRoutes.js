const express = require('express')
const auth = require('../middleware/auth')
const requirePermissao = require('../middleware/requirePermissao')
const { PERMISSOES } = require('../services/disponibilidade/constantes')
const c = require('../controllers/disponibilidadeController')

/**
 * Smart Status — Disponibilidade Inteligente (doc 44).
 * A permissão é exigida aqui E reconferida no serviço (que também aplica o recorte por setor).
 */
const router = express.Router()
router.use(auth)

const p = (codigo) => requirePermissao(codigo)

// --- Minha disponibilidade -------------------------------------------------
// Resumo responde { ativo:false } a quem não pode ver: a barra de atendimento consulta no boot.
router.get('/resumo', c.resumo)
router.get('/minha', p(PERMISSOES.VER), c.minha)
router.put('/minha', p(PERMISSOES.VER), c.salvarMinha)
router.post('/minha/iniciar', p(PERMISSOES.ALTERAR), c.iniciar)
// Sem permissão de propósito: voltar a atender nunca é bloqueado.
router.post('/minha/retornar', c.retornar)
router.post('/minha/prorrogar', p(PERMISSOES.ALTERAR), c.prorrogar)
router.patch('/minha/retorno', p(PERMISSOES.ALTERAR), c.alterarRetorno)
router.post('/minha/adiar-almoco', p(PERMISSOES.ALTERAR), c.adiarAlmoco)
router.post('/minha/retorno-visto', c.retornoVisto)
router.get('/minha/pendentes', p(PERMISSOES.VER), c.meusPendentes)

// --- Equipe ----------------------------------------------------------------
router.get('/equipe', p(PERMISSOES.EQUIPE_VER), c.equipe)
router.post('/equipe/lote', p(PERMISSOES.EQUIPE_GERENCIAR), c.lote)
router.get('/equipe/:id', p(PERMISSOES.EQUIPE_VER), c.atendente)
router.put('/equipe/:id', p(PERMISSOES.EQUIPE_GERENCIAR), c.salvarAtendente)
router.post('/equipe/:id/finalizar', p(PERMISSOES.EQUIPE_GERENCIAR), c.finalizarAtendente)
router.post('/equipe/:id/iniciar', p(PERMISSOES.EQUIPE_GERENCIAR), c.iniciarAtendente)
router.get('/equipe/:id/auditoria', p(PERMISSOES.HISTORICO), c.auditoria)

// --- Regras, histórico e indicadores ----------------------------------------
router.get('/regras', p(PERMISSOES.REGRAS), c.regras)
router.put('/regras', p(PERMISSOES.REGRAS), c.salvarRegras)
router.get('/historico', p(PERMISSOES.HISTORICO), c.historico)
router.get('/historico/exportar', p(PERMISSOES.EXPORTAR), c.exportar)
router.get('/indicadores', p(PERMISSOES.HISTORICO), c.indicadores)

module.exports = router
