/**
 * Configuração/mensagem Pix da empresa (validação de payload e montagem da mensagem).
 * Extraído de controllers/chatController.js (Fase 6 da modularização) sem alteração de comportamento.
 */

const PIX_TIPOS = new Set(['cpf', 'cnpj', 'email', 'telefone', 'aleatoria'])
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function cpfValido(cpf) {
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false
  const digito = (n) => {
    let soma = 0
    for (let i = 0; i < n; i++) soma += Number(cpf[i]) * (n + 1 - i)
    const r = (soma * 10) % 11
    return r === 10 ? 0 : r
  }
  return digito(9) === Number(cpf[9]) && digito(10) === Number(cpf[10])
}

/** CNPJ numérico ou alfanumérico (vigente desde 07/2026): valor do caractere = código ASCII - 48. */
function cnpjValido(cnpj) {
  if (!/^[0-9A-Z]{12}\d{2}$/.test(cnpj) || /^(.)\1{13}$/.test(cnpj)) return false
  const digito = (n) => {
    let soma = 0
    let peso = 2
    for (let i = n - 1; i >= 0; i--) {
      soma += (cnpj.charCodeAt(i) - 48) * peso
      peso = peso === 9 ? 2 : peso + 1
    }
    const r = soma % 11
    return r < 2 ? 0 : 11 - r
  }
  return digito(12) === Number(cnpj[12]) && digito(13) === Number(cnpj[13])
}

/**
 * Chave na forma em que o banco a registra — é ISTO que o botão "Copiar" põe na área de
 * transferência. Telefone sem o +55 tem 11 dígitos e o app do banco o lê como CPF; e-mail e
 * chave aleatória são gravados em minúsculas; CPF/CNPJ vão sem pontuação. Formato não
 * reconhecido volta como está: nunca alterar uma chave que não entendemos.
 */
function canonizarChavePix(tipo, chave) {
  const t = String(tipo || '').trim().toLowerCase()
  const bruta = String(chave || '').trim()
  if (t === 'cpf') return bruta.replace(/[.\-/\s]/g, '')
  if (t === 'cnpj') return bruta.replace(/[.\-/\s]/g, '').toUpperCase()
  if (t === 'email' || t === 'aleatoria') return bruta.toLowerCase()
  if (t === 'telefone') {
    const d = bruta.replace(/[+()\-.\s]/g, '').replace(/^0+(?=\d{10,11}$)/, '')
    if (!/^\d+$/.test(d)) return bruta
    if (d.length === 10 || d.length === 11) return `+55${d}`
    if ((d.length === 12 || d.length === 13) && d.startsWith('55')) return `+${d}`
  }
  return bruta
}

/** Mensagem de erro para o usuário, ou null quando a chave combina com o tipo escolhido. */
function erroChavePix(tipo, chave) {
  const c = canonizarChavePix(tipo, chave)
  if (tipo === 'cpf' && !cpfValido(c)) return 'CPF inválido. Confira os 11 números da chave.'
  if (tipo === 'cnpj' && !cnpjValido(c)) return 'CNPJ inválido. Confira os 14 caracteres da chave.'
  if (tipo === 'email' && !EMAIL_RE.test(c)) return 'E-mail inválido. Confira a chave.'
  if (tipo === 'telefone' && !/^\+55[1-9]{2}\d{8,9}$/.test(c)) return 'Telefone inválido. Informe com DDD, por exemplo (34) 99999-9999.'
  if (tipo === 'aleatoria' && !UUID_RE.test(c)) return 'Chave aleatória inválida. Copie a chave completa do app do banco (36 caracteres, com os traços).'
  return null
}

/** Como a chave aparece escrita. Telefone já sai com +55, para copiar do texto também funcionar. */
function chavePixParaExibir(cfg) {
  return String(cfg?.tipo_chave || '').trim().toLowerCase() === 'telefone'
    ? canonizarChavePix(cfg.tipo_chave, cfg.chave_pix)
    : String(cfg?.chave_pix || '').trim()
}

function sanitizePixConfigPayload(body = {}) {
  const tipo_chave = String(body?.tipo_chave || '').trim().toLowerCase()
  const chave_pix = String(body?.chave_pix || '').trim()
  const nome_recebedor = String(body?.nome_recebedor || '').trim()
  const mensagem_padrao = String(body?.mensagem_padrao || '').trim()

  if (!PIX_TIPOS.has(tipo_chave)) {
    return { ok: false, status: 400, error: 'tipo_chave inválido. Use: cpf, cnpj, email, telefone ou aleatoria.' }
  }
  if (!chave_pix) {
    return { ok: false, status: 400, error: 'chave_pix é obrigatória.' }
  }
  if (!nome_recebedor) {
    return { ok: false, status: 400, error: 'nome_recebedor é obrigatório.' }
  }
  const erroChave = erroChavePix(tipo_chave, chave_pix)
  if (erroChave) return { ok: false, status: 400, error: erroChave }

  return {
    ok: true,
    data: {
      tipo_chave,
      chave_pix: chave_pix.slice(0, 200),
      nome_recebedor: nome_recebedor.slice(0, 120),
      mensagem_padrao: mensagem_padrao ? mensagem_padrao.slice(0, 500) : null,
    }
  }
}

function formatPixTipoLabel(tipo) {
  const t = String(tipo || '').trim().toLowerCase()
  if (t === 'cpf') return 'CPF'
  if (t === 'cnpj') return 'CNPJ'
  if (t === 'email') return 'E-mail'
  if (t === 'telefone') return 'Telefone'
  if (t === 'aleatoria') return 'Chave aleatória'
  return t || 'Chave Pix'
}

function montarTextoPix(cfg, abertura) {
  const extra = String(cfg?.mensagem_padrao || '').trim()
  return [
    abertura,
    '',
    `Nome: ${String(cfg?.nome_recebedor || '').trim()}`,
    `Tipo da chave: ${formatPixTipoLabel(cfg?.tipo_chave)}`,
    `Chave Pix: ${chavePixParaExibir(cfg)}`,
    ...(extra ? ['', extra] : []),
    '',
    'Após o pagamento, por favor envie o comprovante por aqui.',
  ].join('\n').trim()
}

function buildPixMessageFromConfig(cfg) {
  return montarTextoPix(cfg, 'Segue a chave Pix para pagamento:')
}

/**
 * Texto da RESERVA (cartão não chegou). A abertura é diferente da do cartão de propósito: o eco
 * do WhatsApp é casado pelo texto, e dois textos idênticos na mesma conversa permitiriam que a
 * linha do cartão adotasse o id da reserva.
 */
function buildPixTextoReserva(cfg) {
  return montarTextoPix(cfg, 'Chave Pix para pagamento:')
}

// Título do botão de copiar — o WhatsApp limita o texto do botão (~20 chars).
const PIX_COPY_BUTTON_LABEL = 'Copiar chave Pix'

/**
 * Metadados do cartão Pix persistidos em mensagens.reply_meta.pix — usados pela bolha do CRM
 * para renderizar o mesmo cartão que o cliente recebe (com botão "Copiar chave Pix").
 */
function buildPixReplyMeta(cfg, extras = {}) {
  return {
    pix: {
      nome_recebedor: String(cfg?.nome_recebedor || '').trim(),
      tipo_chave: String(cfg?.tipo_chave || '').trim().toLowerCase(),
      tipo_label: formatPixTipoLabel(cfg?.tipo_chave),
      chave_pix: chavePixParaExibir(cfg),
      chave_copia: canonizarChavePix(cfg?.tipo_chave, cfg?.chave_pix),
      mensagem_padrao: cfg?.mensagem_padrao ? String(cfg.mensagem_padrao).trim() : null,
      copy_label: PIX_COPY_BUTTON_LABEL,
      ...extras,
    },
  }
}

/**
 * Payload da mensagem interativa Whapi (botão de copiar) → provider.sendInteractive.
 * O corpo já contém a chave por extenso: mesmo que o botão de copiar não funcione no
 * aparelho do cliente, a chave continua visível/copiável no texto (robusto).
 * Contrato Whapi: action.buttons[{ type:'copy', title, id, copy_code }]. Ver doc 25 §26.
 */
function buildPixInteractivePayload(cfg) {
  const chave = canonizarChavePix(cfg?.tipo_chave, cfg?.chave_pix)
  return {
    type: 'button',
    header: 'Pagamento via Pix',
    body: buildPixMessageFromConfig(cfg),
    action: {
      buttons: [
        {
          type: 'copy',
          id: 'pix_copy',
          title: PIX_COPY_BUTTON_LABEL,
          copy_code: chave,
        },
      ],
    },
  }
}

module.exports = {
  sanitizePixConfigPayload,
  formatPixTipoLabel,
  canonizarChavePix,
  erroChavePix,
  buildPixMessageFromConfig,
  buildPixTextoReserva,
  buildPixReplyMeta,
  buildPixInteractivePayload,
  PIX_COPY_BUTTON_LABEL,
}
