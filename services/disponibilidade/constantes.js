'use strict'

/** Smart Status — catálogo fixo (doc 44). Sem I/O. */

const TIPOS = Object.freeze({
  almoco: { rotulo: 'Horário de almoço', cor: 'laranja', motivo: 'horário de almoço' },
  pausa: { rotulo: 'Em pausa', cor: 'amarelo', motivo: 'uma breve pausa' },
  reuniao: { rotulo: 'Em reunião', cor: 'azul', motivo: 'reunião' },
  treinamento: { rotulo: 'Em treinamento', cor: 'roxo', motivo: 'treinamento' },
  indisponivel: { rotulo: 'Indisponível', cor: 'vermelho', motivo: 'uma ausência temporária' },
  personalizada: { rotulo: 'Ausência personalizada', cor: 'ciano', motivo: 'uma ausência temporária' },
})
const TIPO_IDS = Object.freeze(Object.keys(TIPOS))

/** Paleta da ausência personalizada (o front tem o mesmo conjunto; nunca aceitar CSS livre). */
const CORES_PERSONALIZADA = Object.freeze(['ciano', 'azul', 'roxo', 'rosa', 'laranja', 'cinza'])

const MENSAGENS_PADRAO = Object.freeze({
  almoco:
    'Olá, {nome_cliente}! Estou no meu horário de almoço e retorno às {hora_retorno}. Assim que estiver disponível, darei continuidade ao seu atendimento. Agradeço pela compreensão!',
  pausa:
    'Olá, {nome_cliente}! Estou em uma breve pausa, mas retornarei em instantes para dar continuidade ao seu atendimento.',
  reuniao:
    'Olá, {nome_cliente}! No momento, estou em reunião. Assim que finalizar, retornarei seu atendimento. Obrigado pela compreensão!',
  treinamento:
    'Olá, {nome_cliente}! Estou participando de um treinamento neste momento. Assim que estiver disponível, retornarei seu atendimento.',
  indisponivel:
    'Olá, {nome_cliente}! Estou temporariamente indisponível, mas sua mensagem foi recebida e retornarei assim que possível.',
  personalizada:
    'Olá, {nome_cliente}! Estou temporariamente indisponível, mas sua mensagem foi recebida e retornarei assim que possível.',
})

const VARIAVEIS = Object.freeze([
  'nome_cliente',
  'primeiro_nome_cliente',
  'nome_atendente',
  'primeiro_nome_atendente',
  'departamento',
  'hora_retorno',
  'data_retorno',
  'motivo_ausencia',
  'nome_empresa',
])

const MODOS_FILA = Object.freeze(['manter', 'bloquear', 'redistribuir'])
const MAX_MENSAGEM = 1000
const MAX_ROTULO = 40
/** Uma ausência não pode ser agendada para mais de 7 dias à frente. */
const MAX_DURACAO_MIN = 7 * 24 * 60
const MAX_PRORROGACAO_MIN = 8 * 60
/** Almoço recorrente: entre 5 min e 8 h (protege contra 13:00→12:00 virar 23 h). */
const MIN_JANELA_MIN = 5
const MAX_JANELA_MIN = 8 * 60

const CONFIG_PADRAO = Object.freeze({
  ativo: false,
  permite_horarios_proprios: true,
  permite_mensagens_proprias: true,
  permite_manual: true,
  permite_automatico: true,
  permite_prorrogacao: true,
  permite_alterar_retorno: true,
  modo_filas: 'manter',
  notificar_retorno: true,
  alerta_cobertura: false,
  alerta_cobertura_intervalo_min: 60,
  sla_considerar_ausencias: false,
  mensagens: {},
})

const USUARIO_PADRAO = Object.freeze({
  automacao_ativa: true,
  modo: 'manual',
  retorno_automatico: true,
  lembrete_ativo: false,
  lembrete_antecedencia_min: 5,
  permite_prorrogar: true,
  expor_motivo: false,
  personalizado_rotulo: null,
  personalizado_cor: 'ciano',
  bloqueado_gestor: false,
})

const EVENTOS = Object.freeze({
  MINHA: 'disponibilidade:minha',
  EQUIPE: 'disponibilidade:equipe',
  AVISO: 'disponibilidade:aviso',
})

const PERMISSOES = Object.freeze({
  VER: 'disponibilidade.ver',
  ALTERAR: 'disponibilidade.alterar',
  HORARIOS: 'disponibilidade.horarios',
  MENSAGENS: 'disponibilidade.mensagens',
  EQUIPE_VER: 'disponibilidade.equipe_ver',
  EQUIPE_GERENCIAR: 'disponibilidade.equipe_gerenciar',
  REGRAS: 'disponibilidade.regras',
  HISTORICO: 'disponibilidade.historico',
  EXPORTAR: 'disponibilidade.exportar',
})

class DisponibilidadeError extends Error {
  constructor(message, statusCode = 400, code = 'DISPONIBILIDADE_INVALIDA') {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

module.exports = {
  TIPOS,
  TIPO_IDS,
  CORES_PERSONALIZADA,
  MENSAGENS_PADRAO,
  VARIAVEIS,
  MODOS_FILA,
  MAX_MENSAGEM,
  MAX_ROTULO,
  MAX_DURACAO_MIN,
  MAX_PRORROGACAO_MIN,
  MIN_JANELA_MIN,
  MAX_JANELA_MIN,
  CONFIG_PADRAO,
  USUARIO_PADRAO,
  EVENTOS,
  PERMISSOES,
  DisponibilidadeError,
}
