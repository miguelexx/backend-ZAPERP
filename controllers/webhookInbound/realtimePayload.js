/**
 * Construção PURA do payload de `conversa_atualizada` emitido pelo webhook inbound (lista lateral do
 * chat, estilo WhatsApp Web). Extraído verbatim do emit-tail de receberZapi (Fase 5 — doc 24). Sem I/O:
 * recebe a `convRow` já carregada + o contexto computado e devolve o objeto a emitir.
 *
 * Único dependente externo: `aplicarModoSimplesNoPayload` (transform puro do modo simples).
 * Testado em `tests/webhookRealtimePayload.test.js`.
 */

const { aplicarModoSimplesNoPayload } = require('../../services/atendimentoModoSimplesService')
const { normalizarTimestampSemFusoAmbiguoParaApi } = require('../../helpers/timestampApiCompat')

/**
 * Payload do evento `nova_mensagem` (mensagem inserida pelo webhook). `canon` (status canônico) é
 * calculado pelo chamador porque também alimenta o `status_mensagem` do caminho de reconciliação.
 * Nome/foto do contato só entram quando o nome não é um telefone cru (evita "nome" = número).
 */
function buildNovaMensagemPayload({ mensagemSalva, canon, convIdForEmit, fromMe, nomeParaCache, senderName, senderPhoto }) {
  const emitPayload = {
    ...mensagemSalva,
    criado_em: normalizarTimestampSemFusoAmbiguoParaApi(mensagemSalva.criado_em),
    conversa_id: mensagemSalva.conversa_id ?? convIdForEmit,
    status: canon,
    status_mensagem: canon,
    // fromMe e direcao EXPLÍCITOS: garantem que o frontend saiba se deve ou não
    // exibir notificação/som — NUNCA notificar para mensagens enviadas por nós (fromMe=true).
    fromMe,
    direcao: mensagemSalva.direcao ?? (fromMe ? 'out' : 'in'),
  }
  // Incluir nome e foto para o frontend exibir ao adicionar/atualizar conversa na lista
  // fromMe: senderName/senderPhoto são da conta que enviou (nós), não do cliente.
  // Só o nome já resolvido do destinatário (nomeParaCache) pode ir para o card.
  const nomeBruto = fromMe ? nomeParaCache : (nomeParaCache || senderName)
  const nomeContato = String(nomeBruto || "").trim()
  const fotoContato = !fromMe && senderPhoto && String(senderPhoto).trim().startsWith('http')
    ? String(senderPhoto).trim()
    : null
  if (nomeContato && !nomeContato.replace(/\D/g, '').match(/^\d{10,15}$/)) {
    emitPayload.senderName = nomeContato
    emitPayload.chatName = nomeContato
  }
  if (fotoContato) {
    emitPayload.senderPhoto = fotoContato
    emitPayload.photo = fotoContato
  }
  return emitPayload
}

/**
 * Prévia do card a partir da mensagem que ACABOU de chegar, antes de ser gravada. A reabertura e a
 * conversa nova são anunciadas antes do chatbot (que leva segundos) e do insert: sem ela o card
 * nascia "Sem mensagens", com a data de criação da conversa. Sem `id` de propósito — é só prévia;
 * a mensagem de verdade chega depois pelo `nova_mensagem`.
 * null = nada que se possa mostrar (o webhook não grava "(mídia)" sem arquivo).
 */
const TIPO_PREVIA_POR_TYPE = {
  image: 'imagem', document: 'arquivo', file: 'arquivo', audio: 'audio', ptt: 'voice', video: 'video',
  sticker: 'sticker', location: 'location', contact: 'contact', poll: 'poll', product: 'product', order: 'order',
}

function buildPreviaInbound({ texto, type, criado_em, fileName, contactMeta, locationMeta, pollMeta }) {
  const tipo = TIPO_PREVIA_POR_TYPE[String(type || '').toLowerCase()] || 'texto'
  const textoLimpo = String(texto ?? '').trim()
  if (String(type || '').toLowerCase() === 'reaction') return null
  if (tipo === 'texto' && (!textoLimpo || textoLimpo === '(mídia)')) return null
  const previa = {
    texto: textoLimpo || '(mensagem)',
    tipo,
    criado_em: normalizarTimestampSemFusoAmbiguoParaApi(criado_em || new Date().toISOString()),
    direcao: 'in',
    fromMe: false,
  }
  if (fileName && tipo === 'arquivo') previa.nome_arquivo = fileName
  if (tipo === 'contact' && contactMeta) previa.contact_meta = contactMeta
  if (tipo === 'location' && locationMeta) previa.location_meta = locationMeta
  if (tipo === 'poll' && pollMeta) previa.reply_meta = { poll: pollMeta }
  return previa
}

/** `conversa_atualizada` ESCOPADO que acompanha a reabertura por mensagem do cliente. */
function buildPreviaReaberturaPayload({ conversaRow, previa }) {
  if (!conversaRow?.id || !previa) return null
  const nome = String(conversaRow.nome_contato_cache || '').trim()
  const foto = String(conversaRow.foto_perfil_contato_cache || '').trim()
  return {
    id: Number(conversaRow.id),
    company_id: conversaRow.company_id,
    departamento_id: conversaRow.departamento_id ?? null,
    atendente_id: conversaRow.atendente_id ?? null,
    status_atendimento: conversaRow.status_atendimento || 'aberta',
    status_atendimento_real: conversaRow.status_atendimento || 'aberta',
    exibir_badge_aberta: true,
    tem_novas_mensagens: true,
    lida: false,
    ...(nome ? { nome_contato_cache: nome, contato_nome: nome } : {}),
    ...(foto ? { foto_perfil_contato_cache: foto, foto_perfil: foto } : {}),
    ultima_mensagem_preview: previa,
    reordenar_suave: true,
  }
}

function buildConversaAtualizadaPayload({
  convIdForEmit,
  convRow,
  whatsappInstanceId,
  skipChatbotPorCampanha,
  isGroup,
  depId,
  contatoNome,
  fotoPerfil,
  mensagemFoiInseridaPeloWebhook,
  fromMe,
  modoSimplesRecalc,
  emitPayload,
}) {
  const temNotificacaoDiscretaEmAtendimento =
    !fromMe &&
    !isGroup &&
    (convRow?.status_atendimento === 'em_atendimento' ||
      convRow?.status_atendimento === 'aguardando_cliente') &&
    convRow?.atendente_id != null
  const convPayload = aplicarModoSimplesNoPayload(
    {
      id: convIdForEmit,
      whatsapp_instance_id: convRow?.whatsapp_instance_id ?? whatsappInstanceId ?? null,
      ultima_atividade: convRow?.ultima_atividade ?? new Date().toISOString(),
      telefone: convRow?.telefone ?? null,
      atendente_id: convRow?.atendente_id ?? null,
      aguardando_resposta_campanha: convRow?.aguardando_resposta_campanha === true,
      ...(skipChatbotPorCampanha
        ? { lista_realtime: { minha_fila: true, campanhas: true, motivo: 'campanha_respondida' } }
        : {}),
      // Grupos nunca mostram badge "aberta" — não precisam ser assumidos
      exibir_badge_aberta: !isGroup && convRow?.status_atendimento !== 'mensagem_disparada',
      ...(isGroup
        ? { status_atendimento: null, status_atendimento_real: null }
        : {
            status_atendimento: convRow?.status_atendimento ?? null,
            status_atendimento_real: convRow?.status_atendimento ?? null,
            aguardando_cliente_desde: convRow?.aguardando_cliente_desde ?? null,
          }),
      ...(depId != null ? { departamento_id: depId } : {}),
      ...(contatoNome ? { nome_contato_cache: contatoNome, contato_nome: contatoNome } : {}),
      ...(fotoPerfil ? { foto_perfil_contato_cache: fotoPerfil, foto_perfil: fotoPerfil } : {}),
      ...(mensagemFoiInseridaPeloWebhook && !fromMe
        ? {
            tem_novas_mensagens: true,
            tem_novas_mensagens_em_atendimento: temNotificacaoDiscretaEmAtendimento,
            lida: false,
          }
        : {}),
    },
    {
      modo_simples_aguardando:
        modoSimplesRecalc?.modo_simples_aguardando ?? convRow?.modo_simples_aguardando ?? null,
      atendimento_modo_simples: modoSimplesRecalc?.atendimento_modo_simples === true,
    },
    modoSimplesRecalc?.atendimento_modo_simples === true
  )
  // ultima_mensagem_preview: preview na lista lateral — direcao correta ('in'/'out') para exibir seta/ícone certo.
  // Para mensagem de contato, incluir tipo e contact_meta para o frontend exibir card em vez do vCard bruto.
  if (mensagemFoiInseridaPeloWebhook && emitPayload) {
    const preview = {
      texto: emitPayload.texto ?? '(mensagem)',
      criado_em: emitPayload.criado_em,
      direcao: emitPayload.direcao ?? (fromMe ? 'out' : 'in'),
      fromMe,
    }
    // `tipo` para TODOS os tipos, não só contact/location: a lista lateral monta o preview por
    // tipo ("Áudio", "Foto", "Documento"). Sem ele o placeholder interno vazava cru e o card
    // mostrava literalmente "(áudio)" até alguém dar F5 (o GET da lista traz o tipo).
    if (emitPayload.tipo) preview.tipo = emitPayload.tipo
    if (emitPayload.nome_arquivo) preview.nome_arquivo = emitPayload.nome_arquivo
    if (emitPayload.tipo === 'contact' && emitPayload.contact_meta) {
      preview.contact_meta = emitPayload.contact_meta
    }
    if (emitPayload.tipo === 'location' && emitPayload.location_meta) {
      preview.location_meta = emitPayload.location_meta
    }
    convPayload.ultima_mensagem_preview = preview
  }
  // reordenar_suave: true — frontend deve animar o item para o topo em vez de refetch (evita "desce e sobe")
  convPayload.reordenar_suave = true
  return convPayload
}

module.exports = {
  buildConversaAtualizadaPayload,
  buildNovaMensagemPayload,
  buildPreviaInbound,
  buildPreviaReaberturaPayload,
}
