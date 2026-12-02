/**
 * Smart Status — Disponibilidade Inteligente (doc 44).
 *
 * Padrão: banco em memória. Com SMART_STATUS_TEST_PG=postgres://…@127.0.0.1…, a MESMA suíte roda
 * num Postgres real com a migration aplicada (índices únicos, funções e concorrência de verdade).
 * Nada aqui fala com WhatsApp: o provider é um mock.
 */

process.env.ZAPERP_DISABLE_BACKGROUND_JOBS = '1'

jest.mock('../config/supabase', () => {
  const { criarBanco } = require('./helpers/disponibilidadeDb')
  const banco = criarBanco()
  return { ...banco.client, __banco: banco }
})

const mockEnvio = { sendText: jest.fn() }
jest.mock('../services/providers', () => ({ getProvider: () => mockEnvio }))
jest.mock('../services/chat/identity/conversationAddressService', () => ({
  resolveConversationWhatsappInstance: jest.fn(async () => 77),
  resolveConversationProvider: jest.fn(async () => 'whapi'),
  resolverTelefoneEnvioDaConversa: jest.fn(async (_c, conv) => ({ telefone: conv.telefone })),
}))
jest.mock('../helpers/chatbotRealtimeEmitter', () => ({ emitBotMensagemRealtime: jest.fn(async () => {}) }))

const express = require('express')
const request = require('supertest')
const jwt = require('jsonwebtoken')
const banco = require('../config/supabase').__banco
const gate = require('../services/disponibilidade/gate')
const regras = require('../services/disponibilidade/regras')
const { MENSAGENS_PADRAO, TIPO_IDS } = require('../services/disponibilidade/constantes')
const marcador = require('../helpers/respostaAusenciaMarcador')
const sessoes = require('../services/disponibilidade/sessaoService')
const { processarMensagemRecebida } = require('../services/disponibilidade/autoRespostaService')
const { rodarCiclo } = require('../services/disponibilidade/scheduler')
const { calcularPendentes } = require('../services/disponibilidade/pendentesService')
const { filtrarUsuariosParaDistribuicao } = require('../services/disponibilidade/filaPolicy')
const { restaurarClienteAguardando, semRespostaAusencia } = require('../services/disponibilidade/ultimaMensagem')
const { emitBotMensagemRealtime } = require('../helpers/chatbotRealtimeEmitter')
const { scheduleInboundDisponibilidade } = require('../controllers/webhookInbound/disponibilidadeInbound')

const MIN = 60_000
const TZ = 'America/Sao_Paulo'
const OLD_ENV = process.env
let app
let emitidos
let A // empresa A
let B // empresa B

const io = {
  to: (sala) => ({ emit: (ev, payload) => emitidos.push({ sala, ev, payload }) }),
}

beforeAll(async () => {
  process.env = { ...OLD_ENV, JWT_SECRET: 'smart-status-test', SMART_STATUS_ENABLED: '' }
  await banco.preparar()
  app = express()
  app.use(express.json())
  app.set('io', io)
  app.use('/api/disponibilidade', require('../routes/disponibilidadeRoutes'))
})
afterAll(async () => {
  process.env = OLD_ENV
  await banco.fechar()
})

async function montarEmpresa(nome) {
  const emp = await banco.inserir('empresas', { nome })
  const c = emp.id
  const vendas = await banco.inserir('departamentos', { nome: 'Vendas', company_id: c })
  const suporte = await banco.inserir('departamentos', { nome: 'Suporte', company_id: c })
  const mk = async (n, perfil, deps) => {
    const u = await banco.inserir('usuarios', { nome: n, perfil, company_id: c, ativo: true })
    for (const d of deps) await banco.inserir('usuario_departamentos', { usuario_id: u.id, departamento_id: d.id, company_id: c })
    return u
  }
  return {
    id: c,
    vendas,
    suporte,
    admin: await mk('Ana Admin', 'admin', []),
    super: await mk('Sônia Supervisora', 'supervisor', [vendas]),
    joao: await mk('João Silva', 'atendente', [vendas]),
    maria: await mk('Maria Souza', 'atendente', [vendas]),
    pedro: await mk('Pedro Suporte', 'atendente', [suporte]),
  }
}

async function ligar(emp, extra = {}) {
  await banco.inserir('disponibilidade_config', { company_id: emp.id, ativo: true, ...extra })
  gate._cache.clear()
}

let contador = 0
async function novaConversa(emp, atendente, extra = {}) {
  contador += 1
  const n = contador
  const cli = await banco.inserir('clientes', { company_id: emp.id, nome: extra.nomeCliente === undefined ? 'Carlos Lima' : extra.nomeCliente, telefone: `5534999${n}` })
  const { nomeCliente: _n, ...resto } = extra
  return banco.inserir('conversas', {
    company_id: emp.id, telefone: `5534999${n}`, cliente_id: cli.id, atendente_id: atendente?.id ?? null,
    departamento_id: emp.vendas.id, status_atendimento: 'em_atendimento', tipo: 'cliente', ...resto,
  })
}

const semFuso = (ms) => new Date(ms).toISOString().replace('Z', '')
async function mensagem(conv, { direcao = 'in', texto = 'oi', quando = Date.now(), autor = null, whatsapp_id = null } = {}) {
  return banco.inserir('mensagens', { conversa_id: conv.id, company_id: conv.company_id, direcao, texto, criado_em: semFuso(quando), autor_usuario_id: autor, whatsapp_id })
}
async function clienteEscreve(conv, opts = {}) {
  const m = await mensagem(conv, opts)
  return processarMensagemRecebida({ company_id: conv.company_id, conversa_id: conv.id, mensagem: m, io })
}
async function ativarResposta(emp, u, tipo = 'almoco', texto = null) {
  await banco.inserir('disponibilidade_mensagens', { company_id: emp.id, usuario_id: u.id, tipo, ativa: true, texto })
}
const ausentar = (emp, u, extra = {}) =>
  sessoes.iniciarAusencia({ company_id: emp.id, usuario_id: u.id, autor_id: u.id, tipo: 'almoco', duracao_min: 60, io, ...extra })

/** Horário que contém o agora (fuso da empresa), em todos os dias da semana. */
async function agenda(emp, u, { antes = 10, depois = 50, config = {} } = {}) {
  const hhmm = (ms) => regras.formatarHora(ms, TZ)
  const inicio = hhmm(Date.now() - antes * MIN)
  const fim = hhmm(Date.now() + depois * MIN)
  for (let d = 0; d < 7; d += 1) await banco.inserir('disponibilidade_horarios', { company_id: emp.id, usuario_id: u.id, dia_semana: d, inicio, fim, ativo: true })
  await banco.inserir('disponibilidade_usuario', { company_id: emp.id, usuario_id: u.id, modo: 'automatico', ...config })
}

const token = (emp, u, extra = {}) => jwt.sign({ id: u.id, company_id: emp.id, perfil: u.perfil, ...extra }, process.env.JWT_SECRET)
const api = (emp, u) => {
  const auth = `Bearer ${token(emp, u)}`
  const base = '/api/disponibilidade'
  return {
    get: (p) => request(app).get(base + p).set('Authorization', auth),
    post: (p, b = {}) => request(app).post(base + p).set('Authorization', auth).send(b),
    put: (p, b = {}) => request(app).put(base + p).set('Authorization', auth).send(b),
    patch: (p, b = {}) => request(app).patch(base + p).set('Authorization', auth).send(b),
  }
}

beforeEach(async () => {
  await banco.limpar()
  gate._cache.clear()
  require('../services/disponibilidade/fuso')._cache.clear()
  marcador._limparRecentes()
  emitidos = []
  contador = 0
  delete process.env.SMART_STATUS_ENABLED
  mockEnvio.sendText.mockReset()
  let n = 0
  mockEnvio.sendText.mockImplementation(async () => ({ ok: true, messageId: `true_5534@c.us_3EB0ABCDEF${String(++n).padStart(6, '0')}`, provider: 'whapi', ackConfirmed: true }))
  emitBotMensagemRealtime.mockClear()
  A = await montarEmpresa('Empresa A')
  B = await montarEmpresa('Empresa B')
})

// ===========================================================================
describe(`regras puras [${banco.nome}]`, () => {
  const semana = [1, 2, 3, 4, 5].map((d) => ({ dia_semana: d, ativo: true, inicio: '12:00', fim: '13:00' }))

  test('janela no fuso da empresa: 12h em Brasília é 15h UTC; fora dela não há janela', () => {
    const j = regras.janelaAtual(semana, new Date('2026-12-01T15:30:00Z'), TZ)
    expect(j.chave).toBe('almoco:2026-12-01')
    expect(j.inicio.toISOString()).toBe('2026-12-01T15:00:00.000Z')
    expect(j.fim.toISOString()).toBe('2026-12-01T16:00:00.000Z')
    expect(regras.janelaAtual(semana, new Date('2026-12-01T16:00:00Z'), TZ)).toBeNull() // fim é exclusivo
    expect(regras.janelaAtual(semana, new Date('2026-12-01T15:30:00Z'), 'America/Cuiaba')).toBeNull()
  })

  test('horários diferentes por dia e fim de semana sem almoço', () => {
    const h = [...semana.slice(0, 4), { dia_semana: 5, ativo: true, inicio: '11:30', fim: '12:30' }]
    expect(regras.janelaAtual(h, new Date('2026-12-04T14:45:00Z'), TZ).inicio.toISOString()).toBe('2026-12-04T14:30:00.000Z')
    expect(regras.janelaAtual(h, new Date('2026-12-05T15:30:00Z'), TZ)).toBeNull()
  })

  test('atravessa a meia-noite: às 00:30 vale a janela que começou ontem', () => {
    const j = regras.janelaAtual([{ dia_semana: 1, ativo: true, inicio: '23:30', fim: '01:00' }], new Date('2026-12-01T03:30:00Z'), TZ)
    expect(j.chave).toBe('almoco:2026-11-30')
    expect(j.fim.toISOString()).toBe('2026-12-01T04:00:00.000Z')
  })

  test('validação: intervalo invertido (13:00→12:00), dia repetido e hora inválida são recusados', () => {
    expect(() => regras.validarHorarios([{ dia_semana: 1, inicio: '13:00', fim: '12:00' }])).toThrow(/8 horas/)
    expect(() => regras.validarHorarios([semana[0], semana[0]])).toThrow(/duas vezes/)
    expect(() => regras.validarHorarios([{ dia_semana: 1, inicio: '25:00', fim: '13:00' }])).toThrow(/HH:MM/)
    expect(() => regras.validarHorarios([{ dia_semana: null, inicio: '12:00', fim: '13:00' }])).toThrow(/Dia/)
  })

  describe('mensagem', () => {
    const v = { nome_cliente: 'Carlos Lima', nome_atendente: 'João Silva', departamento: 'Vendas', hora_retorno: '13:00', data_retorno: '01/12', nome_empresa: 'ACME' }

    test('todas as variáveis', () => {
      expect(regras.renderizarMensagem('{primeiro_nome_cliente}/{nome_cliente}/{primeiro_nome_atendente}/{nome_atendente}/{departamento}/{hora_retorno}/{data_retorno}/{nome_empresa}', v))
        .toBe('Carlos/Carlos Lima/João/João Silva/Vendas/13:00/01/12/ACME')
    })

    test.each(TIPO_IDS)('texto padrão de %s nunca sai com código, mesmo sem nenhuma informação', (tipo) => {
      for (const vars of [v, {}]) {
        const t = regras.montarMensagem(tipo, { variaveis: vars })
        expect(t).not.toMatch(/[{}]/)
        expect(t).not.toMatch(/ ,|,!|às em breve| {2}/)
        expect(t.length).toBeGreaterThan(20)
      }
    })

    test('sem nome e sem retorno: frase continua natural', () => {
      expect(regras.montarMensagem('almoco', { variaveis: {} })).toBe(
        'Olá! Estou no meu horário de almoço e retorno em breve. Assim que estiver disponível, darei continuidade ao seu atendimento. Agradeço pela compreensão!'
      )
    })

    test('nome de contato com chaves não é reinterpretado nem injeta variável', () => {
      expect(regras.renderizarMensagem('Olá, {nome_cliente}!', { nome_cliente: '{nome_atendente}', nome_atendente: 'X' })).toBe('Olá, {nome_atendente}!')
    })

    test('motivo só aparece quando informado; sem ele vira texto neutro', () => {
      expect(regras.renderizarMensagem('Estou em {motivo_ausencia}.', {})).toBe('Estou em uma ausência temporária.')
    })

    test('variável desconhecida é recusada ao salvar; texto longo também', () => {
      expect(() => regras.validarTextoMensagem('Olá {cpf_cliente}')).toThrow(/cpf_cliente/)
      expect(() => regras.validarTextoMensagem('a'.repeat(1001))).toThrow(/1000/)
      expect(regras.validarTextoMensagem('   ')).toBeNull()
    })

    test('hierarquia: pessoal → empresa → sistema; empresa pode proibir a pessoal', () => {
      const pessoal = { texto: 'Meu texto' }
      const config = { permite_mensagens_proprias: true, mensagens: { almoco: 'Da empresa' } }
      expect(regras.escolherTemplate('almoco', { pessoal, config }).fonte).toBe('pessoal')
      expect(regras.escolherTemplate('almoco', { pessoal, config: { ...config, permite_mensagens_proprias: false } }).texto).toBe('Da empresa')
      expect(regras.escolherTemplate('pausa', { config }).texto).toBe(MENSAGENS_PADRAO.pausa)
    })
  })
})

// ===========================================================================
describe('assinatura: resposta automática nunca vira fala humana', () => {
  const { looksLikeBotMessage } = require('../services/chatbotTriageService')
  const abs = require('../services/absenceFinalizationService')

  test('é invisível, sobrevive ao trim e classifica como robô', () => {
    const t = marcador.assinarRespostaAusencia('Estou em almoço.')
    expect(t.trim()).toBe(t)
    expect(marcador.textoVisivel(t)).toBe('Estou em almoço.')
    expect(looksLikeBotMessage(t, {})).toBe(true)
    expect(looksLikeBotMessage('Estou em almoço.', {})).toBe(false) // o atendente escrevendo o mesmo continua humano
    expect(abs.outboundQualificaParaAguardandoCliente(t, null, {}, {})).toBe(false)
    expect(abs.outboundQualificaParaAguardandoCliente('Estou em almoço.', null, {}, {})).toBe(true)
  })

  test('eco do WhatsApp não marca "aguardando cliente" — com ou sem os invisíveis', async () => {
    const conv = await novaConversa(A, A.joao)
    const t = marcador.assinarRespostaAusencia('Volto às 13:00.')
    marcador.lembrarRespostaAusencia(A.id, conv.id, t)
    for (const texto of [t, 'Volto às 13:00.']) {
      const r = await abs.tryMarkWaitingAfterHumanOutbound({ company_id: A.id, conversa_id: conv.id, texto })
      expect(r).toMatchObject({ marked: false, reason: 'resposta_automatica_ausencia' })
    }
    expect((await banco.ler('conversas', { id: conv.id }))[0].aguardando_cliente_desde).toBeNull()
  })

  test('mesma frase em OUTRA conversa continua sendo fala humana', () => {
    marcador.lembrarRespostaAusencia(A.id, 1, 'Volto às 13:00.')
    expect(marcador.ehEcoRespostaAusencia(A.id, 2, 'Volto às 13:00.')).toBe(false)
    expect(marcador.ehEcoRespostaAusencia(B.id, 1, 'Volto às 13:00.')).toBe(false)
  })
})

// ===========================================================================
describe('sessões de ausência', () => {
  beforeEach(() => ligar(A))

  test('almoço manual: abre, persiste, avisa o próprio usuário e só um "mudou" para a empresa', async () => {
    const s = await ausentar(A, A.joao)
    expect(s).toMatchObject({ tipo: 'almoco', cor: 'laranja', status: 'ativa', origem: 'manual' })
    expect(new Date(s.retorno_previsto) - new Date(s.inicio)).toBe(60 * MIN)
    expect((await banco.ler('disponibilidade_sessoes', { usuario_id: A.joao.id }))[0]).toMatchObject({ usuario_nome: 'João Silva', departamento_nome: 'Vendas' })
    const empresa = emitidos.filter((e) => e.sala === `empresa_${A.id}`)
    expect(empresa).toHaveLength(1)
    expect(JSON.stringify(empresa[0].payload)).not.toMatch(/almoco|retorno/)
    expect(emitidos.some((e) => e.sala === `usuario_${A.joao.id}` && e.ev === 'disponibilidade:minha')).toBe(true)
  })

  test('não cria segunda sessão: 10 tentativas simultâneas → exatamente 1', async () => {
    const r = await Promise.allSettled(Array.from({ length: 10 }, () => ausentar(A, A.joao)))
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
    expect(r.filter((x) => x.status === 'rejected').every((x) => x.reason.code === 'SESSAO_ATIVA')).toBe(true)
    expect(await banco.ler('disponibilidade_sessoes', { usuario_id: A.joao.id, status: 'ativa' })).toHaveLength(1)
  })

  test('trocar de status encerra a atual e abre a nova, sem saudação de retorno', async () => {
    await ausentar(A, A.joao)
    const nova = await ausentar(A, A.joao, { tipo: 'reuniao', substituir: true })
    expect(nova.tipo).toBe('reuniao')
    const todas = await banco.ler('disponibilidade_sessoes', { usuario_id: A.joao.id })
    expect(todas.filter((s) => s.status === 'ativa')).toHaveLength(1)
    expect(await sessoes.getRetornoNaoVisto(A.id, A.joao.id)).toBeNull()
  })

  test('encerrar é idempotente: 5 chamadas simultâneas → 1 encerramento e 1 aviso', async () => {
    const s = await ausentar(A, A.joao)
    emitidos = []
    const r = await Promise.all(Array.from({ length: 5 }, () => sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id, autor_id: A.joao.id, io })))
    expect(r.filter(Boolean)).toHaveLength(1)
    expect(emitidos.filter((e) => e.payload.motivo === 'encerrada' && e.sala.startsWith('usuario'))).toHaveLength(1)
    expect((await banco.ler('disponibilidade_auditoria', { sessao_id: s.id, acao: 'ausencia_encerrada' }))).toHaveLength(1)
  })

  test('prorrogar soma ao retorno previsto e fica no histórico', async () => {
    const s = await ausentar(A, A.joao, { duracao_min: 30 })
    const p = await sessoes.prorrogarAusencia({ company_id: A.id, usuario_id: A.joao.id, minutos: 15, io })
    expect(new Date(p.retorno_previsto) - new Date(s.retorno_previsto)).toBe(15 * MIN)
    expect(p).toMatchObject({ prorrogacoes: 1, minutos_prorrogados: 15 })
    await expect(sessoes.prorrogarAusencia({ company_id: A.id, usuario_id: A.joao.id, minutos: 0 })).rejects.toThrow()
  })

  test('prorrogar com o retorno já vencido conta a partir de agora', async () => {
    const s = await ausentar(A, A.joao)
    await banco.atualizar('disponibilidade_sessoes', { id: s.id }, { retorno_previsto: new Date(Date.now() - 30 * MIN).toISOString() })
    const p = await sessoes.prorrogarAusencia({ company_id: A.id, usuario_id: A.joao.id, minutos: 10 })
    expect(Math.abs(new Date(p.retorno_previsto) - Date.now() - 10 * MIN)).toBeLessThan(5000)
  })

  test('prorrogações simultâneas em dois aparelhos: uma vence, a outra recebe conflito', async () => {
    await ausentar(A, A.joao)
    const r = await Promise.allSettled([1, 2].map(() => sessoes.prorrogarAusencia({ company_id: A.id, usuario_id: A.joao.id, minutos: 10 })))
    const ok = r.filter((x) => x.status === 'fulfilled').length
    const [linha] = await banco.ler('disponibilidade_sessoes', { usuario_id: A.joao.id })
    expect(Number(linha.prorrogacoes)).toBe(ok)
  })

  test('ausência sem horário de retorno fica aberta até alguém encerrar', async () => {
    const s = await ausentar(A, A.joao, { tipo: 'reuniao', duracao_min: undefined })
    expect(s.retorno_previsto).toBeNull()
    await rodarCiclo(io, new Date(Date.now() + 10 * 60 * MIN))
    expect(await sessoes.getSessaoAtiva(A.id, A.joao.id)).not.toBeNull()
  })

  test('retorno no passado é recusado', async () => {
    await expect(ausentar(A, A.joao, { duracao_min: undefined, retorno_previsto: new Date(Date.now() - MIN).toISOString() })).rejects.toThrow(/futuro/)
  })
})

// ===========================================================================
describe('resposta automática', () => {
  beforeEach(() => ligar(A))

  test('envia uma única vez por conversa na mesma ausência; nova ausência pode responder de novo', async () => {
    await ativarResposta(A, A.joao)
    const conv = await novaConversa(A, A.joao)
    await ausentar(A, A.joao)
    expect(await clienteEscreve(conv)).toMatchObject({ enviada: true })
    for (let i = 0; i < 3; i += 1) expect(await clienteEscreve(conv, { texto: `de novo ${i}` })).toMatchObject({ enviada: false })
    expect(mockEnvio.sendText).toHaveBeenCalledTimes(1)
    const [fone, texto, opts] = mockEnvio.sendText.mock.calls[0]
    expect(fone).toBe(conv.telefone)
    expect(marcador.textoVisivel(texto)).toMatch(/^Olá, Carlos Lima! Estou no meu horário de almoço e retorno às \d\d:\d\d\./)
    expect(opts).toMatchObject({ companyId: A.id, conversaId: conv.id, whatsappInstanceId: 77, sendOrigin: 'smart_status_ausencia' })

    const [resp] = await banco.ler('disponibilidade_respostas', { conversa_id: conv.id })
    expect(resp).toMatchObject({ estado: 'enviada', provider: 'whapi' })
    const saidas = (await banco.ler('mensagens', { conversa_id: conv.id })).filter((m) => m.direcao === 'out')
    expect(saidas).toHaveLength(1)
    expect(saidas[0]).toMatchObject({ id: resp.mensagem_id, autor_usuario_id: null })
    expect(emitBotMensagemRealtime).toHaveBeenCalledTimes(1)

    await sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id })
    expect(await clienteEscreve(conv)).toMatchObject({ enviada: false, motivo: 'responsavel_disponivel' })
    await ausentar(A, A.joao, { tipo: 'almoco' })
    expect(await clienteEscreve(conv)).toMatchObject({ enviada: true })
    expect(mockEnvio.sendText).toHaveBeenCalledTimes(2)
  })

  test('15 mensagens simultâneas do mesmo cliente → 1 resposta', async () => {
    await ativarResposta(A, A.joao)
    const conv = await novaConversa(A, A.joao)
    await ausentar(A, A.joao)
    const msgs = await Promise.all(Array.from({ length: 15 }, (_, i) => mensagem(conv, { texto: `m${i}` })))
    const r = await Promise.all(msgs.map((m) => processarMensagemRecebida({ company_id: A.id, conversa_id: conv.id, mensagem: m, io })))
    expect(r.filter((x) => x.enviada)).toHaveLength(1)
    expect(mockEnvio.sendText).toHaveBeenCalledTimes(1)
    const [at] = await banco.ler('disponibilidade_atendimentos', { conversa_id: conv.id })
    expect(Number(at.total_mensagens)).toBe(15)
  })

  test('vários clientes: cada um recebe a sua', async () => {
    await ativarResposta(A, A.joao)
    const convs = await Promise.all([1, 2, 3, 4].map(() => novaConversa(A, A.joao)))
    await ausentar(A, A.joao)
    await Promise.all(convs.map((c) => clienteEscreve(c)))
    expect(mockEnvio.sendText).toHaveBeenCalledTimes(4)
    expect(new Set(mockEnvio.sendText.mock.calls.map((c) => c[0])).size).toBe(4)
  })

  test('mensagem personalizada e nome desconhecido', async () => {
    await ativarResposta(A, A.joao, 'pausa', 'Oi {primeiro_nome_cliente}, aqui é {primeiro_nome_atendente} de {departamento}. {nome_empresa}')
    const conv = await novaConversa(A, A.joao)
    const semNome = await novaConversa(A, A.joao, { nomeCliente: null })
    await ausentar(A, A.joao, { tipo: 'pausa' })
    await clienteEscreve(conv)
    await clienteEscreve(semNome)
    const textos = mockEnvio.sendText.mock.calls.map((c) => marcador.textoVisivel(c[1]))
    expect(textos).toEqual(['Oi Carlos, aqui é João de Vendas. Empresa A', 'Oi, aqui é João de Vendas. Empresa A'])
  })

  test('motivo real só com autorização do atendente', async () => {
    await ativarResposta(A, A.joao, 'personalizada', 'Estou em {motivo_ausencia}.')
    await banco.inserir('disponibilidade_usuario', { company_id: A.id, usuario_id: A.joao.id, expor_motivo: false })
    await ausentar(A, A.joao, { tipo: 'personalizada', rotulo: 'Consulta médica' })
    await clienteEscreve(await novaConversa(A, A.joao))
    await banco.atualizar('disponibilidade_usuario', { usuario_id: A.joao.id }, { expor_motivo: true })
    await clienteEscreve(await novaConversa(A, A.joao))
    const textos = mockEnvio.sendText.mock.calls.map((c) => marcador.textoVisivel(c[1]))
    expect(textos).toEqual(['Estou em uma ausência temporária.', 'Estou em Consulta médica.'])
  })

  test('ausente com a resposta desligada: não envia, mas conta o cliente aguardando', async () => {
    const conv = await novaConversa(A, A.joao)
    await ausentar(A, A.joao)
    expect(await clienteEscreve(conv)).toMatchObject({ enviada: false, motivo: 'resposta_desligada' })
    expect(mockEnvio.sendText).not.toHaveBeenCalled()
    expect(await banco.ler('disponibilidade_atendimentos', { conversa_id: conv.id })).toHaveLength(1)
  })

  test('resposta ligada só para almoço não vale em reunião', async () => {
    await ativarResposta(A, A.joao, 'almoco')
    await ausentar(A, A.joao, { tipo: 'reuniao' })
    expect(await clienteEscreve(await novaConversa(A, A.joao))).toMatchObject({ motivo: 'resposta_desligada' })
  })

  test('iniciar o almoço NÃO dispara nada para quem já estava conversando', async () => {
    await ativarResposta(A, A.joao)
    const conv = await novaConversa(A, A.joao)
    const antiga = await mensagem(conv, { quando: Date.now() - 60_000 })
    await ausentar(A, A.joao)
    expect(mockEnvio.sendText).not.toHaveBeenCalled()
    expect(await processarMensagemRecebida({ company_id: A.id, conversa_id: conv.id, mensagem: antiga })).toMatchObject({ motivo: 'anterior_a_ausencia' })
  })

  describe('restrições', () => {
    let conv
    beforeEach(async () => {
      await ativarResposta(A, A.joao)
      conv = await novaConversa(A, A.joao)
      await ausentar(A, A.joao)
    })
    const esperaNada = async (p, motivo) => {
      expect(await p).toMatchObject({ enviada: false, motivo })
      expect(mockEnvio.sendText).not.toHaveBeenCalled()
    }

    test('grupo', async () => esperaNada(clienteEscreve(await novaConversa(A, A.joao, { tipo: 'grupo', telefone: '120363@g.us' })), 'grupo'))
    test.each(['fechada', 'finalizada', 'encerrada'])('conversa %s', async (st) => esperaNada(clienteEscreve(await novaConversa(A, A.joao, { status_atendimento: st })), 'conversa_fechada'))
    test('sem responsável', async () => esperaNada(clienteEscreve(await novaConversa(A, null, { status_atendimento: 'aberta' })), 'sem_responsavel'))
    test('conversa de campanha', async () => esperaNada(clienteEscreve(await novaConversa(A, A.joao, { status_atendimento: 'mensagem_disparada' })), 'fora_de_atendimento'))
    test('responsável é outra pessoa, disponível', async () => esperaNada(clienteEscreve(await novaConversa(A, A.maria)), 'responsavel_disponivel'))
    test('mensagem histórica sincronizada', async () => esperaNada(clienteEscreve(conv, { quando: Date.now() - 20 * MIN }), 'historico'))
    test('mensagem de saída', async () => esperaNada(clienteEscreve(conv, { direcao: 'out' }), 'nao_e_cliente'))
    test('conversa de outra empresa com o id desta', async () => {
      await ligar(B)
      const m = await mensagem(conv)
      await esperaNada(processarMensagemRecebida({ company_id: B.id, conversa_id: conv.id, mensagem: m }), 'conversa_inexistente')
    })
    test('empresa desligada', async () => {
      await banco.atualizar('disponibilidade_config', { company_id: A.id }, { ativo: false })
      gate._cache.clear()
      await esperaNada(clienteEscreve(conv), 'desligado')
    })
    test('SMART_STATUS_ENABLED=false desliga na hora, mesmo com a empresa ligada', async () => {
      process.env.SMART_STATUS_ENABLED = 'false'
      await esperaNada(clienteEscreve(conv), 'desligado')
      expect(await rodarCiclo(io)).toEqual({ desligado: true })
    })
    test('automações da pessoa desligadas pelo gestor', async () => {
      await banco.inserir('disponibilidade_usuario', { company_id: A.id, usuario_id: A.joao.id, automacao_ativa: false })
      await esperaNada(clienteEscreve(conv), 'automacoes_desligadas')
    })
    test('outra automação já respondeu esta mensagem; a próxima do cliente recebe o aviso', async () => {
      const m = await mensagem(conv, { quando: Date.now() - 2000 })
      await mensagem(conv, { direcao: 'out', texto: 'Perfeito! Você foi direcionado para Vendas', quando: Date.now() - 1000 })
      await esperaNada(processarMensagemRecebida({ company_id: A.id, conversa_id: conv.id, mensagem: m }), 'ja_respondida')
      expect(await clienteEscreve(conv)).toMatchObject({ enviada: true })
    })
    test('o follow-up de orçamento (doc 45) não responde o cliente: o aviso de ausência sai', async () => {
      const m = await mensagem(conv, { quando: Date.now() - 2000 })
      await mensagem(conv, { direcao: 'out', texto: require('../helpers/followupMarcador').assinarFollowup('Conseguiu analisar o orçamento?'), quando: Date.now() - 1000 })
      expect(await processarMensagemRecebida({ company_id: A.id, conversa_id: conv.id, mensagem: m })).toMatchObject({ enviada: true })
    })
    test('tabelas ausentes: nada quebra', async () => {
      if (banco.nome !== 'memoria') return
      banco.estado.tabelasAusentes = true
      gate._cache.clear()
      await esperaNada(clienteEscreve(conv), 'desligado')
      expect(await rodarCiclo(io)).toMatchObject({ indisponivel: true })
      expect(await filtrarUsuariosParaDistribuicao(A.id, [1, 2])).toEqual([1, 2])
    })
  })

  describe('corridas até o envio', () => {
    let conv
    beforeEach(async () => {
      await ativarResposta(A, A.joao)
      conv = await novaConversa(A, A.joao)
      await ausentar(A, A.joao)
    })
    /** Executa `acao` no meio do processamento, logo antes da reserva. */
    const noMeio = (acao) => {
      const addr = require('../services/chat/identity/conversationAddressService')
      addr.resolveConversationProvider.mockImplementationOnce(async () => { await acao(); return 'whapi' })
    }

    test('transferida durante o processamento → cancela', async () => {
      noMeio(() => banco.atualizar('conversas', { id: conv.id }, { atendente_id: A.maria.id }))
      expect(await clienteEscreve(conv)).toMatchObject({ enviada: false, motivo: 'responsavel_mudou' })
      expect(mockEnvio.sendText).not.toHaveBeenCalled()
      expect((await banco.ler('disponibilidade_respostas', { conversa_id: conv.id }))[0].estado).toBe('cancelada')
    })
    test('atendente voltou durante o processamento → cancela', async () => {
      noMeio(() => sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id }))
      expect(await clienteEscreve(conv)).toMatchObject({ enviada: false, motivo: 'ausencia_encerrada' })
      expect(mockEnvio.sendText).not.toHaveBeenCalled()
    })
    test('voltou e saiu de novo: a resposta da sessão antiga não sai', async () => {
      noMeio(async () => {
        await sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id })
        await ausentar(A, A.joao, { tipo: 'pausa' })
      })
      expect(await clienteEscreve(conv)).toMatchObject({ motivo: 'ausencia_encerrada' })
    })
    test('conversa finalizada durante o processamento → cancela', async () => {
      noMeio(() => banco.atualizar('conversas', { id: conv.id }, { status_atendimento: 'fechada' }))
      expect(await clienteEscreve(conv)).toMatchObject({ motivo: 'conversa_fechada' })
    })
    test('empresa desligada no meio → cancela', async () => {
      noMeio(async () => { await banco.atualizar('disponibilidade_config', { company_id: A.id }, { ativo: false }); gate._cache.clear() })
      expect(await clienteEscreve(conv)).toMatchObject({ motivo: 'desligado' })
      expect(mockEnvio.sendText).not.toHaveBeenCalled()
    })
    test('transferida durante a ausência: o novo responsável (disponível) não gera resposta', async () => {
      await banco.atualizar('conversas', { id: conv.id }, { atendente_id: A.maria.id })
      expect(await clienteEscreve(conv)).toMatchObject({ motivo: 'responsavel_disponivel' })
    })
  })

  describe('falhas de envio', () => {
    let conv
    beforeEach(async () => {
      await ativarResposta(A, A.joao)
      conv = await novaConversa(A, A.joao)
      await ausentar(A, A.joao)
    })

    test('recusa definitiva: registra e tenta de novo só na próxima mensagem (máx. 3)', async () => {
      mockEnvio.sendText.mockResolvedValue({ ok: false, error: 'token inválido', httpStatus: 401 })
      for (let i = 0; i < 6; i += 1) await clienteEscreve(conv)
      expect(mockEnvio.sendText).toHaveBeenCalledTimes(3)
      const [r] = await banco.ler('disponibilidade_respostas', { conversa_id: conv.id })
      expect(r).toMatchObject({ estado: 'falhou' })
      expect(r.erro).toMatch(/token/)
      expect((await banco.ler('mensagens', { conversa_id: conv.id })).filter((m) => m.direcao === 'out')).toHaveLength(0)
    })
    test('falhou e depois normalizou: a próxima mensagem recebe', async () => {
      mockEnvio.sendText.mockResolvedValueOnce({ ok: false, error: 'canal', httpStatus: 400 })
      await clienteEscreve(conv)
      expect(await clienteEscreve(conv)).toMatchObject({ enviada: true })
      expect(await clienteEscreve(conv)).toMatchObject({ enviada: false })
    })
    test('timeout (incerto): nunca reenvia', async () => {
      mockEnvio.sendText.mockRejectedValueOnce(new Error('timeout'))
      expect(await clienteEscreve(conv)).toMatchObject({ enviada: true, estado: 'incerta' })
      for (let i = 0; i < 3; i += 1) expect(await clienteEscreve(conv)).toMatchObject({ enviada: false })
      expect(mockEnvio.sendText).toHaveBeenCalledTimes(1)
    })
    test('processo caiu depois de reservar: não envia (nunca arrisca duplicar)', async () => {
      const s = await sessoes.getSessaoAtiva(A.id, A.joao.id)
      await banco.inserir('disponibilidade_respostas', { company_id: A.id, sessao_id: s.id, usuario_id: A.joao.id, conversa_id: conv.id, estado: 'reservada', mensagem_gatilho_id: 1, gatilho_em: new Date().toISOString() })
      expect(await clienteEscreve(conv)).toMatchObject({ enviada: false, motivo: 'ja_enviada_nesta_ausencia' })
    })
    test('falhou e o atendente voltou: não dispara depois do retorno', async () => {
      mockEnvio.sendText.mockResolvedValueOnce({ ok: false, error: 'canal', httpStatus: 400 })
      await clienteEscreve(conv)
      await sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id })
      expect(await clienteEscreve(conv)).toMatchObject({ enviada: false })
      expect(mockEnvio.sendText).toHaveBeenCalledTimes(1)
    })
    test('eco do provedor chegou antes do insert: não duplica a bolha e mantém a assinatura', async () => {
      mockEnvio.sendText.mockImplementationOnce(async (_f, t) => {
        const id = 'true_5534@c.us_3EB0ECO0000000001'
        await mensagem(conv, { direcao: 'out', texto: marcador.textoVisivel(t), whatsapp_id: id })
        return { ok: true, messageId: id, provider: 'whapi', ackConfirmed: true }
      })
      expect(await clienteEscreve(conv)).toMatchObject({ enviada: true })
      const saidas = (await banco.ler('mensagens', { conversa_id: conv.id })).filter((m) => m.direcao === 'out')
      expect(saidas).toHaveLength(1)
      expect(marcador.ehRespostaAusencia(saidas[0].texto)).toBe(true)
      expect(emitBotMensagemRealtime).not.toHaveBeenCalled()
    })
  })
})

// ===========================================================================
describe('gancho do webhook', () => {
  const svc = require('../services/disponibilidade/autoRespostaService')
  const payload = { phone: '5534999@c.us', chatId: '5534999@c.us' }
  let espia
  beforeEach(() => { espia = jest.spyOn(svc, 'processarMensagemRecebida').mockResolvedValue({}) })
  afterEach(() => espia.mockRestore())
  const disparar = async (extra) => {
    scheduleInboundDisponibilidade({ companyId: 1, conversaId: 2, mensagem: { id: 3, direcao: 'in', criado_em: '2026-12-01T12:00:00Z' }, fromMe: false, isGroup: false, type: 'text', phone: '5534999', payload, ...extra })
    await new Promise((r) => setImmediate(r))
  }

  test('mensagem real do cliente agenda o processamento', async () => {
    await disparar({})
    expect(espia).toHaveBeenCalledTimes(1)
  })
  test.each([
    ['própria (fromMe)', { fromMe: true }],
    ['grupo', { isGroup: true }],
    ['grupo pelo JID', { payload: { chatId: '1203@g.us' } }],
    ['reação', { type: 'reaction' }],
    ['status/stories', { payload: { from: 'status@broadcast' } }],
    ['ack', { type: 'message_ack' }],
    ['evento de sistema', { type: 'e2e_notification' }],
    ['sem id', { mensagem: {} }],
  ])('ignora: %s', async (_n, extra) => {
    await disparar(extra)
    expect(espia).not.toHaveBeenCalled()
  })
  test('erro no serviço não escapa para o webhook', async () => {
    espia.mockRejectedValueOnce(new Error('x'))
    await expect(disparar({})).resolves.toBeUndefined()
  })
})

// ===========================================================================
describe('agendador', () => {
  beforeEach(() => ligar(A))

  test('inicia sozinho no horário, com o navegador fechado', async () => {
    await agenda(A, A.joao)
    const r = await rodarCiclo(io)
    expect(r).toMatchObject({ iniciadas: 1 })
    expect(await sessoes.getSessaoAtiva(A.id, A.joao.id)).toMatchObject({ tipo: 'almoco', origem: 'automatica', usuario_nome: 'João Silva' })
    expect(emitidos.some((e) => e.ev === 'disponibilidade:aviso' && e.payload.tipo === 'almoco_iniciado')).toBe(true)
  })

  test('modo manual: o horário programado não inicia nada', async () => {
    await agenda(A, A.joao, { config: { modo: 'manual' } })
    await rodarCiclo(io)
    expect(await sessoes.getSessaoAtiva(A.id, A.joao.id)).toBeNull()
  })

  test.each([
    ['empresa não permite automático', () => banco.atualizar('disponibilidade_config', { company_id: A.id }, { permite_automatico: false })],
    ['automações da pessoa desligadas', () => banco.atualizar('disponibilidade_usuario', { usuario_id: A.joao.id }, { automacao_ativa: false })],
    ['usuário inativo', () => banco.atualizar('usuarios', { id: A.joao.id }, { ativo: false })],
    ['empresa desligada', () => banco.atualizar('disponibilidade_config', { company_id: A.id }, { ativo: false })],
  ])('não inicia: %s', async (_n, preparar) => {
    await agenda(A, A.joao)
    await preparar()
    await rodarCiclo(io)
    expect(await banco.ler('disponibilidade_sessoes')).toHaveLength(0)
  })

  test('retorna sozinho no término e não inicia de novo', async () => {
    await agenda(A, A.joao)
    await rodarCiclo(io)
    const r = await rodarCiclo(io, new Date(Date.now() + 51 * MIN))
    expect(r).toMatchObject({ encerradas: 1, iniciadas: 0 })
    expect((await banco.ler('disponibilidade_sessoes'))[0]).toMatchObject({ status: 'encerrada', motivo_fim: 'retorno_automatico', encerrado_por: null })
  })

  test('retorno automático desligado: continua ausente', async () => {
    await agenda(A, A.joao, { config: { retorno_automatico: false } })
    await rodarCiclo(io)
    await rodarCiclo(io, new Date(Date.now() + 51 * MIN))
    expect(await sessoes.getSessaoAtiva(A.id, A.joao.id)).not.toBeNull()
  })

  test('retorno antecipado: o agendador não reinicia o mesmo almoço', async () => {
    await agenda(A, A.joao)
    await rodarCiclo(io)
    await sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id, autor_id: A.joao.id })
    for (let i = 0; i < 3; i += 1) expect(await rodarCiclo(io)).toMatchObject({ iniciadas: 0 })
    expect(await sessoes.getSessaoAtiva(A.id, A.joao.id)).toBeNull()
  })

  test('almoço manual dentro da janela e retorno: o automático não começa depois', async () => {
    await agenda(A, A.joao)
    await ausentar(A, A.joao)
    await sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id, autor_id: A.joao.id })
    expect(await rodarCiclo(io)).toMatchObject({ iniciadas: 0 })
  })

  test('almoço feito à mão ANTES do horário: o programado do dia não inicia', async () => {
    await agenda(A, A.joao, { antes: -30, depois: 90 })
    await ausentar(A, A.joao, { duracao_min: 20 })
    await sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id, autor_id: A.joao.id })
    expect(await rodarCiclo(io, new Date(Date.now() + 31 * MIN))).toMatchObject({ iniciadas: 0 })
  })

  test('ausência manual tem prioridade: o automático não a substitui nem começa depois dela', async () => {
    await agenda(A, A.joao)
    await ausentar(A, A.joao, { tipo: 'reuniao', duracao_min: 15 })
    await rodarCiclo(io)
    expect(await sessoes.getSessaoAtiva(A.id, A.joao.id)).toMatchObject({ tipo: 'reuniao' })
    await rodarCiclo(io, new Date(Date.now() + 16 * MIN)) // reunião acabou, ainda dentro da janela
    await rodarCiclo(io, new Date(Date.now() + 17 * MIN))
    expect(await sessoes.getSessaoAtiva(A.id, A.joao.id)).toBeNull()
  })

  test('agendador concorrente (2 processos): abre uma vez só', async () => {
    await agenda(A, A.joao)
    const sup = require('../config/supabase')
    const j = regras.janelaAtual((await banco.ler('disponibilidade_horarios')).map((h) => ({ ...h })), new Date(), TZ)
    const p = { p_company_id: A.id, p_usuario_id: A.joao.id, p_chave: j.chave, p_inicio: new Date().toISOString(), p_retorno: j.fim.toISOString(), p_retorno_automatico: true, p_usuario_nome: 'João', p_departamento_id: null, p_departamento_nome: null }
    const r = await Promise.all(Array.from({ length: 8 }, () => sup.rpc('disponibilidade_abrir_automatica', p)))
    expect(r.filter((x) => x.data)).toHaveLength(1)
    expect(await banco.ler('disponibilidade_sessoes')).toHaveLength(1)
  })

  test('período que já terminou não inicia retroativamente', async () => {
    await agenda(A, A.joao, { antes: 120, depois: -60 })
    expect(await rodarCiclo(io)).toMatchObject({ iniciadas: 0 })
  })

  test('servidor fora do ar durante o almoço: ao voltar, encerra o vencido e não dispara nada', async () => {
    await ativarResposta(A, A.joao)
    await agenda(A, A.joao)
    await rodarCiclo(io)
    const conv = await novaConversa(A, A.joao)
    mockEnvio.sendText.mockClear()
    const r = await rodarCiclo(io, new Date(Date.now() + 3 * 60 * MIN))
    expect(r).toMatchObject({ encerradas: 1, iniciadas: 0 })
    expect(mockEnvio.sendText).not.toHaveBeenCalled()
    expect(await clienteEscreve(conv)).toMatchObject({ enviada: false })
  })

  test('servidor subiu no meio da janela: inicia pelo restante do período', async () => {
    await agenda(A, A.joao, { antes: 40, depois: 20 })
    await rodarCiclo(io)
    const s = await sessoes.getSessaoAtiva(A.id, A.joao.id)
    expect(new Date(s.retorno_previsto) - Date.now()).toBeLessThanOrEqual(20 * MIN)
    expect(Date.now() - new Date(s.inicio)).toBeLessThan(10_000)
  })

  test('falha temporária no banco não derruba o ciclo; o próximo se recupera', async () => {
    await agenda(A, A.joao)
    const sup = require('../config/supabase')
    const original = sup.rpc
    sup.rpc = async () => ({ data: null, error: { code: '57P01', message: 'conexão caiu' } })
    expect(await rodarCiclo(io)).toMatchObject({ iniciadas: 0 })
    sup.rpc = original
    expect(await rodarCiclo(io)).toMatchObject({ iniciadas: 1 })
  })

  test('lembrete antes do almoço: uma vez só', async () => {
    await agenda(A, A.joao, { antes: -4, depois: 64, config: { modo: 'manual', lembrete_ativo: true, lembrete_antecedencia_min: 5 } })
    for (let i = 0; i < 3; i += 1) await rodarCiclo(io)
    const avisos = emitidos.filter((e) => e.payload.tipo === 'almoco_proximo')
    expect(avisos).toHaveLength(1)
    expect(avisos[0].payload.minutos).toBeLessThanOrEqual(5)
  })

  test('adiar o almoço: não inicia antes do novo horário e inicia depois', async () => {
    await agenda(A, A.joao)
    await sessoes.adiarAlmoco({ company_id: A.id, usuario_id: A.joao.id, minutos: 10 })
    expect(await rodarCiclo(io)).toMatchObject({ iniciadas: 0 })
    expect(await rodarCiclo(io, new Date(Date.now() + 11 * MIN))).toMatchObject({ iniciadas: 1 })
  })

  test('aviso de retorno próximo: uma vez; prorrogar rearma o aviso', async () => {
    const s = await ausentar(A, A.joao, { tipo: 'pausa', duracao_min: 10 })
    await banco.atualizar('disponibilidade_sessoes', { id: s.id }, { inicio: new Date(Date.now() - 6 * MIN).toISOString(), retorno_previsto: new Date(Date.now() + 4 * MIN).toISOString() })
    await rodarCiclo(io)
    await rodarCiclo(io)
    expect(emitidos.filter((e) => e.payload.tipo === 'retorno_proximo')).toHaveLength(1)
    await sessoes.prorrogarAusencia({ company_id: A.id, usuario_id: A.joao.id, minutos: 10 })
    await rodarCiclo(io, new Date(Date.now() + 10 * MIN))
    expect(emitidos.filter((e) => e.payload.tipo === 'retorno_proximo')).toHaveLength(2)
  })

  test('horário alterado durante o almoço automático acompanha o novo término; prorrogado não muda', async () => {
    await agenda(A, A.joao)
    await rodarCiclo(io)
    const fim = regras.formatarHora(Date.now() + 90 * MIN, TZ)
    for (const h of await banco.ler('disponibilidade_horarios')) await banco.atualizar('disponibilidade_horarios', { usuario_id: A.joao.id, dia_semana: h.dia_semana }, { fim })
    const s = await sessoes.realinharAlmocoAutomatico({ company_id: A.id, usuario_id: A.joao.id })
    expect(regras.formatarHora(s.retorno_previsto, TZ)).toBe(fim)
    await sessoes.prorrogarAusencia({ company_id: A.id, usuario_id: A.joao.id, minutos: 5 })
    expect(await sessoes.realinharAlmocoAutomatico({ company_id: A.id, usuario_id: A.joao.id })).toBeNull()
  })

  test('setor sem cobertura: avisa só gestores do setor e não repete dentro do intervalo', async () => {
    await banco.atualizar('disponibilidade_config', { company_id: A.id }, { alerta_cobertura: true })
    for (const u of [A.joao, A.maria, A.super]) await ausentar(A, u)
    emitidos = []
    await rodarCiclo(io)
    await rodarCiclo(io)
    const av = emitidos.filter((e) => e.payload.tipo === 'sem_cobertura')
    expect(av.map((e) => e.sala).sort()).toEqual([`usuario_${A.admin.id}`, `usuario_${A.super.id}`].sort())
    expect(av[0].payload.departamento).toBe('Vendas')
    await rodarCiclo(io, new Date(Date.now() + 59 * MIN))
    expect(emitidos.filter((e) => e.payload.tipo === 'sem_cobertura')).toHaveLength(2)
  })

  test('alerta de cobertura desligado por padrão', async () => {
    for (const u of [A.joao, A.maria, A.super]) await ausentar(A, u)
    await rodarCiclo(io)
    expect(emitidos.filter((e) => e.payload.tipo === 'sem_cobertura')).toHaveLength(0)
  })
})

// ===========================================================================
describe('distribuição de novos atendimentos', () => {
  const ids = () => [A.joao.id, A.maria.id]

  test('desligado e "manter": lista original, sem mexer', async () => {
    expect(await filtrarUsuariosParaDistribuicao(A.id, ids())).toEqual(ids())
    await ligar(A)
    await ausentar(A, A.joao)
    expect(await filtrarUsuariosParaDistribuicao(A.id, ids())).toEqual(ids())
  })
  test('"bloquear": ausente não recebe; ao voltar, participa de novo; todos ausentes → fila do setor', async () => {
    await ligar(A, { modo_filas: 'bloquear' })
    await ausentar(A, A.joao)
    expect(await filtrarUsuariosParaDistribuicao(A.id, ids())).toEqual([A.maria.id])
    await ausentar(A, A.maria)
    expect(await filtrarUsuariosParaDistribuicao(A.id, ids())).toEqual([])
    await sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id })
    expect(await filtrarUsuariosParaDistribuicao(A.id, ids())).toEqual([A.joao.id])
  })
  test('"redistribuir": prefere disponíveis; sem nenhum, vale a regra original (sem órfãos)', async () => {
    await ligar(A, { modo_filas: 'redistribuir' })
    await ausentar(A, A.joao)
    expect(await filtrarUsuariosParaDistribuicao(A.id, ids())).toEqual([A.maria.id])
    await ausentar(A, A.maria)
    expect(await filtrarUsuariosParaDistribuicao(A.id, ids())).toEqual(ids())
  })
  test('ausência em outra empresa não interfere', async () => {
    await ligar(A, { modo_filas: 'bloquear' })
    await ligar(B)
    await ausentar(B, B.joao)
    expect(await filtrarUsuariosParaDistribuicao(A.id, [B.joao.id])).toEqual([B.joao.id])
  })

  describe('transferToDepartment (distribuição real do chatbot)', () => {
    const { transferToDepartment } = require('../services/chatbotTriageService')
    const sup = require('../config/supabase')
    const distribuir = async (tipo = 'menor_carga') => {
      const conv = await novaConversa(A, null, { departamento_id: null, status_atendimento: 'aberta' })
      const r = await transferToDepartment(
        { from: (t) => (t === 'atendimentos' ? { insert: async () => ({}) } : sup.from(t)) },
        A.id, conv.id, A.vendas.id, { tipo_distribuicao: tipo, transferMode: 'departamento' }
      )
      return { r, conv: (await banco.ler('conversas', { id: conv.id }))[0] }
    }
    test('sem Smart Status: distribui como sempre', async () => {
      const { r } = await distribuir()
      expect(r.ok).toBe(true)
      expect([A.joao.id, A.maria.id, A.super.id]).toContain(r.atendente_id)
    })
    test.each(['menor_carga', 'round_robin'])('%s + bloquear: cai só em quem está disponível', async (tipo) => {
      await ligar(A, { modo_filas: 'bloquear' })
      await ausentar(A, A.joao)
      await ausentar(A, A.super)
      for (let i = 0; i < 3; i += 1) expect((await distribuir(tipo)).r.atendente_id).toBe(A.maria.id)
    })
    test('bloquear com todos ausentes: conversa fica ABERTA no setor, sem órfã', async () => {
      await ligar(A, { modo_filas: 'bloquear' })
      for (const u of [A.joao, A.maria, A.super]) await ausentar(A, u)
      const { r, conv } = await distribuir()
      expect(r.ok).toBe(true)
      expect(conv).toMatchObject({ atendente_id: null, departamento_id: A.vendas.id, status_atendimento: 'aberta' })
    })
  })
})

// ===========================================================================
describe('pendências e leitura de "última mensagem"', () => {
  beforeEach(() => ligar(A))

  test('resposta automática não conta como resposta; a humana (painel ou celular) sim', async () => {
    await ativarResposta(A, A.joao)
    const [c1, c2, c3] = await Promise.all([1, 2, 3].map(() => novaConversa(A, A.joao)))
    await ausentar(A, A.joao)
    for (const c of [c1, c2, c3]) await clienteEscreve(c)
    expect((await calcularPendentes(A.id, [A.joao.id])).map((p) => p.conversa_id).sort()).toEqual([c1.id, c2.id, c3.id].sort())
    await mensagem(c1, { direcao: 'out', texto: 'Oi, voltei', autor: A.joao.id, quando: Date.now() + 2000 })
    await mensagem(c2, { direcao: 'out', texto: 'Respondi pelo celular', quando: Date.now() + 2000 })
    expect((await calcularPendentes(A.id, [A.joao.id])).map((p) => p.conversa_id)).toEqual([c3.id])
    const ats = await banco.ler('disponibilidade_atendimentos', { resolvida_motivo: 'respondida' })
    expect(ats).toHaveLength(2)
  })

  test('mídia sem texto enviada pelo atendente também resolve', async () => {
    const c = await novaConversa(A, A.joao)
    await ausentar(A, A.joao)
    await clienteEscreve(c)
    await mensagem(c, { direcao: 'out', texto: '', autor: A.joao.id, quando: Date.now() + 2000 })
    expect(await calcularPendentes(A.id, [A.joao.id])).toEqual([])
  })

  test('finalizada e transferida saem da lista; nova mensagem reabre a pendência', async () => {
    const [c1, c2] = [await novaConversa(A, A.joao), await novaConversa(A, A.joao)]
    await ausentar(A, A.joao)
    await clienteEscreve(c1)
    await clienteEscreve(c2)
    await banco.atualizar('conversas', { id: c1.id }, { status_atendimento: 'fechada' })
    await banco.atualizar('conversas', { id: c2.id }, { atendente_id: A.maria.id })
    expect(await calcularPendentes(A.id, [A.joao.id])).toEqual([])
    await banco.atualizar('conversas', { id: c1.id }, { status_atendimento: 'em_atendimento' })
    await clienteEscreve(c1)
    expect(await calcularPendentes(A.id, [A.joao.id])).toHaveLength(1)
  })

  test('ordem: maior tempo de espera primeiro', async () => {
    const [c1, c2] = [await novaConversa(A, A.joao), await novaConversa(A, A.joao)]
    const s = await ausentar(A, A.joao)
    await banco.atualizar('disponibilidade_sessoes', { id: s.id }, { inicio: new Date(Date.now() - 9 * MIN).toISOString() })
    await clienteEscreve(c2, { quando: Date.now() - 2 * MIN })
    await clienteEscreve(c1, { quando: Date.now() - 8 * MIN })
    expect((await calcularPendentes(A.id, [A.joao.id])).map((p) => p.conversa_id)).toEqual([c1.id, c2.id])
  })

  test('Minhas Pendências/Supervisão: com a resposta automática por último, o cliente continua "aguardando"', async () => {
    await ativarResposta(A, A.joao)
    const c = await novaConversa(A, A.joao)
    await ausentar(A, A.joao)
    await clienteEscreve(c, { quando: Date.now() - 1000 })
    const [auto] = (await banco.ler('mensagens', { conversa_id: c.id })).filter((m) => m.direcao === 'out')
    const map = new Map([[c.id, { direcao: 'out', criado_em: auto.criado_em, conversa_id: c.id }]])
    await restaurarClienteAguardando(A.id, map)
    expect(map.get(c.id).direcao).toBe('in')
    // Resposta humana depois da automática: continua 'out'.
    const humano = new Map([[c.id, { direcao: 'out', criado_em: semFuso(Date.now() + 5000), conversa_id: c.id }]])
    await restaurarClienteAguardando(A.id, humano)
    expect(humano.get(c.id).direcao).toBe('out')
  })

  test('alerta sem resposta: a automática não zera o relógio do cliente', async () => {
    await ativarResposta(A, A.joao)
    const c = await novaConversa(A, A.joao)
    await ausentar(A, A.joao)
    await clienteEscreve(c, { texto: 'cadê?', quando: Date.now() - 1000 })
    const { fetchUltimaMensagem } = require('../services/atendimentoSemResposta/stateStore')
    expect(await fetchUltimaMensagem(A.id, c.id)).toMatchObject({ direcao: 'in', texto: 'cadê?' })
  })

  test('empresa que nunca configurou: leitura intacta, sem consultar respostas', async () => {
    const map = new Map([[1, { direcao: 'out', criado_em: '2026-12-01T12:00:00' }]])
    await restaurarClienteAguardando(B.id, map)
    expect(map.get(1).direcao).toBe('out')
  })

  test('filtro dos painéis: só em empresa que configurou; nas demais a consulta fica intacta', async () => {
    const q = { or: jest.fn(() => 'filtrada') }
    expect((await semRespostaAusencia(B.id))(q)).toBe(q)
    expect((await semRespostaAusencia(null))(q)).toBe(q)
    expect(q.or).not.toHaveBeenCalled()
    expect((await semRespostaAusencia(A.id))(q)).toBe('filtrada')
    expect(q.or).toHaveBeenCalledWith(marcador.FILTRO_SEM_RESPOSTA_AUSENCIA)
  })
})

// ===========================================================================
describe('API — minha disponibilidade', () => {
  test('401 sem token', async () => {
    expect((await request(app).get('/api/disponibilidade/resumo')).status).toBe(401)
  })

  test('desligada por padrão: resumo diz inativo e as ações recusam', async () => {
    const j = api(A, A.joao)
    expect((await j.get('/resumo')).body).toMatchObject({ ativo: false })
    expect((await j.post('/minha/iniciar', { tipo: 'almoco' })).status).toBe(403)
    expect(await banco.ler('disponibilidade_sessoes')).toHaveLength(0)
  })

  test('novo usuário: tudo desligado até configurar', async () => {
    await ligar(A)
    const { body } = await api(A, A.joao).get('/minha')
    expect(body.config).toMatchObject({ modo: 'manual', lembrete_ativo: false, expor_motivo: false })
    expect(body.horarios).toEqual([])
    expect(body.mensagens).toEqual({})
    expect(body.usuario).toMatchObject({ nome: 'João Silva', departamentos: [{ nome: 'Vendas' }] })
  })

  test('ciclo completo: salvar, iniciar, prorrogar, mudar retorno, voltar e ser saudado', async () => {
    await ligar(A)
    const j = api(A, A.joao)
    const salvo = await j.put('/minha', {
      modo: 'automatico', horarios: [{ dia_semana: 1, inicio: '12:00', fim: '13:00' }, { dia_semana: 5, inicio: '11:30', fim: '12:30' }],
      mensagens: { almoco: { ativa: true, texto: 'Volto às {hora_retorno}' } },
    })
    expect(salvo.status).toBe(200)
    expect(salvo.body.horarios.filter((h) => h.ativo)).toHaveLength(2)
    expect(salvo.body.mensagens.almoco).toEqual({ ativa: true, texto: 'Volto às {hora_retorno}' })

    expect((await j.post('/minha/iniciar', { tipo: 'reuniao', duracao_min: 30 })).status).toBe(200)
    expect((await j.post('/minha/iniciar', { tipo: 'pausa' })).body.code).toBe('SESSAO_ATIVA')
    expect((await j.post('/minha/prorrogar', { minutos: 10 })).body.sessao.prorrogacoes).toBe(1)
    const novo = new Date(Date.now() + 90 * MIN).toISOString()
    expect((await j.patch('/minha/retorno', { retorno_previsto: novo })).body.sessao.retorno_previsto).toBe(novo)

    const c = await novaConversa(A, A.joao)
    await clienteEscreve(c)
    expect((await j.post('/minha/retornar')).body.encerrada).toBe(true)
    const r = (await j.get('/resumo')).body
    expect(r.sessao).toBeNull()
    expect(r.retorno).toMatchObject({ clientes_aguardando: 1 })
    const pend = (await j.get('/minha/pendentes')).body.itens
    expect(pend).toEqual([expect.objectContaining({ conversa_id: c.id, nome: 'Carlos Lima', total_mensagens: 1 })])
    await j.post('/minha/retorno-visto', { sessao_id: r.retorno.sessao.id })
    expect((await j.get('/resumo')).body.retorno).toBeNull()
  })

  test('replicar/remover dia: dia fora do envio fica inativo, não é apagado', async () => {
    await ligar(A)
    const j = api(A, A.joao)
    await j.put('/minha', { horarios: [{ dia_semana: 1, inicio: '12:00', fim: '13:00' }, { dia_semana: 2, inicio: '12:00', fim: '13:00' }] })
    await j.put('/minha', { horarios: [{ dia_semana: 1, inicio: '12:00', fim: '13:00' }] })
    const h = await banco.ler('disponibilidade_horarios', { usuario_id: A.joao.id })
    expect(h).toHaveLength(2)
    expect(h.find((x) => Number(x.dia_semana) === 2).ativo).toBe(false)
  })

  test('entrada inválida → 400 e nada é gravado', async () => {
    await ligar(A)
    const j = api(A, A.joao)
    for (const body of [
      { modo: 'x' }, { retorno_automatico: 'sim' }, { lembrete_antecedencia_min: 500 },
      { horarios: [{ dia_semana: 9, inicio: '12:00', fim: '13:00' }] }, { horarios: 'x' },
      { mensagens: { almoco: { texto: 'Oi {senha}' } } }, { mensagens: { xx: { ativa: true } } },
      { personalizado_cor: 'red;background:url(x)' },
    ]) expect([body, (await j.put('/minha', body)).status]).toEqual([body, 400])
    expect(await banco.ler('disponibilidade_usuario')).toHaveLength(0)
    expect((await j.post('/minha/iniciar', { tipo: 'ferias' })).status).toBe(400)
    expect((await j.post('/minha/iniciar', { tipo: 'pausa', duracao_min: 99999 })).status).toBe(400)
  })

  describe('hierarquia empresa → gestor → atendente', () => {
    const corpo = { horarios: [{ dia_semana: 1, inicio: '12:00', fim: '13:00' }] }
    test('empresa não permite horários próprios', async () => {
      await ligar(A, { permite_horarios_proprios: false })
      expect((await api(A, A.joao).put('/minha', corpo)).status).toBe(403)
    })
    test('empresa não permite mensagens próprias (mas deixa ligar a resposta)', async () => {
      await ligar(A, { permite_mensagens_proprias: false })
      const j = api(A, A.joao)
      expect((await j.put('/minha', { mensagens: { almoco: { texto: 'Meu' } } })).status).toBe(403)
      expect((await j.put('/minha', { mensagens: { almoco: { ativa: true } } })).status).toBe(200)
    })
    test('empresa não permite manual / automático / prorrogação / mudar retorno', async () => {
      await ligar(A, { permite_manual: false, permite_automatico: false, permite_prorrogacao: false, permite_alterar_retorno: false })
      const j = api(A, A.joao)
      expect((await j.post('/minha/iniciar', { tipo: 'pausa' })).status).toBe(403)
      expect((await j.put('/minha', { modo: 'automatico' })).status).toBe(403)
      await ausentar(A, A.joao)
      expect((await j.post('/minha/prorrogar', { minutos: 5 })).status).toBe(403)
      expect((await j.patch('/minha/retorno', { retorno_previsto: new Date(Date.now() + MIN).toISOString() })).status).toBe(403)
      expect((await j.post('/minha/retornar')).status).toBe(200) // voltar nunca é bloqueado
    })
    test('travado pelo gestor: o atendente não altera e não consegue se destravar', async () => {
      await ligar(A)
      await banco.inserir('disponibilidade_usuario', { company_id: A.id, usuario_id: A.joao.id, bloqueado_gestor: true })
      const j = api(A, A.joao)
      expect((await j.put('/minha', corpo)).status).toBe(403)
      await j.put('/minha', { bloqueado_gestor: false })
      expect((await banco.ler('disponibilidade_usuario', { usuario_id: A.joao.id }))[0].bloqueado_gestor).toBe(true)
    })
  })

  test('com o módulo desligado, voltar a atender ainda funciona', async () => {
    await ligar(A)
    await ausentar(A, A.joao)
    process.env.SMART_STATUS_ENABLED = 'false'
    expect((await api(A, A.joao).post('/minha/retornar')).body.encerrada).toBe(true)
  })

  test('403 sem a permissão (override no usuário), inclusive direto na API', async () => {
    await ligar(A)
    await banco.inserir('usuario_permissoes', { usuario_id: A.joao.id, company_id: A.id, permissao_codigo: 'disponibilidade.alterar', concedido: false })
    const j = api(A, A.joao)
    expect((await j.post('/minha/iniciar', { tipo: 'pausa' })).status).toBe(403)
    await banco.inserir('usuario_permissoes', { usuario_id: A.joao.id, company_id: A.id, permissao_codigo: 'disponibilidade.ver', concedido: false })
    expect((await j.get('/minha')).status).toBe(403)
    expect((await j.get('/resumo')).body.ativo).toBe(false)
  })
})

// ===========================================================================
describe('API — gestão da equipe', () => {
  beforeEach(() => ligar(A))

  test('atendente comum: 403 em tudo da equipe', async () => {
    const j = api(A, A.joao)
    for (const p of ['/equipe', `/equipe/${A.maria.id}`, '/regras', '/historico', '/historico/exportar', '/indicadores', `/equipe/${A.maria.id}/auditoria`]) {
      expect([p, (await j.get(p)).status]).toEqual([p, 403])
    }
    expect((await j.put(`/equipe/${A.maria.id}`, { modo: 'automatico' })).status).toBe(403)
    expect((await j.post(`/equipe/${A.maria.id}/finalizar`)).status).toBe(403)
    expect((await j.post('/equipe/lote', { usuario_ids: [A.maria.id], alteracoes: { modo: 'manual' }, confirmar: true })).status).toBe(403)
    expect((await j.put('/regras', { ativo: false })).status).toBe(403)
  })

  test('supervisor vê e gerencia só o próprio setor; fora dele é 404', async () => {
    const s = api(A, A.super)
    expect((await s.get('/equipe')).body.itens.map((i) => i.nome).sort()).toEqual(['João Silva', 'Maria Souza', 'Sônia Supervisora'])
    expect((await s.get(`/equipe/${A.pedro.id}`)).status).toBe(404)
    expect((await s.put(`/equipe/${A.pedro.id}`, { modo: 'automatico' })).status).toBe(404)
    expect((await s.post('/equipe/lote', { usuario_ids: [A.joao.id, A.pedro.id], alteracoes: { modo: 'automatico' }, confirmar: true })).status).toBe(404)
    expect(await banco.ler('disponibilidade_usuario')).toHaveLength(0)
    expect((await s.get(`/historico?usuario_id=${A.pedro.id}`)).status).toBe(404)
    expect((await s.put('/regras', { ativo: false })).status).toBe(403)
  })

  test('isolamento entre empresas: ids da empresa B não existem para a A', async () => {
    await ligar(B)
    await ausentar(B, B.joao)
    const a = api(A, A.admin)
    expect((await a.get(`/equipe/${B.joao.id}`)).status).toBe(404)
    expect((await a.put(`/equipe/${B.joao.id}`, { modo: 'automatico' })).status).toBe(404)
    expect((await a.post(`/equipe/${B.joao.id}/finalizar`)).status).toBe(404)
    expect((await a.post(`/equipe/${B.joao.id}/iniciar`, { tipo: 'pausa' })).status).toBe(404)
    expect((await a.get(`/equipe/${B.joao.id}/auditoria`)).status).toBe(404)
    expect((await a.get(`/historico?usuario_id=${B.joao.id}`)).status).toBe(404)
    expect((await a.get('/historico')).body.itens).toEqual([])
    expect((await a.get('/equipe')).body.itens.map((i) => i.id)).not.toContain(B.joao.id)
    expect((await sessoes.getSessaoAtiva(B.id, B.joao.id))).not.toBeNull()
    // company_id no corpo/query é ignorado
    await a.put('/regras', { company_id: B.id, ativo: false })
    expect((await banco.ler('disponibilidade_config', { company_id: B.id }))[0].ativo).toBe(true)
  })

  test('um usuário da empresa B não encerra sessão da A usando o próprio token', async () => {
    await ligar(B)
    await ausentar(A, A.joao)
    const falso = `Bearer ${jwt.sign({ id: A.joao.id, company_id: B.id, perfil: 'atendente' }, process.env.JWT_SECRET)}`
    await request(app).post('/api/disponibilidade/minha/retornar').set('Authorization', falso)
    expect(await sessoes.getSessaoAtiva(A.id, A.joao.id)).not.toBeNull()
  })

  test('indicadores com dados reais', async () => {
    await ausentar(A, A.joao)
    await ausentar(A, A.maria, { tipo: 'reuniao' })
    await ausentar(A, A.pedro, { tipo: 'personalizada', rotulo: 'Banco' })
    await clienteEscreve(await novaConversa(A, A.joao))
    const { body } = await api(A, A.admin).get('/equipe')
    expect(body.indicadores).toEqual({ total: 5, disponiveis: 2, almoco: 1, pausa: 0, reuniao: 1, treinamento: 0, indisponiveis: 1, clientes_aguardando: 1 })
    expect(body.itens.find((i) => i.id === A.joao.id)).toMatchObject({ status: 'almoco', clientes_aguardando: 1 })
    expect(body.itens.find((i) => i.id === A.pedro.id)).toMatchObject({ status_rotulo: 'Banco', status_cor: 'ciano' })
  })

  test('gestor edita, finaliza ausência e tudo fica auditado', async () => {
    const a = api(A, A.admin)
    const r = await a.put(`/equipe/${A.joao.id}`, { modo: 'automatico', bloqueado_gestor: true, mensagens: { pausa: { ativa: true, texto: 'Segredo do texto' } } })
    expect(r.status).toBe(200)
    expect(r.body.config).toMatchObject({ modo: 'automatico', bloqueado_gestor: true })
    await ausentar(A, A.joao)
    expect((await a.post(`/equipe/${A.joao.id}/finalizar`)).status).toBe(200)
    expect((await a.post(`/equipe/${A.joao.id}/finalizar`)).status).toBe(409)
    const { body } = await a.get(`/equipe/${A.joao.id}/auditoria`)
    expect(body.itens.map((i) => i.acao)).toEqual(expect.arrayContaining(['configuracao_gestor', 'ausencia_iniciada', 'ausencia_encerrada']))
    expect(body.itens.find((i) => i.acao === 'configuracao_gestor').autor_nome).toBe('Ana Admin')
    expect(JSON.stringify(body)).not.toContain('Segredo do texto')
  })

  describe('alteração em massa', () => {
    const alteracoes = { modo: 'automatico', mensagens: { almoco: { ativa: true, texto: 'Texto do gestor' } } }
    test('sem confirmar é só prévia', async () => {
      const { body } = await api(A, A.admin).post('/equipe/lote', { usuario_ids: [A.joao.id, A.maria.id], alteracoes })
      expect(body).toMatchObject({ aplicado: false, total: 2 })
      expect(body.previa.map((p) => p.nome).sort()).toEqual(['João Silva', 'Maria Souza'])
      expect(await banco.ler('disponibilidade_usuario')).toHaveLength(0)
      expect(await banco.ler('disponibilidade_mensagens')).toHaveLength(0)
    })
    test('confirmado: preserva texto pessoal; só sobrescreve com autorização explícita', async () => {
      await ativarResposta(A, A.joao, 'almoco', 'Texto do João')
      const corpo = { usuario_ids: [A.joao.id, A.maria.id], alteracoes, confirmar: true }
      const r = await api(A, A.admin).post('/equipe/lote', corpo)
      expect(r.body.previa.find((p) => p.id === A.joao.id).mensagens_preservadas).toEqual(['Horário de almoço'])
      const texto = async (u) => (await banco.ler('disponibilidade_mensagens', { usuario_id: u.id }))[0].texto
      expect(await texto(A.joao)).toBe('Texto do João')
      expect(await texto(A.maria)).toBe('Texto do gestor')
      await api(A, A.admin).post('/equipe/lote', { ...corpo, sobrescrever_mensagens: true })
      expect(await texto(A.joao)).toBe('Texto do gestor')
    })
    test('seleção vazia ou sem alteração → 400', async () => {
      const a = api(A, A.admin)
      expect((await a.post('/equipe/lote', { usuario_ids: [], alteracoes })).status).toBe(400)
      expect((await a.post('/equipe/lote', { usuario_ids: [A.joao.id], alteracoes: {} })).status).toBe(400)
    })
  })

  test('regras: salvar valida, audita e desligar encerra as ausências sem apagar histórico', async () => {
    const a = api(A, A.admin)
    expect((await a.put('/regras', { modo_filas: 'x' })).status).toBe(400)
    expect((await a.put('/regras', { alerta_cobertura_intervalo_min: 1 })).status).toBe(400)
    expect((await a.put('/regras', { mensagens: { almoco: '{x_y}' } })).status).toBe(400)
    const r = await a.put('/regras', { modo_filas: 'bloquear', mensagens: { almoco: 'Padrão da empresa' } })
    expect(r.body.config).toMatchObject({ ativo: true, modo_filas: 'bloquear', mensagens: { almoco: 'Padrão da empresa' } })
    await ausentar(A, A.joao)
    await a.put('/regras', { ativo: false })
    expect(await sessoes.getSessaoAtiva(A.id, A.joao.id)).toBeNull()
    expect((await banco.ler('disponibilidade_sessoes', { usuario_id: A.joao.id }))[0]).toMatchObject({ motivo_fim: 'funcionalidade_desativada' })
    expect((await api(A, A.joao).get('/resumo')).body.ativo).toBe(false)
    expect((await banco.ler('disponibilidade_auditoria', { acao: 'regras_empresa' })).length).toBeGreaterThanOrEqual(2)
    await a.put('/regras', { ativo: true })
    expect((await api(A, A.joao).get('/resumo')).body).toMatchObject({ ativo: true, retorno: null })
  })

  test('efeito imediato: cache não segura a config antiga depois de salvar', async () => {
    await gate.empresaAtiva(A.id)
    await api(A, A.admin).put('/regras', { ativo: false })
    expect(await gate.empresaAtiva(A.id)).toBeNull()
  })
})

// ===========================================================================
describe('API — histórico, CSV e indicadores', () => {
  beforeEach(() => ligar(A))

  async function cenario() {
    await ativarResposta(A, A.joao)
    const c = await novaConversa(A, A.joao)
    const s = await ausentar(A, A.joao)
    await clienteEscreve(c)
    await sessoes.prorrogarAusencia({ company_id: A.id, usuario_id: A.joao.id, minutos: 5 })
    await sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id, autor_id: A.joao.id })
    await ausentar(A, A.pedro, { tipo: 'treinamento' })
    return { c, s }
  }

  test('histórico traz totais, responsáveis e motivo; filtros funcionam', async () => {
    await cenario()
    const a = api(A, A.admin)
    const { body } = await a.get('/historico')
    expect(body.total).toBe(2)
    expect(body.itens.find((i) => i.tipo === 'almoco')).toMatchObject({
      usuario_nome: 'João Silva', departamento_nome: 'Vendas', origem_rotulo: 'Manual', iniciado_por: 'João Silva', encerrado_por: 'João Silva',
      prorrogacoes: 1, minutos_prorrogados: 5, clientes_mensagens: 1, respostas_enviadas: 1, motivo_fim: 'Retorno do atendente',
    })
    expect((await a.get('/historico?tipo=treinamento')).body.total).toBe(1)
    expect((await a.get(`/historico?departamento_id=${A.suporte.id}`)).body.itens[0].usuario_nome).toBe('Pedro Suporte')
    expect((await a.get(`/historico?usuario_id=${A.joao.id}`)).body.total).toBe(1)
    expect((await a.get('/historico?de=2020-01-01&ate=2020-01-31')).body.total).toBe(0)
    expect((await a.get('/historico?de=2026-02-31')).status).toBe(400)
    expect((await a.get('/historico?tipo=x')).status).toBe(400)
    expect((await a.get('/historico?por_pagina=5&pagina=1')).body.por_pagina).toBe(5)
  })

  test('supervisor só vê o histórico do próprio setor', async () => {
    await cenario()
    expect((await api(A, A.super).get('/historico')).body.itens.map((i) => i.usuario_nome)).toEqual(['João Silva'])
  })

  test('CSV: permissão própria, acentos e proteção contra fórmula', async () => {
    await banco.atualizar('usuarios', { id: A.joao.id }, { nome: '=HYPERLINK("x")' })
    await cenario()
    const r = await api(A, A.admin).get('/historico/exportar')
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toMatch(/text\/csv/)
    expect(r.text.charCodeAt(0)).toBe(0xfeff)
    expect(r.text).toMatch(/Retorno efetivo/)
    expect(r.text).not.toMatch(/(^|,)=HYPERLINK/m)
    await banco.inserir('usuario_permissoes', { usuario_id: A.super.id, company_id: A.id, permissao_codigo: 'disponibilidade.exportar', concedido: false })
    expect((await api(A, A.super).get('/historico/exportar')).status).toBe(403)
    expect((await api(A, A.super).get('/historico')).status).toBe(200)
  })

  test('indicadores complementares; espera real íntegra e ajuste de SLA só se ligado', async () => {
    const { c, s } = await cenario()
    await banco.atualizar('disponibilidade_sessoes', { id: s.id }, { inicio: new Date(Date.now() - 60 * MIN).toISOString(), fim: new Date(Date.now() - 10 * MIN).toISOString() })
    await banco.atualizar('disponibilidade_atendimentos', { conversa_id: c.id }, {
      primeira_msg_em: new Date(Date.now() - 50 * MIN).toISOString(), ultima_msg_em: new Date(Date.now() - 50 * MIN).toISOString(),
      resolvida_em: new Date(Date.now() - 5 * MIN).toISOString(), resolvida_motivo: 'respondida',
    })
    const de = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10)
    const a = api(A, A.admin)
    const { body } = await a.get(`/indicadores?de=${de}`)
    expect(body.resumo).toMatchObject({ tempo_medio_almoco_min: 50, clientes_aguardaram: 1, respostas_automaticas: 1, tempo_medio_retorno_min: 5 })
    expect(body.sla).toEqual({ considerar_ausencias: false, espera_media_real_min: 45 })
    expect(body.departamentos.map((d) => d.nome)).toEqual(['Suporte', 'Vendas'])
    expect(body.resumo.tempo_disponivel_min).not.toBeNull()
    await banco.atualizar('disponibilidade_config', { company_id: A.id }, { sla_considerar_ausencias: true })
    const sla = (await a.get(`/indicadores?de=${de}`)).body.sla
    expect(sla).toEqual({ considerar_ausencias: true, espera_media_real_min: 45, espera_media_ajustada_min: 5 })
  })
})

// ===========================================================================
describe('revisão adversarial: cada achado vira teste', () => {
  const fuso = require('../services/disponibilidade/fuso')
  const sup = require('../config/supabase')
  beforeEach(() => ligar(A))

  /** Faz a leitura de uma tabela falhar enquanto `fn` roda. */
  async function comFalha(tabela, fn) {
    const original = sup.from
    sup.from = (t) => {
      const b = original(t)
      if (t === tabela) b.then = (res, rej) => Promise.resolve({ data: null, error: { code: '57014', message: 'timeout' } }).then(res, rej)
      return b
    }
    try { return await fn() } finally { sup.from = original }
  }

  test('falha ao ler o fuso: o agendador pula a volta em vez de usar Brasília', async () => {
    await agenda(A, A.joao)
    await comFalha('ia_config', async () => expect(await rodarCiclo(io)).toMatchObject({ iniciadas: 0 }))
    expect(await banco.ler('disponibilidade_periodos')).toHaveLength(0)
    expect(await rodarCiclo(io)).toMatchObject({ iniciadas: 1 }) // o dia não foi consumido
  })

  test('fuso da empresa vem da UF configurada; falha não fica em cache', async () => {
    await banco.inserir('ia_config', { company_id: A.id, config: { chatbot_triage: { estado: 'AM', timezone: 'America/Manaus' } } })
    await comFalha('ia_config', () => expect(fuso.fusoDaEmpresa(A.id)).rejects.toThrow(/indispon/))
    expect((await fuso.fusoDaEmpresa(A.id)).timezone).toBe('America/Manaus')
    expect((await fuso.fusoDaEmpresa(B.id)).timezone).toBe('America/Sao_Paulo')
  })

  test('retorno automático vencido e agendador parado: não responde nem bloqueia a fila', async () => {
    await ativarResposta(A, A.joao)
    const conv = await novaConversa(A, A.joao)
    const s = await ausentar(A, A.joao)
    await banco.atualizar('disponibilidade_config', { company_id: A.id }, { modo_filas: 'bloquear' })
    gate._cache.clear()
    await banco.atualizar('disponibilidade_sessoes', { id: s.id }, { retorno_previsto: new Date(Date.now() - 1000).toISOString() })
    expect(await clienteEscreve(conv)).toMatchObject({ motivo: 'responsavel_disponivel' })
    expect(await filtrarUsuariosParaDistribuicao(A.id, [A.joao.id])).toEqual([A.joao.id])
    // Retorno MANUAL vencido: a pessoa ainda não voltou.
    await banco.atualizar('disponibilidade_sessoes', { id: s.id }, { retorno_automatico: false })
    expect(await clienteEscreve(conv)).toMatchObject({ enviada: true })
    expect(mockEnvio.sendText.mock.calls[0][1]).not.toMatch(/às \d\d:\d\d/) // não promete hora que já passou
  })

  test('usuário desativado: não responde mais e o agendador encerra a ausência', async () => {
    await ativarResposta(A, A.joao, 'indisponivel')
    const conv = await novaConversa(A, A.joao)
    await ausentar(A, A.joao, { tipo: 'indisponivel', duracao_min: undefined })
    await banco.atualizar('usuarios', { id: A.joao.id }, { ativo: false })
    expect(await clienteEscreve(conv)).toMatchObject({ motivo: 'responsavel_disponivel' })
    await rodarCiclo(io)
    expect((await banco.ler('disponibilidade_sessoes', { usuario_id: A.joao.id }))[0]).toMatchObject({ status: 'encerrada', motivo_fim: 'usuario_desativado' })
  })

  test('cliente escreve de novo entre a leitura e a gravação: não some da lista', async () => {
    const c = await novaConversa(A, A.joao)
    await ausentar(A, A.joao)
    await clienteEscreve(c)
    await mensagem(c, { direcao: 'out', texto: 'Já vejo', autor: A.joao.id, quando: Date.now() + 1000 })
    const original = sup.rpc
    sup.rpc = async (nome, p) => {
      if (nome === 'disponibilidade_resolver') await original('disponibilidade_registrar_inbound', { p_company_id: A.id, p_sessao_id: (await sessoes.getSessaoAtiva(A.id, A.joao.id)).id, p_usuario_id: A.joao.id, p_conversa_id: c.id, p_em: new Date(Date.now() + 3000).toISOString() })
      return original(nome, p)
    }
    await calcularPendentes(A.id, [A.joao.id])
    sup.rpc = original
    expect((await calcularPendentes(A.id, [A.joao.id])).map((p) => p.conversa_id)).toEqual([c.id])
  })

  test('80 respondidas = uma gravação só', async () => {
    const convs = []
    for (let i = 0; i < 12; i += 1) convs.push(await novaConversa(A, A.joao))
    await ausentar(A, A.joao)
    for (const c of convs) await clienteEscreve(c)
    for (const c of convs) await mensagem(c, { direcao: 'out', texto: 'ok', autor: A.joao.id, quando: Date.now() + 2000 })
    const original = sup.rpc
    const chamadas = []
    sup.rpc = (nome, p) => { chamadas.push(nome); return original(nome, p) }
    expect(await calcularPendentes(A.id, [A.joao.id])).toEqual([])
    sup.rpc = original
    expect(chamadas).toEqual(['disponibilidade_resolver'])
  })

  describe('assinatura', () => {
    test('sobrevive ao corte da prévia (500) e do cache (280), mesmo em texto de 1000 caracteres', () => {
      for (const t of ['a'.repeat(1000), `Olá, ${'b '.repeat(450)}`, 'Oi', '*Olá* tudo bem?']) {
        const s = marcador.assinarRespostaAusencia(t)
        expect(marcador.ehRespostaAusencia(s.slice(0, 280))).toBe(true)
        expect(marcador.textoVisivel(s)).toBe(marcador.textoVisivel(t))
      }
      expect(marcador.assinarRespostaAusencia('*Olá* tudo').startsWith('*Olá*')).toBe(true)
    })
    test('eco sem os invisíveis volta assinado antes de gravar; outros textos não mudam', () => {
      marcador.lembrarRespostaAusencia(A.id, 5, marcador.assinarRespostaAusencia('Volto às 13:00.'))
      expect(marcador.ehRespostaAusencia(marcador.reassinarEcoRespostaAusencia(A.id, 5, 'Volto às 13:00.'))).toBe(true)
      expect(marcador.reassinarEcoRespostaAusencia(A.id, 5, 'Oi')).toBe('Oi')
      expect(marcador.reassinarEcoRespostaAusencia(A.id, 6, 'Volto às 13:00.')).toBe('Volto às 13:00.')
      expect(marcador.reassinarEcoRespostaAusencia(A.id, 5, null)).toBeNull()
    })
  })

  test('descadastro (PARAR): conta o cliente, mas não manda a resposta de ausência', async () => {
    await ativarResposta(A, A.joao)
    const conv = await novaConversa(A, A.joao)
    await ausentar(A, A.joao)
    expect(await clienteEscreve(conv, { texto: 'PARAR' })).toMatchObject({ enviada: false, motivo: 'opt_out' })
    expect(await clienteEscreve(conv, { texto: 'vou parar aí na loja' })).toMatchObject({ enviada: true })
  })

  describe('fila de envio segura a mensagem', () => {
    let conv
    beforeEach(async () => {
      await ativarResposta(A, A.joao)
      conv = await novaConversa(A, A.joao)
      await ausentar(A, A.joao)
    })
    test('atendente voltou enquanto esperava na fila: nada sai e a próxima ausência funciona', async () => {
      mockEnvio.sendText.mockImplementationOnce(async (_f, _t, o) => {
        await sessoes.encerrarAusencia({ company_id: A.id, usuario_id: A.joao.id })
        await o.beforeRequest()
        throw new Error('não deveria chegar aqui')
      })
      expect(await clienteEscreve(conv)).toMatchObject({ enviada: false, motivo: 'ausencia_encerrada' })
      expect((await banco.ler('mensagens', { conversa_id: conv.id })).filter((m) => m.direcao === 'out')).toHaveLength(0)
      expect((await banco.ler('disponibilidade_respostas'))[0].estado).toBe('cancelada')
    })
    test('cancelada só na 2ª tentativa HTTP: a 1ª pode ter saído → incerta, nunca reenvia', async () => {
      mockEnvio.sendText.mockImplementationOnce(async (_f, _t, o) => {
        await o.beforeRequest()
        await mensagem(conv, { direcao: 'out', texto: 'respondi', autor: A.joao.id, quando: Date.now() + 500 })
        await o.beforeRequest()
      })
      await clienteEscreve(conv)
      expect((await banco.ler('disponibilidade_respostas'))[0].estado).toBe('incerta')
      await clienteEscreve(conv, { quando: Date.now() + 1000 })
      expect(mockEnvio.sendText).toHaveBeenCalledTimes(1)
    })
  })

  test('retorno mudado à mão não é sobrescrito ao editar a agenda', async () => {
    await agenda(A, A.joao)
    await rodarCiclo(io)
    const novo = new Date(Date.now() + 20 * MIN).toISOString()
    await sessoes.alterarRetorno({ company_id: A.id, usuario_id: A.joao.id, retorno_previsto: novo })
    expect(await sessoes.realinharAlmocoAutomatico({ company_id: A.id, usuario_id: A.joao.id })).toBeNull()
    expect(sessoes.iso((await sessoes.getSessaoAtiva(A.id, A.joao.id)).retorno_previsto)).toBe(novo)
  })

  test('configuração gravada não vira erro se a ausência mudou no meio', async () => {
    await agenda(A, A.joao)
    await rodarCiclo(io)
    const espia = jest.spyOn(sessoes, 'realinharAlmocoAutomatico').mockRejectedValue(Object.assign(new Error('mudou'), { statusCode: 409 }))
    const r = await api(A, A.admin).put(`/equipe/${A.joao.id}`, { horarios: [{ dia_semana: 2, inicio: '10:00', fim: '11:00' }] })
    espia.mockRestore()
    expect(r.status).toBe(200)
    expect(r.body.horarios.filter((h) => h.ativo)).toEqual([expect.objectContaining({ dia_semana: 2, inicio: '10:00' })])
  })

  test('o atendente não religa a automação que o gestor desligou', async () => {
    await banco.inserir('disponibilidade_usuario', { company_id: A.id, usuario_id: A.joao.id, automacao_ativa: false })
    await api(A, A.joao).put('/minha', { automacao_ativa: true, retorno_automatico: false })
    expect((await banco.ler('disponibilidade_usuario', { usuario_id: A.joao.id }))[0]).toMatchObject({ automacao_ativa: false, retorno_automatico: false })
  })

  test('regras: mudar um texto não apaga os outros; vazio volta ao padrão', async () => {
    const a = api(A, A.admin)
    await a.put('/regras', { mensagens: { almoco: 'A', pausa: 'B' } })
    await a.put('/regras', { mensagens: { pausa: 'C' } })
    expect((await a.get('/regras')).body.config.mensagens).toEqual({ almoco: 'A', pausa: 'C' })
    await a.put('/regras', { mensagens: { almoco: null } })
    expect((await a.get('/regras')).body.config.mensagens).toEqual({ pausa: 'C' })
  })

  test('ausência personalizada: nome e cor usados viram a sugestão seguinte', async () => {
    const j = api(A, A.joao)
    await j.post('/minha/iniciar', { tipo: 'personalizada', rotulo: 'Visita', cor: 'rosa' })
    await j.post('/minha/retornar')
    expect((await j.get('/minha')).body.config).toMatchObject({ personalizado_rotulo: 'Visita', personalizado_cor: 'rosa', modo: 'manual' })
  })

  test('Supervisão mostra a última mensagem DO CLIENTE, não o nosso aviso', async () => {
    await ativarResposta(A, A.joao)
    const c = await novaConversa(A, A.joao)
    await ausentar(A, A.joao)
    await clienteEscreve(c, { texto: 'cadê meu pedido?', quando: Date.now() - 1000 })
    const [auto] = (await banco.ler('mensagens', { conversa_id: c.id })).filter((m) => m.direcao === 'out')
    const map = new Map([[c.id, { direcao: 'out', texto: auto.texto, tipo: 'texto', criado_em: auto.criado_em }]])
    await restaurarClienteAguardando(A.id, map)
    expect(map.get(c.id)).toMatchObject({ direcao: 'in', texto: 'cadê meu pedido?' })
  })

  test('mesclar conversas duplicadas preserva o "já respondi nesta ausência"', async () => {
    await ativarResposta(A, A.joao)
    const [dup, canon] = [await novaConversa(A, A.joao), await novaConversa(A, A.joao)]
    await ausentar(A, A.joao)
    await clienteEscreve(dup)
    const { mergeConversasIntoCanonico } = require('../helpers/conversationSync')
    const cliente = { from: (t) => (['conversa_tags', 'atendimentos', 'conversa_unreads'].includes(t)
      ? { update: () => ({ in: () => ({ eq: async () => ({}) }) }) }
      : t === 'conversas' ? { ...sup.from(t), select: (...x) => sup.from(t).select(...x), delete: () => ({ in: () => ({ eq: async () => ({}) }) }) } : sup.from(t)) }
    await mergeConversasIntoCanonico(cliente, A.id, canon.id, [dup.id])
    expect(await banco.ler('disponibilidade_respostas', { conversa_id: canon.id })).toHaveLength(1)
    expect(await clienteEscreve(canon)).toMatchObject({ enviada: false, motivo: 'ja_enviada_nesta_ausencia' })
  })

  test('relatórios e agenda não travam o processo (Intl em cache)', () => {
    const semana = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dia_semana: d, ativo: true, inicio: '12:00', fim: '13:00' }))
    const t0 = process.hrtime.bigint()
    for (let i = 0; i < 2000; i += 1) regras.janelaAtual(semana, new Date(), TZ)
    expect(Number(process.hrtime.bigint() - t0) / 1e6 / 2000).toBeLessThan(0.6) // ms por atendente
  })
})

// ===========================================================================
describe('revisão das telas (o que aparece é o que acontece)', () => {
  beforeEach(() => ligar(A))
  const almocoTodoDia = async (u, inicio, fim, dias = [0, 1, 2, 3, 4, 5, 6]) => {
    for (const d of dias) await banco.inserir('disponibilidade_horarios', { company_id: A.id, usuario_id: u.id, dia_semana: d, inicio, fim, ativo: true })
  }
  const hhmm = (min) => regras.formatarHora(Date.now() + min * MIN, TZ)
  const diaDaSemana = (desloc) => {
    const p = regras.partesNoFuso(Date.now(), TZ)
    return new Date(Date.UTC(p.year, p.month - 1, p.day + desloc)).getUTCDay()
  }

  test('próximo almoço aparece mesmo se for só daqui a dias (sexta à noite → segunda)', async () => {
    await almocoTodoDia(A.joao, '12:00', '13:00', [diaDaSemana(4)])
    const r = await api(A, A.joao).get('/minha')
    expect(r.body.proximo_almoco).toBeTruthy()
    const eq = await api(A, A.admin).get('/equipe')
    const item = eq.body.itens.find((i) => i.id === A.joao.id)
    expect(item.proximo_almoco.inicio).toBe(r.body.proximo_almoco.inicio)
    expect(item.dias_almoco).toEqual([{ dia_semana: diaDaSemana(4), inicio: '12:00', fim: '13:00' }])
    expect(regras.janelasProximas([{ dia_semana: diaDaSemana(4), inicio: '12:00', fim: '13:00' }], new Date(), TZ)).toEqual([]) // agendador: só ontem/hoje/amanhã
  })

  test('almoço já feito hoje não aparece como próximo; adiado mostra o novo início', async () => {
    await agenda(A, A.joao, { antes: 10, depois: 50 })
    await ausentar(A, A.joao)
    await api(A, A.joao).post('/minha/retornar')
    const depois = (await api(A, A.joao).get('/minha')).body.proximo_almoco
    expect(new Date(depois.inicio).getTime()).toBeGreaterThan(Date.now() + 12 * 60 * MIN)

    await agenda(A, A.maria, { antes: -20, depois: 80 })
    expect((await api(A, A.maria).post('/minha/adiar-almoco', { minutos: 10 })).status).toBe(200)
    const adiado = (await api(A, A.maria).get('/minha')).body.proximo_almoco
    expect(adiado.adiado).toBe(true)
    expect(regras.formatarHora(adiado.inicio, TZ)).toBe(hhmm(30))
  })

  test('almoço "sem previsão" é respeitado mesmo com horário programado', async () => {
    await agenda(A, A.joao, { antes: -20, depois: 80, config: { modo: 'manual' } })
    const r = await api(A, A.joao).post('/minha/iniciar', { tipo: 'almoco', sem_previsao: true })
    expect(r.body.sessao.retorno_previsto).toBeNull()
    await api(A, A.joao).post('/minha/retornar')
    await agenda(A, A.maria, { antes: -20, depois: 80, config: { modo: 'manual' } })
    const p = await api(A, A.maria).post('/minha/iniciar', { tipo: 'almoco' })
    expect(p.body.sessao.retorno_previsto).toBeTruthy()
  })

  test('quem decide se pode prorrogar é o gestor, não o próprio atendente', async () => {
    const id = A.joao.id
    expect((await api(A, A.admin).put('/equipe/' + id, { permite_prorrogar: false })).body.config.permite_prorrogar).toBe(false)
    expect((await api(A, A.joao).put('/minha', { permite_prorrogar: true })).body.config.permite_prorrogar).toBe(false)
    await ausentar(A, A.joao)
    expect((await api(A, A.joao).post('/minha/prorrogar', { minutos: 5 })).status).toBe(403)
  })

  test('painel informa início automático permitido e os tipos que avisam o cliente', async () => {
    await ativarResposta(A, A.joao, 'almoco')
    await ativarResposta(A, A.joao, 'pausa')
    await api(A, A.admin).put('/regras', { permite_automatico: false })
    const eq = (await api(A, A.admin).get('/equipe')).body
    expect(eq.permite_automatico).toBe(false)
    expect(eq.itens.find((i) => i.id === A.joao.id).tipos_com_resposta).toEqual(['almoco', 'pausa'])
    const d = (await api(A, A.admin).get('/equipe/' + A.joao.id)).body
    expect(d).toMatchObject({ ativo: true, permite_automatico: false })
  })

  test('gestor coloca e tira alguém de ausência; fora do setor é 404', async () => {
    const r = await api(A, A.super).post('/equipe/' + A.joao.id + '/iniciar', { tipo: 'reuniao', duracao_min: 30 })
    expect(r.status).toBeLessThan(300)
    expect((await api(A, A.joao).get('/minha')).body.sessao).toMatchObject({ tipo: 'reuniao', origem: 'gestor' })
    expect((await api(A, A.super).post('/equipe/' + A.joao.id + '/finalizar')).status).toBeLessThan(300)
    expect((await api(A, A.super).post('/equipe/' + A.pedro.id + '/iniciar', { tipo: 'pausa' })).status).toBe(404)
    expect((await api(A, A.joao).post('/equipe/' + A.maria.id + '/iniciar', { tipo: 'pausa' })).status).toBe(403)
  })
})

describe('catálogo de permissões', () => {
  const { PERMISSOES_POR_CODIGO, perfilTemPermissaoPorPadrao } = require('../helpers/permissoesCatalogo')
  const { PERMISSOES } = require('../services/disponibilidade/constantes')
  test('todas existem, são pontilhadas e têm o padrão certo por perfil', () => {
    for (const c of Object.values(PERMISSOES)) {
      expect(PERMISSOES_POR_CODIGO[c]).toBeTruthy()
      expect(c).toMatch(/^disponibilidade\./)
    }
    for (const c of [PERMISSOES.VER, PERMISSOES.ALTERAR, PERMISSOES.HORARIOS, PERMISSOES.MENSAGENS]) expect(perfilTemPermissaoPorPadrao('atendente', c)).toBe(true)
    for (const c of [PERMISSOES.EQUIPE_VER, PERMISSOES.EQUIPE_GERENCIAR, PERMISSOES.HISTORICO, PERMISSOES.EXPORTAR]) {
      expect(perfilTemPermissaoPorPadrao('atendente', c)).toBe(false)
      expect(perfilTemPermissaoPorPadrao('supervisor', c)).toBe(true)
    }
    expect(perfilTemPermissaoPorPadrao('supervisor', PERMISSOES.REGRAS)).toBe(false)
  })
})
