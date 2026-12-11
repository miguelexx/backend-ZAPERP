/**
 * Envio de mensagens não-mídia: reações, contato, localização e ligação (registro).
 * Extraído de controllers/chatController.js (Fase 6 da modularização) sem alteração de comportamento.
 * Reexportado pela fachada controllers/chatController.js.
 */

const supabase = require('../../config/supabase')
const { getProvider } = require('../../services/providers')
const { getDisplayName } = require('../../helpers/contactEnrichment')
const { tryMarkWaitingAfterHumanOutbound } = require('../../services/absenceFinalizationService')
const { resolveTelefoneFromLidSiblingConversation, resolveConversationWhatsappInstance, resolveConversationProvider } = require('../../services/chat/identity/conversationAddressService')
const { emitirConversaAtualizada, emitirEventoEmpresaConversa } = require('../../services/chat/realtime/chatRealtimeGateway')
const { assertPodeEnviarMensagem, assertPodeReagirMensagem } = require('../../services/chat/access/conversationPolicy')
const { getUsuarioParaEnvioCliente, enrichMensagemComAutorUsuario } = require('../../services/chat/presentation/messageAuthorEnrichment')
const { aplicarAguardandoClienteNoPayload, anexarAssumirNoPayloadLista } = require('../../services/chat/outbound/modoSimplesOutbound')
const { mapProviderSendResult, mapProviderSendResultComTransitoria, enviarSemEstourar } = require('../../services/chat/outbound/providerResultMapper')
const { isTransientOutboundFailure } = require('../../services/chat/outbound/outboundFailureClassifier')
const { gravarResultadoDoEnvio } = require('../../services/chat/outbound/outboundResultPersistence')
const { schedulePendingOutboundReconciliation } = require('../../services/pendingOutboundReconciliationService')

exports.enviarReacaoMensagem = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil } = req.user
    const { id: conversa_id, mensagem_id } = req.params
    const { reaction } = req.body || {}

    if (!reaction || !String(reaction).trim()) {
      return res.status(400).json({ error: 'reaction é obrigatório' })
    }

    // Reagir nao exige assumir a conversa (nem reabrir encerrada): basta poder ver o chat.
    const permReacao = await assertPodeReagirMensagem({ company_id, conversa_id, user_id, role: req.user?.perfil, user_dep_ids: req.user?.departamento_ids })
    if (!permReacao.ok) return res.status(permReacao.status).json({ error: permReacao.error })

    // busca conversa + mensagem para garantir que pertencem à empresa
    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('id, telefone, company_id, whatsapp_instance_id')
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .maybeSingle()

    if (errConv || !conversa) {
      return res.status(404).json({ error: 'Conversa não encontrada' })
    }

    const { data: msg, error: errMsg } = await supabase
      .from('mensagens')
      .select('id, whatsapp_id, company_id, conversa_id')
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
      .eq('id', mensagem_id)
      .maybeSingle()

    if (errMsg || !msg) {
      return res.status(404).json({ error: 'Mensagem não encontrada' })
    }

    if (!msg.whatsapp_id) {
      return res.status(400).json({ error: 'Mensagem ainda não possui whatsapp_id para reagir' })
    }

    const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, conversa)

    if (String(conversa.telefone || '').trim().toLowerCase().startsWith('lid:')) {
      return res.status(400).json({ error: 'Número do contato indisponível (conversa por LID). Aguarde o contato enviar uma mensagem.' })
    }

    const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
    const provider = getProvider({ provider: instanceProvider })
    if (!provider || !provider.sendReaction) {
      return res.status(500).json({ error: 'Provider WhatsApp não suporta reações' })
    }

    const ok = await provider.sendReaction(conversa.telefone, msg.whatsapp_id, String(reaction).trim(), {
      companyId: company_id,
      whatsappInstanceId: whatsappInstanceId || undefined,
    })
    if (!ok) {
      return res.status(502).json({ error: 'Falha ao enviar reação para o WhatsApp' })
    }

    // Reação será espelhada depois via webhook Z-API (type=reaction), então não gravamos mensagem aqui.
    return res.json({ ok: true })
  } catch (err) {
    console.error('Erro ao enviar reação:', err)
    return res.status(500).json({ error: 'Erro ao enviar reação' })
  }
}

exports.removerReacaoMensagem = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil } = req.user
    const { id: conversa_id, mensagem_id } = req.params

    // Reagir nao exige assumir a conversa (nem reabrir encerrada): basta poder ver o chat.
    const permReacao = await assertPodeReagirMensagem({ company_id, conversa_id, user_id, role: req.user?.perfil, user_dep_ids: req.user?.departamento_ids })
    if (!permReacao.ok) return res.status(permReacao.status).json({ error: permReacao.error })

    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('id, telefone, company_id, whatsapp_instance_id')
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .maybeSingle()

    if (errConv || !conversa) {
      return res.status(404).json({ error: 'Conversa não encontrada' })
    }

    const { data: msg, error: errMsg } = await supabase
      .from('mensagens')
      .select('id, whatsapp_id, company_id, conversa_id')
      .eq('company_id', company_id)
      .eq('conversa_id', conversa_id)
      .eq('id', mensagem_id)
      .maybeSingle()

    if (errMsg || !msg) {
      return res.status(404).json({ error: 'Mensagem não encontrada' })
    }

    if (!msg.whatsapp_id) {
      return res.status(400).json({ error: 'Mensagem ainda não possui whatsapp_id para remover reação' })
    }

    const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, conversa)

    if (String(conversa.telefone || '').trim().toLowerCase().startsWith('lid:')) {
      return res.status(400).json({ error: 'Número do contato indisponível (conversa por LID). Aguarde o contato enviar uma mensagem.' })
    }

    const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
    const provider = getProvider({ provider: instanceProvider })
    if (!provider || !provider.removeReaction) {
      return res.status(500).json({ error: 'Provider WhatsApp não suporta remoção de reação' })
    }

    const ok = await provider.removeReaction(conversa.telefone, msg.whatsapp_id, {
      companyId: company_id,
      whatsappInstanceId: whatsappInstanceId || undefined,
    })
    if (!ok) {
      return res.status(502).json({ error: 'Falha ao remover reação no WhatsApp' })
    }

    // Remoção de reação também será refletida via webhook da Z-API.
    return res.json({ ok: true })
  } catch (err) {
    console.error('Erro ao remover reação:', err)
    return res.status(500).json({ error: 'Erro ao remover reação' })
  }
}

// =====================================================
// Compartilhar contato existente pelo WhatsApp (Z-API /send-contact)
// =====================================================

exports.enviarContatoWhatsapp = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil } = req.user
    const { id: conversa_id } = req.params
    const { cliente_id, messageId } = req.body || {}

    if (!cliente_id) {
      return res.status(400).json({ error: 'cliente_id é obrigatório' })
    }

    const io = req.app.get('io')
    const permEnvio = await assertPodeEnviarMensagem({
      company_id,
      conversa_id,
      user_id,
      role: req.user?.perfil,
      user_dep_ids: req.user?.departamento_ids,
      autoAssumirAoEnviar: true,
      io,
    })
    if (!permEnvio.ok) return res.status(permEnvio.status).json({ error: permEnvio.error })

    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('id, telefone, cliente_id, company_id, chat_lid, whatsapp_instance_id')
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .maybeSingle()

    if (errConv || !conversa) {
      return res.status(404).json({ error: 'Conversa não encontrada' })
    }

    const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, conversa)
    let telefoneParaEnvio = conversa.telefone || ''
    if (telefoneParaEnvio && String(telefoneParaEnvio).trim().toLowerCase().startsWith('lid:')) {
      if (conversa.cliente_id) {
        const { data: cliLid } = await supabase.from('clientes').select('telefone').eq('id', conversa.cliente_id).eq('company_id', company_id).maybeSingle()
        if (cliLid?.telefone && !String(cliLid.telefone).startsWith('lid:')) telefoneParaEnvio = cliLid.telefone
      }
      if (telefoneParaEnvio.startsWith('lid:') && conversa.chat_lid) {
        const telSibling = await resolveTelefoneFromLidSiblingConversation(company_id, conversa, whatsappInstanceId)
        if (telSibling) telefoneParaEnvio = telSibling
      }
      if (telefoneParaEnvio.startsWith('lid:')) {
        return res.status(400).json({ error: 'Número do contato indisponível (conversa por LID). Aguarde o contato enviar uma mensagem ou sincronize os contatos.' })
      }
    }

    const { data: cliente, error: errCli } = await supabase
      .from('clientes')
      .select('id, nome, pushname, telefone, foto_perfil')
      .eq('company_id', company_id)
      .eq('id', cliente_id)
      .maybeSingle()

    if (errCli || !cliente) {
      return res.status(404).json({ error: 'Contato não encontrado' })
    }

    const contactName = getDisplayName(cliente) || 'Contato'
    const contactPhone = String(cliente.telefone || '').replace(/\D/g, '')
    const contactPhoneNorm = contactPhone.startsWith('55') ? contactPhone : `55${contactPhone}`
    const fotoPerfil = (cliente.foto_perfil && String(cliente.foto_perfil).trim().startsWith('http')) ? String(cliente.foto_perfil).trim() : null

    if (!contactPhone) {
      return res.status(400).json({ error: 'Contato não possui telefone válido para compartilhar' })
    }

    const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
    const provider = getProvider({ provider: instanceProvider })
    if (!provider || !provider.sendContact) {
      return res.status(500).json({ error: 'Provider WhatsApp não suporta compartilhamento de contato' })
    }

    // contact_meta para o frontend exibir cartão de contato (nome, telefone, foto)
    const contact_meta = {
      nome: contactName,
      telefone: contactPhoneNorm,
      ...(fotoPerfil ? { foto_perfil: fotoPerfil } : {})
    }

    // cria registro local de mensagem do tipo "contact" (direção out)
    const criadoEm = new Date().toISOString()
    const { data: msg, error: errMsg } = await supabase
      .from('mensagens')
      .insert({
        company_id,
        conversa_id: Number(conversa_id),
        texto: contactName,
        direcao: 'out',
        tipo: 'contact',
        status: 'pending',
        autor_usuario_id: Number(user_id),
        criado_em: criadoEm,
        ...(whatsappInstanceId ? { whatsapp_instance_id: whatsappInstanceId } : {}),
        contact_meta,
      })
      .select()
      .single()

    if (errMsg) {
      return res.status(500).json({ error: errMsg.message })
    }

    let waitingAfterOutbound = null
    try {
      waitingAfterOutbound = await tryMarkWaitingAfterHumanOutbound({
        company_id,
        conversa_id: Number(conversa_id),
        texto: contactName,
        criado_em: criadoEm,
        autor_usuario_id: Number(user_id),
      })
    } catch (_) {}

    const result = await enviarSemEstourar(() => provider.sendContact(telefoneParaEnvio, contactName, contactPhone, {
      companyId: company_id,
      conversaId: Number(conversa_id),
      whatsappInstanceId: whatsappInstanceId || undefined,
      sendOrigin: 'atendimento_humano_contato',
      messageId: messageId || undefined,
      referenceId: `crm-${msg.id}`,
    }), 'enviar contato')
    const mappedResult = mapProviderSendResult(result)
    const {
      ok, waMessageId, providerError: providerErroContato,
      hasValidId: hasTraceableContactId, hasQueueId: hasQueueContactId,
    } = mappedResult
    let { nextStatus, nextStatusMensagem, needsReconciliation } = mappedResult
    // Falha transitória (timeout/429/5xx): mantém pending + reconciliação (sweep só varre
    // pending/sending). Recusa definitiva permanece erro.
    const falhaTransitoriaContato = !ok && isTransientOutboundFailure({ httpStatus: result?.httpStatus, transportError: result?.transportError === true })
    if (falhaTransitoriaContato) {
      nextStatus = 'pending'
      nextStatusMensagem = 'sending'
      needsReconciliation = true
    }
    // Gravação CONDICIONAL (doc 29 §3 item 2): o ACK/eco do provedor pode chegar antes desta
    // linha e já ter levado a mensagem a sent/delivered/read. Gravar o status do envio por cima
    // devolvia a bolha ao relógio. O helper só escreve o status se a linha ainda estiver aberta
    // (pending/sending/erro/failed) e, quando já avançou, grava apenas os ids.
    await gravarResultadoDoEnvio({
      company_id,
      mensagem_id: msg.id,
      status: nextStatus,
      status_mensagem: nextStatusMensagem,
      whatsapp_id: hasTraceableContactId ? waMessageId : null,
      provider_queue_id: hasQueueContactId ? waMessageId : null,
    })

    if (io) {
      const payload = await enrichMensagemComAutorUsuario(supabase, company_id, { ...msg, status: nextStatus, status_mensagem: nextStatusMensagem, whatsapp_id: hasTraceableContactId ? waMessageId : null })
      emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.NOVA_MENSAGEM || 'nova_mensagem', payload)
      const convPayload = anexarAssumirNoPayloadLista(aplicarAguardandoClienteNoPayload({
        id: Number(conversa_id),
        ultima_atividade: payload.criado_em || criadoEm,
        ultima_mensagem_preview: {
          texto: contactName,
          criado_em: payload.criado_em || criadoEm,
          direcao: 'out',
          tipo: 'contact',
          contact_meta,
        },
        reordenar_suave: true,
      }, waitingAfterOutbound), permEnvio)
      emitirConversaAtualizada(io, company_id, conversa_id, convPayload, { skipAtualizarConversa: true })
    }

    if (!ok) {
      console.warn('WhatsApp: falha ao enviar contato', {
        mensagem_id: msg.id,
        phone: String(telefoneParaEnvio || '').slice(-12),
        erro: providerErroContato || 'sem detalhes',
      })
    }

    if (needsReconciliation) {
      schedulePendingOutboundReconciliation({ companyId: company_id, mensagemId: msg.id, io })
    }

    return res.json({
      ok: true,
      id: msg.id,
      conversa_id: Number(conversa_id),
      contact_meta,
      status: nextStatus,
      status_mensagem: nextStatusMensagem,
      ...(hasTraceableContactId ? { whatsapp_id: waMessageId } : {}),
      ...(ok || falhaTransitoriaContato ? {} : { error: providerErroContato || 'Não foi possível enviar o contato ao WhatsApp.' }),
    })
  } catch (err) {
    console.error('Erro ao enviar contato:', err)
    return res.status(500).json({ error: 'Erro ao enviar contato' })
  }
}

// =====================================================
// enviarLocalizacao — envia localização via UltraMsg (contrato WhatsApp)
// =====================================================

exports.enviarLocalizacao = async (req, res) => {
  try {
    const { company_id, id: user_id } = req.user
    const { id: conversa_id } = req.params
    const body = req.body || {}
    const addressRaw = body.address ?? body.endereco ?? ''
    const nomeRaw = body.nome ?? body.name ?? body.placeName ?? ''
    const lat = body.lat ?? body.latitude
    const lng = body.lng ?? body.longitude

    const latitude = Number(lat)
    const longitude = Number(lng)
    if (isNaN(latitude) || isNaN(longitude)) {
      return res.status(400).json({ error: 'lat e lng (ou latitude e longitude) são obrigatórios e devem ser números válidos' })
    }

    const nomePlace = String(nomeRaw || '').trim().slice(0, 200) || null
    const endereco = String(addressRaw || '').trim().slice(0, 500) || null

    const io = req.app.get('io')
    const permEnvio = await assertPodeEnviarMensagem({
      company_id,
      conversa_id,
      user_id,
      role: req.user?.perfil,
      user_dep_ids: req.user?.departamento_ids,
      autoAssumirAoEnviar: true,
      io,
    })
    if (!permEnvio.ok) return res.status(permEnvio.status).json({ error: permEnvio.error })

    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('id, telefone, cliente_id, tipo, nome_contato_cache, foto_perfil_contato_cache, chat_lid, whatsapp_instance_id')
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .maybeSingle()

    if (errConv || !conversa) return res.status(404).json({ error: 'Conversa não encontrada' })

    const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, conversa)
    let telefoneParaEnvio = conversa.telefone || ''
    if (telefoneParaEnvio && String(telefoneParaEnvio).trim().toLowerCase().startsWith('lid:')) {
      if (conversa.cliente_id) {
        const { data: cli } = await supabase.from('clientes').select('telefone').eq('id', conversa.cliente_id).eq('company_id', company_id).maybeSingle()
        if (cli?.telefone && !String(cli.telefone).startsWith('lid:')) telefoneParaEnvio = cli.telefone
      }
      if (telefoneParaEnvio.startsWith('lid:') && conversa.chat_lid) {
        const telSibling = await resolveTelefoneFromLidSiblingConversation(company_id, conversa, whatsappInstanceId)
        if (telSibling) telefoneParaEnvio = telSibling
      }
      if (telefoneParaEnvio.startsWith('lid:')) {
        return res.status(400).json({ error: 'Número do contato indisponível (conversa por LID). Aguarde o contato enviar uma mensagem ou sincronize os contatos.' })
      }
    }

    const location_meta = {
      latitude,
      longitude,
      ...(nomePlace ? { nome: nomePlace } : {}),
      ...(endereco ? { endereco } : {})
    }

    const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
    const provider = getProvider({ provider: instanceProvider })
    if (!provider || !provider.sendLocation) {
      return res.status(500).json({ error: 'Provider WhatsApp não suporta envio de localização' })
    }

    const textoDisplay = [nomePlace, endereco].filter(Boolean).join(' • ') || '(localização)'
    const locationUrl = `https://www.google.com/maps?q=${latitude},${longitude}`
    const criadoEm = new Date().toISOString()

    const insertRow = {
      company_id,
      conversa_id: Number(conversa_id),
      texto: textoDisplay.slice(0, 2000),
      direcao: 'out',
      tipo: 'location',
      status: 'pending',
      url: locationUrl,
      nome_arquivo: 'localização',
      autor_usuario_id: Number(user_id),
      criado_em: criadoEm,
      ...(whatsappInstanceId ? { whatsapp_instance_id: whatsappInstanceId } : {}),
      location_meta
    }

    let { data: msg, error: errMsg } = await supabase
      .from('mensagens')
      .insert(insertRow)
      .select()
      .single()

    if (errMsg && (String(errMsg.message || '').includes('location_meta') || String(errMsg.message || '').includes('does not exist'))) {
      delete insertRow.location_meta
      ;({ data: msg, error: errMsg } = await supabase.from('mensagens').insert(insertRow).select().single())
    }

    if (errMsg) return res.status(500).json({ error: errMsg.message })

    let waitingAfterOutbound = null
    try {
      waitingAfterOutbound = await tryMarkWaitingAfterHumanOutbound({
        company_id,
        conversa_id: Number(conversa_id),
        texto: textoDisplay,
        criado_em: msg.criado_em || criadoEm,
        autor_usuario_id: Number(user_id),
      })
    } catch (_) {}

    await supabase
      .from('conversas')
      .update({ lida: true, ultima_atividade: new Date().toISOString() })
      .eq('company_id', Number(company_id))
      .eq('id', Number(conversa_id))

    try {
      const isGroup = String(conversa?.tipo || '').toLowerCase() === 'grupo' || String(conversa?.telefone || '').includes('@g.us')
      if (!isGroup && conversa?.cliente_id != null) {
        await supabase
          .from('clientes')
          .update({ ultimo_contato: criadoEm, atualizado_em: new Date().toISOString() })
          .eq('company_id', Number(company_id))
          .eq('id', Number(conversa.cliente_id))
      }
    } catch (_) {}

    const { nome: usuarioNome } = await getUsuarioParaEnvioCliente(supabase, company_id, user_id)
    const baseAddress = [nomePlace, endereco].filter(Boolean).join('\n') || `${latitude},${longitude}`
    const addressParaCliente = usuarioNome ? `${usuarioNome} — ${String(baseAddress).slice(0, 280)}` : String(baseAddress).slice(0, 300)

    let result = { ok: false, messageId: null }
    if (telefoneParaEnvio) {
      result = await enviarSemEstourar(() => provider.sendLocation(telefoneParaEnvio, { address: addressParaCliente, lat: latitude, lng: longitude }, {
        companyId: company_id,
        conversaId: conversa_id,
        whatsappInstanceId: whatsappInstanceId || undefined,
        sendOrigin: 'atendimento_humano_localizacao',
        referenceId: `crm-${msg.id}`,
      }), 'enviar localização')
    } else {
      console.warn(`[WhatsApp] Conversa ${conversa_id} sem telefone — localização salva, não enviada ao WhatsApp`)
    }

    const mappedResult = mapProviderSendResult(result)
    const {
      ok, waMessageId, hasValidId: hasTraceableLocationId,
      hasQueueId: hasQueueLocationId,
    } = mappedResult
    let { nextStatus, nextStatusMensagem, needsReconciliation } = mappedResult
    // Falha transitória (timeout/429/5xx): mantém pending + reconciliação. Recusa definitiva = erro.
    const falhaTransitoriaLoc = !ok && isTransientOutboundFailure({ httpStatus: result?.httpStatus, transportError: result?.transportError === true })
    if (falhaTransitoriaLoc) {
      nextStatus = 'pending'
      nextStatusMensagem = 'sending'
      needsReconciliation = true
    }

    // Gravação CONDICIONAL (doc 29 §3 item 2): o ACK/eco do provedor pode chegar antes desta
    // linha e já ter levado a mensagem a sent/delivered/read. Gravar o status do envio por cima
    // devolvia a bolha ao relógio. O helper só escreve o status se a linha ainda estiver aberta
    // (pending/sending/erro/failed) e, quando já avançou, grava apenas os ids.
    await gravarResultadoDoEnvio({
      company_id,
      mensagem_id: msg.id,
      status: nextStatus,
      status_mensagem: nextStatusMensagem,
      whatsapp_id: hasTraceableLocationId ? waMessageId : null,
      provider_queue_id: hasQueueLocationId ? waMessageId : null,
    })

    if (io) {
      const payload = await enrichMensagemComAutorUsuario(supabase, company_id, { ...msg, status: nextStatus, status_mensagem: nextStatusMensagem, whatsapp_id: hasTraceableLocationId ? waMessageId : null, location_meta: msg.location_meta || location_meta })
      emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.NOVA_MENSAGEM || 'nova_mensagem', payload)
      const convPayload = anexarAssumirNoPayloadLista(aplicarAguardandoClienteNoPayload({
        id: Number(conversa_id),
        ultima_mensagem_preview: {
          texto: msg.texto,
          criado_em: msg.criado_em,
          direcao: 'out',
          tipo: 'location',
          location_meta: msg.location_meta || location_meta,
          url: locationUrl
        },
        reordenar_suave: true
      }, waitingAfterOutbound), permEnvio)
      emitirConversaAtualizada(io, company_id, conversa_id, convPayload, { skipAtualizarConversa: true })
    }


    if (needsReconciliation) {
      schedulePendingOutboundReconciliation({ companyId: company_id, mensagemId: msg.id, io })
    }

    const sendOk = !!telefoneParaEnvio && ok

    return res.json({
      ok: true,
      id: msg.id,
      conversa_id: Number(conversa_id),
      location_meta: msg.location_meta || location_meta,
      ...(sendOk && mappedResult.confirmedSent ? { status: 'sent', whatsapp_id: waMessageId } : sendOk ? { status: 'pending', ...(hasTraceableLocationId ? { whatsapp_id: waMessageId } : {}) } : { status: (telefoneParaEnvio && !falhaTransitoriaLoc) ? 'erro' : 'pending' })
    })
  } catch (err) {
    console.error('Erro ao enviar localização:', err)
    return res.status(500).json({ error: 'Erro ao enviar localização' })
  }
}

function friendlyLigacaoError(result) {
  const status = Number(result?.httpStatus)
  const raw = String(result?.error || '').trim()
  if (status === 409) return 'Já existe uma chamada em andamento neste WhatsApp.'
  if (status === 404) return 'O WhatsApp não encontrou este contato para ligar.'
  if (status === 401) return 'O canal WhatsApp precisa estar conectado para ligar.'
  if (status === 402) return 'Limite de chamadas deste canal foi atingido.'
  if (status === 503) return 'Chamadas de saída estão desativadas neste canal.'
  if (/not implemented|não implementado/i.test(raw)) {
    return 'Este WhatsApp ainda não envia chamada pelo servidor. Use a ligação no telefone para conversar.'
  }
  if (/não suportado|nao suportado|ultra.?msg/i.test(raw)) {
    return 'Esta instância não faz chamada pelo WhatsApp. Use a ligação no telefone para conversar.'
  }
  return raw || 'Não foi possível tocar o WhatsApp do cliente.'
}

// =====================================================
// Registro de ligações via WhatsApp (Z-API /send-call)
// =====================================================

exports.enviarLigacaoWhatsapp = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil } = req.user
    const { id: conversa_id } = req.params
    const { callDuration } = req.body || {}

    const io = req.app.get('io')
    const permEnvio = await assertPodeEnviarMensagem({
      company_id,
      conversa_id,
      user_id,
      role: req.user?.perfil,
      user_dep_ids: req.user?.departamento_ids,
      autoAssumirAoEnviar: true,
      io,
    })
    if (!permEnvio.ok) return res.status(permEnvio.status).json({ error: permEnvio.error })

    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('id, telefone, chat_lid, company_id, whatsapp_instance_id')
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .maybeSingle()

    if (errConv || !conversa) {
      return res.status(404).json({ error: 'Conversa não encontrada' })
    }

    const destTel = String(conversa.telefone || '').trim()
    const destLid = String(conversa.chat_lid || '').trim()
    const dest = destTel || (destLid ? (destLid.includes('@') ? destLid : `${destLid}@lid`) : '')
    if (!dest) {
      return res.status(400).json({ error: 'Conversa sem telefone ou chat para ligar' })
    }

    const dur = Number(callDuration)
    const safeDur = Number.isFinite(dur) ? Math.max(1, Math.min(30, dur)) : 15
    const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, conversa)

    const criadoEm = new Date().toISOString()
    const texto = `Ligação via WhatsApp (${safeDur}s)`

    const { data: msg, error: errMsg } = await supabase
      .from('mensagens')
      .insert({
        company_id,
        conversa_id: Number(conversa_id),
        ...(whatsappInstanceId ? { whatsapp_instance_id: whatsappInstanceId } : {}),
        texto,
        tipo: 'call',
        direcao: 'out',
        status: 'pending',
        autor_usuario_id: Number(user_id),
        criado_em: criadoEm,
      })
      .select()
      .single()

    if (errMsg) {
      return res.status(500).json({ error: errMsg.message })
    }

    const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
    const provider = getProvider({ provider: instanceProvider })
    if (!provider || !provider.sendCall) {
      return res.status(500).json({ error: 'Provider WhatsApp não suporta ligações' })
    }

    const result = await provider.sendCall(dest, safeDur, {
      companyId: company_id,
      conversaId: conversa_id,
      whatsappInstanceId: whatsappInstanceId || undefined,
    })
    const mappedResult = mapProviderSendResult(result)
    const {
      ok, waMessageId, hasValidId: hasTraceableCallId,
      hasQueueId: hasQueueCallId, nextStatus, nextStatusMensagem,
    } = mappedResult
    // Gravação CONDICIONAL (doc 29 §3 item 2): o ACK/eco do provedor pode chegar antes desta
    // linha e já ter levado a mensagem a sent/delivered/read. Gravar o status do envio por cima
    // devolvia a bolha ao relógio. O helper só escreve o status se a linha ainda estiver aberta
    // (pending/sending/erro/failed) e, quando já avançou, grava apenas os ids.
    await gravarResultadoDoEnvio({
      company_id,
      mensagem_id: msg.id,
      status: nextStatus,
      status_mensagem: nextStatusMensagem,
      whatsapp_id: hasTraceableCallId ? waMessageId : null,
      provider_queue_id: hasQueueCallId ? waMessageId : null,
    })

    if (io) {
      const payload = await enrichMensagemComAutorUsuario(supabase, company_id, { ...msg, status: nextStatus, status_mensagem: nextStatusMensagem, whatsapp_id: hasTraceableCallId ? waMessageId : null })
      emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.NOVA_MENSAGEM || 'nova_mensagem', payload)
      emitirConversaAtualizada(io, company_id, conversa_id, { id: Number(conversa_id) })
    }

    if (!ok) {
      const status = Number(result?.httpStatus)
      // 401 do PROVEDOR (canal desconectado/token) não pode virar 401 nosso: o frontend trata
      // qualquer 401 como sessão expirada e desloga o atendente. Vira 409 (mesma regra do Pix).
      const httpOut = status === 401 ? 409 : ([400, 402, 403, 404, 409, 422, 503].includes(status) ? status : 422)
      return res.status(httpOut).json({
        ok: false,
        error: friendlyLigacaoError(result),
      })
    }

    return res.json({ ok: true, call_id: hasTraceableCallId ? waMessageId : null })
  } catch (err) {
    console.error('Erro ao registrar ligação:', err)
    return res.status(500).json({ error: 'Erro ao registrar ligação' })
  }
}

// =====================================================
// enviarEnquete — Whapi POST /messages/poll (alternativa estável a botões)
// =====================================================

const POLL_OPTIONS_MAX = 12

function buildPollPreview(title, options) {
  const lines = [`📊 ${title}`]
  for (const opt of options) lines.push(`• ${opt}`)
  return lines.join('\n').slice(0, 2000)
}

exports.enviarEnquete = async (req, res) => {
  try {
    const { company_id, id: user_id } = req.user
    const { id: conversa_id } = req.params
    const body = req.body || {}
    const title = String(body.title || body.titulo || body.pergunta || '').trim()
    const rawOptions = Array.isArray(body.options) ? body.options
      : (Array.isArray(body.opcoes) ? body.opcoes : [])
    const options = [...new Set(rawOptions.map((o) => String(o ?? '').trim()).filter(Boolean))].slice(0, POLL_OPTIONS_MAX)
    const count = body.count === 0 || body.count === '0' || body.multipla === true ? 0 : 1

    if (!title) return res.status(400).json({ error: 'Informe a pergunta da enquete.' })
    if (options.length < 2) return res.status(400).json({ error: 'Informe ao menos 2 opções distintas.' })

    const io = req.app.get('io')
    const permEnvio = await assertPodeEnviarMensagem({
      company_id,
      conversa_id,
      user_id,
      role: req.user?.perfil,
      user_dep_ids: req.user?.departamento_ids,
      autoAssumirAoEnviar: true,
      io,
    })
    if (!permEnvio.ok) return res.status(permEnvio.status).json({ error: permEnvio.error })

    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('id, telefone, cliente_id, chat_lid, whatsapp_instance_id')
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .maybeSingle()

    if (errConv || !conversa) return res.status(404).json({ error: 'Conversa não encontrada' })

    const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, conversa)
    let telefoneParaEnvio = conversa.telefone || ''
    if (telefoneParaEnvio && String(telefoneParaEnvio).trim().toLowerCase().startsWith('lid:')) {
      if (conversa.cliente_id) {
        const { data: cli } = await supabase.from('clientes').select('telefone').eq('id', conversa.cliente_id).eq('company_id', company_id).maybeSingle()
        if (cli?.telefone && !String(cli.telefone).startsWith('lid:')) telefoneParaEnvio = cli.telefone
      }
      if (telefoneParaEnvio.startsWith('lid:') && conversa.chat_lid) {
        const telSibling = await resolveTelefoneFromLidSiblingConversation(company_id, conversa, whatsappInstanceId)
        if (telSibling) telefoneParaEnvio = telSibling
      }
      if (telefoneParaEnvio.startsWith('lid:')) {
        return res.status(400).json({ error: 'Número do contato indisponível (conversa por LID). Aguarde o contato enviar uma mensagem ou sincronize os contatos.' })
      }
    }

    const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
    const provider = getProvider({ provider: instanceProvider })
    if (!provider || typeof provider.sendPoll !== 'function') {
      return res.status(501).json({ error: 'Este WhatsApp não envia enquetes por aqui. Use o aplicativo do celular ou um canal Whapi.' })
    }

    const { buildPollOptionIdMap } = require('../../helpers/pollVoteResolve')
    const poll_meta = {
      title,
      options,
      count,
      option_ids: buildPollOptionIdMap(options),
    }
    const textoDisplay = buildPollPreview(title, options)
    const criadoEm = new Date().toISOString()
    const insertRow = {
      company_id,
      conversa_id: Number(conversa_id),
      texto: textoDisplay,
      direcao: 'out',
      tipo: 'poll',
      status: 'pending',
      autor_usuario_id: Number(user_id),
      criado_em: criadoEm,
      reply_meta: { poll: poll_meta },
      ...(whatsappInstanceId ? { whatsapp_instance_id: whatsappInstanceId } : {}),
    }

    let { data: msg, error: errMsg } = await supabase
      .from('mensagens')
      .insert(insertRow)
      .select()
      .single()

    if (errMsg && String(errMsg.message || '').includes('reply_meta')) {
      delete insertRow.reply_meta
      ;({ data: msg, error: errMsg } = await supabase.from('mensagens').insert(insertRow).select().single())
    }
    if (errMsg) return res.status(500).json({ error: errMsg.message })

    let waitingAfterOutbound = null
    try {
      waitingAfterOutbound = await tryMarkWaitingAfterHumanOutbound({
        company_id,
        conversa_id: Number(conversa_id),
        texto: textoDisplay,
        criado_em: msg.criado_em || criadoEm,
        autor_usuario_id: Number(user_id),
      })
    } catch (_) {}

    const result = await provider.sendPoll(telefoneParaEnvio, { title, options, count }, {
      companyId: company_id,
      conversaId: Number(conversa_id),
      whatsappInstanceId: whatsappInstanceId || undefined,
      sendOrigin: 'atendimento_humano_enquete',
      referenceId: `crm-${msg.id}`,
    })
    const mappedResult = mapProviderSendResultComTransitoria(result)
    const {
      ok, waMessageId, providerError: providerErro,
      hasValidId: hasTraceableId, hasQueueId,
      nextStatus, nextStatusMensagem,
    } = mappedResult

    // Gravação CONDICIONAL (doc 29 §3 item 2): o ACK/eco do provedor pode chegar antes desta
    // linha e já ter levado a mensagem a sent/delivered/read. Gravar o status do envio por cima
    // devolvia a bolha ao relógio. O helper só escreve o status se a linha ainda estiver aberta
    // (pending/sending/erro/failed) e, quando já avançou, grava apenas os ids.
    await gravarResultadoDoEnvio({
      company_id,
      mensagem_id: msg.id,
      status: nextStatus,
      status_mensagem: nextStatusMensagem,
      whatsapp_id: hasTraceableId ? waMessageId : null,
      provider_queue_id: hasQueueId ? waMessageId : null,
    })

    if (io) {
      const payload = await enrichMensagemComAutorUsuario(supabase, company_id, {
        ...msg,
        status: nextStatus,
        status_mensagem: nextStatusMensagem,
        whatsapp_id: hasTraceableId ? waMessageId : null,
        reply_meta: msg.reply_meta || { poll: poll_meta },
      })
      emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.NOVA_MENSAGEM || 'nova_mensagem', payload)
      const convPayload = anexarAssumirNoPayloadLista(aplicarAguardandoClienteNoPayload({
        id: Number(conversa_id),
        ultima_atividade: payload.criado_em || criadoEm,
        ultima_mensagem_preview: {
          texto: `📊 ${title}`,
          criado_em: payload.criado_em || criadoEm,
          direcao: 'out',
          tipo: 'poll',
        },
        reordenar_suave: true,
      }, waitingAfterOutbound), permEnvio)
      emitirConversaAtualizada(io, company_id, conversa_id, convPayload, { skipAtualizarConversa: true })
    }

    if (!ok && !mappedResult.falhaTransitoria) {
      const status = Number(result?.httpStatus)
      // 401 do provedor ≠ sessão expirada (o frontend desloga em 401): vira 409.
      const httpOut = status === 401 ? 409 : ([400, 403, 404, 409, 422, 429, 503].includes(status) ? status : 422)
      return res.status(httpOut).json({
        ok: false,
        id: msg.id,
        error: providerErro || 'Não foi possível enviar a enquete ao WhatsApp.',
      })
    }


    if (mappedResult.needsReconciliation) {
      schedulePendingOutboundReconciliation({ companyId: company_id, mensagemId: msg.id, io })
    }

    return res.json({
      ok: true,
      id: msg.id,
      conversa_id: Number(conversa_id),
      tipo: 'poll',
      poll_meta,
      status: nextStatus,
      status_mensagem: nextStatusMensagem,
      ...(hasTraceableId ? { whatsapp_id: waMessageId } : {}),
    })
  } catch (err) {
    console.error('Erro ao enviar enquete:', err)
    return res.status(500).json({ error: 'Erro ao enviar enquete' })
  }
}

// =====================================================
// listarCatalogoConversa — lê os produtos do catálogo da instância da conversa (para o seletor de envio)
// =====================================================

exports.listarCatalogoConversa = async (req, res) => {
  try {
    const { company_id } = req.user
    const { id: conversa_id } = req.params

    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('id, whatsapp_instance_id')
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .maybeSingle()
    if (errConv || !conversa) return res.status(404).json({ error: 'Conversa não encontrada' })

    const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, conversa)
    const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
    if (instanceProvider !== 'whapi') {
      return res.status(501).json({ error: 'O catálogo está disponível apenas em canais Whapi (WhatsApp Business).', provider: instanceProvider })
    }
    const provider = getProvider({ provider: instanceProvider })
    if (!provider || typeof provider.getCatalogProducts !== 'function') {
      return res.status(501).json({ error: 'Este canal não expõe catálogo.' })
    }

    const opts = { companyId: company_id, whatsappInstanceId: whatsappInstanceId || undefined }
    const count = Math.min(Math.max(Number(req.query?.count) || 200, 1), 500)
    const r = await provider.getCatalogProducts({ count, offset: Number(req.query?.offset) || 0 }, opts)
    if (!r.ok) {
      const status = r.httpStatus === 422 ? 422 : (r.httpStatus === 429 ? 429 : 502)
      return res.status(status).json({ error: r.error || 'Erro ao ler catálogo', code: r.code || r.providerCode || undefined })
    }
    return res.json({ provider: 'whapi', products: r.products || [], total: r.total, count: r.count, offset: r.offset })
  } catch (err) {
    console.error('Erro ao listar catálogo da conversa:', err)
    return res.status(500).json({ error: 'Erro ao listar catálogo' })
  }
}

// =====================================================
// enviarProdutoCatalogo — envia um produto do catálogo (cartão rico) ou o link do catálogo (Whapi)
// =====================================================

function formatCatalogPrice(price, currency) {
  const value = Number(price)
  if (!Number.isFinite(value)) return ''
  const code = String(currency || '').trim().toUpperCase()
  try {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: code || 'BRL' }).format(value)
  } catch {
    return `${value.toFixed(2)}${code ? ` ${code}` : ''}`
  }
}

exports.enviarProdutoCatalogo = async (req, res) => {
  try {
    const { company_id, id: user_id } = req.user
    const { id: conversa_id } = req.params
    const body = req.body || {}
    const modo = String(body.tipo || body.mode || 'product').trim().toLowerCase() === 'catalog' ? 'catalog' : 'product'

    const productId = String(body.product_id ?? body.productId ?? '').trim()
    if (modo === 'product' && !productId) {
      return res.status(400).json({ error: 'product_id é obrigatório para enviar um produto.' })
    }

    const io = req.app.get('io')
    const permEnvio = await assertPodeEnviarMensagem({
      company_id,
      conversa_id,
      user_id,
      role: req.user?.perfil,
      user_dep_ids: req.user?.departamento_ids,
      autoAssumirAoEnviar: true,
      io,
    })
    if (!permEnvio.ok) return res.status(permEnvio.status).json({ error: permEnvio.error })

    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('id, telefone, cliente_id, chat_lid, whatsapp_instance_id')
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .maybeSingle()

    if (errConv || !conversa) return res.status(404).json({ error: 'Conversa não encontrada' })

    const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, conversa)
    let telefoneParaEnvio = conversa.telefone || ''
    if (telefoneParaEnvio && String(telefoneParaEnvio).trim().toLowerCase().startsWith('lid:')) {
      if (conversa.cliente_id) {
        const { data: cli } = await supabase.from('clientes').select('telefone').eq('id', conversa.cliente_id).eq('company_id', company_id).maybeSingle()
        if (cli?.telefone && !String(cli.telefone).startsWith('lid:')) telefoneParaEnvio = cli.telefone
      }
      if (telefoneParaEnvio.startsWith('lid:') && conversa.chat_lid) {
        const telSibling = await resolveTelefoneFromLidSiblingConversation(company_id, conversa, whatsappInstanceId)
        if (telSibling) telefoneParaEnvio = telSibling
      }
      if (telefoneParaEnvio.startsWith('lid:')) {
        return res.status(400).json({ error: 'Número do contato indisponível (conversa por LID). Aguarde o contato enviar uma mensagem ou sincronize os contatos.' })
      }
    }

    const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
    if (instanceProvider !== 'whapi') {
      return res.status(501).json({ error: 'O envio de catálogo está disponível apenas em canais Whapi (WhatsApp Business).' })
    }
    const provider = getProvider({ provider: instanceProvider })
    const providerOpts = {
      companyId: company_id,
      conversaId: Number(conversa_id),
      whatsappInstanceId: whatsappInstanceId || undefined,
    }

    // Prévia + metadados guardados na nossa linha (o cartão rico é entregue pela Whapi ao cliente).
    let textoDisplay = ''
    let tipoMensagem = 'product'
    let replyMetaExtra = null

    if (modo === 'product') {
      const nome = String(body.product_name ?? body.name ?? '').trim()
      const precoFmt = formatCatalogPrice(body.product_price ?? body.price, body.product_currency ?? body.currency)
      textoDisplay = ['🛍️ ' + (nome || 'Produto'), precoFmt].filter(Boolean).join('\n').slice(0, 2000)
      replyMetaExtra = {
        product: {
          id: productId,
          name: nome || null,
          price: body.product_price ?? body.price ?? null,
          currency: (body.product_currency ?? body.currency) || null,
          image: String(body.product_image ?? body.image ?? '').trim() || null,
        },
      }
    } else {
      tipoMensagem = 'catalog'
      textoDisplay = '🛍️ Catálogo de produtos'
      replyMetaExtra = { catalog: { title: String(body.title || '').trim() || null } }
    }

    const criadoEm = new Date().toISOString()
    const insertRow = {
      company_id,
      conversa_id: Number(conversa_id),
      texto: textoDisplay,
      direcao: 'out',
      tipo: tipoMensagem,
      status: 'pending',
      autor_usuario_id: Number(user_id),
      criado_em: criadoEm,
      reply_meta: replyMetaExtra,
      ...(whatsappInstanceId ? { whatsapp_instance_id: whatsappInstanceId } : {}),
    }

    let { data: msg, error: errMsg } = await supabase
      .from('mensagens')
      .insert(insertRow)
      .select()
      .single()

    if (errMsg && String(errMsg.message || '').includes('reply_meta')) {
      delete insertRow.reply_meta
      ;({ data: msg, error: errMsg } = await supabase.from('mensagens').insert(insertRow).select().single())
    }
    if (errMsg) return res.status(500).json({ error: errMsg.message })

    let waitingAfterOutbound = null
    try {
      waitingAfterOutbound = await tryMarkWaitingAfterHumanOutbound({
        company_id,
        conversa_id: Number(conversa_id),
        texto: textoDisplay,
        criado_em: msg.criado_em || criadoEm,
        autor_usuario_id: Number(user_id),
      })
    } catch (_) {}

    let result
    if (modo === 'product') {
      result = await provider.sendProduct(telefoneParaEnvio, {
        productId,
        catalogId: String(body.catalog_id ?? body.catalogId ?? '').trim() || undefined,
      }, { ...providerOpts, sendOrigin: 'atendimento_humano_produto', referenceId: `crm-${msg.id}` })
    } else {
      // Catálogo do próprio canal → contactId = número do próprio WhatsApp conectado.
      let contactId = String(body.contact_id ?? body.contactId ?? '').replace(/\D/g, '')
      if (!contactId && typeof provider.getConnectionStatus === 'function') {
        try {
          const health = await provider.getConnectionStatus({ ...providerOpts, wakeup: false })
          if (health?.phone) contactId = String(health.phone).replace(/\D/g, '')
        } catch (_) {}
      }
      if (!contactId) {
        await supabase.from('mensagens').update({ status: 'erro', status_mensagem: 'sem_numero_catalogo' }).eq('company_id', company_id).eq('id', msg.id)
        return res.status(422).json({ ok: false, id: msg.id, error: 'Não foi possível identificar o número do catálogo deste canal.' })
      }
      result = await provider.sendCatalog(telefoneParaEnvio, {
        contactId,
        title: body.title,
        description: body.description,
        body: body.body,
        previewType: body.preview_type ?? body.previewType,
      }, { ...providerOpts, sendOrigin: 'atendimento_humano_catalogo', referenceId: `crm-${msg.id}` })
    }

    const mappedResult = mapProviderSendResultComTransitoria(result)
    const {
      ok, waMessageId, providerError: providerErro,
      hasValidId: hasTraceableId, hasQueueId,
      nextStatus, nextStatusMensagem,
    } = mappedResult

    // Gravação CONDICIONAL (doc 29 §3 item 2): o ACK/eco do provedor pode chegar antes desta
    // linha e já ter levado a mensagem a sent/delivered/read. Gravar o status do envio por cima
    // devolvia a bolha ao relógio. O helper só escreve o status se a linha ainda estiver aberta
    // (pending/sending/erro/failed) e, quando já avançou, grava apenas os ids.
    await gravarResultadoDoEnvio({
      company_id,
      mensagem_id: msg.id,
      status: nextStatus,
      status_mensagem: nextStatusMensagem,
      whatsapp_id: hasTraceableId ? waMessageId : null,
      provider_queue_id: hasQueueId ? waMessageId : null,
    })

    if (io) {
      const payload = await enrichMensagemComAutorUsuario(supabase, company_id, {
        ...msg,
        status: nextStatus,
        status_mensagem: nextStatusMensagem,
        whatsapp_id: hasTraceableId ? waMessageId : null,
        reply_meta: msg.reply_meta || replyMetaExtra,
      })
      emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.NOVA_MENSAGEM || 'nova_mensagem', payload)
      const convPayload = anexarAssumirNoPayloadLista(aplicarAguardandoClienteNoPayload({
        id: Number(conversa_id),
        ultima_atividade: payload.criado_em || criadoEm,
        ultima_mensagem_preview: {
          texto: textoDisplay,
          criado_em: payload.criado_em || criadoEm,
          direcao: 'out',
          tipo: tipoMensagem,
        },
        reordenar_suave: true,
      }, waitingAfterOutbound), permEnvio)
      emitirConversaAtualizada(io, company_id, conversa_id, convPayload, { skipAtualizarConversa: true })
    }

    if (!ok && !mappedResult.falhaTransitoria) {
      const status = Number(result?.httpStatus)
      // 401 do provedor ≠ sessão expirada (o frontend desloga em 401): vira 409.
      const httpOut = status === 401 ? 409 : ([400, 403, 404, 409, 422, 429, 503].includes(status) ? status : 422)
      return res.status(httpOut).json({
        ok: false,
        id: msg.id,
        error: providerErro || 'Não foi possível enviar ao WhatsApp.',
      })
    }

    if (mappedResult.needsReconciliation) {
      schedulePendingOutboundReconciliation({ companyId: company_id, mensagemId: msg.id, io })
    }

    return res.json({
      ok: true,
      id: msg.id,
      conversa_id: Number(conversa_id),
      tipo: tipoMensagem,
      status: nextStatus,
      status_mensagem: nextStatusMensagem,
      ...(hasTraceableId ? { whatsapp_id: waMessageId } : {}),
    })
  } catch (err) {
    console.error('Erro ao enviar produto/catálogo:', err)
    return res.status(500).json({ error: 'Erro ao enviar produto/catálogo' })
  }
}
