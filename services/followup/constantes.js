'use strict'

/** Follow-up Inteligente — vocabulário e limites (doc 45). */

const MENSAGEM_PADRAO =
  'Olá, {primeiro_nome_cliente}! Tudo bem? Conseguiu analisar o orçamento que preparei para você? Ficou alguma dúvida ou posso ajudar de alguma forma?'

const VARIAVEIS = Object.freeze(['primeiro_nome_cliente', 'nome_cliente', 'vendedor', 'numero_orcamento', 'valor_orcamento'])

const MODOS = Object.freeze(['observacao', 'real'])

const LIMITES = Object.freeze({
  espera_min: [5, 10080],
  carencia_vendedor_min: [0, 60],
  limite_diario: [1, 500],
  intervalo_envio_seg: [20, 3600],
})

const CONFIG_PADRAO = Object.freeze({
  ativo: false,
  ativado_em: null,
  modo: 'observacao',
  espera_min: 240,
  carencia_vendedor_min: 10,
  mensagem: null,
  somente_horario_comercial: true,
  limite_diario: 50,
  intervalo_envio_seg: 60,
})

/** Resposta até este prazo depois do envio conta na taxa de resposta. */
const JANELA_RESPOSTA_MS = 7 * 24 * 60 * 60 * 1000
/** Programado que passou disto sem conseguir sair (servidor parado, WhatsApp fora) não sai mais. */
const EXPIRA_MS = 24 * 60 * 60 * 1000
/** Só orçamento recente entra na detecção automática e no "Vincular envio". */
const IDADE_MAXIMA_ORCAMENTO_MS = 7 * 24 * 60 * 60 * 1000
/** Antecedência mínima quando o prazo já passou no momento em que o envio foi reconhecido. */
const FOLGA_MINIMA_MS = 5 * 60 * 1000
/** O relógio do WhatsApp tem precisão de segundo e pode divergir um pouco do nosso. */
const TOLERANCIA_RELOGIO_MS = 5 * 1000
const MAX_MENSAGEM = 1000
const MAX_REPROGRAMACAO_MS = 30 * 24 * 60 * 60 * 1000
const LEASE_SEG = 300

/** Vocabulários de status gravados em `mensagens` ao longo do tempo. */
const STATUS_ENVIADA = new Set(['sent', 'enviada', 'enviado', 'delivered', 'entregue', 'received', 'read', 'lida', 'lido', 'played'])
const STATUS_ENTREGUE = new Set(['delivered', 'entregue', 'received', 'read', 'lida', 'lido', 'played'])
const STATUS_FALHA = new Set(['erro', 'error', 'failed', 'falha', 'falhou'])

const EVENTOS = Object.freeze({ RESPOSTA: 'followup:resposta', MUDOU: 'followup:mudou' })

class FollowupError extends Error {
  constructor(mensagem, statusCode = 400, code = undefined) {
    super(mensagem)
    this.name = 'FollowupError'
    this.statusCode = statusCode
    this.code = code
  }
}

module.exports = {
  MENSAGEM_PADRAO,
  VARIAVEIS,
  MODOS,
  LIMITES,
  CONFIG_PADRAO,
  JANELA_RESPOSTA_MS,
  EXPIRA_MS,
  IDADE_MAXIMA_ORCAMENTO_MS,
  FOLGA_MINIMA_MS,
  TOLERANCIA_RELOGIO_MS,
  MAX_MENSAGEM,
  MAX_REPROGRAMACAO_MS,
  LEASE_SEG,
  STATUS_ENVIADA,
  STATUS_ENTREGUE,
  STATUS_FALHA,
  EVENTOS,
  FollowupError,
}
