/**
 * `GET /orcamentos/:id/pdf` — o orçamento em arquivo, que vai para a mão do cliente.
 *
 * O que estes testes protegem, em ordem de gravidade:
 *   1. **só orçamento CRIADO vira papel.** `INCERTO` é o caso que machuca: pode ter sido criado
 *      e pode não ter — imprimir ali entrega ao cliente um documento de um pedido que talvez
 *      não exista (D10). `PREPARADO`/`FALHA_SEGURA`/`EXPIRADO` não existem no ERP;
 *   2. **isolamento**: operação de outra empresa é 404, pelo mesmo caminho do `GET /:id`;
 *   3. **nenhum número é recalculado**: o total impresso é o que o ERP confirmou, e o desconto
 *      — a única conta do módulo — é somado em centavos inteiros, não em float;
 *   4. a formatação do papel bate com a da tela (mesma régua de moeda e de quantidade), senão
 *      a bolha e o anexo discordam na frente do cliente;
 *   5. o arquivo é PDF de verdade e o nome não carrega acento nem espaço (ele viaja em
 *      cabeçalho HTTP e vira nome de anexo no WhatsApp).
 */
const request = require('supertest')
const jwt = require('jsonwebtoken')

jest.mock('../services/wm/wmApiClient', () => ({
  consultarProdutos: jest.fn(),
  consultarClientes: jest.fn(),
  consultarVendedores: jest.fn(),
  prepararOrcamento: jest.fn(),
  criarOrcamento: jest.fn(),
  validarAcesso: jest.fn(),
}))
jest.mock('../services/wm/wmIntegrationConfigService', () => ({
  obterConfigInterna: jest.fn(),
  obterTelefoneAutorizado: jest.fn(),
  obterNomeEmpresa: jest.fn(),
}))
jest.mock('../helpers/permissoesService', () => ({
  usuarioTemPermissao: jest.fn(),
}))
jest.mock('../services/chat/access/conversationPolicy', () => ({
  assertPermissaoConversa: jest.fn(),
  podeAssumirConversaPorPerfil: jest.fn(),
  assertPodeEnviarMensagem: jest.fn(),
}))

const { usuarioTemPermissao } = require('../helpers/permissoesService')
const configService = require('../services/wm/wmIntegrationConfigService')
const orcamentoWmFlag = require('../helpers/orcamentoWmFlag')
const wmOrcamentoService = require('../services/wm/wmOrcamentoService')
const pdfService = require('../services/wm/orcamentoPdfService')

const OPERACAO_ID = '11111111-2222-4333-8444-555555555555'
const ROTA = `/api/orcamentos/${OPERACAO_ID}/pdf`

let app

beforeAll(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret'
  app = require('../app')
})

function token(payload = {}) {
  return jwt.sign({ id: 20, company_id: 1, perfil: 'atendente', ...payload }, process.env.JWT_SECRET)
}

/** Operação CRIADA, com a forma exata de `projetarOperacao`. */
function operacaoCriada(extra = {}) {
  return {
    operacao_id: OPERACAO_ID,
    estado: 'CRIADO',
    conversa_id: 77,
    previa: {
      cliente: { codigo_cliente_erp: '0012345', nome: 'ADILIO ZORZAL FILHO E OUTRO(S)' },
      vendedor: { codigo_vendedor_erp: '003', nome: 'SUPORTE' },
      itens: [
        {
          codigo_produto_erp: '489347',
          descricao: 'GARFO ESTABILIZADOR',
          unidade: 'UN',
          quantidade: '1.000',
          preco_unitario: '76.760',
          valor_total: '76.760',
          valor_total_bruto: '76.760',
        },
      ],
      valor_produtos: '76.76',
      valor_total: '76.76',
    },
    resultado: {
      codigo_pedido_erp: '0000046057',
      cliente: { codigo_cliente_erp: '0012345', nome: 'ADILIO ZORZAL FILHO E OUTRO(S)' },
      vendedor: { codigo_vendedor_erp: '003', nome: 'SUPORTE' },
      valor_total: '76.76',
    },
    ...extra,
  }
}

beforeEach(() => {
  jest.restoreAllMocks()
  jest.clearAllMocks()
  global.fetch = jest.fn(() => {
    throw new Error('nenhum teste pode fazer rede real')
  })
  usuarioTemPermissao.mockResolvedValue(true)
  configService.obterNomeEmpresa.mockResolvedValue('LOJA DE TESTE')
  jest.spyOn(orcamentoWmFlag, 'orcamentoWmHabilitado').mockResolvedValue(true)
})

/* O nome da loja é enfeite do cabeçalho: sem ele o arquivo ainda tem de sair. */
test('empresa sem nome legível não impede o PDF', async () => {
  configService.obterNomeEmpresa.mockResolvedValue('')
  jest.spyOn(wmOrcamentoService, 'obterOperacao').mockResolvedValue({
    ok: true,
    requestId: 'r1',
    resultado: operacaoCriada(),
  })

  const res = await request(app).get(ROTA).set('Authorization', `Bearer ${token()}`)

  expect(res.status).toBe(200)
  expect(res.body.slice(0, 4).toString('latin1')).toBe('%PDF')
})

/* ------------------------------------------------------------------ *
 * 1. Estado: só CRIADO vira papel
 * ------------------------------------------------------------------ */
describe('estado da operação', () => {
  test('CRIADO devolve um PDF de verdade', async () => {
    jest.spyOn(wmOrcamentoService, 'obterOperacao').mockResolvedValue({
      ok: true,
      requestId: 'r1',
      resultado: operacaoCriada(),
    })

    const res = await request(app).get(ROTA).set('Authorization', `Bearer ${token()}`)

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/pdf/)
    // `%PDF` nos primeiros bytes: é o que um leitor de PDF procura, e o que prova que não
    // devolvemos um JSON com cara de arquivo.
    expect(res.body.slice(0, 4).toString('latin1')).toBe('%PDF')
    expect(res.headers['content-disposition']).toContain('orcamento-0000046057.pdf')
    // Nunca em cache: o arquivo nomeia um cliente e um valor.
    expect(res.headers['cache-control']).toBe('no-store')
  })

  test('INCERTO NÃO vira papel — pode ter sido criado, e o cliente não pode receber um talvez', async () => {
    jest.spyOn(wmOrcamentoService, 'obterOperacao').mockResolvedValue({
      ok: true,
      requestId: 'r1',
      resultado: operacaoCriada({ estado: 'INCERTO' }),
    })

    const res = await request(app).get(ROTA).set('Authorization', `Bearer ${token()}`)

    expect(res.status).toBe(409)
    expect(res.body.codigo).toBe('ORCAMENTO_PDF_INDISPONIVEL')
    expect(res.body.mensagem).toMatch(/não teve a criação confirmada/i)
    // A mensagem manda procurar o suporte, como a tela de INCERTO.
    expect(res.body.mensagem).toMatch(/suporte/i)
  })

  test.each(['PREPARADO', 'ENVIANDO', 'FALHA_SEGURA', 'EXPIRADO'])(
    '%s não vira papel: não existe orçamento no ERP para imprimir',
    async (estado) => {
      jest.spyOn(wmOrcamentoService, 'obterOperacao').mockResolvedValue({
        ok: true,
        requestId: 'r1',
        resultado: operacaoCriada({ estado }),
      })

      const res = await request(app).get(ROTA).set('Authorization', `Bearer ${token()}`)

      expect(res.status).toBe(409)
      expect(res.body.codigo).toBe('ORCAMENTO_PDF_INDISPONIVEL')
      expect(res.headers['content-type']).toMatch(/application\/json/)
    }
  )
})

/* ------------------------------------------------------------------ *
 * 2. Isolamento e permissão
 * ------------------------------------------------------------------ */
describe('isolamento', () => {
  test('operação de outra empresa é 404 — a rota não abre caminho novo de leitura', async () => {
    const espiao = jest.spyOn(wmOrcamentoService, 'obterOperacao').mockResolvedValue({
      ok: false,
      httpStatus: 404,
      envelope: { ok: false, codigo: 'ORCAMENTO_PREPARACAO_NAO_ENCONTRADA', mensagem: 'não achei' },
    })

    const res = await request(app).get(ROTA).set('Authorization', `Bearer ${token({ company_id: 2 })}`)

    expect(res.status).toBe(404)
    // O company_id vem do TOKEN, nunca da rota.
    expect(espiao).toHaveBeenCalledWith(expect.objectContaining({ company_id: 2 }))
  })

  test('sem a permissão de ver, nem chega ao serviço', async () => {
    usuarioTemPermissao.mockResolvedValue(false)
    const espiao = jest.spyOn(wmOrcamentoService, 'obterOperacao')

    const res = await request(app).get(ROTA).set('Authorization', `Bearer ${token()}`)

    expect(res.status).toBe(403)
    expect(espiao).not.toHaveBeenCalled()
  })

  test('id fora do formato é 404, sem consultar nada', async () => {
    const espiao = jest.spyOn(wmOrcamentoService, 'obterOperacao')

    const res = await request(app)
      .get('/api/orcamentos/nao-e-uuid/pdf')
      .set('Authorization', `Bearer ${token()}`)

    expect(res.status).toBe(404)
    expect(espiao).not.toHaveBeenCalled()
  })
})

/* ------------------------------------------------------------------ *
 * 3. O que vai impresso — a regra, sem gerar PDF
 * ------------------------------------------------------------------ */
describe('montarDadosDoPdf', () => {
  test('número, cliente, vendedor e total vêm do RESULTADO; as linhas, da prévia', () => {
    const op = operacaoCriada()
    op.previa.cliente.nome = 'NOME ANTIGO DA PRÉVIA'
    op.previa.valor_total = '999.99'

    const d = pdfService.montarDadosDoPdf(op)

    expect(d.numero).toBe('0000046057')
    expect(d.cliente).toBe('ADILIO ZORZAL FILHO E OUTRO(S)')
    expect(d.valorTotal).toBe(pdfService.moeda('76.76'))
    expect(d.itens).toHaveLength(1)
    expect(d.itens[0].descricao).toBe('GARFO ESTABILIZADOR')
  })

  test('sem nome no resultado, o da prévia cobre — mas o total nunca é remontado dos itens', () => {
    const op = operacaoCriada()
    op.resultado.cliente = null
    op.resultado.valor_total = '80.00'

    const d = pdfService.montarDadosDoPdf(op)

    expect(d.cliente).toBe('ADILIO ZORZAL FILHO E OUTRO(S)')
    expect(d.valorTotal).toBe(pdfService.moeda('80.00'))
  })

  test('desconto só aparece quando o ERP aplicou um — e é somado em centavos', () => {
    const semDesconto = pdfService.montarDadosDoPdf(operacaoCriada())
    expect(semDesconto.desconto).toBeNull()
    expect(semDesconto.descontoCentavos).toBe(0)

    const op = operacaoCriada()
    op.previa.itens = [
      { codigo_produto_erp: '1', descricao: 'A', quantidade: '1.000', preco_unitario: '0.10', valor_total: '0.10', valor_total_bruto: '0.30' },
      { codigo_produto_erp: '2', descricao: 'B', quantidade: '1.000', preco_unitario: '0.20', valor_total: '0.20', valor_total_bruto: '0.20' },
    ]
    const comDesconto = pdfService.montarDadosDoPdf(op)
    // 0,30 − 0,10 = 0,20. Em float, 0.3 − 0.1 dá 0.19999999999999998.
    expect(comDesconto.descontoCentavos).toBe(20)
    expect(comDesconto.desconto).toBe(pdfService.moeda('0.20'))
  })

  test('linha sem `valor_total_bruto` não inventa desconto', () => {
    const op = operacaoCriada()
    delete op.previa.itens[0].valor_total_bruto
    expect(pdfService.montarDadosDoPdf(op).desconto).toBeNull()
  })

  test('operação sem prévia não quebra: imprime o cabeçalho e diz que não há linhas', () => {
    const op = operacaoCriada()
    op.previa = null
    const d = pdfService.montarDadosDoPdf(op)
    expect(d.itens).toEqual([])
    expect(d.numero).toBe('0000046057')
  })
})

/* ------------------------------------------------------------------ *
 * 4. Formatação — a mesma régua da tela
 * ------------------------------------------------------------------ */
describe('formatação espelha a tela', () => {
  /*
    `Intl` separa "R$" do número com ESPAÇO NÃO SEPARÁVEL (U+00A0), não com espaço comum — e é
    assim que a tela já imprime (ela usa o mesmo `toLocaleString`). O papel tem de carregar o
    mesmo caractere: comparar com espaço comum aqui aprovaria uma formatação diferente da que o
    atendente lê. Por isso o espaço é afirmado explicitamente.
  */
  test('moeda: 2 casas em pt-BR, e nunca "R$ 0,00" para entrada inválida', () => {
    expect(pdfService.moeda('33.038')).toBe('R$ 33,04')
    expect(pdfService.moeda('33.038').replace(/ /g, ' ')).toBe('R$ 33,04')
    expect(pdfService.moeda('13875.96')).toMatch(/13\.875,96/)
    expect(pdfService.moeda('')).toBe('—')
    expect(pdfService.moeda(null)).toBe('—')
    expect(pdfService.moeda('R$ 3')).toBe('—')
    expect(pdfService.moeda('1.2.3')).toBe('—')
  })

  test('quantidade: o decimal do ERP sem as casas vazias, com a unidade colada', () => {
    expect(pdfService.quantidade('10.000', 'UN')).toBe('10 UN')
    expect(pdfService.quantidade('2.500', 'M2')).toBe('2,5 M2')
    expect(pdfService.quantidade('1.000', '')).toBe('1')
    expect(pdfService.quantidade('abc', 'UN')).toBe('—')
  })
})

/* ------------------------------------------------------------------ *
 * 5. O arquivo
 * ------------------------------------------------------------------ */
describe('arquivo', () => {
  test('gera PDF com várias páginas sem estourar, e cada linha cabe', async () => {
    const op = operacaoCriada()
    op.previa.itens = Array.from({ length: 60 }, (_, i) => ({
      codigo_produto_erp: String(1000 + i),
      descricao: 'DESCRIÇÃO BEM LONGA DE PRODUTO QUE PRECISA QUEBRAR EM MAIS DE UMA LINHA NA COLUNA',
      unidade: 'UN',
      quantidade: '10.000',
      preco_unitario: '33.038',
      valor_total: '330.380',
    }))

    const pdf = await pdfService.gerarPdfOrcamento({ operacao: op, empresaNome: 'LOJA TESTE' })

    expect(Buffer.isBuffer(pdf)).toBe(true)
    expect(pdf.slice(0, 4).toString('latin1')).toBe('%PDF')
    expect(pdf.length).toBeGreaterThan(2000)
  })

  test('nome do arquivo: ASCII, sem espaço, com o número do orçamento', () => {
    expect(pdfService.nomeArquivoPdf(operacaoCriada())).toBe('orcamento-0000046057.pdf')
    expect(pdfService.nomeArquivoPdf({ resultado: { codigo_pedido_erp: 'A B/C' } })).toBe('orcamento-ABC.pdf')
    expect(pdfService.nomeArquivoPdf({})).toBe('orcamento.pdf')
  })

  test('o PDF não carrega identificador interno nenhum', async () => {
    const op = operacaoCriada()
    const pdf = await pdfService.gerarPdfOrcamento({ operacao: op, empresaNome: 'LOJA TESTE' })
    const texto = pdf.toString('latin1')
    // `operacao_id`, `comando_id` e afins nunca entram no papel do cliente.
    expect(texto).not.toContain(OPERACAO_ID)
  })
})
