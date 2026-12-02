'use strict'

/**
 * O orçamento em PDF — o arquivo que o cliente recebe no WhatsApp.
 *
 * Doc: `docs/ai-handoff/36-ORCAMENTO-WM-INTEGRACAO.md` (Sessão 6 fala do resumo em TEXTO; o
 * arquivo é o passo seguinte, pedido em 02/12/2026).
 *
 * ────────────────────────────────────────────────────────────────────────────
 * DE ONDE VEM CADA NÚMERO — E POR QUE NADA É RECALCULADO
 * ────────────────────────────────────────────────────────────────────────────
 * Tudo sai da operação já gravada (`wm_orcamento_operacoes`), nada da WM:
 *
 *   · número, cliente, vendedor e total  → `wm_resultado_sanitizado` (o 200 da criação);
 *   · as LINHAS do orçamento             → `previa_sanitizada` (§10: o 200 da criação não traz
 *                                           itens, só o total).
 *
 * Então o PDF funciona depois de um F5, com o sincronizador da loja desligado e meses depois —
 * é papel do que FOI gravado, não uma nova consulta que poderia divergir do que o cliente
 * aprovou.
 *
 * Este módulo **não soma preço**. A única conta que existe aqui é a do desconto, e ela é feita
 * em CENTAVOS INTEIROS a partir das strings decimais do ERP (`"330.380"`), nunca em float:
 * `0.1 + 0.2` numa fatura é como se descobre, tarde, que o papel não bate com o sistema. Os
 * totais impressos são os do ERP, copiados.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * FORMATAÇÃO ESPELHA A TELA, DE PROPÓSITO
 * ────────────────────────────────────────────────────────────────────────────
 * O atendente lê o valor na tela, o cliente lê no PDF e os dois têm de bater — inclusive no
 * arredondamento. As funções abaixo são a porta de `frontend/src/conversa/orcamento/
 * orcamentoFormat.js` para cá: mesma régua de moeda (2 casas, pt-BR), mesma régua de
 * quantidade (o decimal exato do ERP, sem as casas vazias: `"10.000"` → `10`). Mexer em uma
 * sem mexer na outra faz a bolha e o anexo discordarem na frente do cliente.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * O QUE NÃO ENTRA NO PAPEL
 * ────────────────────────────────────────────────────────────────────────────
 * Estoque (é informação de venda, não do cliente), código interno de operação, `comando_id`,
 * telefone autorizado da WM e qualquer carimbo de sincronização. O CÓDIGO DO PRODUTO fica: é
 * por ele que a loja confere o pedido no balcão.
 */

const PDFDocument = require('pdfkit')

const SEM_VALOR = '—'
const LOCALE = 'pt-BR'
const MOEDA = 'BRL'

/* ------------------------------------------------------------------ *
 * Formatação — espelho de `orcamentoFormat.js` (ver cabeçalho)
 * ------------------------------------------------------------------ */

/** Só dígitos, sinal e UM separador decimal. `"1.2.3"` e `"R$ 3"` não passam. */
function numeroOuNull(valor) {
  if (valor === null || valor === undefined || valor === '') return null
  if (typeof valor === 'boolean') return null
  if (typeof valor === 'number') return Number.isFinite(valor) ? valor : null
  if (typeof valor !== 'string') return null
  const s = valor.trim()
  if (!s) return null
  if (!/^-?\d+(?:[.,]\d+)?$/.test(s)) return null
  const n = Number(s.replace(',', '.'))
  return Number.isFinite(n) ? n : null
}

function moeda(valor) {
  const n = numeroOuNull(valor)
  if (n === null) return SEM_VALOR
  try {
    return n.toLocaleString(LOCALE, { style: 'currency', currency: MOEDA })
  } catch {
    // Ambiente sem ICU completo: ainda assim nada de "R$ 0,00" para entrada inválida.
    return `R$ ${n.toFixed(2).replace('.', ',')}`
  }
}

function quantidade(valor, unidade) {
  if (numeroOuNull(valor) === null) return SEM_VALOR
  const texto = (typeof valor === 'string' ? valor.trim() : String(valor)).replace('.', ',')
  const semVazias = texto.includes(',') ? texto.replace(/,?0+$/, '') || texto : texto
  const un = typeof unidade === 'string' ? unidade.trim() : ''
  return un ? `${semVazias} ${un}` : semVazias
}

/**
 * Decimal do ERP → centavos INTEIROS. É a única conversão numérica deste arquivo, e existe só
 * para o desconto: somar `"330.380"` como float e imprimir o resultado é como se produz uma
 * fatura que não fecha por um centavo.
 */
function emCentavos(valor) {
  const n = numeroOuNull(valor)
  if (n === null) return null
  return Math.round(n * 100)
}

function textoOuTraco(v) {
  const s = typeof v === 'string' ? v.trim() : ''
  return s || SEM_VALOR
}

function dataHoraLonga(d) {
  try {
    return d.toLocaleString(LOCALE, {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ')
  }
}

/* ------------------------------------------------------------------ *
 * Leitura da operação
 * ------------------------------------------------------------------ */

/**
 * O que vai no papel, já resolvido — separado do desenho para poder ser testado sem gerar PDF.
 *
 * Precedência que importa: número, cliente, vendedor e TOTAL vêm do `resultado` (o que o ERP
 * confirmou ao criar); as LINHAS vêm da `previa` (o resultado não as traz). Quando o resultado
 * cala um nome, a prévia cobre — mas o total nunca é remontado a partir das linhas.
 */
function montarDadosDoPdf(operacao) {
  const previa = operacao?.previa && typeof operacao.previa === 'object' ? operacao.previa : {}
  const resultado =
    operacao?.resultado && typeof operacao.resultado === 'object' ? operacao.resultado : {}

  const itensBrutos = Array.isArray(previa.itens) ? previa.itens : []
  const itens = itensBrutos.map((i) => ({
    codigo: textoOuTraco(i?.codigo_produto_erp),
    descricao: textoOuTraco(i?.descricao),
    quantidade: quantidade(i?.quantidade, i?.unidade),
    precoUnitario: moeda(i?.preco_unitario),
    valorTotal: moeda(i?.valor_total),
  }))

  /*
    Desconto: só aparece quando o ERP de fato aplicou um. `valor_total_bruto` e `valor_total`
    vêm do contrato da WM e hoje costumam vir iguais — imprimir uma linha "Desconto R$ 0,00"
    ensinaria o cliente a ignorar a linha no dia em que ela tiver valor.
  */
  let descontoCentavos = 0
  for (const i of itensBrutos) {
    const bruto = emCentavos(i?.valor_total_bruto)
    const liquido = emCentavos(i?.valor_total)
    if (bruto === null || liquido === null) continue
    const dif = bruto - liquido
    if (dif > 0) descontoCentavos += dif
  }

  return {
    numero: textoOuTraco(resultado.codigo_pedido_erp),
    cliente: textoOuTraco(resultado?.cliente?.nome || previa?.cliente?.nome),
    clienteCodigo: textoOuTraco(
      resultado?.cliente?.codigo_cliente_erp || previa?.cliente?.codigo_cliente_erp
    ),
    vendedor: textoOuTraco(resultado?.vendedor?.nome || previa?.vendedor?.nome),
    itens,
    valorProdutos: moeda(previa.valor_produtos),
    descontoCentavos,
    desconto: descontoCentavos > 0 ? moeda((descontoCentavos / 100).toFixed(2)) : null,
    valorTotal: moeda(resultado.valor_total ?? previa.valor_total),
  }
}

/* ------------------------------------------------------------------ *
 * Desenho
 * ------------------------------------------------------------------ */

const MARGEM = 48
const LARGURA_PAGINA = 595.28 // A4 retrato
const LARGURA_UTIL = LARGURA_PAGINA - MARGEM * 2 // 499.28
const ALTURA_PAGINA = 841.89
const RODAPE_Y = ALTURA_PAGINA - MARGEM - 18

// Tinta: cinza-azulado escuro para texto, cinza médio para rótulo. Sem cor de marca — o PDF
// atravessa impressora preto-e-branco e leitor de PDF de celular, e precisa ler bem nos dois.
const TINTA = '#15202b'
const TINTA_FRACA = '#5b6b7a'
const FIO = '#c9d2da'

const COLUNAS = Object.freeze({
  codigo: { x: MARGEM, largura: 62 },
  descricao: { x: MARGEM + 62, largura: 231 },
  quantidade: { x: MARGEM + 293, largura: 68, alinhar: 'right' },
  unitario: { x: MARGEM + 361, largura: 69, alinhar: 'right' },
  total: { x: MARGEM + 430, largura: 69, alinhar: 'right' },
})

function linhaHorizontal(doc, y, cor = FIO) {
  doc.save().lineWidth(0.7).strokeColor(cor).moveTo(MARGEM, y).lineTo(MARGEM + LARGURA_UTIL, y).stroke().restore()
}

function cabecalhoTabela(doc, y) {
  doc.font('Helvetica-Bold').fontSize(8).fillColor(TINTA_FRACA)
  doc.text('CÓD.', COLUNAS.codigo.x, y, { width: COLUNAS.codigo.largura })
  doc.text('DESCRIÇÃO', COLUNAS.descricao.x, y, { width: COLUNAS.descricao.largura })
  doc.text('QTD', COLUNAS.quantidade.x, y, { width: COLUNAS.quantidade.largura, align: 'right' })
  doc.text('UNITÁRIO', COLUNAS.unitario.x, y, { width: COLUNAS.unitario.largura, align: 'right' })
  doc.text('TOTAL', COLUNAS.total.x, y, { width: COLUNAS.total.largura, align: 'right' })
  const fim = y + 13
  linhaHorizontal(doc, fim)
  return fim + 8
}

/**
 * Rodapé de TODA página, escrito no fim: numeração "1 de 3" só existe quando se sabe o total,
 * e paginar um orçamento de 40 itens sem dizer quantas páginas são é como entregar folha solta.
 */
function escreverRodapes(doc, { geradoEm }) {
  const faixa = doc.bufferedPageRange()
  for (let i = 0; i < faixa.count; i++) {
    doc.switchToPage(faixa.start + i)
    doc.font('Helvetica').fontSize(7.5).fillColor(TINTA_FRACA)
    doc.text(
      `Valores do sistema da empresa · emitido em ${dataHoraLonga(geradoEm)}`,
      MARGEM,
      RODAPE_Y,
      { width: LARGURA_UTIL - 70, lineBreak: false }
    )
    doc.text(`${i + 1} de ${faixa.count}`, MARGEM + LARGURA_UTIL - 70, RODAPE_Y, {
      width: 70,
      align: 'right',
      lineBreak: false,
    })
  }
}

/**
 * Gera o PDF do orçamento.
 *
 * @param {object} args
 * @param {object} args.operacao  Operação projetada (`projetarOperacao`) — `previa` + `resultado`.
 * @param {string} args.empresaNome Nome da empresa do ZapERP (cabeçalho do documento).
 * @param {Date}   [args.geradoEm]  Instante da emissão (injetável para teste).
 * @returns {Promise<Buffer>}
 */
function gerarPdfOrcamento({ operacao, empresaNome, geradoEm = new Date() } = {}) {
  const dados = montarDadosDoPdf(operacao)

  return new Promise((resolve, reject) => {
    // `bufferPages` é o que permite voltar e numerar "x de y" depois de saber o total.
    const doc = new PDFDocument({
      size: 'A4',
      margin: MARGEM,
      bufferPages: true,
      info: {
        Title: `Orçamento ${dados.numero}`,
        Author: textoOuTraco(empresaNome),
        Subject: `Orçamento ${dados.numero} — ${dados.cliente}`,
        Creator: 'ZapERP',
      },
    })

    const pedacos = []
    doc.on('data', (p) => pedacos.push(p))
    doc.on('end', () => resolve(Buffer.concat(pedacos)))
    doc.on('error', reject)

    try {
      // ---- Cabeçalho -------------------------------------------------------
      doc.font('Helvetica-Bold').fontSize(15).fillColor(TINTA)
      doc.text(textoOuTraco(empresaNome), MARGEM, MARGEM, { width: LARGURA_UTIL - 170 })
      const yTituloEmpresa = doc.y

      doc.font('Helvetica').fontSize(8.5).fillColor(TINTA_FRACA)
      doc.text('ORÇAMENTO Nº', MARGEM + LARGURA_UTIL - 170, MARGEM + 1, {
        width: 170,
        align: 'right',
      })
      doc.font('Helvetica-Bold').fontSize(15).fillColor(TINTA)
      doc.text(dados.numero, MARGEM + LARGURA_UTIL - 170, MARGEM + 12, {
        width: 170,
        align: 'right',
      })

      let y = Math.max(yTituloEmpresa, MARGEM + 32) + 12
      linhaHorizontal(doc, y)
      y += 14

      // ---- Para quem -------------------------------------------------------
      const meiaLargura = LARGURA_UTIL / 2
      doc.font('Helvetica').fontSize(8).fillColor(TINTA_FRACA)
      doc.text('CLIENTE', MARGEM, y, { width: meiaLargura })
      doc.text('VENDEDOR', MARGEM + meiaLargura, y, { width: meiaLargura })
      y += 11
      doc.font('Helvetica-Bold').fontSize(10.5).fillColor(TINTA)
      doc.text(dados.cliente, MARGEM, y, { width: meiaLargura - 12 })
      const yCliente = doc.y
      doc.text(dados.vendedor, MARGEM + meiaLargura, y, { width: meiaLargura })
      y = Math.max(yCliente, doc.y) + 18

      // ---- Itens -----------------------------------------------------------
      y = cabecalhoTabela(doc, y)

      for (const item of dados.itens) {
        doc.font('Helvetica').fontSize(9).fillColor(TINTA)
        const alturaDescricao = doc.heightOfString(item.descricao, {
          width: COLUNAS.descricao.largura - 10,
        })
        const alturaLinha = Math.max(alturaDescricao, 11) + 9

        // Quebra de página ANTES de desenhar: linha cortada ao meio é o defeito clássico de
        // tabela em PDF, e o cabeçalho volta na página nova para a coluna continuar nomeada.
        if (y + alturaLinha > RODAPE_Y - 90) {
          doc.addPage()
          y = cabecalhoTabela(doc, MARGEM)
        }

        doc.font('Helvetica').fontSize(8.5).fillColor(TINTA_FRACA)
        doc.text(item.codigo, COLUNAS.codigo.x, y + 1, { width: COLUNAS.codigo.largura - 6 })

        doc.font('Helvetica').fontSize(9).fillColor(TINTA)
        doc.text(item.descricao, COLUNAS.descricao.x, y, { width: COLUNAS.descricao.largura - 10 })
        doc.text(item.quantidade, COLUNAS.quantidade.x, y, {
          width: COLUNAS.quantidade.largura - 6,
          align: 'right',
        })
        doc.text(item.precoUnitario, COLUNAS.unitario.x, y, {
          width: COLUNAS.unitario.largura - 6,
          align: 'right',
        })
        doc.font('Helvetica-Bold')
        doc.text(item.valorTotal, COLUNAS.total.x, y, {
          width: COLUNAS.total.largura,
          align: 'right',
        })

        y += alturaLinha
        linhaHorizontal(doc, y - 4, '#e8edf1')
      }

      if (!dados.itens.length) {
        doc.font('Helvetica').fontSize(9).fillColor(TINTA_FRACA)
        doc.text('As linhas deste orçamento não estão disponíveis para impressão.', MARGEM, y, {
          width: LARGURA_UTIL,
        })
        y = doc.y + 8
      }

      // ---- Totais ----------------------------------------------------------
      y += 6
      const xRotulo = MARGEM + LARGURA_UTIL - 230
      const xValor = MARGEM + LARGURA_UTIL - 110

      const linhaTotal = (rotulo, valor, forte) => {
        doc.font(forte ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(forte ? 12 : 9.5)
          .fillColor(forte ? TINTA : TINTA_FRACA)
        doc.text(rotulo, xRotulo, y, { width: 120, align: 'right' })
        doc.text(valor, xValor, y, { width: 110, align: 'right' })
        y += forte ? 20 : 15
      }

      /*
        "Produtos" só entra quando ele DIFERE do total — isto é, quando há desconto para
        explicar a diferença. Sem desconto os dois são o mesmo número, e imprimir duas vezes o
        mesmo valor em linhas diferentes faz o cliente procurar a diferença que não existe.
      */
      if (dados.desconto) {
        if (dados.valorProdutos !== SEM_VALOR) linhaTotal('Produtos', dados.valorProdutos, false)
        linhaTotal('Desconto', `- ${dados.desconto}`, false)
      }
      linhaHorizontal(doc, y - 3)
      y += 5
      linhaTotal('Total', dados.valorTotal, true)

      escreverRodapes(doc, { geradoEm })
      doc.end()
    } catch (err) {
      reject(err)
    }
  })
}

/**
 * Nome do arquivo que o cliente vê no WhatsApp. ASCII e sem espaço: ele viaja em cabeçalho
 * HTTP, em `Content-Disposition` e no nome do anexo — acento ali vira `%C3%A7` na tela de
 * alguém. O número do orçamento é o que identifica, e ele já é só dígito.
 */
function nomeArquivoPdf(operacao) {
  const numero = String(operacao?.resultado?.codigo_pedido_erp || '').replace(/[^\w.-]+/g, '')
  return numero ? `orcamento-${numero}.pdf` : 'orcamento.pdf'
}

module.exports = {
  gerarPdfOrcamento,
  nomeArquivoPdf,
  // Expostos para teste: a tradução operação → papel é onde mora a regra, e ela é testável
  // sem abrir um PDF.
  montarDadosDoPdf,
  moeda,
  quantidade,
}
