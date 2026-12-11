/**
 * Reenvio manual de mensagens (texto e mídia) que o provedor não confirmou.
 * Extraído de controllers/chatController.js (Fase 7 da modularização) sem alteração de comportamento.
 * Reexportado pela fachada controllers/chatController.js.
 */

const supabase = require('../../config/supabase')
const { schedulePendingOutboundReconciliation } = require('../../services/pendingOutboundReconciliationService')
const { mapProviderSendResult } = require('../../services/chat/outbound/providerResultMapper')
const { gravarResultadoDoEnvio } = require('../../services/chat/outbound/outboundResultPersistence')
const { isTransientOutboundFailure } = require('../../services/chat/outbound/outboundFailureClassifier')
const { getProvider } = require('../../services/providers')
const {
  avaliarElegibilidadeReenvio,
  captionUsuarioDeMidiaPersistida,
} = require('../../services/chat/outbound/retryEligibility')
const {
  resolveConversationWhatsappInstance,
  resolverTelefoneEnvioDaConversa,
  resolveConversationProvider,
} = require('../../services/chat/identity/conversationAddressService')
const {
  getUsuarioParaEnvioCliente,
  textoParaEnvioWhatsapp,
} = require('../../services/chat/presentation/messageAuthorEnrichment')
const { resolveForwardMediaForProvider } = require('../../services/chat/outbound/forwardMediaResolver')
const { resolverIdDaCitacaoGravada, enviarComCitacao } = require('../../services/chat/outbound/outboundReply')

/** Lock local (por processo) para evitar reenvio duplicado concorrente da mesma mensagem. */
const _reenviosEmAndamento = new Set()

async function aplicarResultadoReenvio({ req, company_id, conversa_id, mensagem, result, tipoReenvio }) {
  const normalizedResult = result && typeof result === 'object' ? result : { ok: result === true }
  const mappedResult = mapProviderSendResult(result, { failedStatusMensagem: 'failed' })
  const {
    ok, waMessageId, hasValidId, hasQueueId, providerError,
  } = mappedResult
  let { nextStatus, nextStatusMensagem, needsReconciliation } = mappedResult

  // Falha transitória (timeout/rede/429/5xx) no reenvio manual não pode virar 'failed':
  // o provedor PODE ter aceitado (timeout pós-aceite) e um novo clique duplicaria a
  // mensagem no cliente. Mantém pending/sending + reconciliação (que consulta o provedor
  // por crm-{id} antes de reenviar), igual aos caminhos de envio original.
  const falhaTransitoria = !ok && isTransientOutboundFailure({
    httpStatus: normalizedResult?.httpStatus,
    transportError: normalizedResult?.transportError === true,
  })
  if (falhaTransitoria) {
    nextStatus = 'pending'
    nextStatusMensagem = 'sending'
    needsReconciliation = true
  }

  const patch = {
    status: nextStatus,
    status_mensagem: nextStatusMensagem,
    ...(hasValidId ? { whatsapp_id: waMessageId } : {}),
    ...(hasQueueId ? { provider_queue_id: waMessageId } : {}),
  }

  // Gravação CONDICIONAL (doc 29 §3 item 2): entre o POST ao provedor e esta gravação o ACK/eco
  // pode já ter levado a linha a sent/delivered/read. Gravar o resultado do reenvio por cima
  // rebaixava o tique. O helper só escreve o status enquanto a linha está aberta
  // (pending/sending/erro/failed) e, quando já avançou, grava apenas os ids.
  await gravarResultadoDoEnvio({
    company_id,
    mensagem_id: mensagem.id,
    status: patch.status,
    status_mensagem: patch.status_mensagem,
    whatsapp_id: hasValidId ? waMessageId : null,
    provider_queue_id: hasQueueId ? waMessageId : null,
  })

  const io = req.app?.get('io')
  if (io) {
    io.to(`empresa_${company_id}`)
      .to(`conversa_${conversa_id}`)
      .emit(io.EVENTS?.STATUS_MENSAGEM || 'status_mensagem', {
        mensagem_id: mensagem.id,
        conversa_id: Number(conversa_id),
        status: patch.status,
        status_mensagem: patch.status_mensagem,
        ...(hasValidId ? { whatsapp_id: waMessageId } : {}),
      })
  }

  if (needsReconciliation) {
    schedulePendingOutboundReconciliation({ companyId: company_id, mensagemId: mensagem.id, io })
  }

  console.log(`[REENVIO_MANUAL] ${ok ? '✅ aceito' : falhaTransitoria ? '⏳ não confirmado (reconciliação agendada)' : '❌ recusado'}`, {
    company_id,
    conversa_id: Number(conversa_id),
    mensagem_id: mensagem.id,
    tipo: tipoReenvio,
    provider_message_id: waMessageId || null,
    status_final: patch.status,
    ...(ok ? {} : { erro: String(providerError || '').slice(0, 200) || 'desconhecido' }),
  })

  // Transitória responde ok:true com status pending: a bolha volta ao relógio (sem toast
  // de falha) e a reconciliação resolve — mesmo contrato do envio original aceito sem ACK.
  return {
    ok: ok || falhaTransitoria,
    ...(falhaTransitoria ? { transient: true } : {}),
    mensagem: { ...mensagem, ...patch, conversa_id: Number(conversa_id) },
    error: ok || falhaTransitoria ? null : String(providerError || '').slice(0, 300) || 'O WhatsApp não confirmou o envio.',
  }
}

/** Tipos cujo `texto`/`url` é só resumo/apoio visual — não são o conteúdo enviado ao WhatsApp. */
const TIPOS_SEM_REENVIO_TEXTO = new Set(['contact', 'location', 'poll', 'call', 'product', 'catalog'])

/** Validação comum de rota + carga de mensagem/conversa para os dois tipos de reenvio. */
async function prepararReenvio(req, res) {
  const company_id = Number(req.user?.company_id)
  const conversa_id = Number(req.params?.id)
  const mensagem_id = Number(req.params?.mensagem_id ?? req.params?.mensagemId)

  if (!Number.isFinite(company_id) || company_id <= 0) {
    res.status(400).json({ error: 'company_id inválido na sessão' })
    return null
  }
  if (!Number.isSafeInteger(conversa_id) || conversa_id <= 0 || !Number.isSafeInteger(mensagem_id) || mensagem_id <= 0) {
    res.status(400).json({ error: 'Identificadores inválidos' })
    return null
  }

  const { data: mensagem, error: errMsg } = await supabase
    .from('mensagens')
    .select(
      'id, conversa_id, company_id, direcao, tipo, texto, url, nome_arquivo, status, status_mensagem, whatsapp_id, provider_queue_id, client_temp_id, criado_em, whatsapp_instance_id'
    )
    .eq('company_id', company_id)
    .eq('conversa_id', conversa_id)
    .eq('id', mensagem_id)
    .maybeSingle()

  if (errMsg) {
    res.status(500).json({ error: 'Erro ao carregar mensagem' })
    return null
  }
  if (!mensagem) {
    res.status(404).json({ error: 'Mensagem não encontrada nesta conversa' })
    return null
  }

  const elegibilidade = avaliarElegibilidadeReenvio(mensagem)
  if (!elegibilidade.permitido) {
    if (elegibilidade.jaResolvida) {
      res.json({ ok: true, already_sent: true, motivo: elegibilidade.motivo, mensagem })
    } else {
      res.status(elegibilidade.httpStatus || 400).json({ error: elegibilidade.motivo, mensagem })
    }
    return null
  }

  const { data: conversa, error: errConv } = await supabase
    .from('conversas')
    .select('id, telefone, cliente_id, chat_lid, tipo, whatsapp_instance_id')
    .eq('company_id', company_id)
    .eq('id', conversa_id)
    .maybeSingle()

  if (errConv || !conversa) {
    res.status(404).json({ error: 'Conversa não encontrada' })
    return null
  }

  const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, conversa)
  const { telefone, erro: erroTelefone } = await resolverTelefoneEnvioDaConversa(
    company_id,
    conversa,
    whatsappInstanceId
  )
  if (!telefone) {
    res.status(400).json({ error: erroTelefone, mensagem })
    return null
  }

  return { company_id, conversa_id, mensagem_id, mensagem, conversa, whatsappInstanceId, telefone }
}

exports.reenviarTextoMensagem = async (req, res) => {
  let lockKey = null
  try {
    const ctx = await prepararReenvio(req, res)
    if (!ctx) return

    const { company_id, conversa_id, mensagem, whatsappInstanceId, telefone } = ctx

    // Contato/localização/enquete/ligação/produto guardam em `texto` só um RESUMO (nome do
    // contato, "📊 pergunta", "Ligação via WhatsApp"…). Reenviar isso como texto mandava lixo
    // ao cliente. A reconciliação automática já pula esses tipos; o reenvio manual também.
    const tipoMsg = String(mensagem.tipo || '').toLowerCase().trim()
    if (TIPOS_SEM_REENVIO_TEXTO.has(tipoMsg)) {
      return res.status(400).json({ error: 'Este tipo de mensagem não pode ser reenviado como texto. Envie de novo pelo menu da conversa.', mensagem })
    }

    const texto = String(mensagem.texto || '').trim()
    if (!texto) {
      return res.status(400).json({ error: 'Mensagem sem texto para reenviar', mensagem })
    }

    lockKey = `${company_id}:${mensagem.id}`
    if (_reenviosEmAndamento.has(lockKey)) {
      return res.status(409).json({ error: 'Já existe um reenvio em andamento para esta mensagem.', mensagem })
    }
    _reenviosEmAndamento.add(lockKey)

    const { nome: usuarioNome } = await getUsuarioParaEnvioCliente(supabase, company_id, req.user?.id)
    const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
    const provider = getProvider({ provider: instanceProvider })
    if (!provider?.sendText) {
      return res.status(503).json({ error: 'Envio de texto indisponível no provedor.', mensagem })
    }

    let result
    try {
      result = await provider.sendText(telefone, textoParaEnvioWhatsapp(texto, usuarioNome), {
        companyId: company_id,
        conversaId: conversa_id,
        whatsappInstanceId: whatsappInstanceId || undefined,
        referenceId: `crm-${mensagem.id}`,
        sendOrigin: 'atendimento_humano_reenvio',
      })
    } catch (e) {
      // UltraMSG propaga exceção de transporte: resultado ambíguo (pode ter enviado).
      // Flui como transitória — pending + reconciliação, nunca 500 sem atualizar o estado.
      result = { ok: false, messageId: null, transportError: true, error: `Falha de conexão ao reenviar: ${e?.message || e}` }
    }

    const aplicado = await aplicarResultadoReenvio({
      req,
      company_id,
      conversa_id,
      mensagem,
      result,
      tipoReenvio: 'texto',
    })

    return res.json(aplicado)
  } catch (err) {
    console.error('[REENVIO_MANUAL] erro inesperado (texto):', err?.message || err)
    return res.status(500).json({ ok: false, error: 'Erro interno ao reenviar mensagem' })
  } finally {
    if (lockKey) _reenviosEmAndamento.delete(lockKey)
  }
}

exports.reenviarMidiaMensagem = async (req, res) => {
  let lockKey = null
  try {
    const ctx = await prepararReenvio(req, res)
    if (!ctx) return

    const { company_id, conversa_id, mensagem, whatsappInstanceId, telefone } = ctx

    // Localização guarda a URL do mapa em `url`: reenviar por sendFile mandaria um "arquivo".
    if (TIPOS_SEM_REENVIO_TEXTO.has(String(mensagem.tipo || '').toLowerCase().trim())) {
      return res.status(400).json({ error: 'Este tipo de mensagem não pode ser reenviado como arquivo. Envie de novo pelo menu da conversa.', mensagem })
    }

    if (!String(mensagem.url || '').trim()) {
      return res.status(400).json({ error: 'Mensagem sem arquivo para reenviar', mensagem })
    }

    lockKey = `${company_id}:${mensagem.id}`
    if (_reenviosEmAndamento.has(lockKey)) {
      return res.status(409).json({ error: 'Já existe um reenvio em andamento para esta mensagem.', mensagem })
    }
    _reenviosEmAndamento.add(lockKey)

    const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
    const provider = getProvider({ provider: instanceProvider })
    const baseUrl = (process.env.APP_URL || process.env.BASE_URL || '').replace(/\/$/, '')
    const midia = await resolveForwardMediaForProvider({
      provider,
      mensagemOriginal: mensagem,
      company_id,
      whatsappInstanceId,
      baseUrl,
    })
    if (!midia.ok) {
      const aplicado = await aplicarResultadoReenvio({
        req,
        company_id,
        conversa_id,
        mensagem,
        result: { ok: false, error: midia.error },
        tipoReenvio: 'midia',
      })
      return res.json(aplicado)
    }

    const { captionWhatsappParaMidia } = require('../../helpers/midiaMensagemHelper')
    const { nome: usuarioNome } = await getUsuarioParaEnvioCliente(supabase, company_id, req.user?.id)
    const tipo = String(mensagem.tipo || '').toLowerCase().trim()
    const waCaption = captionWhatsappParaMidia({
      tipo,
      captionUsuarioTrim: captionUsuarioDeMidiaPersistida(mensagem),
      usuarioNome,
    })
    const optsBase = {
      companyId: company_id,
      conversaId: conversa_id,
      whatsappInstanceId: whatsappInstanceId || undefined,
      sendOrigin: 'atendimento_humano_reenvio_midia',
      referenceId: `crm-${mensagem.id}`,
      returnDetails: true,
    }

    const nomeArquivo = mensagem.nome_arquivo || 'arquivo'
    const despachar = async (quotedId) => {
      const opts = quotedId ? { ...optsBase, replyMessageId: quotedId } : optsBase
      return tipo === 'voice' && provider.sendVoice
        ? provider.sendVoice(telefone, midia.url, opts)
        : tipo === 'audio' && provider.sendAudio
          ? provider.sendAudio(telefone, midia.url, opts)
          : tipo === 'sticker' && provider.sendSticker
            ? provider.sendSticker(telefone, midia.url, { ...opts, stickerAuthor: 'ZapERP' })
            : tipo === 'imagem' && provider.sendImage
              ? provider.sendImage(telefone, midia.url, waCaption, opts)
              : (tipo === 'video' || tipo === 'vídeo') && provider.sendVideo
                ? provider.sendVideo(telefone, midia.url, waCaption, opts)
                : provider.sendFile
                  ? provider.sendFile(telefone, midia.url, nomeArquivo, { ...opts, caption: waCaption })
                  : { ok: false, error: 'Envio de mídia indisponível no provedor.' }
    }
    let result
    try {
      result = await enviarComCitacao({
        enviar: despachar,
        replyMessageId: await resolverIdDaCitacaoGravada({
          supabase, company_id, conversa_id, mensagem_id: mensagem.id,
        }),
        contexto: { company_id, conversa_id, mensagem_id: mensagem.id, tipo },
        tentarSemEm4xx: true,
      })
    } catch (e) {
      // Exceção de transporte do provedor: ambígua (pode ter enviado) — transitória.
      result = { ok: false, messageId: null, transportError: true, error: `Falha de conexão ao reenviar mídia: ${e?.message || e}` }
    }

    const aplicado = await aplicarResultadoReenvio({
      req,
      company_id,
      conversa_id,
      mensagem,
      result,
      tipoReenvio: `midia:${tipo || 'arquivo'}`,
    })

    return res.json(aplicado)
  } catch (err) {
    console.error('[REENVIO_MANUAL] erro inesperado (mídia):', err?.message || err)
    return res.status(500).json({ ok: false, error: 'Erro interno ao reenviar mídia' })
  } finally {
    if (lockKey) _reenviosEmAndamento.delete(lockKey)
  }
}
