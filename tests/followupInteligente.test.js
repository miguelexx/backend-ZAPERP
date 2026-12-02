/**
 * Follow-up Inteligente (doc 45).
 *
 * Padrão: banco em memória. Com FOLLOWUP_TEST_PG=postgres://…@127.0.0.1…/followup_test, a MESMA
 * suíte roda num Postgres real com as migrations (índices parciais, travas e concorrência de
 * verdade). Nada aqui fala com WhatsApp: o provider é um mock.
 */

process.env.ZAPERP_DISABLE_BACKGROUND_JOBS = '1'

jest.mock('../config/supabase', () => {
  const { criarBanco } = require('./helpers/followupDb')
  const banco = criarBanco()
  return { ...banco.client, __banco: banco }
})
const mockProvider = { sendText: jest.fn(), getChatMessages: jest.fn() }
jest.mock('../services/providers', () => ({ getProvider: () => mockProvider }))
jest.mock('../services/chat/identity/conversationAddressService', () => ({
  resolveConversationWhatsappInstance: jest.fn(async (_c, conv) => conv.whatsapp_instance_id ?? null),
  resolveConversationProvider: jest.fn(async () => 'whapi'),
  resolverTelefoneEnvioDaConversa: jest.fn(async (_c, conv) => ({ telefone: conv.telefone })),
}))
const mockEmitirVisivel = jest.fn(async () => true)
const mockPodemVer = jest.fn()
jest.mock('../services/chat/access/conversationVisibilityService', () => ({ obterUsuarioIdsQuePodemVerConversa: (...a) => mockPodemVer(...a) }))
const mockPermissao = jest.fn()
jest.mock('../services/chat/access/conversationPolicy', () => ({ assertPermissaoConversa: (...a) => mockPermissao(...a) }))
jest.mock('../services/chat/realtime/chatRealtimeGateway', () => ({ emitirParaUsuariosQuePodemVerConversa: (...a) => mockEmitirVisivel(...a) }))

const crypto = require('crypto')
const express = require('express')
const request = require('supertest')
const jwt = require('jsonwebtoken')
const banco = require('../config/supabase').__banco
const gate = require('../services/followup/gate')
const regras = require('../services/followup/regras')
const marcador = require('../helpers/followupMarcador')
const marcadorAusencia = require('../helpers/respostaAusenciaMarcador')
const { rodarCiclo } = require('../services/followup/scheduler')
const { processarVencido } = require('../services/followup/envioService')
const { ignorarFollowups, semFollowup } = require('../services/followup/ultimaMensagem')
const { MENSAGEM_PADRAO } = require('../services/followup/constantes')
const { invalidateOrcamentoWmCache } = require('../helpers/orcamentoWmFlag')
const fusoCache = require('../services/disponibilidade/fuso')._cache
const fatos = require('../services/followup/fatos')

const MIN = 60_000
const HORA = 60 * MIN
const TZ = 'America/Sao_Paulo'
const OLD_ENV = process.env
const PG = banco.nome === 'postgres'
let app
let emitidos
let A
let B

const io = { EVENTS: {}, to: (sala) => ({ emit: (ev, payload) => emitidos.push({ sala, ev, payload }) }) }
const semFuso = (ms) => new Date(ms).toISOString().replace('Z', '')
const SEMPRE_ABERTO = { horariosJanelas: [{ inicio: '00:00', fim: '23:59' }, { inicio: '23:59', fim: '00:01' }], diasSemanaDesativados: [], timezone: TZ }

beforeAll(async () => {
  process.env = { ...OLD_ENV, JWT_SECRET: 'followup-test', FOLLOWUP_ENABLED: 'true', WM_ORCAMENTOS_ENABLED: 'true', FOLLOWUP_ENVIO_REAL_COMPANY_IDS: '1 2 3 4 5 6 7 8 9' }
  await banco.preparar()
  app = express()
  app.use(express.json())
  app.set('io', io)
  app.use('/api/followup', require('../routes/followupRoutes'))
})
afterAll(async () => {
  process.env = OLD_ENV
  await banco.fechar()
})

async function montarEmpresa(nome, { horario = SEMPRE_ABERTO } = {}) {
  const emp = await banco.inserir('empresas', { nome })
  const mk = (n, perfil) => banco.inserir('usuarios', { nome: n, perfil, company_id: emp.id, ativo: true })
  await banco.inserir('ia_config', { company_id: emp.id, config: { chatbot_triage: horario } })
  await banco.inserir('wm_orcamento_integracoes', { company_id: emp.id, ativo: true, validacao_status: 'autorizado' })
  return { id: emp.id, admin: await mk('Ana Admin', 'admin'), joao: await mk('João Silva', 'atendente'), maria: await mk('Maria Souza', 'atendente') }
}

async function ligar(emp, { modo = 'real', ativadoHa = 30 * 24 * HORA, participa = [emp.joao, emp.maria], ...extra } = {}) {
  await banco.inserir('followup_config', { company_id: emp.id, ativo: true, ativado_em: new Date(Date.now() - ativadoHa).toISOString(), modo, espera_min: 240, intervalo_envio_seg: 20, ...extra })
  for (const u of participa) await banco.inserir('followup_usuario', { company_id: emp.id, usuario_id: u.id, ativo: true })
  gate._cache.clear()
}

let n = 0
async function novaConversa(emp, extra = {}) {
  n += 1
  const telefone = extra.telefone || `55349${String(90000000 + n)}`
  const cli = await banco.inserir('clientes', { company_id: emp.id, nome: 'Carlos Lima', telefone })
  return banco.inserir('conversas', { company_id: emp.id, telefone, cliente_id: cli.id, status_atendimento: 'em_atendimento', tipo: 'cliente', whatsapp_instance_id: 7, atendente_id: emp.joao.id, ...extra })
}

let zap = 0
async function msg(conv, { direcao = 'out', texto = 'oi', ha = 0, em = Date.now() - ha, status = direcao === 'out' ? 'delivered' : null, autor = null, ...extra } = {}) {
  zap += 1
  return banco.inserir('mensagens', { conversa_id: conv.id, company_id: conv.company_id, direcao, texto, criado_em: semFuso(em), status, autor_usuario_id: autor, whatsapp_id: `WA${String(zap).padStart(16, '0')}`, ...extra })
}

let num = 40000
const resumoTexto = (numero) => `Olá, CARLOS LIMA! Segue seu orçamento:\n\n• 2 x PISO\n\nTotal: R$ 100,00\nOrçamento: ${numero}`
/** Orçamento criado há `ha` ms e (por padrão) enviado 1 minuto depois. */
async function orcamento(emp, conv, { ha = 5 * HORA, usuario = emp.joao, enviar = true, numero = String((num += 1)).padStart(10, '0'), ...msgExtra } = {}) {
  const criado = Date.now() - ha
  const op = await banco.inserir('wm_orcamento_operacoes', {
    id: crypto.randomUUID(), company_id: emp.id, usuario_id: usuario.id, conversa_id: conv.id, estado: 'CRIADO', criado_em: new Date(criado).toISOString(), concluido_em: new Date(criado).toISOString(),
    previa_sanitizada: { cliente: { nome: 'CARLOS LIMA' }, vendedor: { nome: 'JOAO ERP' }, valor_total: '1250.50' },
    wm_resultado_sanitizado: { codigo_pedido_erp: numero, valor_total: '1250.50', cliente: { nome: 'CARLOS LIMA' }, vendedor: { nome: 'JOAO ERP' } },
  })
  const m = enviar ? await msg(conv, { texto: resumoTexto(numero), em: criado + MIN, autor: usuario.id, ...msgExtra }) : null
  return { op, m, numero }
}

/** Simula o WhatsApp: devolve o que está no banco para aquele telefone, como a Whapi devolveria. */
function whatsappNormal() {
  mockProvider.getChatMessages.mockImplementation(async (telefone, _q, _l, opts) => {
    const convs = (await banco.ler('conversas')).filter((c) => c.telefone === telefone)
    const ms = (await banco.ler('mensagens')).filter((m) => convs.some((c) => c.id === m.conversa_id))
    return {
      ok: true,
      data: ms
        .map((m) => ({ id: m.whatsapp_id, fromMe: m.direcao === 'out', type: 'chat', timestamp: Math.floor(regras.toMs(m.criado_em) / 1000), body: m.texto, whapi_status_raw: m.status }))
        .filter((m) => m.timestamp >= (opts.timeFrom || 0)),
    }
  })
  mockProvider.sendText.mockImplementation(async (_t, _texto, opts) => {
    await opts.beforeRequest?.()
    zap += 1
    return { ok: true, messageId: `3EB0${String(zap).padStart(16, '0')}`, provider: 'whapi', ackConfirmed: true }
  })
}

const ciclo = (agora) => rodarCiclo(io, agora || (() => new Date()))
const acomps = (emp) => banco.ler('followup_acompanhamentos', { company_id: emp.id })
const unico = async (emp) => { const l = await acomps(emp); expect(l).toHaveLength(1); return l[0] }
const mudarAcomp = (id, patch) => banco.atualizar('followup_acompanhamentos', { id }, patch)
const vencer = (a) => mudarAcomp(a.id, { programado_para: new Date(Date.now() - MIN).toISOString(), tentar_apos: null })
const token = (emp, u) => jwt.sign({ id: u.id, company_id: emp.id, perfil: u.perfil, nome: u.nome }, process.env.JWT_SECRET)
const api = (emp, u) => {
  const h = (r) => r.set('Authorization', `Bearer ${token(emp, u)}`)
  return { get: (p) => h(request(app).get(`/api/followup${p}`)), post: (p, b) => h(request(app).post(`/api/followup${p}`)).send(b || {}), put: (p, b) => h(request(app).put(`/api/followup${p}`)).send(b || {}) }
}

beforeEach(async () => {
  await banco.limpar()
  gate._cache.clear()
  fusoCache.clear()
  invalidateOrcamentoWmCache()
  marcador._limparRecentes()
  emitidos = []
  mockProvider.sendText.mockReset()
  mockProvider.getChatMessages.mockReset()
  mockEmitirVisivel.mockClear()
  whatsappNormal()
  Object.assign(process.env, { FOLLOWUP_ENABLED: 'true', WM_ORCAMENTOS_ENABLED: 'true' })
  A = await montarEmpresa('Loja A')
  B = await montarEmpresa('Loja B')
  mockPodemVer.mockReset().mockImplementation(async () => [A, B].flatMap((e) => [e.admin.id, e.joao.id, e.maria.id]))
  mockPermissao.mockReset().mockResolvedValue({ ok: true })
  process.env.FOLLOWUP_ENVIO_REAL_COMPANY_IDS = `${A.id},${B.id}`
  jest.spyOn(console, 'warn').mockImplementation(() => {})
  jest.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

// ===========================================================================
describe('regras puras', () => {
  const out = (texto, extra = {}) => ({ id: 10, direcao: 'out', texto, status: 'delivered', ...extra })

  test.each([
    ['Orçamento: 0000045979', true],
    ['Orcamento: 45979', true],
    ['*Orçamento:* 0000045979', false], // formatação no meio: não é a linha gerada pelo sistema
    ['orçamento nº 45979.', true],
    ['Orçamento: 0000045979\nTotal: R$ 10,00', true],
    ['Orçamento: 00000459791', false],
    ['Orçamento: 45979,50', false],
    ['Orçamento: 45.979', false],
    ['O total do orçamento ficou 45979', false],
    ['Pedido: 0000045979', false],
  ])('reconhece o orçamento no texto: %s → %s', (texto, ok) => {
    expect(regras.mensagemContemOrcamento(out(texto), '0000045979')).toBe(ok)
  })

  test.each([
    ['orcamento_0000045979.pdf', true],
    ['45979.pdf', true],
    ['Orçamento 45979 - Carlos.pdf', true],
    ['145979.pdf', false],
    ['45979,50.pdf', false],
    ['5.45979.pdf', false],
    ['foto.jpg', false],
  ])('reconhece o orçamento no nome do arquivo: %s → %s', (nome_arquivo, ok) => {
    expect(regras.mensagemContemOrcamento(out('(arquivo)', { nome_arquivo }), '0000045979')).toBe(ok)
  })

  test('número curto nunca casa por nome de arquivo sem os zeros', () => {
    expect(regras.mensagemContemOrcamento(out('', { nome_arquivo: '123.pdf' }), '0000000123')).toBe(false)
    expect(regras.mensagemContemOrcamento(out('', { nome_arquivo: '0000000123.pdf' }), '0000000123')).toBe(true)
    expect(regras.mensagemContemOrcamento(out('Orçamento: 0'), '0000000000')).toBe(false)
    expect(regras.mensagemContemOrcamento(out('Orçamento: 12'), '12abc')).toBe(false)
  })

  test('mensagem do cliente, com erro, pendente ou apagada não conta como envio', () => {
    const alvo = { numero: '0000045979', desde: '2026-12-01T10:00:00Z' }
    const m = out('Orçamento: 0000045979', { criado_em: '2026-12-01T10:01:00' })
    expect(regras.acharEnvioDoOrcamento([m], alvo)?.id).toBe(10)
    for (const extra of [{ direcao: 'in' }, { status: 'erro' }, { status: 'pending' }, { status: 'sent', status_mensagem: 'failed' }, { apagada_para_todos: true }, { criado_em: '2026-12-01T09:00:00' }]) {
      expect(regras.acharEnvioDoOrcamento([{ ...m, ...extra }], alvo)).toBeNull()
    }
    expect(regras.acharEnvioDoOrcamento([out(marcador.assinarFollowup('Sobre o Orçamento: 45979'), { criado_em: '2026-12-01T10:01:00' })], alvo)).toBeNull()
  })

  test('fuso: timestamp sem zona é UTC (nunca +3 h)', () => {
    const p = regras.calcularProgramacao({ enviadoEm: '2026-12-01T15:00:00.000', esperaMin: 240, somenteHorarioComercial: false })
    expect(p.toISOString()).toBe('2026-12-01T19:00:00.000Z')
  })

  describe('horário comercial', () => {
    const exp = regras.montarExpediente({ horarioInicio: '08:30', horarioFim: '17:30', diasSemanaDesativados: [0, 6], datasEspecificasFechadas: ['2026-12-08'], almocoAtivo: true, almocoInicio: '12:00', almocoFim: '13:30' }, TZ)
    const brt = (d, h) => new Date(`${d}T${h}:00-03:00`)
    const prox = (d, h) => regras.proximoHorarioComercial(brt(d, h), exp)?.toISOString()
    test('dentro fica como está; fora vai para a próxima abertura', () => {
      expect(prox('2026-12-01', '10:07')).toBe(brt('2026-12-01', '10:07').toISOString())
      expect(prox('2026-12-01', '07:00')).toBe(brt('2026-12-01', '08:30').toISOString())
      expect(prox('2026-12-01', '18:00')).toBe(brt('2026-12-02', '08:30').toISOString())
    })
    test('almoço, fim de semana e feriado', () => {
      expect(prox('2026-12-01', '12:10')).toBe(brt('2026-12-01', '13:30').toISOString())
      expect(prox('2026-12-04', '17:31')).toBe(brt('2026-12-07', '08:30').toISOString()) // sexta → segunda
      expect(prox('2026-12-07', '20:00')).toBe(brt('2026-12-09', '08:30').toISOString()) // pula o feriado
    })
    test('respeita o fuso da empresa', () => {
      const manaus = regras.montarExpediente({ horarioInicio: '08:00', horarioFim: '18:00', diasSemanaDesativados: [] }, 'America/Manaus')
      expect(regras.proximoHorarioComercial(new Date('2026-12-01T11:00:00Z'), manaus).toISOString()).toBe('2026-12-01T12:00:00.000Z')
    })
    test('empresa que abre todos os dias: lista vazia não vira "fechado no fim de semana"', () => {
      const todos = regras.montarExpediente({ horarioInicio: '08:00', horarioFim: '18:00', diasSemanaDesativados: [] }, TZ)
      expect(regras.dentroDoExpediente(brt('2026-12-05', '10:00'), todos)).toBe(true)
    })
    test('nunca abre → null (não trava, não envia)', () => {
      expect(regras.proximoHorarioComercial(new Date(), regras.montarExpediente({ diasSemanaDesativados: [0, 1, 2, 3, 4, 5, 6] }, TZ))).toBeNull()
    })
    test('janela curta (10 min) não é pulada pelo passo de 15', () => {
      const curta = regras.montarExpediente({ horariosJanelas: [{ inicio: '09:02', fim: '09:12' }], diasSemanaDesativados: [] }, TZ)
      expect(regras.proximoHorarioComercial(brt('2026-12-01', '08:00'), curta).toISOString()).toBe(brt('2026-12-01', '09:02').toISOString())
    })
    test('início do dia no fuso da empresa', () => {
      expect(regras.inicioDoDia(new Date('2026-12-02T01:00:00Z'), TZ).toISOString()).toBe('2026-12-01T03:00:00.000Z')
    })
  })

  describe('mensagem', () => {
    const v = { nome_cliente: 'MARIA DA SILVA', vendedor: 'João Silva', numero_orcamento: '0000045979', valor_orcamento: 'R$ 1.250,50' }
    test('padrão e todas as variáveis', () => {
      expect(regras.renderizarMensagem(null, v)).toBe(MENSAGEM_PADRAO.replace('{primeiro_nome_cliente}', 'Maria'))
      expect(regras.renderizarMensagem('{nome_cliente} / {vendedor} / {numero_orcamento} / {valor_orcamento}', v)).toBe('Maria da Silva / João Silva / 45979 / R$ 1.250,50')
    })
    test('sem nome: some com a vírgula e nunca deixa chave crua', () => {
      const t = regras.renderizarMensagem(null, {})
      expect(t.startsWith('Olá! Tudo bem?')).toBe(true)
      expect(t).not.toMatch(/[{}]/)
    })
    test('chaves no nome do cliente não são reinterpretadas; quebras de linha não entram', () => {
      expect(regras.renderizarMensagem('Oi {nome_cliente}', { nome_cliente: '{valor_orcamento}\nX', valor_orcamento: 'R$ 9' })).toBe('Oi {valor_orcamento} X')
    })
    test('cadastro genérico do ERP não vira nome', () => {
      for (const x of ['VENDA AO CONSUMIDOR', 'Consumidor Final', 'CLIENTE AVULSO', '5534999', '❤', '', null]) expect(regras.escolherNomeCliente(x)).toBeNull()
      expect(regras.escolherNomeCliente('VENDA AO CONSUMIDOR', 'Maria')).toBe('Maria')
    })
    test('validação', () => {
      expect(regras.validarMensagem('  ')).toBeNull()
      expect(() => regras.validarMensagem('Oi {nome}')).toThrow('{nome}')
      expect(() => regras.validarMensagem('x'.repeat(1001))).toThrow('1000')
      expect(() => regras.validarMensagem('{nome_cliente} {vendedor}!')).toThrow('além das variáveis')
      expect(regras.validarMensagem(`Oi${marcador.MARCADOR} você`)).toBe('Oi você')
    })
  })

  describe('resposta e retomada', () => {
    const base = Date.parse('2026-12-01T12:00:00Z')
    const ctx = { enviadoEm: new Date(base).toISOString(), carenciaMin: 10, mensagemOrcamentoId: 100, ehAutomatica: () => false }
    const m = (direcao, seg, extra = {}) => ({ id: 101, direcao, texto: 'x', criado_em: semFuso(base + seg * 1000), ...extra })
    test.each(['sim', 'ok', 'Fechado', '👍', '', 'não quero', '(áudio)'])('qualquer conteúdo é resposta: "%s"', (texto) => {
      expect(regras.avaliarConversa([m('in', 60, { texto })], ctx)?.tipo).toBe('resposta')
    })
    test('reação conta como resposta (decisão 5)', () => {
      expect(regras.avaliarConversa([m('in', 60, { tipo: 'reaction' })], ctx)?.tipo).toBe('resposta')
    })
    test('histórico antigo importado depois não é resposta', () => {
      expect(regras.avaliarConversa([m('in', -3600, { id: 999 })], ctx)).toBeNull()
    })
    test('relógio do WhatsApp 2 s atrasado ainda é resposta; mensagem anterior ao orçamento não', () => {
      expect(regras.avaliarConversa([m('in', -2, { id: 150 })], ctx)?.tipo).toBe('resposta')
      expect(regras.avaliarConversa([m('in', -2, { id: 90 })], ctx)).toBeNull()
    })
    test('carência: complemento do vendedor até 10 min não cancela; depois cancela (decisão 3)', () => {
      expect(regras.avaliarConversa([m('out', 120, { autor_usuario_id: 1 })], ctx)).toBeNull()
      expect(regras.avaliarConversa([m('out', 600, { autor_usuario_id: 1 })], ctx)).toBeNull()
      expect(regras.avaliarConversa([m('out', 601, { autor_usuario_id: 1 })], ctx)?.tipo).toBe('retomada')
    })
    test('vendedor pelo celular (sem autor) também é retomada; reação dele não', () => {
      expect(regras.avaliarConversa([m('out', 900)], ctx)?.tipo).toBe('retomada')
      expect(regras.avaliarConversa([m('out', 900, { tipo: 'reaction', autor_usuario_id: 1 })], ctx)).toBeNull()
    })
    test('o próprio follow-up e as automáticas não são retomada', () => {
      expect(regras.avaliarConversa([m('out', 9000, { texto: marcador.assinarFollowup('Oi Maria') })], ctx)).toBeNull()
      expect(regras.avaliarConversa([m('out', 9000)], { ...ctx, ehAutomatica: () => true })).toBeNull()
    })
    test('copiar e colar o texto do follow-up é fala humana', () => {
      expect(regras.avaliarConversa([m('out', 9000, { texto: marcador.assinarFollowup('Oi Maria'), autor_usuario_id: 1 })], ctx)?.tipo).toBe('retomada')
    })
    test('vale o primeiro fato', () => {
      expect(regras.avaliarConversa([m('out', 900, { id: 102, autor_usuario_id: 1 }), m('in', 800, { id: 103 })], ctx)?.tipo).toBe('resposta')
    })
  })
})

// ===========================================================================
describe('marcador', () => {
  test('invisível, sobrevive a trim e corte, e é diferente do Smart Status', () => {
    const t = marcador.assinarFollowup('Olá, Maria! Tudo bem?')
    expect(marcador.textoVisivel(t)).toBe('Olá, Maria! Tudo bem?')
    expect(marcador.ehFollowup(t.slice(0, 20).trim())).toBe(true)
    expect(marcadorAusencia.ehRespostaAusencia(t)).toBe(false)
    expect(marcador.ehFollowup(marcadorAusencia.assinarRespostaAusencia('Olá, volto já'))).toBe(false)
    expect(marcador.assinarFollowup(t)).toBe(t)
  })
  test('eco sem os invisíveis é reassinado; outro texto e outra conversa não', () => {
    marcador.lembrarFollowup(1, 5, marcador.assinarFollowup('Olá, Maria!'))
    expect(marcador.ehFollowup(marcador.reassinarEcoFollowup(1, 5, 'Olá,  Maria!'))).toBe(true)
    expect(marcador.reassinarEcoFollowup(1, 5, 'Olá')).toBe('Olá')
    expect(marcador.reassinarEcoFollowup(1, 6, 'Olá, Maria!')).toBe('Olá, Maria!')
    expect(marcador.reassinarEcoFollowup(2, 5, 'Olá, Maria!')).toBe('Olá, Maria!')
  })
  test('chatbot não a confunde com fala humana', () => {
    const { looksLikeBotMessage } = require('../services/chatbotTriageService')
    expect(looksLikeBotMessage(marcador.assinarFollowup('Conseguiu analisar o orçamento?'), {})).toBe(true)
    expect(looksLikeBotMessage('Conseguiu analisar o orçamento?', {})).toBe(false)
  })
})

// ===========================================================================
describe('desligado por padrão', () => {
  test('sem FOLLOWUP_ENABLED nada roda', async () => {
    await ligar(A)
    await orcamento(A, await novaConversa(A))
    for (const v of ['', 'false', '0']) {
      process.env.FOLLOWUP_ENABLED = v
      expect(await ciclo()).toEqual({ desligado: true })
    }
    expect(await acomps(A)).toHaveLength(0)
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test('empresa sem configuração, desligada ou sem o módulo de orçamento: nada', async () => {
    await orcamento(A, await novaConversa(A))
    await ciclo()
    await ligar(A, { ativo: false })
    await ciclo()
    await banco.atualizar('followup_config', { company_id: A.id }, { ativo: true })
    await banco.atualizar('wm_orcamento_integracoes', { company_id: A.id }, { ativo: false })
    invalidateOrcamentoWmCache()
    await ciclo()
    expect(await acomps(A)).toHaveLength(0)
  })
  test('migration ausente: agendador e métricas continuam como antes', async () => {
    banco.estado.tabelasAusentes = true
    expect(await ciclo()).toEqual({ indisponivel: true })
    expect(await gate.empresaConfigurou(A.id)).toBe(false)
    const mapa = new Map([[1, { direcao: 'out', criado_em: '2026-12-01T10:00:00' }]])
    expect(await ignorarFollowups(A.id, mapa)).toBe(mapa)
    const q = { or: jest.fn() }
    expect((await semFollowup(A.id))(q)).toBe(q)
    expect(q.or).not.toHaveBeenCalled()
  })
  test('modo real sem a liberação do servidor NÃO envia: vira observação', async () => {
    process.env.FOLLOWUP_ENVIO_REAL_COMPANY_IDS = String(B.id)
    await ligar(A)
    await orcamento(A, await novaConversa(A))
    await ciclo()
    await vencer(await unico(A))
    await ciclo()
    expect((await unico(A)).estado).toBe('simulado')
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test('criado em observação nunca é enviado de verdade, nem se a empresa virar real depois', async () => {
    await ligar(A, { modo: 'observacao' })
    await orcamento(A, await novaConversa(A))
    await ciclo()
    await banco.atualizar('followup_config', { company_id: A.id }, { modo: 'real' })
    await vencer(await unico(A))
    await ciclo()
    const a = await unico(A)
    expect(a.estado).toBe('simulado')
    expect(a.texto).toContain('Olá, Carlos!')
    expect(mockProvider.sendText).not.toHaveBeenCalled()
    expect((await banco.ler('mensagens', { company_id: A.id })).filter((m) => marcador.ehFollowup(m.texto))).toHaveLength(0)
  })
})

// ===========================================================================
describe('início do acompanhamento', () => {
  test('começa no envio confirmado, com o prazo contado do ENVIO em UTC', async () => {
    await ligar(A)
    const conv = await novaConversa(A)
    const { m, op } = await orcamento(A, conv, { ha: HORA })
    await ciclo()
    const a = await unico(A)
    expect(a).toMatchObject({ estado: 'programado', operacao_id: op.id, conversa_id: conv.id, usuario_id: A.joao.id, cliente_nome: 'Carlos Lima', vinculo: 'automatico', modo: 'real', canal_chave: 7 })
    expect(Number(a.valor)).toBe(1250.5)
    expect(regras.toMs(a.enviado_em)).toBe(regras.toMs(m.criado_em))
    expect(regras.toMs(a.programado_para) - regras.toMs(a.enviado_em)).toBe(240 * MIN)
  })
  test('criado mas NÃO enviado: não inicia', async () => {
    await ligar(A)
    await orcamento(A, await novaConversa(A), { enviar: false })
    await ciclo()
    expect(await acomps(A)).toHaveLength(0)
  })
  test.each([['pending', null], ['erro', null], ['sent', 'failed']])('envio não confirmado (%s/%s): não inicia', async (status, status_mensagem) => {
    await ligar(A)
    await orcamento(A, await novaConversa(A), { status, status_mensagem })
    await ciclo()
    expect(await acomps(A)).toHaveLength(0)
  })
  test('orçamento anterior à ativação nunca é acompanhado', async () => {
    await ligar(A, { ativadoHa: HORA })
    await orcamento(A, await novaConversa(A), { ha: 5 * HORA })
    await ciclo()
    expect(await acomps(A)).toHaveLength(0)
  })
  test('atendente que não participa, ou inativo: não inicia', async () => {
    await ligar(A, { participa: [A.maria] })
    await orcamento(A, await novaConversa(A))
    await banco.atualizar('usuarios', { id: A.maria.id }, { ativo: false })
    await orcamento(A, await novaConversa(A), { usuario: A.maria })
    await ciclo()
    expect(await acomps(A)).toHaveLength(0)
  })
  test('orçamento ainda não criado no ERP (incerto/falha) não inicia', async () => {
    await ligar(A)
    for (const estado of ['INCERTO', 'FALHA_SEGURA', 'PREPARADO', 'ENVIANDO']) {
      const { op } = await orcamento(A, await novaConversa(A))
      await banco.atualizar('wm_orcamento_operacoes', { id: op.id }, { estado })
    }
    await ciclo()
    expect(await acomps(A)).toHaveLength(0)
  })
  test('grupo não é acompanhado', async () => {
    await ligar(A)
    await orcamento(A, await novaConversa(A, { tipo: 'grupo', telefone: '120363000000000001@g.us' }))
    await ciclo()
    expect(await acomps(A)).toHaveLength(0)
  })
  test('PDF com o número no nome e imagem com legenda iniciam', async () => {
    await ligar(A)
    const c1 = await novaConversa(A)
    const o1 = await orcamento(A, c1, { enviar: false })
    await msg(c1, { texto: '(arquivo)', tipo: 'arquivo', nome_arquivo: `Orcamento_${o1.numero}.pdf`, ha: 4 * HORA, autor: A.joao.id })
    const c2 = await novaConversa(A)
    const o2 = await orcamento(A, c2, { enviar: false })
    await msg(c2, { texto: `Segue! Orçamento: ${o2.numero}`, tipo: 'imagem', ha: 4 * HORA, autor: A.joao.id })
    await ciclo()
    expect((await acomps(A)).map((a) => a.estado)).toEqual(['programado', 'programado'])
  })
  test('rodar muitas vezes cria um só', async () => {
    await ligar(A)
    await orcamento(A, await novaConversa(A), { ha: HORA })
    for (let i = 0; i < 5; i += 1) await ciclo()
    await unico(A)
  })
  test('número do orçamento em OUTRA conversa ou OUTRA empresa não inicia', async () => {
    await ligar(A)
    await ligar(B)
    const { numero } = await orcamento(A, await novaConversa(A), { enviar: false })
    await msg(await novaConversa(A), { texto: resumoTexto(numero), ha: HORA })
    await msg(await novaConversa(B), { texto: resumoTexto(numero), ha: HORA })
    await ciclo()
    expect(await acomps(A)).toHaveLength(0)
    expect(await acomps(B)).toHaveLength(0)
  })
  test('reconhecido depois do prazo: dá folga de 5 min, nunca sai no mesmo instante', async () => {
    await ligar(A)
    await orcamento(A, await novaConversa(A), { ha: 6 * HORA })
    await ciclo()
    const a = await unico(A)
    expect(a.estado).toBe('programado')
    expect(regras.toMs(a.programado_para)).toBeGreaterThan(Date.now() + 4 * MIN)
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test('servidor parado por dias: nasce expirado, não cobra tarde', async () => {
    await ligar(A)
    await orcamento(A, await novaConversa(A), { ha: 3 * 24 * HORA })
    await ciclo()
    expect((await unico(A)).estado).toBe('expirado')
  })
  test('falha ao ler o banco não inicia nem quebra o ciclo', async () => {
    await ligar(A)
    await orcamento(A, await novaConversa(A))
    banco.estado.falhar = (st) => st.table === 'mensagens'
    await expect(ciclo()).resolves.toBeTruthy()
    banco.estado.falhar = null
    expect(await acomps(A)).toHaveLength(0)
  })
  test('sem fuso confiável a volta é pulada', async () => {
    await ligar(A)
    await orcamento(A, await novaConversa(A))
    banco.estado.falhar = (st) => st.table === 'ia_config'
    await ciclo()
    banco.estado.falhar = null
    expect(await acomps(A)).toHaveLength(0)
  })
})

// ===========================================================================
describe('um por cliente e substituição', () => {
  test('novo orçamento enviado substitui o anterior do mesmo cliente', async () => {
    await ligar(A)
    const conv = await novaConversa(A)
    await orcamento(A, conv, { ha: 2 * HORA })
    await ciclo()
    await orcamento(A, conv, { ha: HORA })
    await ciclo()
    const l = (await acomps(A)).sort((a, b) => a.id - b.id)
    expect(l.map((a) => a.estado)).toEqual(['substituido', 'programado'])
  })
  test('dois orçamentos na mesma volta: só o mais novo fica', async () => {
    await ligar(A)
    const conv = await novaConversa(A)
    await orcamento(A, conv, { ha: 2 * HORA })
    await orcamento(A, conv, { ha: 2 * HORA - 5 * MIN })
    await ciclo()
    const l = await acomps(A)
    expect(l.filter((a) => a.estado === 'programado')).toHaveLength(1)
    expect(l).toHaveLength(2)
  })
  test('contato duplicado (com e sem o 9) conta como o mesmo cliente', async () => {
    await ligar(A)
    const c1 = await novaConversa(A, { telefone: '5534991112222' })
    const c2 = await novaConversa(A, { telefone: '553491112222' })
    await orcamento(A, c1, { ha: 2 * HORA })
    await orcamento(A, c2, { ha: HORA })
    await ciclo()
    expect((await acomps(A)).filter((a) => a.estado === 'programado')).toHaveLength(1)
  })
  test('mesmo cliente em outro canal ou outra empresa é independente', async () => {
    await ligar(A)
    await ligar(B)
    const tel = '5534993334444'
    await orcamento(A, await novaConversa(A, { telefone: tel, whatsapp_instance_id: 7 }), { ha: HORA })
    await orcamento(A, await novaConversa(A, { telefone: tel, whatsapp_instance_id: 8 }), { ha: HORA })
    await orcamento(B, await novaConversa(B, { telefone: tel }), { ha: HORA })
    await ciclo()
    expect((await acomps(A)).filter((a) => a.estado === 'programado')).toHaveLength(2)
    expect((await acomps(B)).filter((a) => a.estado === 'programado')).toHaveLength(1)
  })
  test('o índice único barra um segundo ativo mesmo por inserção direta', async () => {
    await ligar(A)
    await orcamento(A, await novaConversa(A), { ha: HORA })
    await ciclo()
    const a = await unico(A)
    const copia = { company_id: a.company_id, conversa_id: a.conversa_id, usuario_id: a.usuario_id, canal_chave: a.canal_chave, contato_chave: a.contato_chave, numero_orcamento: 'x', enviado_em: a.enviado_em, programado_para: a.programado_para, expira_em: a.expira_em, modo: 'real', carencia_min: 10 }
    await expect(banco.inserir('followup_acompanhamentos', copia)).rejects.toThrow(/duplicate|unique|único/i)
  })
})

// ===========================================================================
describe('cancelamentos', () => {
  async function programar(extra = {}) {
    await ligar(A, extra.config)
    const conv = await novaConversa(A, extra.conversa)
    const o = await orcamento(A, conv, { ha: HORA, ...extra.orc })
    await ciclo()
    return { conv, ...o, a: await unico(A) }
  }

  test.each(['Sim', 'OK', 'Fechado', '👍', 'não quero', '7'])('resposta "%s" cancela, registra e avisa o vendedor', async (texto) => {
    const { conv } = await programar()
    const r = await msg(conv, { direcao: 'in', texto, ha: MIN })
    await ciclo()
    const a = await unico(A)
    expect(a).toMatchObject({ estado: 'respondido', resposta_mensagem_id: r.id })
    const avisos = emitidos.filter((e) => e.ev === 'followup:resposta')
    expect(avisos).toHaveLength(1)
    expect(avisos[0]).toMatchObject({ sala: `usuario_${A.joao.id}`, payload: { company_id: A.id, conversa_id: conv.id, previa: texto, apos_followup: false } })
    await ciclo()
    expect(emitidos.filter((e) => e.ev === 'followup:resposta')).toHaveLength(1)
  })
  test('conversa ENCERRADA: "Fechado" avisa o vendedor e nada na conversa muda', async () => {
    const { conv } = await programar()
    await banco.atualizar('conversas', { id: conv.id }, { status_atendimento: 'fechada', atendente_id: null })
    await msg(conv, { direcao: 'in', texto: 'Fechado', ha: MIN })
    await ciclo()
    expect(emitidos.find((e) => e.ev === 'followup:resposta')).toMatchObject({ sala: `usuario_${A.joao.id}`, payload: { conversa_encerrada: true } })
    expect((await banco.ler('conversas', { id: conv.id }))[0]).toMatchObject({ status_atendimento: 'fechada', atendente_id: null })
  })
  test('avisa também quem está com a conversa, sem repetir', async () => {
    const { conv } = await programar({ conversa: {} })
    await banco.atualizar('conversas', { id: conv.id }, { atendente_id: A.maria.id })
    await msg(conv, { direcao: 'in', ha: MIN })
    await ciclo()
    expect(emitidos.filter((e) => e.ev === 'followup:resposta').map((e) => e.sala).sort()).toEqual([`usuario_${A.joao.id}`, `usuario_${A.maria.id}`].sort())
  })
  test('resposta em OUTRA conversa do mesmo telefone (outro número da loja) também cancela', async () => {
    const { conv } = await programar()
    const irma = await novaConversa(A, { telefone: conv.telefone, whatsapp_instance_id: 9 })
    await msg(irma, { direcao: 'in', ha: MIN })
    await ciclo()
    expect((await unico(A)).estado).toBe('respondido')
  })
  test('mensagem do mesmo telefone em OUTRA empresa não cancela', async () => {
    const { conv } = await programar()
    await msg(await novaConversa(B, { telefone: conv.telefone }), { direcao: 'in', ha: MIN })
    await ciclo()
    expect((await unico(A)).estado).toBe('programado')
  })
  test('histórico antigo importado, nota interna e follow-up não cancelam', async () => {
    const { conv } = await programar()
    await msg(conv, { direcao: 'in', texto: 'antigo', ha: 48 * HORA })
    await msg(conv, { direcao: 'interna', texto: 'nota', ha: MIN, autor: A.joao.id })
    await msg(conv, { texto: marcador.assinarFollowup('Olá, tudo bem?'), ha: MIN })
    await ciclo()
    expect((await unico(A)).estado).toBe('programado')
  })
  test('vendedor retomou depois da carência: cancela; dentro dela, não', async () => {
    const { conv, m } = await programar()
    await msg(conv, { texto: 'qualquer dúvida me chame', em: regras.toMs(m.criado_em) + 5 * MIN, autor: A.joao.id })
    await ciclo()
    expect((await unico(A)).estado).toBe('programado')
    await msg(conv, { texto: 'e aí, vamos fechar?', em: regras.toMs(m.criado_em) + 30 * MIN, autor: A.joao.id })
    await ciclo()
    expect((await unico(A)).estado).toBe('cancelado_retomada')
  })
  test('finalização com o nome de quem encerrou não é retomada (decisão 4), com ou sem texto padrão', async () => {
    const { conv, m } = await programar()
    const em = regras.toMs(m.criado_em) + 30 * MIN
    await msg(conv, { texto: 'Atendimento finalizado. Protocolo: 123', em, autor: A.joao.id })
    await banco.inserir('atendimentos', { company_id: A.id, conversa_id: conv.id, acao: 'encerrou', de_usuario_id: A.joao.id, criado_em: new Date(em + MIN).toISOString() })
    await msg(conv, { texto: 'Foi um prazer, volte sempre!', em: em + MIN + 3000, autor: A.joao.id })
    await banco.atualizar('conversas', { id: conv.id }, { status_atendimento: 'fechada' })
    await ciclo()
    expect((await unico(A)).estado).toBe('programado')
  })
  test('mensagens automáticas (ausência, menu, inatividade configurada, resposta de ausência) não são retomada', async () => {
    const { conv, m } = await programar()
    const em = regras.toMs(m.criado_em) + 30 * MIN
    const { ABSENCE_FALLBACK_MESSAGE } = require('../services/absenceFinalizationService')
    await msg(conv, { texto: ABSENCE_FALLBACK_MESSAGE, em })
    await msg(conv, { texto: 'Escolha', tipo: 'interactive', em })
    await banco.atualizar('ia_config', { company_id: A.id }, { config: { chatbot_triage: SEMPRE_ABERTO, automacoes: { mensagem_encerramento_inatividade: 'Encerramos por falta de retorno.' } } })
    await msg(conv, { texto: 'Encerramos por falta de retorno.', em })
    await msg(conv, { texto: marcadorAusencia.assinarRespostaAusencia('Estou no almoço, já volto'), em })
    await ciclo()
    expect((await unico(A)).estado).toBe('programado')
  })
  test.each([
    ['orçamento apagado para todos', (x) => banco.atualizar('mensagens', { id: x.m.id }, { apagada_para_todos: true }), 'orcamento_apagado'],
    ['orçamento com erro de entrega', (x) => banco.atualizar('mensagens', { id: x.m.id }, { status: 'erro' }), 'orcamento_nao_entregue'],
    ['atendente saiu da automação', () => banco.atualizar('followup_usuario', { usuario_id: A.joao.id }, { ativo: false }), 'atendente_desativado'],
    ['atendente desligado da empresa', () => banco.atualizar('usuarios', { id: A.joao.id }, { ativo: false }), 'atendente_inativo'],
  ])('%s → cancelado', async (_n, mexer, motivo) => {
    const x = await programar()
    await mexer(x)
    await ciclo()
    expect(await unico(A)).toMatchObject({ estado: 'cancelado_sistema', motivo })
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test('desligar a empresa cancela os programados na mesma transação e para tudo', async () => {
    await programar()
    const r = await api(A, A.admin).put('/config', { ativo: false })
    expect(r.status).toBe(200)
    expect(await unico(A)).toMatchObject({ estado: 'cancelado_sistema', motivo: 'desativado' })
  })
  test('religar regrava o marco zero: o que foi enviado antes não volta', async () => {
    await programar()
    await api(A, A.admin).put('/config', { ativo: false })
    const conv = await novaConversa(A)
    await orcamento(A, conv, { ha: 10 * MIN })
    await api(A, A.admin).put('/config', { ativo: true })
    await ciclo()
    expect((await acomps(A)).filter((a) => a.estado === 'programado')).toHaveLength(0)
  })
  test('resposta nunca se perde por falha momentânea de leitura', async () => {
    const { conv } = await programar()
    await msg(conv, { direcao: 'in', ha: MIN })
    await vencer(await unico(A))
    banco.estado.falhar = (st) => st.table === 'mensagens'
    await ciclo()
    banco.estado.falhar = null
    expect((await unico(A)).estado).toBe('programado')
    expect(mockProvider.sendText).not.toHaveBeenCalled()
    await ciclo()
    expect((await unico(A)).estado).toBe('respondido')
  })
  test('mais de 1000 mensagens na conversa: a resposta no fim ainda é vista', async () => {
    const { conv, m } = await programar()
    const base = regras.toMs(m.criado_em)
    for (let i = 0; i < 1005; i += 1) await msg(conv, { texto: `nota ${i}`, em: base + 1000 + i, autor: A.joao.id })
    await msg(conv, { direcao: 'in', ha: MIN })
    await ciclo()
    expect((await unico(A)).estado).toBe('respondido')
  }, 30000)
})

// ===========================================================================
describe('disparo', () => {
  async function vencido(opts = {}) {
    await ligar(A, opts.config)
    const conv = await novaConversa(A, opts.conversa)
    const o = await orcamento(A, conv, { ha: HORA, ...opts.orc })
    await ciclo()
    const a = await unico(A)
    await vencer(a)
    return { conv, ...o, a }
  }
  const followupsNaConversa = async (conv) => (await banco.ler('mensagens', { conversa_id: conv.id })).filter((m) => marcador.ehFollowup(m.texto))

  test('envia UMA vez, com a mensagem certa, pelo canal certo, sem autor', async () => {
    const { conv } = await vencido()
    for (let i = 0; i < 5; i += 1) await ciclo()
    expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    const [tel, texto, opts] = mockProvider.sendText.mock.calls[0]
    expect(tel).toBe(conv.telefone)
    expect(marcador.textoVisivel(texto)).toBe(MENSAGEM_PADRAO.replace('{primeiro_nome_cliente}', 'Carlos'))
    expect(opts).toMatchObject({ companyId: A.id, conversaId: conv.id, whatsappInstanceId: 7, sendOrigin: 'automacao_followup_orcamento' })
    const a = await unico(A)
    expect(a).toMatchObject({ estado: 'enviado', provider: 'whapi' })
    const [m] = await followupsNaConversa(conv)
    expect(m).toMatchObject({ direcao: 'out', autor_usuario_id: null, whatsapp_instance_id: 7 })
    expect(Number(a.mensagem_followup_id)).toBe(m.id)
  })
  test('não reabre nem mexe na conversa; só anuncia a bolha', async () => {
    const { conv } = await vencido({ conversa: { status_atendimento: 'fechada', atendente_id: null } })
    const antes = (await banco.ler('conversas', { id: conv.id }))[0]
    await ciclo()
    expect((await unico(A)).estado).toBe('enviado')
    expect((await banco.ler('conversas', { id: conv.id }))[0]).toEqual(antes)
    expect(mockEmitirVisivel.mock.calls.map((c) => c[3])).toEqual(['nova_mensagem'])
    expect(emitidos.filter((e) => !e.ev.startsWith('followup:'))).toEqual([])
    expect(mockEmitirVisivel.mock.calls[0][4].criado_em).toMatch(/Z$/)
  })
  test('mensagem personalizada com todas as variáveis', async () => {
    const { numero } = await vencido({ config: { mensagem: 'Oi {primeiro_nome_cliente}, aqui é {vendedor}. Orç. {numero_orcamento} de {valor_orcamento}.' } })
    await ciclo()
    expect(marcador.textoVisivel(mockProvider.sendText.mock.calls[0][1])).toBe(`Oi Carlos, aqui é João Silva. Orç. ${Number(numero)} de R$ 1.250,50.`)
  })
  test('cliente respondeu entre a varredura e o disparo: não envia', async () => {
    const { conv, a } = await vencido()
    await msg(conv, { direcao: 'in', texto: 'ok' })
    const horario = await fatos.contextoDeHorario(A.id)
    const r = await processarVencido({ ...a, programado_para: new Date().toISOString() }, { horario, participantes: await fatos.participantes(A.id), io })
    expect(r).toMatchObject({ resultado: 'cancelado', motivo: 'respondido' }) // pelo BANCO, antes de perguntar ao WhatsApp
    expect(mockProvider.getChatMessages).not.toHaveBeenCalled()
    expect((await unico(A)).estado).toBe('respondido')
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test('ÚLTIMO instante: resposta chega com o envio já na fila do provedor → nada sai', async () => {
    const { conv } = await vencido()
    mockProvider.sendText.mockImplementation(async (_t, _x, opts) => {
      await msg(conv, { direcao: 'in', texto: 'fechado' })
      await opts.beforeRequest()
      throw new Error('não deveria chegar aqui')
    })
    await ciclo()
    expect((await unico(A)).estado).not.toBe('enviado')
    expect(await followupsNaConversa(conv)).toHaveLength(0)
    await ciclo()
    expect((await unico(A)).estado).toBe('respondido')
  })
  test('empresa desligada / atendente removido com o envio na fila → nada sai', async () => {
    for (const mexer of [
      () => banco.atualizar('followup_config', { company_id: A.id }, { modo: 'observacao' }),
      () => banco.atualizar('followup_usuario', { usuario_id: A.joao.id }, { ativo: false }),
    ]) {
      await banco.limpar()
      A = await montarEmpresa('Loja A2')
      process.env.FOLLOWUP_ENVIO_REAL_COMPANY_IDS = String(A.id)
      gate._cache.clear(); fusoCache.clear(); invalidateOrcamentoWmCache()
      const { conv } = await vencido()
      mockProvider.sendText.mockImplementation(async (_t, _x, opts) => { await mexer(); await opts.beforeRequest(); throw new Error('não deveria') })
      await ciclo()
      expect(await followupsNaConversa(conv)).toHaveLength(0)
      expect((await unico(A)).requisicao_em).toBeNull()
    }
  })
  test('resposta que o webhook NÃO entregou, mas está no WhatsApp: cancela e avisa', async () => {
    const { conv, m } = await vencido()
    const base = mockProvider.getChatMessages.getMockImplementation()
    mockProvider.getChatMessages.mockImplementation(async (...a) => {
      const r = await base(...a)
      return { ...r, data: [...r.data, { id: 'X', fromMe: false, type: 'text', timestamp: Math.floor(regras.toMs(m.criado_em) / 1000) + 300, body: 'Pode fechar' }] }
    })
    await ciclo()
    expect((await unico(A)).estado).toBe('respondido')
    expect(emitidos.find((e) => e.ev === 'followup:resposta').payload).toMatchObject({ conversa_id: conv.id, previa: 'Pode fechar' })
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test.each([
    ['provedor fora do ar', async () => { throw new Error('ECONNREFUSED') }],
    ['provedor recusou', async () => ({ ok: false, data: [] })],
    ['conversa não localizada (lista vazia)', async () => ({ ok: true, data: [] })],
  ])('%s: segura e não envia; tenta de novo só depois do recuo', async (_n, impl) => {
    await vencido()
    mockProvider.getChatMessages.mockImplementation(impl)
    await ciclo()
    await ciclo()
    expect(await unico(A)).toMatchObject({ estado: 'programado', espera_motivo: 'whatsapp_nao_confirmou' })
    expect(mockProvider.getChatMessages).toHaveBeenCalledTimes(1)
    expect(mockProvider.sendText).not.toHaveBeenCalled()
    whatsappNormal()
    await vencer(await unico(A))
    await ciclo()
    expect((await unico(A)).estado).toBe('enviado')
  })
  test('resposta guardada sob o LID do contato também é vista; falha nessa consulta não bloqueia', async () => {
    for (const [lid, esperado] of [[async (m) => ({ ok: true, data: [{ id: 'L', fromMe: false, type: 'text', timestamp: Math.floor(regras.toMs(m.criado_em) / 1000) + 90 }] }), 'respondido'], [async () => { throw new Error('404') }, 'enviado']]) {
      await banco.limpar()
      A = await montarEmpresa('Loja LID')
      process.env.FOLLOWUP_ENVIO_REAL_COMPANY_IDS = String(A.id)
      gate._cache.clear(); fusoCache.clear(); invalidateOrcamentoWmCache()
      const { m } = await vencido({ conversa: { chat_lid: '99887766@lid' } })
      whatsappNormal()
      const base = mockProvider.getChatMessages.getMockImplementation()
      mockProvider.getChatMessages.mockImplementation((chat, ...r) => (String(chat).includes('@lid') ? lid(m) : base(chat, ...r)))
      await ciclo()
      expect((await unico(A)).estado).toBe(esperado)
    }
  })
  test('eventos de sistema do WhatsApp não são resposta', async () => {
    const { m } = await vencido()
    const base = mockProvider.getChatMessages.getMockImplementation()
    mockProvider.getChatMessages.mockImplementation(async (...a) => { const r = await base(...a); return { ...r, data: [...r.data, { id: 'S', fromMe: false, type: 'system', timestamp: Math.floor(regras.toMs(m.criado_em) / 1000) + 60 }] } })
    await ciclo()
    expect((await unico(A)).estado).toBe('enviado')
  })
  test('orçamento ainda não ENTREGUE ao cliente: segura', async () => {
    await vencido({ orc: { status: 'sent' } })
    await ciclo()
    expect(await unico(A)).toMatchObject({ estado: 'programado', espera_motivo: 'aguardando_entrega' })
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test('entrega confirmada pelo próprio WhatsApp vale (enviado pelo celular, sem ACK no banco)', async () => {
    const { m } = await vencido({ orc: { status: 'enviada', autor: null } })
    mockProvider.getChatMessages.mockImplementation(async () => ({ ok: true, data: [{ id: m.whatsapp_id, fromMe: true, type: 'chat', timestamp: Math.floor(regras.toMs(m.criado_em) / 1000), whapi_status_raw: 'read' }] }))
    await ciclo()
    expect((await unico(A)).estado).toBe('enviado')
  })
  test('mais de 24 h sem conseguir sair: expira', async () => {
    const { a } = await vencido()
    await mudarAcomp(a.id, { programado_para: new Date(Date.now() - 25 * HORA).toISOString(), expira_em: new Date(Date.now() - HORA).toISOString() })
    await ciclo()
    expect((await unico(A)).estado).toBe('expirado')
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test('descadastrado em qualquer das listas, com ou sem o 9: não envia', async () => {
    for (const inserir of [
      (c) => banco.inserir('disparo_exclusoes', { company_id: A.id, telefone_normalizado: c.telefone, ativo: true }),
      (c) => banco.inserir('disparo_exclusoes', { company_id: A.id, telefone_normalizado: c.telefone.slice(0, 4) + c.telefone.slice(5), ativo: true }),
      (c) => banco.inserir('contato_opt_out', { company_id: A.id, cliente_id: c.cliente_id }),
      (c) => banco.inserir('contato_opt_out', { company_id: A.id, telefone: c.telefone }),
    ]) {
      await banco.limpar()
      A = await montarEmpresa('Loja A3')
      process.env.FOLLOWUP_ENVIO_REAL_COMPANY_IDS = String(A.id)
      gate._cache.clear(); fusoCache.clear(); invalidateOrcamentoWmCache()
      const { conv } = await vencido()
      await inserir(conv)
      await ciclo()
      expect(await unico(A)).toMatchObject({ estado: 'cancelado_sistema', motivo: 'descadastrado' })
    }
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test('descadastro inativo ou de outra empresa não bloqueia', async () => {
    const { conv } = await vencido()
    await banco.inserir('disparo_exclusoes', { company_id: A.id, telefone_normalizado: conv.telefone, ativo: false })
    await banco.inserir('disparo_exclusoes', { company_id: B.id, telefone_normalizado: conv.telefone, ativo: true })
    await banco.inserir('contato_opt_out', { company_id: B.id, telefone: conv.telefone })
    await ciclo()
    expect((await unico(A)).estado).toBe('enviado')
  })
  test('fora do horário comercial: reprograma para a abertura e não envia', async () => {
    const { a } = await vencido({ config: { somente_horario_comercial: true } })
    const brt = new Date(Date.now() - 3 * HORA)
    const amanha = (brt.getUTCDay() + 1) % 7
    await banco.atualizar('ia_config', { company_id: A.id }, { config: { chatbot_triage: { horarioInicio: '08:00', horarioFim: '18:00', diasSemanaDesativados: [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== amanha), timezone: TZ } } })
    fusoCache.clear()
    await ciclo()
    const d = await unico(A)
    expect(d).toMatchObject({ id: a.id, estado: 'programado', espera_motivo: 'fora_do_horario' })
    expect(regras.toMs(d.programado_para)).toBeGreaterThan(Date.now())
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test('com horário comercial desligado envia a qualquer hora', async () => {
    await vencido({ config: { somente_horario_comercial: false } })
    await banco.atualizar('ia_config', { company_id: A.id }, { config: { chatbot_triage: { diasSemanaDesativados: [0, 1, 2, 3, 4, 5, 6] } } })
    fusoCache.clear()
    await ciclo()
    expect((await unico(A)).estado).toBe('enviado')
  })
  test('conversa mudou de número ou de telefone: cancela em vez de abordar por outro canal', async () => {
    const { conv } = await vencido()
    await banco.atualizar('conversas', { id: conv.id }, { whatsapp_instance_id: 99 })
    await ciclo()
    expect(await unico(A)).toMatchObject({ estado: 'cancelado_sistema', motivo: 'canal_mudou' })
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })

  describe('limites', () => {
    async function varios(qtd, config = {}) {
      await ligar(A, config)
      for (let i = 0; i < qtd; i += 1) await orcamento(A, await novaConversa(A), { ha: HORA })
      await ciclo()
      for (const a of await acomps(A)) await vencer(a)
    }
    test('espaçamento: um por volta no mesmo número', async () => {
      await varios(3)
      await ciclo()
      await ciclo()
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    })
    test('limite diário por número', async () => {
      await varios(3, { limite_diario: 2 })
      for (let i = 0; i < 4; i += 1) {
        await ciclo()
        for (const a of await acomps(A)) await mudarAcomp(a.id, { tentar_apos: null, ...(a.reservado_em ? { reservado_em: new Date(Math.max(regras.toMs(a.reservado_em) - 30_000, regras.inicioDoDia(new Date(), TZ).getTime())).toISOString() } : {}) })
      }
      expect(mockProvider.sendText).toHaveBeenCalledTimes(2)
      expect((await acomps(A)).find((a) => a.estado === 'programado').espera_motivo).toBe('limite_diario')
    })
    test('um número no limite não segura os outros números', async () => {
      await ligar(A)
      await orcamento(A, await novaConversa(A, { whatsapp_instance_id: 7 }), { ha: HORA })
      await orcamento(A, await novaConversa(A, { whatsapp_instance_id: 8 }), { ha: HORA })
      await ciclo()
      for (const a of await acomps(A)) await vencer(a)
      await ciclo()
      expect(mockProvider.sendText).toHaveBeenCalledTimes(2)
    })
  })

  describe('falhas', () => {
    test('recusa definitiva: falhou, sem bolha e sem nova tentativa', async () => {
      const { conv } = await vencido()
      mockProvider.sendText.mockImplementation(async (_t, _x, o) => { await o.beforeRequest(); return { ok: false, error: 'número inválido', httpStatus: 400 } })
      for (let i = 0; i < 3; i += 1) await ciclo()
      expect(await unico(A)).toMatchObject({ estado: 'falhou', motivo: 'número inválido' })
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
      expect(await followupsNaConversa(conv)).toHaveLength(0)
    })
    test.each([
      ['timeout', async (_t, _x, o) => { await o.beforeRequest(); throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }) }],
      ['erro 500', async (_t, _x, o) => { await o.beforeRequest(); return { ok: false, error: 'HTTP 500', httpStatus: 500 } }],
    ])('%s depois de sair: INCERTO e nunca reenvia', async (_n, impl) => {
      await vencido()
      mockProvider.sendText.mockImplementation(impl)
      for (let i = 0; i < 4; i += 1) await ciclo()
      expect((await unico(A)).estado).toBe('incerto')
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    })
    test('incerto que o WhatsApp confirma depois vira enviado', async () => {
      await vencido()
      mockProvider.sendText.mockImplementation(async (_t, _x, o) => { await o.beforeRequest(); return { ok: false, error: 'HTTP 500', httpStatus: 500 } })
      await ciclo()
      await banco.atualizar('mensagens', { id: (await unico(A)).mensagem_followup_id }, { status: 'delivered', status_mensagem: 'delivered' })
      await ciclo()
      expect((await unico(A)).estado).toBe('enviado')
    })
    test('incerto que o reconciliador só SUPÔS enviado continua incerto', async () => {
      await vencido()
      mockProvider.sendText.mockImplementation(async (_t, _x, o) => { await o.beforeRequest(); return { ok: false, error: 'HTTP 500', httpStatus: 500 } })
      await ciclo()
      await banco.atualizar('mensagens', { id: (await unico(A)).mensagem_followup_id }, { status: 'sent', status_mensagem: 'sent' })
      await ciclo()
      expect((await unico(A)).estado).toBe('incerto')
    })
    test('falha desmentida por um ACK tardio volta a enviado; recusa imediata não', async () => {
      await vencido()
      await ciclo()
      const id = (await unico(A)).mensagem_followup_id
      await banco.atualizar('mensagens', { id }, { status: 'erro', status_mensagem: 'failed' })
      await ciclo()
      expect((await unico(A)).estado).toBe('falhou')
      await banco.atualizar('mensagens', { id }, { status: 'delivered', status_mensagem: 'delivered' })
      await ciclo()
      expect((await unico(A)).estado).toBe('enviado')
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    })
    test('aceito e depois recusado pelo WhatsApp vira falha (o indicador não mente)', async () => {
      await vencido()
      await ciclo()
      await banco.atualizar('mensagens', { id: (await unico(A)).mensagem_followup_id }, { status: 'erro' })
      await ciclo()
      expect((await unico(A)).estado).toBe('falhou')
    })
    test('nem chegou a tentar (erro antes da requisição): volta à fila e sai depois, uma vez', async () => {
      await vencido()
      mockProvider.sendText.mockImplementationOnce(async () => { throw new Error('config ausente') })
      await ciclo()
      expect((await unico(A)).estado).toBe('programado')
      await mudarAcomp((await unico(A)).id, { tentar_apos: null })
      await ciclo()
      expect((await unico(A)).estado).toBe('enviado')
      expect(mockProvider.sendText).toHaveBeenCalledTimes(2)
    })
    test('eco do WhatsApp gravado antes de nós: uma bolha só, assinada', async () => {
      const { conv } = await vencido()
      mockProvider.sendText.mockImplementation(async (_t, texto, o) => {
        await o.beforeRequest()
        await banco.inserir('mensagens', { conversa_id: conv.id, company_id: A.id, direcao: 'out', texto: marcador.textoVisivel(texto), whatsapp_id: '3EB0AAAAAAAAAAAAAAAA', status: 'sent' })
        return { ok: true, messageId: '3EB0AAAAAAAAAAAAAAAA', provider: 'whapi', ackConfirmed: true }
      })
      await ciclo()
      const doId = (await banco.ler('mensagens', { conversa_id: conv.id })).filter((m) => m.whatsapp_id === '3EB0AAAAAAAAAAAAAAAA')
      expect(doId).toHaveLength(1)
      expect(marcador.ehFollowup(doId[0].texto)).toBe(true)
      expect((await unico(A)).estado).toBe('enviado')
    })
  })

  describe('reinício do servidor', () => {
    test('caiu ANTES da requisição: volta à fila e envia uma vez', async () => {
      const { a } = await vencido()
      await mudarAcomp(a.id, { estado: 'enviando', lease_token: crypto.randomUUID(), lease_ate: new Date(Date.now() - 1000).toISOString(), reservado_em: new Date(Date.now() - HORA).toISOString() })
      await ciclo()
      expect((await unico(A)).estado).toBe('enviado')
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    })
    test('caiu DEPOIS da requisição: incerto, nunca reenvia', async () => {
      const { a } = await vencido()
      await mudarAcomp(a.id, { estado: 'enviando', lease_token: crypto.randomUUID(), lease_ate: new Date(Date.now() - 1000).toISOString(), reservado_em: new Date(Date.now() - HORA).toISOString(), requisicao_em: new Date(Date.now() - HORA).toISOString() })
      for (let i = 0; i < 3; i += 1) await ciclo()
      expect(await unico(A)).toMatchObject({ estado: 'incerto', motivo: 'interrompido_no_envio' })
      expect(mockProvider.sendText).not.toHaveBeenCalled()
    })
    test('caiu depois de sair e o eco foi gravado pelo webhook: reconhece como enviado', async () => {
      const { a, conv } = await vencido()
      await mudarAcomp(a.id, { estado: 'enviando', lease_token: crypto.randomUUID(), lease_ate: new Date(Date.now() - 1000).toISOString(), reservado_em: new Date(Date.now() - HORA).toISOString(), requisicao_em: new Date(Date.now() - 10 * MIN).toISOString() })
      const eco = await msg(conv, { texto: marcador.assinarFollowup('Olá, Carlos!'), ha: 9 * MIN, status: 'delivered' })
      await ciclo()
      expect(await unico(A)).toMatchObject({ estado: 'enviado' })
      expect(Number((await unico(A)).mensagem_followup_id)).toBe(eco.id)
      expect(mockProvider.sendText).not.toHaveBeenCalled()
    })
    test('reserva ainda válida (outro processo enviando): ninguém toca', async () => {
      const { a } = await vencido()
      await mudarAcomp(a.id, { estado: 'enviando', lease_token: crypto.randomUUID(), lease_ate: new Date(Date.now() + HORA).toISOString(), reservado_em: new Date().toISOString() })
      await ciclo()
      expect((await unico(A)).estado).toBe('enviando')
      expect(mockProvider.sendText).not.toHaveBeenCalled()
    })
    test('processo lento que perdeu a reserva não consegue enviar', async () => {
      const { a } = await vencido()
      mockProvider.sendText.mockImplementation(async (_t, _x, o) => {
        await mudarAcomp(a.id, { lease_ate: new Date(Date.now() - 1000).toISOString() })
        await o.beforeRequest()
        throw new Error('não deveria')
      })
      await ciclo()
      expect((await unico(A)).requisicao_em).toBeNull()
    })
  })

  describe('concorrência', () => {
    test('20 processos disputando o MESMO vencido: um envio', async () => {
      const { a } = await vencido()
      const horario = await fatos.contextoDeHorario(A.id)
      const participantes = await fatos.participantes(A.id)
      const linha = await unico(A)
      const rs = await Promise.all(Array.from({ length: 20 }, () => processarVencido(linha, { horario, participantes, io })))
      expect(rs.filter((r) => r.resultado === 'enviado')).toHaveLength(1)
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
      expect((await unico(A)).id).toBe(a.id)
    })
    test('10 inícios simultâneos do mesmo orçamento: um acompanhamento', async () => {
      await ligar(A)
      const conv = await novaConversa(A)
      const { op, m } = await orcamento(A, conv, { ha: HORA })
      const det = require('../services/followup/deteccaoService')
      const horario = await fatos.contextoDeHorario(A.id)
      const config = await gate.lerConfig(A.id)
      const rs = await Promise.all(Array.from({ length: 10 }, () => det.iniciar({ company_id: A.id, op, mensagem: m, config, horario, usuarioNome: 'João' })))
      expect(rs.filter((r) => r.acao === 'criado')).toHaveLength(1)
      await unico(A)
    })
    test('8 orçamentos simultâneos do mesmo cliente: um ativo', async () => {
      await ligar(A)
      const conv = await novaConversa(A)
      const det = require('../services/followup/deteccaoService')
      const horario = await fatos.contextoDeHorario(A.id)
      const config = await gate.lerConfig(A.id)
      const os = []
      for (let i = 0; i < 8; i += 1) os.push(await orcamento(A, conv, { ha: HORA - i * MIN }))
      await Promise.all(os.map(({ op, m }) => det.iniciar({ company_id: A.id, op, mensagem: m, config, horario, usuarioNome: 'João' })))
      const l = await acomps(A)
      expect(l.filter((a) => a.estado === 'programado')).toHaveLength(1)
      expect(l.find((a) => a.estado === 'programado').operacao_id).toBe(os[7].op.id)
    })
    test('cancelar na tela × enviar ao mesmo tempo: nunca os dois', async () => {
      for (let i = 0; i < 6; i += 1) {
        await banco.limpar()
        A = await montarEmpresa(`Loja C${i}`)
        process.env.FOLLOWUP_ENVIO_REAL_COMPANY_IDS = String(A.id)
        gate._cache.clear(); fusoCache.clear(); invalidateOrcamentoWmCache()
        mockProvider.sendText.mockClear()
        await vencido()
        const linha = await unico(A)
        const horario = await fatos.contextoDeHorario(A.id)
        const participantes = await fatos.participantes(A.id)
        const [envio, tela] = await Promise.all([processarVencido(linha, { horario, participantes, io }), api(A, A.joao).post(`/${linha.id}/cancelar`)])
        const fim = await unico(A)
        expect([200, 409]).toContain(tela.status)
        if (tela.status === 200) { expect(fim.estado).toBe('cancelado_manual'); expect(mockProvider.sendText).not.toHaveBeenCalled() } else expect(envio.resultado).toBe('enviado')
      }
    }, 30000)
    test.each([['observacao', null], ['real', null], ['real', 'fora']])('reprogramado na tela enquanto o disparo decidia (%s/%s): o novo prazo vale, nada sai', async (modo, fora) => {
      await vencido({ config: { modo } })
      const linha = await unico(A)
      const novo = new Date(Date.now() + 5 * HORA).toISOString()
      const horario = await fatos.contextoDeHorario(A.id)
      if (fora) horario.expediente = regras.montarExpediente({ horarioInicio: '00:00', horarioFim: '00:01', diasSemanaDesativados: [] }, TZ)
      const base = mockProvider.getChatMessages.getMockImplementation()
      mockProvider.getChatMessages.mockImplementation(async (...a) => { await mudarAcomp(linha.id, { programado_para: novo }); return base(...a) })
      if (fora) await mudarAcomp(linha.id, { programado_para: novo })
      await processarVencido(linha, { horario, participantes: await fatos.participantes(A.id), io })
      const d = await unico(A)
      expect(d.estado).toBe('programado')
      expect(regras.toMs(d.programado_para)).toBe(Date.parse(novo))
      expect(mockProvider.sendText).not.toHaveBeenCalled()
    })
    test('desligar a empresa × enviar ao mesmo tempo: desligado não envia depois', async () => {
      await vencido()
      const linha = await unico(A)
      const horario = await fatos.contextoDeHorario(A.id)
      const participantes = await fatos.participantes(A.id)
      await Promise.all([processarVencido(linha, { horario, participantes, io }), api(A, A.admin).put('/config', { ativo: false })])
      const total = mockProvider.sendText.mock.calls.length
      await ciclo()
      expect(mockProvider.sendText).toHaveBeenCalledTimes(total)
      expect(['enviado', 'cancelado_sistema', 'programado']).toContain((await unico(A)).estado)
    })
    test('ciclos sobrepostos no mesmo processo: o segundo é pulado', async () => {
      await vencido()
      const [r1, r2] = await Promise.all([ciclo(), ciclo()])
      expect([r1.pulado, r2.pulado].filter(Boolean)).toHaveLength(1)
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    })
    test('avisos simultâneos da mesma resposta: um só', async () => {
      const { conv } = await vencido()
      await msg(conv, { direcao: 'in', ha: MIN })
      const { cancelarPorResposta, notificarResposta } = require('../services/followup/avaliacaoService')
      const a = await cancelarPorResposta(await unico(A), { id: 1, texto: 'ok', criado_em: semFuso(Date.now()) }, null)
      await mudarAcomp(a.id, { resposta_notificada_em: null })
      emitidos = []
      await Promise.all(Array.from({ length: 5 }, () => notificarResposta(a, { texto: 'ok' }, io)))
      expect(emitidos.filter((e) => e.ev === 'followup:resposta')).toHaveLength(1)
    })
    test('o banco recusa orçamento anterior à ativação e atendente fora, mesmo chamado direto', async () => {
      await ligar(A, { ativadoHa: HORA, participa: [A.joao] })
      const conv = await novaConversa(A)
      const velho = await orcamento(A, conv, { ha: 2 * HORA })
      const novo = await orcamento(A, conv, { ha: 30 * MIN })
      const daMaria = await orcamento(A, conv, { ha: 30 * MIN, usuario: A.maria })
      const { rpc } = require('../config/supabase')
      const p = (o, u, extra = {}) => ({ p_company_id: A.id, p: { operacao_id: o.op.id, conversa_id: conv.id, usuario_id: u.id, whatsapp_instance_id: 7, contato_chave: 'x', numero_orcamento: o.numero, mensagem_orcamento_id: o.m.id, enviado_em: new Date(regras.toMs(o.m.criado_em)).toISOString(), programado_para: new Date(Date.now() + HORA).toISOString(), modo: 'real', ...extra } })
      expect((await rpc('followup_iniciar', p(velho, A.joao))).data.acao).toBe('antigo')
      expect((await rpc('followup_iniciar', p(novo, A.joao, { enviado_em: new Date(Date.now() - 2 * HORA).toISOString() }))).data.acao).toBe('antigo')
      expect((await rpc('followup_iniciar', p(daMaria, A.maria))).data.acao).toBe('atendente_inativo')
      expect((await rpc('followup_iniciar', { ...p(novo, A.joao), p_company_id: B.id })).data.acao).toBe('desligado')
      expect(await acomps(A)).toHaveLength(0)
    })
    ;(PG ? test : test.skip)('[Postgres] a reserva do mesmo número é serializada: a 2ª espera a 1ª e respeita o espaçamento', async () => {
      await ligar(A, { intervalo_envio_seg: 60 })
      for (let i = 0; i < 2; i += 1) await orcamento(A, await novaConversa(A), { ha: HORA })
      await ciclo()
      const [a1, a2] = await acomps(A)
      await vencer(a1); await vencer(a2)
      const c1 = await banco.pool.connect()
      const c2 = await banco.pool.connect()
      const reservar = (c, a) => c.query('SELECT followup_reservar($1, $2, $3, 300, $4) AS r', [A.id, a.id, crypto.randomUUID(), new Date(Date.now() - HORA).toISOString()])
      try {
        await c1.query('BEGIN')
        expect((await reservar(c1, a1)).rows[0].r).toBe('ok')
        await c2.query("SET statement_timeout = '400ms'")
        await expect(reservar(c2, a2)).rejects.toThrow(/statement timeout|tempo/i)
        await c1.query('COMMIT')
        expect((await reservar(c2, a2)).rows[0].r).toBe('intervalo')
      } finally {
        await c2.query('RESET statement_timeout').catch(() => {})
        c1.release(); c2.release()
      }
    })
    ;(PG ? test : test.skip)('[Postgres] 6 envios simultâneos no mesmo número respeitam o espaçamento', async () => {
      await ligar(A, { intervalo_envio_seg: 60 })
      for (let i = 0; i < 6; i += 1) await orcamento(A, await novaConversa(A), { ha: HORA })
      await ciclo()
      for (const a of await acomps(A)) await vencer(a)
      const horario = await fatos.contextoDeHorario(A.id)
      const participantes = await fatos.participantes(A.id)
      await Promise.all((await acomps(A)).map((a) => processarVencido(a, { horario, participantes, io })))
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    })
  })

  describe('depois do envio', () => {
    test('resposta é registrada uma vez e o vendedor é avisado', async () => {
      const { conv } = await vencido()
      await ciclo()
      const r = await msg(conv, { direcao: 'in', texto: 'Sim', em: Date.now() + 1000 })
      await ciclo()
      await ciclo()
      const a = await unico(A)
      expect(a.estado).toBe('enviado')
      expect(Number(a.resposta_mensagem_id)).toBe(r.id)
      const avisos = emitidos.filter((e) => e.ev === 'followup:resposta')
      expect(avisos).toHaveLength(1)
      expect(avisos[0].payload).toMatchObject({ apos_followup: true, previa: 'Sim' })
    })
    test('empresa desligada depois do envio ainda registra a resposta (e não envia nada)', async () => {
      const { conv } = await vencido()
      await ciclo()
      await api(A, A.admin).put('/config', { ativo: false })
      await msg(conv, { direcao: 'in', texto: 'ok', em: Date.now() + 1000 })
      await ciclo()
      expect((await unico(A)).resposta_em).not.toBeNull()
    })
    test('não há segundo follow-up para o mesmo orçamento, mesmo dias depois', async () => {
      await vencido()
      await ciclo()
      await ciclo(() => new Date(Date.now() + 3 * 24 * HORA))
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
      await unico(A)
    })
  })
})

// ===========================================================================
describe('transparência: o follow-up não altera o atendimento', () => {
  async function conversaComFollowup() {
    await ligar(A)
    const conv = await novaConversa(A)
    const humana = await msg(conv, { texto: 'Segue o orçamento', ha: 5 * HORA, autor: A.joao.id })
    const fu = await msg(conv, { texto: marcador.assinarFollowup('Conseguiu analisar o orçamento?'), ha: HORA })
    await banco.inserir('followup_acompanhamentos', { company_id: A.id, conversa_id: conv.id, usuario_id: A.joao.id, canal_chave: 7, contato_chave: 'x1', numero_orcamento: '1', enviado_em: new Date(Date.now() - 5 * HORA).toISOString(), programado_para: new Date(Date.now() - HORA).toISOString(), expira_em: new Date(Date.now() + HORA).toISOString(), carencia_min: 10, modo: 'real', estado: 'enviado', followup_enviado_em: new Date(Date.now() - HORA).toISOString(), mensagem_followup_id: fu.id })
    return { conv, humana, fu }
  }
  test('"última mensagem" enxerga a anterior', async () => {
    const { conv, humana, fu } = await conversaComFollowup()
    const mapa = new Map([[conv.id, { conversa_id: conv.id, direcao: 'out', criado_em: fu.criado_em, texto: fu.texto, autor_usuario_id: null }]])
    await ignorarFollowups(A.id, mapa)
    expect(mapa.get(conv.id)).toMatchObject({ direcao: 'out', criado_em: humana.criado_em, texto: 'Segue o orçamento', autor_usuario_id: A.joao.id })
  })
  test('corrida: cliente escreveu no mesmo instante → continua aguardando atendente', async () => {
    const { conv, fu } = await conversaComFollowup()
    await msg(conv, { direcao: 'in', texto: 'ok', ha: HORA + 1000 })
    const mapa = new Map([[conv.id, { direcao: 'out', criado_em: fu.criado_em, texto: fu.texto }]])
    await ignorarFollowups(A.id, mapa)
    expect(mapa.get(conv.id)).toMatchObject({ direcao: 'in', texto: 'ok' })
  })
  test('o vendedor falou depois do follow-up: nada é trocado', async () => {
    const { conv } = await conversaComFollowup()
    const m = await msg(conv, { texto: 'oi', ha: MIN, autor: A.joao.id })
    const mapa = new Map([[conv.id, { direcao: 'out', criado_em: m.criado_em, texto: 'oi' }]])
    await ignorarFollowups(A.id, mapa)
    expect(mapa.get(conv.id)).toMatchObject({ texto: 'oi', criado_em: m.criado_em })
  })
  test('restaurarClienteAguardando (Supervisão, pendências, jobs) também o ignora', async () => {
    const { restaurarClienteAguardando } = require('../services/disponibilidade/ultimaMensagem')
    const { conv, humana, fu } = await conversaComFollowup()
    const mapa = await restaurarClienteAguardando(A.id, new Map([[conv.id, { direcao: 'out', criado_em: fu.criado_em }]]))
    expect(mapa.get(conv.id).criado_em).toBe(humana.criado_em)
  })
  test('métricas filtram o follow-up só em empresa que configurou', async () => {
    await ligar(A)
    const q = { or: jest.fn(() => 'filtrada') }
    expect((await semFollowup(A.id))(q)).toBe('filtrada')
    expect(q.or).toHaveBeenCalledWith(marcador.FILTRO_SEM_FOLLOWUP)
    expect((await semFollowup(B.id))('intacta')).toBe('intacta')
  })
  test('eco do follow-up não marca "aguardando cliente"', async () => {
    const { tryMarkWaitingAfterHumanOutbound } = require('../services/absenceFinalizationService')
    const { conv } = await conversaComFollowup()
    const r = await tryMarkWaitingAfterHumanOutbound({ company_id: A.id, conversa_id: conv.id, texto: marcador.assinarFollowup('Conseguiu analisar?'), criado_em: new Date().toISOString() })
    expect(r).toEqual({ marked: false, reason: 'followup_automatico' })
  })
  test('alerta de cliente sem resposta enxerga a mensagem anterior', async () => {
    const { fetchUltimaMensagem } = require('../services/atendimentoSemResposta/stateStore')
    const { conv, humana } = await conversaComFollowup()
    if (typeof fetchUltimaMensagem === 'function') expect((await fetchUltimaMensagem(A.id, conv.id)).id).toBe(humana.id)
  })
})

// ===========================================================================
describe('API', () => {
  async function comAcompanhamentos() {
    await ligar(A)
    const c1 = await novaConversa(A)
    const c2 = await novaConversa(A)
    await orcamento(A, c1, { ha: HORA })
    await orcamento(A, c2, { ha: HORA, usuario: A.maria })
    await ciclo()
    const l = await acomps(A)
    return { doJoao: l.find((a) => a.usuario_id === A.joao.id), daMaria: l.find((a) => a.usuario_id === A.maria.id), c1, c2 }
  }

  test('sem login 401; módulo de orçamento desligado 403', async () => {
    expect((await request(app).get('/api/followup')).status).toBe(401)
    await banco.atualizar('wm_orcamento_integracoes', { company_id: A.id }, { ativo: false })
    invalidateOrcamentoWmCache()
    expect((await api(A, A.admin).get('/')).status).toBe(403)
  })
  test('estado: desligado por padrão e em observação', async () => {
    const r = await api(A, A.admin).get('/')
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ instalado: true, config: { ativo: false, modo: 'observacao', espera_min: 240 }, permissoes: { configurar: true, ver_empresa: true }, participantes_ativos: 0 })
    expect(r.body.horario.aberto).toBe(true)
  })
  test('migration ausente: estado 200 com instalado=false; demais 503', async () => {
    banco.estado.tabelasAusentes = true
    expect((await api(A, A.admin).get('/')).body.instalado).toBe(false)
    expect((await api(A, A.admin).get('/painel')).status).toBe(503)
    expect((await api(A, A.admin).put('/config', { espera_min: 60 })).status).toBe(503)
    expect((await api(A, A.joao).get('/avisos')).body).toEqual({ itens: [] })
  })
  test('configurar é só de admin; atendente vê, mas não altera', async () => {
    expect((await api(A, A.joao).get('/')).body.permissoes).toEqual({ configurar: false, ver_empresa: false })
    for (const r of [await api(A, A.joao).put('/config', { ativo: true }), await api(A, A.joao).put('/atendentes', { ids: [A.joao.id] }), await api(A, A.joao).get('/atendentes')]) expect(r.status).toBe(403)
    expect(await banco.ler('followup_config')).toHaveLength(0)
  })
  test('permissão retirada do usuário vale na hora', async () => {
    await banco.inserir('usuario_permissoes', { usuario_id: A.joao.id, company_id: A.id, permissao_codigo: 'followup.ver', concedido: false })
    expect((await api(A, A.joao).get('/')).status).toBe(403)
    expect((await api(A, A.joao).get('/painel')).status).toBe(403)
  })
  test('salvar, ativar e persistir', async () => {
    const r = await api(A, A.admin).put('/config', { ativo: true, espera_min: 120, mensagem: 'Oi {primeiro_nome_cliente}!', somente_horario_comercial: false, modo: 'real' })
    expect(r.body.config).toMatchObject({ ativo: true, espera_min: 120, mensagem: 'Oi {primeiro_nome_cliente}!', somente_horario_comercial: false, modo: 'real', modo_efetivo: 'real' })
    expect(r.body.config.ativado_em).toBeTruthy()
    const marco = r.body.config.ativado_em
    expect((await api(A, A.admin).put('/config', { ativo: true, espera_min: 90 })).body.config).toMatchObject({ espera_min: 90, ativado_em: marco })
  })
  test.each([
    [{ espera_min: 4 }], [{ espera_min: 10081 }], [{ espera_min: 1.5 }], [{ espera_min: 'abc' }], [{ espera_min: null }], [{ limite_diario: 0 }], [{ intervalo_envio_seg: 1 }],
    [{ carencia_vendedor_min: -1 }], [{ modo: 'x' }], [{ ativo: 'sim' }], [{ somente_horario_comercial: 1 }], [{ mensagem: 'Oi {nome}' }], [{ mensagem: 5 }], [{ mensagem: 'x'.repeat(1001) }],
  ])('configuração inválida %j → 400 e nada gravado', async (b) => {
    expect((await api(A, A.admin).put('/config', b)).status).toBe(400)
    expect(await banco.ler('followup_config')).toHaveLength(0)
  })
  test.each([['*', true], ['todas', true], [' 5, * ', true], ['', false], ['9999', false], ['*abc', false]])('liberação do servidor "%s" → %s', (valor, esperado) => {
    process.env.FOLLOWUP_ENVIO_REAL_COMPANY_IDS = valor
    expect(gate.envioRealLiberado(A.id)).toBe(esperado)
  })
  test('com * a empresa escolhe o envio real na tela e envia; a que não escolheu continua em observação', async () => {
    process.env.FOLLOWUP_ENVIO_REAL_COMPANY_IDS = '*'
    await ligar(A, { modo: 'observacao' })
    await ligar(B, { modo: 'observacao' })
    expect((await api(A, A.admin).put('/config', { modo: 'real' })).status).toBe(200)
    expect((await api(B, B.admin).get('')).body.envio_real_liberado).toBe(true)
    for (const e of [A, B]) await orcamento(e, await novaConversa(e), { ha: HORA })
    await ciclo()
    for (const a of [...(await acomps(A)), ...(await acomps(B))]) await vencer(a)
    await ciclo()
    expect((await unico(A)).estado).toBe('enviado')
    expect((await unico(B)).estado).toBe('simulado')
    expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
  })
  test('modo real sem liberação do servidor: 409', async () => {
    process.env.FOLLOWUP_ENVIO_REAL_COMPANY_IDS = ''
    const r = await api(A, A.admin).put('/config', { modo: 'real' })
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('ENVIO_REAL_BLOQUEADO')
  })
  test('company_id do corpo é ignorado', async () => {
    await api(A, A.admin).put('/config', { company_id: B.id, ativo: true })
    expect((await banco.ler('followup_config')).map((c) => c.company_id)).toEqual([A.id])
  })
  test('atendentes: só os da empresa e ativos; a lista substitui a anterior', async () => {
    expect((await api(A, A.admin).put('/atendentes', { ids: [B.joao.id] })).status).toBe(400)
    expect((await api(A, A.admin).put('/atendentes', { ids: 'x' })).status).toBe(400)
    await api(A, A.admin).put('/atendentes', { ids: [A.joao.id, A.maria.id] })
    const r = await api(A, A.admin).put('/atendentes', { ids: [A.maria.id] })
    expect(r.body.atendentes.filter((x) => x.ativo).map((x) => x.id)).toEqual([A.maria.id])
    expect((await api(A, A.admin).put('/atendentes', { ids: [] })).body.atendentes.some((x) => x.ativo)).toBe(false)
  })
  test('prévia usa dados reais quando há e valida variáveis', async () => {
    expect((await api(A, A.admin).post('/previa', { mensagem: '' })).body).toMatchObject({ texto: expect.stringContaining('Olá, Maria!'), exemplo_real: false })
    await comAcompanhamentos()
    const r = await api(A, A.admin).post('/previa', { mensagem: '{nome_cliente} {valor_orcamento}x' })
    expect(r.body).toMatchObject({ texto: 'Carlos Lima R$ 1.250,50x', exemplo_real: true })
    expect((await api(A, A.admin).post('/previa', { mensagem: '{x}' })).status).toBe(400)
  })

  describe('isolamento', () => {
    test('atendente só vê e só mexe nos próprios; gestor vê todos', async () => {
      const { doJoao, daMaria } = await comAcompanhamentos()
      const j = await api(A, A.joao).get('/painel')
      expect(j.body.itens.map((i) => i.id)).toEqual([doJoao.id])
      expect(j.body.indicadores.programados).toBe(1)
      expect((await api(A, A.admin).get('/painel')).body.itens).toHaveLength(2)
      for (const r of [await api(A, A.joao).get(`/${daMaria.id}`), await api(A, A.joao).post(`/${daMaria.id}/cancelar`), await api(A, A.joao).post(`/${daMaria.id}/reprogramar`, { programado_para: new Date(Date.now() + HORA).toISOString() })]) expect(r.status).toBe(404)
      expect((await banco.ler('followup_acompanhamentos', { id: daMaria.id }))[0].estado).toBe('programado')
    })
    test('admin de OUTRA empresa: 404 em tudo, lista vazia, indicadores zerados', async () => {
      const { doJoao } = await comAcompanhamentos()
      await ligar(B)
      const outro = api(B, B.admin)
      expect((await outro.get('/painel')).body).toMatchObject({ itens: [], indicadores: { total: 0, programados: 0 } })
      for (const r of [await outro.get(`/${doJoao.id}`), await outro.post(`/${doJoao.id}/cancelar`), await outro.post(`/${doJoao.id}/reprogramar`, { programado_para: new Date(Date.now() + HORA).toISOString() })]) expect(r.status).toBe(404)
      await outro.post('/avisos/vistos', { ids: [doJoao.id] })
      expect((await banco.ler('followup_acompanhamentos', { id: doJoao.id }))[0]).toMatchObject({ estado: 'programado', resposta_vista_em: null })
    })
    test('ids malformados: 404, nunca 500', async () => {
      await ligar(A)
      for (const id of ['abc', '0', '-1', '1.5', '99999999']) expect((await api(A, A.admin).get(`/${id}`)).status).toBe(404)
    })
  })

  test('cancelar: muda uma vez, registra quem, e a segunda vez é 409', async () => {
    const { doJoao } = await comAcompanhamentos()
    expect((await api(A, A.joao).post(`/${doJoao.id}/cancelar`)).status).toBe(200)
    expect((await banco.ler('followup_acompanhamentos', { id: doJoao.id }))[0]).toMatchObject({ estado: 'cancelado_manual', encerrado_por: A.joao.id })
    expect((await api(A, A.joao).post(`/${doJoao.id}/cancelar`)).status).toBe(409)
    const d = await api(A, A.joao).get(`/${doJoao.id}`)
    expect(d.body.eventos.map((e) => e.tipo)).toEqual(['programado', 'cancelado_manual'])
    expect(d.body.eventos[1].autor).toBe('João Silva')
    await ciclo()
    expect((await banco.ler('followup_acompanhamentos', { id: doJoao.id }))[0].estado).toBe('cancelado_manual')
  })
  test('reprogramar: grava, valida e não aceita depois de mudar', async () => {
    const { doJoao } = await comAcompanhamentos()
    const alvo = new Date(Date.now() + 26 * HORA).toISOString()
    const r = await api(A, A.joao).post(`/${doJoao.id}/reprogramar`, { programado_para: alvo })
    expect(r.status).toBe(200)
    expect(regras.toMs((await banco.ler('followup_acompanhamentos', { id: doJoao.id }))[0].programado_para)).toBe(Date.parse(r.body.programado_para))
    for (const programado_para of [undefined, 'x', new Date(Date.now() - HORA).toISOString(), new Date(Date.now() + 31 * 24 * HORA).toISOString(), 5]) {
      expect((await api(A, A.joao).post(`/${doJoao.id}/reprogramar`, { programado_para })).status).toBe(400)
    }
    await api(A, A.joao).post(`/${doJoao.id}/cancelar`)
    expect((await api(A, A.joao).post(`/${doJoao.id}/reprogramar`, { programado_para: alvo })).status).toBe(409)
  })
  test('reprogramar para fora do expediente ajusta para a próxima abertura', async () => {
    const { doJoao } = await comAcompanhamentos()
    await banco.atualizar('ia_config', { company_id: A.id }, { config: { chatbot_triage: { horarioInicio: '08:00', horarioFim: '18:00', diasSemanaDesativados: [], timezone: TZ } } })
    fusoCache.clear()
    const d = new Date(Date.now() + 30 * HORA)
    d.setUTCHours(6, 0, 0, 0) // 03:00 BRT
    const r = await api(A, A.joao).post(`/${doJoao.id}/reprogramar`, { programado_para: d.toISOString() })
    expect(r.body.ajustado).toBe(true)
    expect(new Date(r.body.programado_para).getUTCHours()).toBe(11) // 08:00 BRT
  })

  test('indicadores batem exatamente com as linhas; taxa só com base real', async () => {
    await ligar(A)
    const vazio = await api(A, A.admin).get('/painel')
    expect(vazio.body.indicadores).toMatchObject({ em_acompanhamento: 0, enviados: 0, taxa_resposta: null })
    const agora = Date.now()
    const novo = (estado, extra = {}, i = 0) => banco.inserir('followup_acompanhamentos', { company_id: A.id, usuario_id: A.joao.id, canal_chave: 7, contato_chave: `c${i}-${estado}`, numero_orcamento: '1', enviado_em: new Date(agora - 2 * 24 * HORA).toISOString(), programado_para: new Date(agora + HORA).toISOString(), expira_em: new Date(agora + 25 * HORA).toISOString(), carencia_min: 10, modo: 'real', estado, ...extra })
    const enviadoEm = new Date(agora - 24 * HORA).toISOString()
    await novo('programado'); await novo('enviando', {}, 1)
    await novo('enviado', { followup_enviado_em: enviadoEm })
    await novo('enviado', { followup_enviado_em: enviadoEm, resposta_em: new Date(agora - 20 * HORA).toISOString() }, 1)
    await novo('enviado', { followup_enviado_em: enviadoEm, resposta_em: new Date(agora - HORA).toISOString() }, 2)
    await novo('incerto', { followup_enviado_em: enviadoEm }); await novo('falhou'); await novo('simulado')
    await novo('respondido', { resposta_em: enviadoEm }); await novo('cancelado_manual'); await novo('cancelado_retomada'); await novo('cancelado_sistema'); await novo('substituido'); await novo('expirado')
    await novo('enviado', { enviado_em: new Date(agora - 60 * 24 * HORA).toISOString(), followup_enviado_em: new Date(agora - 60 * 24 * HORA).toISOString() }, 9) // fora do período
    const { indicadores: i, itens, paginacao } = (await api(A, A.admin).get('/painel?periodo=30')).body
    expect(i).toMatchObject({ em_acompanhamento: 4, programados: 2, aguardando_resposta: 2, enviados: 3, respondidos_apos: 2, taxa_resposta: 66.7, falhas: 1, incertos: 1, simulados: 1, cancelados_resposta: 1, cancelados_manual: 1, cancelados_retomada: 1, cancelados_sistema: 1, substituidos: 1, expirados: 1, total: 15 })
    expect(paginacao.total).toBe(14)
    expect(itens).toHaveLength(14)
    const grupo = async (g) => (await api(A, A.admin).get(`/painel?grupo=${g}`)).body.paginacao.total
    expect(await grupo('enviados')).toBe(i.enviados)
    expect(await grupo('programados')).toBe(i.programados)
    expect(await grupo('falhas')).toBe(i.falhas + i.incertos)
    expect(await grupo('cancelados')).toBe(5)
    expect(await grupo('respondidos')).toBe(3)
    expect((await api(A, A.admin).get('/painel?periodo=90')).body.indicadores.enviados).toBe(4)
  })
  test('lista traz tudo que a tela mostra e a próxima ação', async () => {
    const { c1 } = await comAcompanhamentos()
    const [i] = (await api(A, A.joao).get('/painel?grupo=programados')).body.itens
    expect(i).toMatchObject({ conversa_id: c1.id, cliente: 'Carlos Lima', vendedor: 'João Silva', valor: 1250.5, estado: 'programado', pode_alterar: true, proxima_acao: { tipo: 'enviar' } })
    expect(i.telefone).toBe(c1.telefone)
    expect(JSON.stringify(i)).not.toMatch(/lease|token|contato_chave/)
  })
  test('busca por cliente e número; caracteres de filtro não quebram', async () => {
    const { doJoao } = await comAcompanhamentos()
    const busca = async (q) => (await api(A, A.admin).get(`/painel?busca=${encodeURIComponent(q)}`))
    expect((await busca(doJoao.numero_orcamento)).body.itens.map((i) => i.id)).toEqual([doJoao.id])
    expect((await busca('carlos')).body.itens).toHaveLength(2)
    for (const q of ["'); drop", 'a,b.eq.1', '%', '*', '(x)', '\\']) expect((await busca(q)).status).toBe(200)
  })

  describe('vincular envio (PDF/imagem)', () => {
    async function pendente(extra = {}) {
      await ligar(A)
      const conv = await novaConversa(A)
      const { op } = await orcamento(A, conv, { ha: HORA, enviar: false, ...extra })
      const pdf = await msg(conv, { texto: '(arquivo)', tipo: 'arquivo', nome_arquivo: 'proposta.pdf', ha: 50 * MIN, autor: A.joao.id })
      return { conv, op, pdf }
    }
    test('lista o pendente, oferece as mensagens e inicia pelo horário da mensagem escolhida', async () => {
      const { conv, op, pdf } = await pendente()
      await msg(conv, { texto: 'segue', ha: 49 * MIN, autor: A.joao.id })
      await ciclo()
      expect(await acomps(A)).toHaveLength(0)
      expect((await api(A, A.joao).get('/painel')).body.indicadores.pendentes_vinculo).toBe(1)
      expect((await api(A, A.joao).get('/pendentes')).body.itens[0]).toMatchObject({ operacao_id: op.id, conversa_id: conv.id, cliente: 'Carlos Lima' })
      const c = await api(A, A.joao).get(`/pendentes/${op.id}/mensagens`)
      expect(c.body.mensagens[0]).toMatchObject({ id: pdf.id, arquivo: 'proposta.pdf' })
      expect((await api(A, A.joao).post(`/pendentes/${op.id}/vincular`, { mensagem_id: pdf.id })).status).toBe(200)
      const a = await unico(A)
      expect(a).toMatchObject({ estado: 'programado', vinculo: 'manual' })
      expect(regras.toMs(a.enviado_em)).toBe(regras.toMs(pdf.criado_em))
      expect((await api(A, A.joao).post(`/pendentes/${op.id}/vincular`, { mensagem_id: pdf.id })).status).toBe(404)
      await unico(A)
    })
    test('cliente já tinha respondido: cancela na volta seguinte, sem enviar', async () => {
      const { conv, op, pdf } = await pendente()
      await msg(conv, { direcao: 'in', texto: 'adorei', ha: 10 * MIN })
      await api(A, A.joao).post(`/pendentes/${op.id}/vincular`, { mensagem_id: pdf.id })
      await ciclo()
      expect((await unico(A)).estado).toBe('respondido')
    })
    test.each([
      ['de outra conversa', async () => msg(await novaConversa(A), { tipo: 'arquivo', ha: MIN })],
      ['de outra empresa', async () => msg(await novaConversa(B), { tipo: 'arquivo', ha: MIN })],
      ['recebida do cliente', async (x) => msg(x.conv, { direcao: 'in', tipo: 'arquivo', ha: MIN })],
      ['com erro de envio', async (x) => msg(x.conv, { tipo: 'arquivo', status: 'erro', ha: MIN })],
      ['ainda pendente', async (x) => msg(x.conv, { tipo: 'arquivo', status: 'pending', ha: MIN })],
      ['apagada', async (x) => msg(x.conv, { tipo: 'arquivo', apagada_para_todos: true, ha: MIN })],
      ['anterior ao orçamento', async (x) => msg(x.conv, { tipo: 'arquivo', ha: 5 * HORA })],
      ['nota interna', async (x) => msg(x.conv, { direcao: 'interna', ha: MIN })],
      ['reação', async (x) => msg(x.conv, { tipo: 'reaction', ha: MIN })],
    ])('mensagem %s é recusada', async (_n, criar) => {
      const x = await pendente()
      const m = await criar(x)
      expect((await api(A, A.joao).post(`/pendentes/${x.op.id}/vincular`, { mensagem_id: m.id })).status).toBe(409)
      expect(await acomps(A)).toHaveLength(0)
    })
    test('orçamento de outro vendedor ou de outra empresa: 404', async () => {
      const { op, pdf } = await pendente()
      await ligar(B)
      expect((await api(A, A.maria).get(`/pendentes/${op.id}/mensagens`)).status).toBe(404)
      expect((await api(A, A.maria).post(`/pendentes/${op.id}/vincular`, { mensagem_id: pdf.id })).status).toBe(404)
      expect((await api(B, B.admin).post(`/pendentes/${op.id}/vincular`, { mensagem_id: pdf.id })).status).toBe(404)
      expect((await api(A, A.joao).post('/pendentes/nao-e-uuid/vincular', { mensagem_id: 1 })).status).toBe(404)
    })
    test('desligado: não vincula', async () => {
      const { op, pdf } = await pendente()
      await api(A, A.admin).put('/config', { ativo: false })
      expect((await api(A, A.joao).post(`/pendentes/${op.id}/vincular`, { mensagem_id: pdf.id })).status).toBe(409)
    })
  })

  test('avisos: aparecem para o vendedor até serem vistos, e só para ele', async () => {
    const { c1, doJoao } = await comAcompanhamentos()
    await msg(c1, { direcao: 'in', texto: 'Sim', ha: MIN })
    await ciclo()
    expect((await api(A, A.joao).get('/avisos')).body.itens).toMatchObject([{ acompanhamento_id: doJoao.id, conversa_id: c1.id, apos_followup: false }])
    expect((await api(A, A.maria).get('/avisos')).body.itens).toEqual([])
    await api(A, A.maria).post('/avisos/vistos', { ids: [doJoao.id] })
    expect((await api(A, A.joao).get('/avisos')).body.itens).toHaveLength(1)
    await api(A, A.joao).post('/avisos/vistos', { ids: [doJoao.id, 'x', -1] })
    expect((await api(A, A.joao).get('/avisos')).body.itens).toHaveLength(0)
  })
})

// ===========================================================================
describe('segunda auditoria', () => {
  async function pronto({ config = {}, conversa = {}, orc = {}, emp = A } = {}) {
    await ligar(emp, config)
    const conv = await novaConversa(emp, conversa)
    const o = await orcamento(emp, conv, { ha: 5 * HORA, ...orc })
    await ciclo()
    const a = (await acomps(emp))[0]
    await vencer(a)
    return { conv, ...o, a: (await acomps(emp))[0] }
  }
  const eviar500 = async (_t, _x, o) => { await o.beforeRequest(); return { ok: false, error: 'HTTP 500', httpStatus: 500 } }
  const followups = async (conv) => (await banco.ler('mensagens', { conversa_id: conv.id })).filter((m) => marcador.ehFollowup(m.texto))

  describe('A1 — prazo absoluto', () => {
    const exp = regras.montarExpediente({ horarioInicio: '08:30', horarioFim: '17:30', diasSemanaDesativados: [0, 6] }, TZ)
    const brt = (d, h) => new Date(`${d}T${h}:00-03:00`)
    const expira = (d, h, somente = true) => regras.calcularExpiracao(brt(d, h), { somenteHorarioComercial: somente, expediente: exp }).toISOString()
    test('24 h; se cair fora do expediente, 2 h depois da próxima abertura', () => {
      expect(expira('2026-12-01', '10:00')).toBe(brt('2026-12-02', '10:00').toISOString())
      expect(expira('2026-12-04', '17:00')).toBe(brt('2026-12-07', '10:30').toISOString()) // sexta → segunda
      expect(expira('2026-12-04', '17:00', false)).toBe(brt('2026-12-05', '17:00').toISOString())
      expect(regras.calcularExpiracao(brt('2026-12-01', '10:00'), { somenteHorarioComercial: true, expediente: regras.montarExpediente({ diasSemanaDesativados: [0, 1, 2, 3, 4, 5, 6] }, TZ) }).toISOString()).toBe(brt('2026-12-02', '10:00').toISOString())
    })
    test('é gravado no início e não é empurrado pelo adiamento de horário', async () => {
      const { a } = await pronto()
      expect(regras.toMs(a.expira_em)).toBeGreaterThan(Date.now())
      const brtAgora = new Date(Date.now() - 3 * HORA)
      const amanha = (brtAgora.getUTCDay() + 1) % 7
      await banco.atualizar('ia_config', { company_id: A.id }, { config: { chatbot_triage: { horarioInicio: '08:00', horarioFim: '18:00', diasSemanaDesativados: [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== amanha), timezone: TZ } } })
      fusoCache.clear()
      await mudarAcomp(a.id, { expira_em: new Date(Date.now() + 72 * HORA).toISOString() })
      const antes = (await unico(A)).expira_em
      await ciclo()
      const d = await unico(A)
      expect(d).toMatchObject({ estado: 'programado', espera_motivo: 'fora_do_horario' })
      expect(regras.toMs(d.expira_em)).toBe(regras.toMs(antes))
    })
    test('próxima abertura depois do prazo: expira em vez de ficar na fila para sempre', async () => {
      const { a } = await pronto()
      const amanha = (new Date(Date.now() - 3 * HORA).getUTCDay() + 1) % 7
      await banco.atualizar('ia_config', { company_id: A.id }, { config: { chatbot_triage: { horarioInicio: '08:00', horarioFim: '18:00', diasSemanaDesativados: [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== amanha), timezone: TZ } } })
      fusoCache.clear()
      await mudarAcomp(a.id, { expira_em: new Date(Date.now() + MIN).toISOString() })
      await ciclo()
      expect((await unico(A)).estado).toBe('expirado')
      expect(mockProvider.sendText).not.toHaveBeenCalled()
    })
    test('reprogramar na tela refaz o prazo', async () => {
      const { a } = await pronto()
      await mudarAcomp(a.id, { expira_em: new Date(Date.now() + MIN).toISOString() })
      const alvo = new Date(Date.now() + 48 * HORA)
      const r = await api(A, A.joao).post(`/${a.id}/reprogramar`, { programado_para: alvo.toISOString() })
      expect(r.status).toBe(200)
      expect(regras.toMs((await unico(A)).expira_em)).toBeGreaterThanOrEqual(regras.toMs(r.body.programado_para) + 24 * HORA)
    })
    test('o banco recusa reservar o que já passou do prazo', async () => {
      const { a } = await pronto()
      await mudarAcomp(a.id, { expira_em: new Date(Date.now() - 1000).toISOString() })
      const r = await require('../config/supabase').rpc('followup_reservar', { p_company_id: A.id, p_id: a.id, p_token: crypto.randomUUID(), p_lease_seg: 60, p_dia_inicio: new Date(Date.now() - HORA).toISOString() })
      expect(r.data).toBe('nao')
    })
  })

  describe('A2 — desligar no meio do envio e religar', () => {
    test('desligado com a reserva feita: não volta à fila, fica cancelado', async () => {
      await pronto()
      mockProvider.sendText.mockImplementation(async (_t, _x, o) => {
        await api(A, A.admin).put('/config', { ativo: false })
        await o.beforeRequest()
        throw new Error('não deveria')
      })
      await ciclo()
      expect(await unico(A)).toMatchObject({ estado: 'cancelado_sistema', motivo: 'desativado' })
    })
    test('desligado e RELIGADO com a reserva feita: a requisição antiga não sai e nada volta', async () => {
      await pronto()
      let saiu = false
      mockProvider.sendText.mockImplementation(async (_t, _x, o) => {
        await api(A, A.admin).put('/config', { ativo: false })
        await api(A, A.admin).put('/config', { ativo: true })
        await o.beforeRequest()
        saiu = true
        return { ok: true, messageId: 'X' }
      })
      await ciclo()
      whatsappNormal()
      await ciclo()
      await ciclo()
      expect(saiu).toBe(false)
      expect(await unico(A)).toMatchObject({ estado: 'cancelado_sistema', motivo: 'desativado' })
    })
    test('reserva abandonada com a empresa desligada: cancela em vez de ficar órfã', async () => {
      const { a } = await pronto()
      await mudarAcomp(a.id, { estado: 'enviando', lease_token: crypto.randomUUID(), lease_ate: new Date(Date.now() - 1000).toISOString(), reservado_em: new Date(Date.now() - HORA).toISOString() })
      await api(A, A.admin).put('/config', { ativo: false })
      await ciclo()
      expect(await unico(A)).toMatchObject({ estado: 'cancelado_sistema', motivo: 'desativado', lease_token: null })
      await api(A, A.admin).put('/config', { ativo: true })
      await ciclo()
      expect(mockProvider.sendText).not.toHaveBeenCalled()
    })
    test('programado de antes da religação, por qualquer caminho: cancela, e o banco recusa reservar', async () => {
      const { a } = await pronto()
      await banco.atualizar('followup_config', { company_id: A.id }, { ativado_em: new Date().toISOString() })
      const r = await require('../config/supabase').rpc('followup_reservar', { p_company_id: A.id, p_id: a.id, p_token: crypto.randomUUID(), p_lease_seg: 60, p_dia_inicio: new Date(Date.now() - HORA).toISOString() })
      expect(r.data).toBe('nao')
      await ciclo()
      expect(await unico(A)).toMatchObject({ estado: 'cancelado_sistema', motivo: 'desativado' })
      expect(mockProvider.sendText).not.toHaveBeenCalled()
    })
  })

  describe('A3 — nunca dois follow-ups para o mesmo cliente', () => {
    async function antigoDepoisDoNovo(mexer) {
      await ligar(A)
      const conv = await novaConversa(A)
      const antigo = await orcamento(A, conv, { ha: 6 * HORA, enviar: false })
      const pdf = await msg(conv, { texto: '(arquivo)', tipo: 'arquivo', nome_arquivo: 'proposta.pdf', ha: 5.9 * HORA, autor: A.joao.id })
      await orcamento(A, conv, { ha: 5.8 * HORA })
      await ciclo()
      const novo = await unico(A)
      await mexer(novo)
      await api(A, A.joao).post(`/pendentes/${antigo.op.id}/vincular`, { mensagem_id: pdf.id })
      const velho = (await acomps(A)).find((a) => a.operacao_id === antigo.op.id)
      expect(velho).toMatchObject({ estado: 'substituido', motivo: 'novo_orcamento' })
    }
    test('o novo já ENVIOU: vincular o antigo depois nasce substituído', async () => {
      await antigoDepoisDoNovo(async (a) => { await vencer(a); await ciclo() })
      await ciclo()
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    })
    test.each(['respondido', 'cancelado_manual', 'simulado', 'falhou', 'incerto'])('o novo terminou em "%s": idem', async (estado) => {
      await antigoDepoisDoNovo((a) => mudarAcomp(a.id, { estado, encerrado_em: new Date().toISOString() }))
      expect(mockProvider.sendText).not.toHaveBeenCalled()
    })
    test('dois orçamentos no MESMO segundo: um fica programado (nunca zero, nunca dois)', async () => {
      await ligar(A)
      const conv = await novaConversa(A)
      const em = Date.now() - HORA
      for (let i = 0; i < 2; i += 1) {
        const { op, numero } = await orcamento(A, conv, { ha: 2 * HORA, enviar: false })
        await msg(conv, { texto: resumoTexto(numero), em, autor: A.joao.id })
        expect(op.id).toBeTruthy()
      }
      await ciclo()
      await ciclo()
      expect((await acomps(A)).map((a) => a.estado).sort()).toEqual(['programado', 'substituido'])
    })
    test('depois de um enviado, orçamento NOVO (posterior) tem o seu próprio follow-up', async () => {
      const { conv } = await pronto()
      await ciclo()
      await orcamento(A, conv, { ha: 2 * MIN })
      await ciclo()
      expect((await acomps(A)).map((a) => a.estado).sort()).toEqual(['enviado', 'programado'])
    })
  })

  describe('M1/B9 — o texto do cliente só vai para quem pode ver a conversa', () => {
    const avisos = () => emitidos.filter((e) => e.ev === 'followup:resposta')
    test('vendedor sem acesso: recebe o aviso SEM o texto; o atendente da conversa recebe com', async () => {
      const { conv } = await pronto()
      await banco.atualizar('conversas', { id: conv.id }, { atendente_id: A.maria.id })
      mockPodemVer.mockImplementation(async () => [A.maria.id])
      await msg(conv, { direcao: 'in', texto: 'segredo', ha: MIN })
      await ciclo()
      expect(avisos().find((e) => e.sala === `usuario_${A.joao.id}`).payload).toMatchObject({ previa: null, destinatario: 'vendedor' })
      expect(avisos().find((e) => e.sala === `usuario_${A.maria.id}`).payload).toMatchObject({ previa: 'segredo', destinatario: 'atendente' })
      expect(mockPodemVer).toHaveBeenCalledWith(A.id, conv.id)
    })
    test('resposta em OUTRA conversa do cliente: aviso sem texto', async () => {
      const { conv } = await pronto()
      await msg(await novaConversa(A, { telefone: conv.telefone, whatsapp_instance_id: 9 }), { direcao: 'in', texto: 'segredo', ha: MIN })
      await ciclo()
      expect(avisos()).toHaveLength(1)
      expect(avisos()[0].payload.previa).toBeNull()
    })
    test('falha ao conferir o acesso: avisa, sem o texto', async () => {
      const { conv } = await pronto()
      mockPodemVer.mockRejectedValue(new Error('banco'))
      await msg(conv, { direcao: 'in', texto: 'segredo', ha: MIN })
      await ciclo()
      expect(avisos()[0].payload.previa).toBeNull()
    })
  })

  test('M2 — vincular exige enxergar a conversa HOJE (candidatas e gravação)', async () => {
    await ligar(A)
    const conv = await novaConversa(A)
    const { op } = await orcamento(A, conv, { ha: HORA, enviar: false })
    const pdf = await msg(conv, { texto: 'segredo', tipo: 'arquivo', nome_arquivo: 'p.pdf', ha: 50 * MIN, autor: A.joao.id })
    await banco.inserir('usuario_departamentos', { company_id: A.id, usuario_id: A.joao.id, departamento_id: 33 })
    await banco.inserir('usuario_departamentos', { company_id: B.id, usuario_id: A.joao.id, departamento_id: 44 })
    mockPermissao.mockResolvedValue({ ok: false, status: 403, error: 'x' })
    const c = await api(A, A.joao).get(`/pendentes/${op.id}/mensagens`)
    expect(c.status).toBe(403)
    expect(JSON.stringify(c.body)).not.toContain('segredo')
    expect((await api(A, A.joao).post(`/pendentes/${op.id}/vincular`, { mensagem_id: pdf.id })).status).toBe(403)
    expect(await acomps(A)).toHaveLength(0)
    expect(mockPermissao).toHaveBeenLastCalledWith({ company_id: A.id, conversa_id: conv.id, user_id: A.joao.id, role: 'atendente', user_dep_ids: [33] })
  })

  test.each(['Perfeito! Consegue fechar hoje?', 'Opção inválida? Não entendi', 'Olá, seja bem-vindo', 'Ok'])('M3 — vendedor pelo CELULAR (sem autor) retomando com "%s" cancela', async (texto) => {
    const { conv } = await pronto()
    await msg(conv, { texto, ha: HORA })
    await ciclo()
    expect((await unico(A)).estado).toBe('cancelado_retomada')
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })

  describe('M5 — tempo esgotado com o eco já gravado', () => {
    test('timeout com eco na tela: adota a bolha do eco, sem duplicar, e vira enviado', async () => {
      const { conv } = await pronto()
      mockProvider.sendText.mockImplementation(async (_t, texto, o) => {
        await o.beforeRequest()
        await msg(conv, { texto, em: Date.now(), status: 'sent' })
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' })
      })
      await ciclo()
      expect(await followups(conv)).toHaveLength(1)
      const a = await unico(A)
      expect(Number(a.mensagem_followup_id)).toBe((await followups(conv))[0].id)
      expect(a.estado).toBe('enviado')
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    })
    test('eco em OUTRA linha, depois: o incerto é resolvido por ela', async () => {
      const { conv } = await pronto()
      mockProvider.sendText.mockImplementation(eviar500)
      await ciclo()
      expect((await unico(A)).estado).toBe('incerto')
      const eco = await msg(conv, { texto: marcador.assinarFollowup('Olá, Carlos!'), em: Date.now(), status: 'sent' })
      await ciclo()
      expect((await unico(A)).estado).toBe('enviado')
      expect(Number((await unico(A)).mensagem_followup_id)).toBe(eco.id)
    })
    test('eco recusado não prova envio', async () => {
      const { conv } = await pronto()
      mockProvider.sendText.mockImplementation(eviar500)
      await ciclo()
      await msg(conv, { texto: marcador.assinarFollowup('Olá, Carlos!'), em: Date.now(), status: 'erro' })
      await ciclo()
      expect((await unico(A)).estado).toBe('incerto')
    })
  })

  describe('M6 — um número cheio não toma a vez dos outros', () => {
    test('7 vencidos no número no limite: nem consulta o WhatsApp por ele, e o outro número envia', async () => {
      await ligar(A, { limite_diario: 1 })
      for (let i = 0; i < 8; i += 1) await orcamento(A, await novaConversa(A, { whatsapp_instance_id: 7 }), { ha: 2 * HORA })
      await orcamento(A, await novaConversa(A, { whatsapp_instance_id: 8 }), { ha: HORA })
      await ciclo()
      for (const a of (await acomps(A)).filter((x) => x.canal_chave === 7)) await vencer(a)
      await ciclo()
      expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
      mockProvider.getChatMessages.mockClear()
      for (const a of (await acomps(A)).filter((x) => x.canal_chave === 8)) await vencer(a)
      await ciclo()
      expect(mockProvider.sendText).toHaveBeenCalledTimes(2)
      expect(mockProvider.getChatMessages).toHaveBeenCalledTimes(1) // só o do número 8
      const presos = (await acomps(A)).filter((x) => x.canal_chave === 7 && x.estado === 'programado')
      expect(presos).toHaveLength(7)
      for (const a of presos) { expect(a.espera_motivo).toBe('limite_diario'); expect(regras.toMs(a.tentar_apos)).toBeGreaterThan(Date.now()) }
    })
    test('no espaçamento, não pergunta ao WhatsApp à toa', async () => {
      await ligar(A, { intervalo_envio_seg: 600 })
      for (let i = 0; i < 2; i += 1) await orcamento(A, await novaConversa(A), { ha: HORA })
      await ciclo()
      for (const a of await acomps(A)) await vencer(a)
      await ciclo()
      mockProvider.getChatMessages.mockClear()
      await ciclo()
      expect(mockProvider.getChatMessages).not.toHaveBeenCalled()
    })
    test('vários números enviam na mesma volta', async () => {
      await ligar(A)
      for (const inst of [7, 8, 9]) for (let i = 0; i < 4; i += 1) await orcamento(A, await novaConversa(A, { whatsapp_instance_id: inst }), { ha: HORA })
      await ciclo()
      for (const a of await acomps(A)) await vencer(a)
      await ciclo()
      expect(mockProvider.sendText).toHaveBeenCalledTimes(3)
    })
    test('observação não é segurada pelo limite do envio real', async () => {
      const { a } = await pronto({ config: { limite_diario: 1 } })
      await ciclo()
      const b = await orcamento(A, await novaConversa(A), { ha: HORA })
      await ciclo()
      const outro = (await acomps(A)).find((x) => x.operacao_id === b.op.id)
      await mudarAcomp(outro.id, { modo: 'observacao' })
      await vencer(outro)
      await ciclo()
      expect((await acomps(A)).find((x) => x.id === outro.id).estado).toBe('simulado')
      expect((await acomps(A)).find((x) => x.id === a.id).estado).toBe('enviado')
    })
    test('acompanhamento que sempre quebra recua e deixa os outros passarem', async () => {
      await ligar(A, { intervalo_envio_seg: 20 })
      const ruins = []
      for (let i = 0; i < 6; i += 1) { const c = await novaConversa(A); ruins.push(c.telefone); await orcamento(A, c, { ha: 3 * HORA }) }
      const boa = await orcamento(A, await novaConversa(A), { ha: HORA })
      await ciclo()
      for (const a of await acomps(A)) await mudarAcomp(a.id, { programado_para: new Date(Date.now() - (a.operacao_id === boa.op.id ? MIN : 2 * MIN)).toISOString() })
      const { resolverTelefoneEnvioDaConversa } = require('../services/chat/identity/conversationAddressService')
      const original = resolverTelefoneEnvioDaConversa.getMockImplementation()
      resolverTelefoneEnvioDaConversa.mockImplementation(async (c, conv) => { if (ruins.includes(conv.telefone)) throw new Error('quebrado'); return original(c, conv) })
      try {
        await ciclo(); await ciclo()
      } finally { resolverTelefoneEnvioDaConversa.mockImplementation(original) }
      expect((await acomps(A)).find((a) => a.operacao_id === boa.op.id).estado).toBe('enviado')
      expect((await acomps(A)).filter((a) => a.espera_motivo === 'erro_interno')).toHaveLength(6)
    })
  })

  describe('M7 — copiar e colar leva os invisíveis', () => {
    const colado = marcador.assinarFollowup('Conseguiu analisar?')
    test('do CLIENTE ou com autor não é o nosso follow-up', () => {
      expect(marcador.ehMensagemFollowup({ texto: colado, direcao: 'out', autor_usuario_id: null })).toBe(true)
      expect(marcador.ehMensagemFollowup({ texto: colado, direcao: 'in', autor_usuario_id: null })).toBe(false)
      expect(marcador.ehMensagemFollowup({ texto: colado, direcao: 'out', autor_usuario_id: 3 })).toBe(false)
      expect(marcador.ehMensagemFollowup(null)).toBe(false)
      expect(marcador.FILTRO_SEM_FOLLOWUP.split(',')).toEqual(['texto.is.null', 'direcao.eq.in', 'autor_usuario_id.not.is.null', `texto.not.like.*${marcador.MARCADOR}*`])
    })
    test('cliente encaminha o próprio follow-up de volta: é resposta', async () => {
      const { conv } = await pronto()
      await msg(conv, { direcao: 'in', texto: colado, ha: MIN })
      await ciclo()
      expect((await unico(A)).estado).toBe('respondido')
    })
    test('alerta de cliente sem resposta não ignora o cliente que colou o texto', async () => {
      const { fetchUltimaMensagem } = require('../services/atendimentoSemResposta/stateStore')
      await ligar(A)
      const conv = await novaConversa(A)
      const humana = await msg(conv, { texto: 'oi', ha: 3 * HORA, autor: A.joao.id })
      const automatico = await msg(conv, { texto: colado, ha: 2 * HORA })
      expect((await fetchUltimaMensagem(A.id, conv.id)).id).toBe(humana.id)
      const vendedorColou = await msg(conv, { texto: colado, ha: HORA, autor: A.joao.id })
      expect((await fetchUltimaMensagem(A.id, conv.id)).id).toBe(vendedorColou.id)
      const doCliente = await msg(conv, { direcao: 'in', texto: colado, ha: MIN })
      expect((await fetchUltimaMensagem(A.id, conv.id)).id).toBe(doCliente.id)
      expect(automatico.id).not.toBe(doCliente.id)
    })
  })

  describe('M8 — a consulta ao WhatsApp só vale se provar que viu a conversa certa, inteira', () => {
    const base = () => mockProvider.getChatMessages.getMockImplementation()
    test('o orçamento não está na lista: segura', async () => {
      const { m } = await pronto()
      const b = base()
      mockProvider.getChatMessages.mockImplementation(async (...a) => { const r = await b(...a); return { ...r, data: [{ id: 'OUTRA', fromMe: true, type: 'chat', timestamp: Math.floor(regras.toMs(m.criado_em) / 1000) }] } })
      await ciclo()
      expect(await unico(A)).toMatchObject({ estado: 'programado', espera_motivo: 'whatsapp_nao_confirmou' })
    })
    test('lista cortada por erro numa página: segura', async () => {
      await pronto()
      const b = base()
      mockProvider.getChatMessages.mockImplementation(async (...a) => ({ ...(await b(...a)), attempts: [{ ok: true }, { ok: false }] }))
      await ciclo()
      expect((await unico(A)).espera_motivo).toBe('whatsapp_nao_confirmou')
    })
    test('tentativa intermediária que falhou e depois deu certo não atrapalha', async () => {
      await pronto()
      const b = base()
      mockProvider.getChatMessages.mockImplementation(async (...a) => ({ ...(await b(...a)), attempts: [{ ok: false }, { ok: true }] }))
      await ciclo()
      expect((await unico(A)).estado).toBe('enviado')
    })
    test('id equivalente (prefixo do provedor) conta como o mesmo', async () => {
      const { m } = await pronto()
      const b = base()
      mockProvider.getChatMessages.mockImplementation(async (...a) => { const r = await b(...a); return { ...r, data: r.data.map((x) => ({ ...x, id: x.id === m.whatsapp_id ? `true_5534999@c.us_${x.id}` : x.id })) } })
      await ciclo()
      expect((await unico(A)).estado).toBe('enviado')
    })
    test('resposta na lista vale mesmo se o orçamento não estiver nela', async () => {
      const { m } = await pronto()
      mockProvider.getChatMessages.mockImplementation(async () => ({ ok: true, data: [{ id: 'R', fromMe: false, type: 'chat', body: 'Sim', timestamp: Math.floor(regras.toMs(m.criado_em) / 1000) + 60 }] }))
      await ciclo()
      expect((await unico(A)).estado).toBe('respondido')
    })
  })

  test('B2 — evento "action" (apagar/editar/votar) na consulta não é resposta', async () => {
    const { m } = await pronto()
    const b = mockProvider.getChatMessages.getMockImplementation()
    mockProvider.getChatMessages.mockImplementation(async (...a) => { const r = await b(...a); return { ...r, data: [...r.data, { id: 'AC', fromMe: false, type: 'action', timestamp: Math.floor(regras.toMs(m.criado_em) / 1000) + 60 }] } })
    await ciclo()
    expect((await unico(A)).estado).toBe('enviado')
  })
  test('B3 — emoji composto (ZWJ) sobrevive à validação e ao envio', () => {
    expect(regras.validarMensagem('Oi 👨‍👩‍👧 tudo bem?')).toBe('Oi 👨‍👩‍👧 tudo bem?')
    expect(marcador.textoVisivel(marcador.assinarFollowup('👨‍👩‍👧 Olá'))).toBe('👨‍👩‍👧 Olá')
  })
  test('B4 — conversa que já tem número não passa pelo resolvedor (que grava na conversa)', async () => {
    const { resolveConversationWhatsappInstance } = require('../services/chat/identity/conversationAddressService')
    resolveConversationWhatsappInstance.mockClear()
    await pronto()
    await ciclo()
    expect((await unico(A)).estado).toBe('enviado')
    expect(resolveConversationWhatsappInstance).not.toHaveBeenCalled()
  })
  test('B5 — telefone momentaneamente indisponível segura; telefone diferente cancela', async () => {
    await pronto()
    const { resolverTelefoneEnvioDaConversa } = require('../services/chat/identity/conversationAddressService')
    resolverTelefoneEnvioDaConversa.mockResolvedValueOnce({ telefone: null })
    await ciclo()
    expect(await unico(A)).toMatchObject({ estado: 'programado', espera_motivo: 'telefone_indisponivel' })
    await vencer(await unico(A))
    resolverTelefoneEnvioDaConversa.mockResolvedValueOnce({ telefone: '5511988887777' })
    await ciclo()
    expect(await unico(A)).toMatchObject({ estado: 'cancelado_sistema', motivo: 'telefone_mudou' })
    expect(mockProvider.sendText).not.toHaveBeenCalled()
  })
  test('B10 — falha antes de sair recua 5 min em vez de tentar a cada 30 s', async () => {
    await pronto()
    mockProvider.sendText.mockImplementation(async () => { throw new Error('config ausente') })
    await ciclo()
    await ciclo()
    expect(mockProvider.sendText).toHaveBeenCalledTimes(1)
    const a = await unico(A)
    expect(a.espera_motivo).toBe('envio_nao_iniciado')
    expect(regras.toMs(a.tentar_apos)).toBeGreaterThan(Date.now() + 4 * MIN)
  })
  test('B11 — mais de 1000 encerramentos: a finalização no fim ainda é reconhecida', async () => {
    const { conv, m } = await pronto()
    const em = regras.toMs(m.criado_em) + 30 * MIN
    for (let i = 0; i < 1003; i += 1) await banco.inserir('atendimentos', { company_id: A.id, conversa_id: conv.id, acao: 'encerrou', de_usuario_id: A.maria.id, criado_em: new Date(em - MIN).toISOString() })
    await banco.inserir('atendimentos', { company_id: A.id, conversa_id: conv.id, acao: 'encerrou', de_usuario_id: A.joao.id, criado_em: new Date(em).toISOString() })
    await msg(conv, { texto: 'Foi um prazer!', em: em + 2000, autor: A.joao.id })
    await ciclo()
    expect((await unico(A)).estado).toBe('enviado')
  }, 30000)

  test('S1 — página que deixou de existir volta à primeira, nunca 500', async () => {
    await ligar(A)
    await orcamento(A, await novaConversa(A), { ha: HORA })
    await ciclo()
    const from = banco.client.from
    const sup = require('../config/supabase')
    sup.from = (t) => {
      const b = from(t)
      if (t === 'followup_acompanhamentos') {
        const range = b.range
        b.range = (i, f) => (i > 0 ? { then: (ok) => ok({ data: null, count: null, status: 416, error: { code: 'PGRST103', message: 'Requested range not satisfiable' } }) } : range(i, f))
      }
      return b
    }
    try {
      const r = await api(A, A.joao).get('/painel?pagina=9')
      expect(r.status).toBe(200)
      expect(r.body.itens).toHaveLength(1)
      expect(r.body.paginacao).toMatchObject({ pagina: 1, total: 1 })
    } finally { sup.from = from }
  })

  describe('S2/S3 — conversa do mesmo cliente sem telefone (LID)', () => {
    test('resposta nela cancela na varredura', async () => {
      const { conv } = await pronto()
      const lid = await novaConversa(A, { telefone: 'lid:998877', cliente_id: conv.cliente_id })
      await msg(lid, { direcao: 'in', texto: 'Fechado', ha: MIN })
      await ciclo()
      expect((await unico(A)).estado).toBe('respondido')
    })
    test('resposta nela no ÚLTIMO instante: a barreira final impede', async () => {
      const { conv } = await pronto()
      const lid = await novaConversa(A, { telefone: 'lid:998877', cliente_id: conv.cliente_id })
      let saiu = false
      mockProvider.sendText.mockImplementation(async (_t, _x, o) => { await msg(lid, { direcao: 'in', texto: 'Sim', em: Date.now() }); await o.beforeRequest(); saiu = true })
      await ciclo()
      expect(saiu).toBe(false)
      await ciclo()
      expect((await unico(A)).estado).toBe('respondido')
    })
    test('mesmo cliente_id em OUTRA empresa, ou grupo, não interfere', async () => {
      const { conv } = await pronto()
      await msg(await novaConversa(B, { telefone: 'lid:1', cliente_id: conv.cliente_id }), { direcao: 'in', ha: MIN })
      await ciclo()
      expect((await unico(A)).estado).toBe('enviado')
    })
    test('dois telefones do mesmo cadastro: a resposta em um cancela os dois', async () => {
      await ligar(A)
      const c1 = await novaConversa(A)
      const c2 = await novaConversa(A, { cliente_id: c1.cliente_id })
      await orcamento(A, c1, { ha: HORA })
      await orcamento(A, c2, { ha: HORA })
      await ciclo()
      await msg(c1, { direcao: 'in', ha: MIN })
      await ciclo()
      expect((await acomps(A)).map((a) => a.estado)).toEqual(['respondido', 'respondido'])
    })
  })
})

// ===========================================================================
// Fluxos existentes que leem colunas fora do esquema mínimo do Postgres de teste: só em memória.
;(PG ? describe.skip : describe)('fluxos existentes não mudam com o follow-up', () => {
  const configAusencia = { ...SEMPRE_ABERTO, finalizar_por_ausencia_ativo: true, finalizar_por_ausencia_prazo: 2, finalizar_por_ausencia_unidade: 'horas_corridas', finalizar_por_ausencia_mensagem: 'Encerrado por ausência.' }
  const atribuida = { atendente_atribuido_em: new Date(Date.now() - 20 * HORA).toISOString(), finalizacao_motivo: null, ausencia_mensagem_enviada_em: null, finalizada_automaticamente_em: null, ultima_atividade: null, departamento_id: 3, aguardando_cliente_desde: null }

  async function cenario({ humanaHa, followup }) {
    await banco.limpar()
    A = await montarEmpresa('Loja Aus', { horario: configAusencia })
    const conv = await novaConversa(A, atribuida)
    await msg(conv, { texto: 'Segue o orçamento', ha: humanaHa, autor: A.joao.id })
    if (followup) await msg(conv, { texto: marcador.assinarFollowup('Conseguiu analisar?'), ha: 10 * MIN })
    return conv
  }
  const status = async (conv) => (await banco.ler('conversas', { id: conv.id }))[0].status_atendimento

  // 9 h: esses fluxos leem criado_em sem fuso como hora local (no servidor, UTC).
  test.each([[9 * HORA, 'fechada'], [HORA, 'em_atendimento']])('encerramento por ausência (última fala há %i ms): igual com e sem follow-up → %s', async (humanaHa, esperado) => {
    const { finalizeConversationsByAbsence } = require('../services/absenceFinalizationService')
    for (const followup of [false, true]) {
      const conv = await cenario({ humanaHa, followup })
      await finalizeConversationsByAbsence({})
      expect(await status(conv)).toBe(esperado)
    }
  })
  test('job do robô: o follow-up não encerra a conversa, e não a protege de encerrar', async () => {
    const jobs = require('../controllers/jobsController')
    for (const [humanaHa, esperado] of [[9 * HORA, 'fechada'], [30 * MIN, 'em_atendimento']]) {
      for (const followup of [false, true]) {
        const conv = await cenario({ humanaHa, followup })
        await banco.atualizar('ia_config', { company_id: A.id }, { config: { automacoes: { encerrar_automatico_min: 60 }, chatbot_triage: SEMPRE_ABERTO } })
        const res = { json: jest.fn(), status: jest.fn(() => res) }
        await jobs.timeoutInatividadeChatbot({ app: { get: () => null } }, res)
        expect(await status(conv)).toBe(esperado)
      }
    }
  })
  test('cliente escreveu e o follow-up saiu no mesmo instante: ninguém encerra', async () => {
    const { finalizeConversationsByAbsence } = require('../services/absenceFinalizationService')
    const conv = await cenario({ humanaHa: 9 * HORA, followup: true })
    await msg(conv, { direcao: 'in', texto: 'ok', ha: 10 * MIN + 500 })
    await finalizeConversationsByAbsence({})
    expect(await status(conv)).toBe('em_atendimento')
  })
  test('SLA: follow-up nunca vale como resposta, nem com "contar bot" ligado', () => {
    const { classifyOutbound } = require('../services/slaCalculationService')
    const ctx = { triageMerged: {}, absenceCfg: {}, contarBot: true }
    const m = { direcao: 'out', criado_em: '2026-12-01T10:00:00', autor_usuario_id: null }
    expect(classifyOutbound({ ...m, texto: marcador.assinarFollowup('Conseguiu analisar?') }, ctx).valida).toBe(false)
    expect(classifyOutbound({ ...m, texto: 'Opção inválida' }, ctx).valida).toBe(true)
    expect(classifyOutbound({ ...m, texto: 'Oi', autor_usuario_id: 5 }, ctx)).toEqual({ tipo: 'humana', valida: true })
  })
  test('unificar conversas leva acompanhamento e orçamento para a canônica', async () => {
    const supabase = require('../config/supabase')
    const { mergeConversasIntoCanonico } = require('../helpers/conversationSync')
    if (typeof mergeConversasIntoCanonico !== 'function') return
    await ligar(A)
    const dup = await novaConversa(A, { telefone: '553491234567' })
    const canonica = await novaConversa(A, { telefone: '5534991234567' })
    const { op } = await orcamento(A, dup, { ha: HORA })
    await ciclo()
    const a = await unico(A)
    const from = (t) => Object.assign(supabase.from(t), { delete: () => ({ in: () => ({ eq: async () => ({ error: null }) }) }) })
    await mergeConversasIntoCanonico({ from }, A.id, canonica.id, [dup.id])
    expect((await unico(A))).toMatchObject({ id: a.id, conversa_id: canonica.id })
    expect((await banco.ler('wm_orcamento_operacoes', { id: op.id }))[0].conversa_id).toBe(canonica.id)
  })
})

// ===========================================================================
describe('unificação de conversas', () => {
  test('o acompanhamento e o orçamento seguem para a conversa canônica', async () => {
    const codigo = require('fs').readFileSync(require.resolve('../helpers/conversationSync'), 'utf8')
    expect(codigo).toMatch(/'followup_acompanhamentos', 'wm_orcamento_operacoes'/)
    expect(codigo.indexOf("'followup_acompanhamentos'")).toBeLessThan(codigo.indexOf("from('conversas').delete()"))
  })
})

;(PG ? describe : describe.skip)('[Postgres] migration', () => {
  test('anon e authenticated não leem nem executam nada', async () => {
    for (const t of ['followup_config', 'followup_usuario', 'followup_acompanhamentos', 'followup_eventos']) {
      for (const papel of ['anon', 'authenticated']) {
        const { rows } = await banco.pool.query(`SELECT has_table_privilege($1, $2, 'SELECT') AS pode`, [papel, `public.${t}`])
        expect(rows[0].pode).toBe(false)
      }
    }
    const { rows } = await banco.pool.query(`SELECT proname, has_function_privilege('anon', oid, 'EXECUTE') AS pode FROM pg_proc WHERE proname LIKE 'followup\\_%'`)
    expect(rows).toHaveLength(7)
    expect(rows.every((r) => r.pode === false)).toBe(true)
  })
  test('apagar a conversa não apaga o histórico; apagar a empresa apaga tudo dela', async () => {
    await ligar(A)
    const conv = await novaConversa(A)
    await orcamento(A, conv, { ha: HORA })
    await ciclo()
    await banco.pool.query('DELETE FROM mensagens WHERE conversa_id = $1', [conv.id])
    await banco.pool.query('DELETE FROM conversas WHERE id = $1', [conv.id])
    expect((await unico(A)).conversa_id).toBeNull()
    await ciclo()
    expect(await unico(A)).toMatchObject({ estado: 'cancelado_sistema' })
    await banco.pool.query('DELETE FROM empresas WHERE id = $1', [A.id])
    expect(await acomps(A)).toHaveLength(0)
  })
  test('funções usam os índices: varredura dos programados não lê a tabela toda', async () => {
    await banco.pool.query('SET enable_seqscan = off')
    const { rows } = await banco.pool.query(`EXPLAIN SELECT * FROM followup_acompanhamentos WHERE company_id = 1 AND estado = 'programado' ORDER BY programado_para`)
    expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toMatch(/idx_followup_programados|ux_followup/)
  })
})
