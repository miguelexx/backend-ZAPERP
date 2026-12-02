'use strict'

/**
 * Follow-up Inteligente — leituras que alimentam as decisões. Só SELECT: nada aqui altera
 * conversas, mensagens ou atendimentos. Erro de leitura LANÇA (quem decide envio nunca pode
 * confundir "não consegui ler" com "não respondeu").
 */

const supabase = require('../../config/supabase')
const { possiblePhonesForWhatsappIdentity, possiblePhonesBR, whatsappIdentityKey } = require('../../helpers/phoneHelper')
const { looksLikeAtendimentoFinalizacao } = require('../../controllers/webhookInbound/reopenPolicy')
const { ehRespostaAusencia } = require('../../helpers/respostaAusenciaMarcador')
const { ehFollowup } = require('../../helpers/followupMarcador')
const { toMs, montarExpediente } = require('./regras')
const { TOLERANCIA_RELOGIO_MS } = require('./constantes')

const PAGINA = 1000
const LOTE_CONVERSAS = 60
/** A finalização é enviada logo depois de fechar, com o nome de quem encerrou. */
const JANELA_FINALIZACAO_MS = 60 * 1000

const MSG_COLS = 'id, conversa_id, direcao, tipo, texto, nome_arquivo, criado_em, status, status_mensagem, autor_usuario_id, apagada_para_todos, whatsapp_id'

/** Instante no formato da coluna `mensagens.criado_em` (timestamp SEM fuso, relógio UTC). */
const semFuso = (ms) => new Date(ms).toISOString().replace('Z', '')

/**
 * Mensagens destas conversas a partir de um instante — TODAS as páginas, nunca truncado.
 * `filtro(query)` restringe no BANCO (a volta roda a cada 30 s: não traz conversa inteira à toa).
 */
async function mensagensDesde(company_id, conversaIds, desdeMs, { direcoes = ['in', 'out'], filtro = (q) => q } = {}) {
  const ids = [...new Set((conversaIds || []).map(Number).filter((n) => n > 0))]
  const out = []
  for (let i = 0; i < ids.length; i += LOTE_CONVERSAS) {
    const lote = ids.slice(i, i + LOTE_CONVERSAS)
    for (let pagina = 0; ; pagina += 1) {
      const { data, error } = await filtro(
        supabase
          .from('mensagens')
          .select(MSG_COLS)
          .eq('company_id', Number(company_id))
          .in('conversa_id', lote)
          .in('direcao', direcoes)
          .gte('criado_em', semFuso(desdeMs - TOLERANCIA_RELOGIO_MS))
      )
        .order('id', { ascending: true })
        .range(pagina * PAGINA, pagina * PAGINA + PAGINA - 1)
      if (error) throw error
      out.push(...(data || []))
      if (!data || data.length < PAGINA) break
    }
  }
  return out
}

/** Só o que PODE ter levado um orçamento: texto com "orçamento" ou arquivo com nome. */
function saidasComOrcamento(company_id, conversaIds, desdeMs) {
  return mensagensDesde(company_id, conversaIds, desdeMs, {
    direcoes: ['out'],
    filtro: (q) => q.or('texto.ilike.*amento*,nome_arquivo.not.is.null'),
  })
}

async function mensagensPorId(company_id, ids) {
  const lista = [...new Set((ids || []).map(Number).filter((n) => n > 0))]
  const out = []
  for (let i = 0; i < lista.length; i += 200) {
    const { data, error } = await supabase.from('mensagens').select(MSG_COLS).eq('company_id', Number(company_id)).in('id', lista.slice(i, i + 200))
    if (error) throw error
    out.push(...(data || []))
  }
  return out
}

/** Todas as formas do telefone do contato (com/sem o 9) e a chave que as iguala. */
function variantesDoContato(contatoChave) {
  const c = String(contatoChave || '')
  if (!/^\d{8,15}$/.test(c)) return []
  return possiblePhonesForWhatsappIdentity(c)
}

/**
 * contato_chave → ids de TODAS as conversas daquele telefone na empresa. Um cliente pode ter mais
 * de uma (outro número da loja, contato duplicado): responder em qualquer uma cancela.
 */
async function conversasDosContatos(company_id, acomps) {
  const porChave = new Map()
  const telefones = new Map()
  for (const a of acomps) {
    if (!porChave.has(a.contato_chave)) porChave.set(a.contato_chave, new Set())
    if (a.conversa_id) porChave.get(a.contato_chave).add(Number(a.conversa_id))
    for (const t of variantesDoContato(a.contato_chave)) telefones.set(t, a.contato_chave)
  }
  const lista = [...telefones.keys()]
  for (let i = 0; i < lista.length; i += 100) {
    const { data, error } = await supabase
      .from('conversas')
      .select('id, telefone, tipo')
      .eq('company_id', Number(company_id))
      .in('telefone', lista.slice(i, i + 100))
    if (error) throw error
    for (const c of data || []) {
      if (String(c.tipo || '').toLowerCase() !== 'grupo') porChave.get(telefones.get(String(c.telefone)))?.add(Number(c.id))
    }
  }
  // Conversa só com o id interno (LID) não tem telefone: liga-se pelo cadastro do cliente.
  const daConversa = new Map()
  for (const a of acomps) {
    if (!a.conversa_id) continue
    const k = Number(a.conversa_id)
    if (!daConversa.has(k)) daConversa.set(k, new Set())
    daConversa.get(k).add(a.contato_chave)
  }
  const ids = [...daConversa.keys()]
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase.from('conversas').select('id, cliente_id').eq('company_id', Number(company_id)).in('id', ids.slice(i, i + 100))
    if (error) throw error
    const chaveDoCliente = new Map()
    for (const c of data || []) {
      if (!c.cliente_id) continue
      const k = Number(c.cliente_id)
      if (!chaveDoCliente.has(k)) chaveDoCliente.set(k, new Set())
      for (const chave of daConversa.get(Number(c.id)) || []) chaveDoCliente.get(k).add(chave)
    }
    const clientes = [...chaveDoCliente.keys()]
    if (!clientes.length) continue
    const { data: irmas, error: e2 } = await supabase.from('conversas').select('id, cliente_id, tipo').eq('company_id', Number(company_id)).in('cliente_id', clientes)
    if (e2) throw e2
    for (const c of irmas || []) {
      if (String(c.tipo || '').toLowerCase() === 'grupo') continue
      for (const chave of chaveDoCliente.get(Number(c.cliente_id)) || []) porChave.get(chave)?.add(Number(c.id))
    }
  }
  return porChave
}

async function carregarConversa(company_id, conversa_id) {
  if (!conversa_id) return null
  const { data, error } = await supabase
    .from('conversas')
    .select('id, company_id, tipo, telefone, chat_lid, cliente_id, atendente_id, departamento_id, status_atendimento, nome_contato_cache, whatsapp_instance_id')
    .eq('company_id', Number(company_id))
    .eq('id', Number(conversa_id))
    .maybeSingle()
  if (error) throw error
  return data || null
}

function ehGrupo(conv) {
  return String(conv?.tipo || '').toLowerCase() === 'grupo' || String(conv?.telefone || '').includes('@g.us')
}

const chaveDoContato = (telefone) => whatsappIdentityKey(telefone)

async function nomesDoContato(company_id, conv) {
  if (!conv?.cliente_id) return { nome: null, pushname: null }
  const { data, error } = await supabase
    .from('clientes').select('nome, pushname').eq('company_id', Number(company_id)).eq('id', Number(conv.cliente_id)).maybeSingle()
  if (error) throw error
  return data || { nome: null, pushname: null }
}

/**
 * Reconhece saída AUTOMÁTICA, para não confundi-la com o vendedor retomando a conversa. Só casamento
 * FORTE (assinatura, texto configurado na íntegra, tipo interativo, finalização). A heurística do
 * chatbot fica de fora de propósito: ela chama de robô qualquer "Perfeito! …" digitado no celular.
 * O que não for reconhecido conta como humano — e cancela, que é o lado seguro.
 */
async function criarFiltroAutomatica(company_id) {
  const { loadChatbotTriageMergeAndAbsence, ABSENCE_FALLBACK_MESSAGE } = require('../absenceFinalizationService')
  const { absence } = await loadChatbotTriageMergeAndAbsence(company_id)
  const { data: ia, error } = await supabase.from('ia_config').select('config').eq('company_id', Number(company_id)).maybeSingle()
  if (error) throw error
  const ct = ia?.config?.chatbot_triage || {}
  const exatos = new Set(
    [ABSENCE_FALLBACK_MESSAGE, absence?.mensagem, ia?.config?.automacoes?.mensagem_encerramento_inatividade, '-conversa encerrada por conta de inatividade-', ct.mensagemForaHorario, ct.mensagemAlmoco]
      .map((x) => String(x || '').trim()).filter(Boolean)
  )
  return (m, encerramentos = []) => {
    const t = String(m?.texto || '').trim()
    const comAutor = m?.autor_usuario_id != null && Number(m.autor_usuario_id) > 0
    if (t && exatos.has(t)) return true
    if (comAutor) {
      // A mensagem de finalização sai com o nome de quem encerrou (decisão 4): não é retomada.
      if (looksLikeAtendimentoFinalizacao(t)) return true
      const em = toMs(m.criado_em)
      return encerramentos.some(
        (e) => Number(e.conversa_id) === Number(m.conversa_id) && Number(e.de_usuario_id) === Number(m.autor_usuario_id) &&
          em >= toMs(e.criado_em) - 2000 && em <= toMs(e.criado_em) + JANELA_FINALIZACAO_MS
      )
    }
    if (ehFollowup(t) || ehRespostaAusencia(t) || looksLikeAtendimentoFinalizacao(t)) return true
    return ['interactive', 'poll', 'list', 'buttons'].includes(String(m?.tipo || ''))
  }
}

/** Encerramentos manuais destas conversas desde um instante (ver filtro acima). */
async function encerramentosDesde(company_id, conversaIds, desdeMs) {
  const out = []
  const ids = [...new Set(conversaIds.map(Number))]
  for (let i = 0; i < ids.length; i += LOTE_CONVERSAS) {
    for (let pagina = 0; ; pagina += 1) {
      const { data, error } = await supabase
        .from('atendimentos')
        .select('id, conversa_id, de_usuario_id, criado_em')
        .eq('company_id', Number(company_id))
        .in('conversa_id', ids.slice(i, i + LOTE_CONVERSAS))
        .eq('acao', 'encerrou')
        .gte('criado_em', new Date(desdeMs - TOLERANCIA_RELOGIO_MS).toISOString())
        .order('id', { ascending: true })
        .range(pagina * PAGINA, pagina * PAGINA + PAGINA - 1)
      if (error) throw error
      out.push(...(data || []))
      if (!data || data.length < PAGINA) break
    }
  }
  return out
}

/** O contato pediu para não receber mensagens? Consulta as DUAS listas que existem. */
async function estaDescadastrado(company_id, { telefone, cliente_id }) {
  const company = Number(company_id)
  const telefones = [...new Set([...possiblePhonesForWhatsappIdentity(telefone), ...possiblePhonesBR(telefone), String(telefone || '')].filter(Boolean))]
  const consultas = [
    supabase.from('disparo_exclusoes').select('id').eq('company_id', company).eq('ativo', true).in('telefone_normalizado', telefones).limit(1),
    supabase.from('contato_opt_out').select('id').eq('company_id', company).in('telefone', telefones).limit(1),
  ]
  if (cliente_id) consultas.push(supabase.from('contato_opt_out').select('id').eq('company_id', company).eq('cliente_id', Number(cliente_id)).limit(1))
  const { tabelaAusente } = require('./gate')
  for (const r of await Promise.all(consultas)) {
    if (r.error && !tabelaAusente(r.error)) throw r.error
    if (r.data?.length) return true
  }
  return false
}

/** Fuso ESTRITO (falha = exceção, a volta é pulada) + expediente configurado pela empresa. */
async function contextoDeHorario(company_id) {
  const { fusoDaEmpresa } = require('../disponibilidade/fuso')
  const { timezone } = await fusoDaEmpresa(company_id)
  const { data, error } = await supabase.from('ia_config').select('config').eq('company_id', Number(company_id)).maybeSingle()
  if (error) throw error
  return { timezone, expediente: montarExpediente(data?.config?.chatbot_triage, timezone) }
}

async function participantes(company_id) {
  const { data, error } = await supabase.from('followup_usuario').select('usuario_id').eq('company_id', Number(company_id)).eq('ativo', true)
  if (error) throw error
  return new Set((data || []).map((u) => Number(u.usuario_id)))
}

/** Vendedor participa E continua com o cadastro ativo? */
async function usuariosAtivos(company_id, ids) {
  const lista = [...new Set((ids || []).map(Number).filter((n) => n > 0))]
  if (!lista.length) return new Map()
  const { data, error } = await supabase.from('usuarios').select('id, nome').eq('company_id', Number(company_id)).eq('ativo', true).in('id', lista)
  if (error) throw error
  return new Map((data || []).map((u) => [Number(u.id), u.nome || null]))
}

module.exports = {
  MSG_COLS,
  semFuso,
  mensagensDesde,
  saidasComOrcamento,
  mensagensPorId,
  conversasDosContatos,
  carregarConversa,
  ehGrupo,
  chaveDoContato,
  nomesDoContato,
  criarFiltroAutomatica,
  encerramentosDesde,
  estaDescadastrado,
  contextoDeHorario,
  participantes,
  usuariosAtivos,
}
