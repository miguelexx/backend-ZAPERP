/**
 * Pix da empresa: ler/gravar empresa_pix_config e enviar mensagem Pix.
 * Extraído de controllers/chatController.js (modularização) sem alteração de comportamento.
 * Reexportado pela fachada controllers/chatController.js.
 */

const supabase = require('../../config/supabase')
const {
  sanitizePixConfigPayload,
  buildPixMessageFromConfig,
  buildPixReplyMeta,
  buildPixInteractivePayload,
} = require('../../services/chat/outbound/pixConfig')
// enviarMensagemChat: fallback de TEXTO (UltraMSG ou quando o cartão interativo falha).
const { enviarMensagemChat } = require('./textMessageController')
// Helpers do envio de cartão nativo (mesmo padrão de enviarEnquete/enviarProduto).
const { getProvider } = require('../../services/providers')
const { tryMarkWaitingAfterHumanOutbound } = require('../../services/absenceFinalizationService')
const { resolveTelefoneFromLidSiblingConversation, resolveConversationWhatsappInstance, resolveConversationProvider } = require('../../services/chat/identity/conversationAddressService')
const { emitirConversaAtualizada, emitirEventoEmpresaConversa } = require('../../services/chat/realtime/chatRealtimeGateway')
const { assertPodeEnviarMensagem } = require('../../services/chat/access/conversationPolicy')
const { enrichMensagemComAutorUsuario, getUsuarioParaEnvioCliente, textoParaEnvioWhatsapp } = require('../../services/chat/presentation/messageAuthorEnrichment')
const { aplicarAguardandoClienteNoPayload, anexarAssumirNoPayloadLista, recalcularEMesclarModoSimples } = require('../../services/chat/outbound/modoSimplesOutbound')
const { mapProviderSendResultComTransitoria, enviarSemEstourar } = require('../../services/chat/outbound/providerResultMapper')
const { isTransientOutboundFailure } = require('../../services/chat/outbound/outboundFailureClassifier')
const { gravarResultadoDoEnvio } = require('../../services/chat/outbound/outboundResultPersistence')
const { schedulePendingOutboundReconciliation } = require('../../services/pendingOutboundReconciliationService')
const { empresaModoSimplesAtivo } = require('../../helpers/empresaModoSimplesFlag')
const {
  agendarConferenciaCartaoPix,
  contatoNaoRecebeCartaoPix,
  buscarPixRecente,
} = require('../../services/chat/outbound/pixReservaService')

/** Envios de Pix em curso por conversa: dois toques simultâneos não viram duas chaves no cliente. */
const _pixEmAndamento = new Set()
/** Repetição dentro desta janela é toque duplo, não um segundo pedido da chave. */
const PIX_JANELA_REPETICAO_MS = 8000

exports.getPixConfig = async (req, res) => {
  try {
    const { company_id } = req.user
    const { data, error } = await supabase
      .from('empresa_pix_config')
      .select('tipo_chave, chave_pix, nome_recebedor, mensagem_padrao, atualizado_em')
      .eq('company_id', Number(company_id))
      .maybeSingle()

    if (error) {
      const msg = String(error.message || '')
      if (msg.includes('empresa_pix_config') || msg.includes('does not exist')) {
        return res.json({ configured: false, config: null })
      }
      console.error('[chatController] getPixConfig', error?.message)
      return res.status(500).json({ error: 'Erro interno' })
    }

    if (!data) return res.json({ configured: false, config: null })
    return res.json({ configured: true, config: data })
  } catch (err) {
    console.error('[getPixConfig]', err)
    return res.status(500).json({ error: 'Erro ao obter configuração Pix.' })
  }
}

/** PUT /chats/pix-config */
exports.putPixConfig = async (req, res) => {
  try {
    const { company_id, id: user_id } = req.user
    const parsed = sanitizePixConfigPayload(req.body)
    if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error })

    const payload = {
      company_id: Number(company_id),
      ...parsed.data,
      atualizado_por: Number(user_id),
      atualizado_em: new Date().toISOString(),
    }

    const { data, error } = await supabase
      .from('empresa_pix_config')
      .upsert(payload, { onConflict: 'company_id' })
      .select('tipo_chave, chave_pix, nome_recebedor, mensagem_padrao, atualizado_em')
      .single()

    if (error) {
      const msg = String(error.message || '')
      if (msg.includes('empresa_pix_config') || msg.includes('does not exist') || msg.includes('schema cache')) {
        return res.status(400).json({
          error: 'Funcionalidade Pix ainda não habilitada no banco. Aplique a migration 20260427233000_empresa_pix_config.sql e tente novamente.'
        })
      }
      console.error('[chatController] putPixConfig', error?.message)
      return res.status(500).json({ error: 'Erro interno' })
    }
    return res.json({ ok: true, config: data })
  } catch (err) {
    console.error('[putPixConfig]', err)
    return res.status(500).json({ error: 'Erro ao salvar configuração Pix.' })
  }
}

/**
 * POST /chats/:id/pix — envia a chave Pix.
 * Whapi: cartão nativo com botão "Copiar chave Pix" (o corpo já traz a chave por extenso,
 * então mesmo que o botão não copie no aparelho, a chave continua visível). Se o cartão
 * interativo falhar, cai automaticamente no texto. UltraMSG: texto (comportamento atual).
 */
exports.enviarMensagemPix = async (req, res) => {
  let lockKey = null
  try {
    const { company_id } = req.user
    const { data, error } = await supabase
      .from('empresa_pix_config')
      .select('tipo_chave, chave_pix, nome_recebedor, mensagem_padrao')
      .eq('company_id', Number(company_id))
      .maybeSingle()

    if (error) {
      const msg = String(error.message || '')
      if (msg.includes('empresa_pix_config') || msg.includes('does not exist') || msg.includes('schema cache')) {
        return res.status(400).json({
          error: 'Funcionalidade Pix ainda não habilitada no banco. Aplique a migration 20260427233000_empresa_pix_config.sql.'
        })
      }
      console.error('[chatController] enviarMensagemPix', error?.message)
      return res.status(500).json({ error: 'Erro interno' })
    }
    if (!data) return res.status(400).json({ code: 'PIX_NAO_CONFIGURADO', error: 'Pix não configurado para esta empresa.' })

    const pixTexto = buildPixMessageFromConfig(data)

    const chaveTrava = `${company_id}:${req.params.id}`
    if (_pixEmAndamento.has(chaveTrava)) {
      return res.json({ ok: true, deduplicated: true, conversa_id: Number(req.params.id) })
    }
    _pixEmAndamento.add(chaveTrava)
    lockKey = chaveTrava

    // Descobre o provedor da conversa. Só o Whapi tem cartão nativo com botão de copiar;
    // qualquer erro na descoberta cai no texto (comportamento atual, seguro).
    let instanceProvider = 'ultramsg'
    let whatsappInstanceId = null
    try {
      const { id: conversa_id } = req.params
      const { data: convProv } = await supabase
        .from('conversas')
        .select('id, whatsapp_instance_id, chat_lid, telefone, cliente_id')
        .eq('company_id', Number(company_id))
        .eq('id', conversa_id)
        .maybeSingle()
      if (convProv) {
        whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, convProv)
        instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
      }
    } catch (_) {
      instanceProvider = 'ultramsg'
    }

    if (String(instanceProvider || '').toLowerCase() === 'whapi') {
      const cardResult = await enviarPixCartaoWhapi(req, res, { cfg: data, pixTexto, whatsappInstanceId })
      if (cardResult?.handled) return cardResult.response
      // Não conseguiu nem persistir o cartão → cai no texto (fluxo padrão).
    }

    req.body = { ...req.body, texto: pixTexto }
    return await enviarMensagemChat(req, res)
  } catch (err) {
    console.error('[enviarMensagemPix]', err)
    return res.status(500).json({ error: 'Erro ao enviar mensagem Pix.' })
  } finally {
    if (lockKey) _pixEmAndamento.delete(lockKey)
  }
}

/**
 * Envia o Pix como cartão nativo Whapi (botão "Copiar chave Pix"), persistindo + emitindo
 * realtime no mesmo molde de enviarEnquete. Se o provedor recusar o interativo, reenvia o
 * MESMO registro como texto (a chave continua chegando ao cliente).
 * Retorna { handled:true, response } quando assumiu o envio, ou { handled:false } para o
 * chamador cair no texto (ex.: falha ao persistir a linha).
 */
async function enviarPixCartaoWhapi(req, res, { cfg, pixTexto, whatsappInstanceId }) {
  const { company_id, id: user_id } = req.user
  const { id: conversa_id } = req.params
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
  if (!permEnvio.ok) return { handled: true, response: res.status(permEnvio.status).json({ error: permEnvio.error }) }

  const { data: conversa, error: errConv } = await supabase
    .from('conversas')
    .select('id, tipo, telefone, cliente_id, chat_lid, whatsapp_instance_id')
    .eq('company_id', company_id)
    .eq('id', conversa_id)
    .maybeSingle()
  if (errConv || !conversa) return { handled: true, response: res.status(404).json({ error: 'Conversa não encontrada' }) }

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
      return { handled: true, response: res.status(400).json({ error: 'Número do contato indisponível (conversa por LID). Aguarde o contato enviar uma mensagem ou sincronize os contatos.' }) }
    }
  }

  const provider = getProvider({ provider: 'whapi' })
  if (!provider || typeof provider.sendInteractive !== 'function') {
    return { handled: false } // sem suporte → chamador cai no texto
  }

  const recente = await buscarPixRecente({ company_id, conversa_id, janelaMs: PIX_JANELA_REPETICAO_MS })
  if (recente) {
    return {
      handled: true,
      response: res.json({ ok: true, deduplicated: true, id: recente.id, conversa_id: Number(conversa_id), status: recente.status }),
    }
  }

  // O cartão de botão não aparece em parte dos Android (medido 01/12/2026: 1 em cada 3) e o
  // resultado é sempre o mesmo para o mesmo contato. Quem já não recebeu vai direto no texto;
  // grupo também, porque lá o "entregue" não prova que todos os aparelhos mostraram o cartão.
  const isGroup = String(conversa.tipo || '').toLowerCase() === 'grupo' || String(conversa.telefone || '').includes('@g.us')
  const enviarComoTexto = typeof provider.sendText === 'function' && (
    isGroup || await contatoNaoRecebeCartaoPix({ company_id, conversa_id })
  )
  const modoSimplesEnvio = await empresaModoSimplesAtivo(company_id).catch(() => false)

  const replyMeta = buildPixReplyMeta(cfg, enviarComoTexto ? { enviado_como: 'texto' } : {})
  const criadoEm = new Date().toISOString()
  const insertRow = {
    company_id,
    conversa_id: Number(conversa_id),
    texto: pixTexto,
    direcao: 'out',
    tipo: enviarComoTexto ? 'texto' : 'interactive',
    status: 'pending',
    autor_usuario_id: Number(user_id),
    criado_em: criadoEm,
    reply_meta: replyMeta,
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
  if (errMsg || !msg) return { handled: false } // não persistiu → chamador cai no texto

  // Mesmo conjunto do envio de texto: sem ele a conversa não subia na lista nem era dada como
  // lida no banco, e o modo simples não recalculava depois de um Pix.
  const agora = new Date().toISOString()
  const [waitingAfterOutbound, modoSimplesResult] = await Promise.all([
    modoSimplesEnvio
      ? Promise.resolve(null)
      : tryMarkWaitingAfterHumanOutbound({
          company_id,
          conversa_id: Number(conversa_id),
          texto: pixTexto,
          criado_em: msg.criado_em || criadoEm,
          autor_usuario_id: Number(user_id),
        }).catch(() => null),
    recalcularEMesclarModoSimples({
      company_id,
      conversa_id: Number(conversa_id),
      mensagemNova: msg,
      io: null,
    }).catch(() => null),
    supabase
      .from('conversas')
      .update({ lida: true, ultima_atividade: agora })
      .eq('company_id', Number(company_id))
      .eq('id', Number(conversa_id)),
    isGroup || conversa.cliente_id == null
      ? Promise.resolve()
      : supabase
          .from('clientes')
          .update({ ultimo_contato: criadoEm, atualizado_em: agora })
          .eq('company_id', Number(company_id))
          .eq('id', Number(conversa.cliente_id)),
  ])

  // A bolha aparece ANTES do provedor responder (como no texto). Emitir só no fim deixava a tela
  // parada em "Enviando Pix..." e convidava ao segundo toque.
  if (io) {
    const payload = await enrichMensagemComAutorUsuario(supabase, company_id, {
      ...msg,
      status: 'sending',
      status_mensagem: 'sending',
      reply_meta: msg.reply_meta || replyMeta,
    })
    emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.NOVA_MENSAGEM || 'nova_mensagem', payload)
    const convPayload = anexarAssumirNoPayloadLista(aplicarAguardandoClienteNoPayload({
      id: Number(conversa_id),
      ultima_atividade: payload.criado_em || criadoEm,
      ultima_mensagem_preview: {
        texto: '🔑 Chave Pix',
        criado_em: payload.criado_em || criadoEm,
        direcao: 'out',
        fromMe: true,
        usuario_id: payload.usuario_id,
        usuario_nome: payload.usuario_nome,
      },
      reordenar_suave: true,
    }, waitingAfterOutbound, {
      ...(modoSimplesResult?.conversa || {}),
      atendimento_modo_simples: modoSimplesEnvio,
      modo_simples_aguardando: modoSimplesResult?.modo_simples_aguardando ?? null,
    }), permEnvio)
    emitirConversaAtualizada(io, company_id, conversa_id, convPayload, { skipAtualizarConversa: true })
  }

  const sendOpts = {
    companyId: company_id,
    conversaId: Number(conversa_id),
    whatsappInstanceId: whatsappInstanceId || undefined,
    sendOrigin: 'atendimento_humano_pix',
    referenceId: `crm-${msg.id}`,
  }

  const enviarTexto = async () => {
    const { nome } = await getUsuarioParaEnvioCliente(supabase, company_id, user_id)
    return enviarSemEstourar(
      () => provider.sendText(telefoneParaEnvio, textoParaEnvioWhatsapp(pixTexto, nome), sendOpts),
      'enviar a chave Pix'
    )
  }

  // Tenta o cartão interativo; se recusado, reenvia o MESMO registro como texto.
  let tipoFinal = enviarComoTexto ? 'texto' : 'interactive'
  let result = enviarComoTexto
    ? await enviarTexto()
    : await enviarSemEstourar(
        () => provider.sendInteractive(telefoneParaEnvio, buildPixInteractivePayload(cfg), sendOpts),
        'enviar a chave Pix'
      )
  // O texto reserva só vale para RECUSA definitiva do cartão. Em timeout/rede/429/5xx o cartão
  // pode ter sido aceito: mandar o texto junto fazia o cliente receber a chave duas vezes.
  const cartaoFalhaTransitoria = !result?.ok && isTransientOutboundFailure({
    httpStatus: result?.httpStatus,
    transportError: result?.transportError === true,
  })
  if (!enviarComoTexto && !result?.ok && !cartaoFalhaTransitoria && typeof provider.sendText === 'function') {
    console.warn('[enviarMensagemPix] cartão interativo Whapi falhou; reenviando como texto:', String(result?.error || '').slice(0, 160))
    result = await enviarTexto()
    tipoFinal = 'texto'
    const metaTexto = buildPixReplyMeta(cfg, { enviado_como: 'texto' })
    await supabase
      .from('mensagens')
      .update({ tipo: 'texto', ...(msg.reply_meta ? { reply_meta: metaTexto } : {}) })
      .eq('company_id', company_id)
      .eq('id', msg.id)
  }

  const mappedResult = mapProviderSendResultComTransitoria(result)
  const {
    ok, waMessageId, providerError: providerErro,
    hasValidId: hasTraceableId, hasQueueId,
    nextStatus, nextStatusMensagem,
  } = mappedResult

  // Gravação CONDICIONAL (doc 29 §3 item 2): o ACK/eco do provedor pode chegar antes desta
  // gravação e já ter levado a mensagem a sent/delivered/read. Escrever o status do envio por
  // cima devolvia a bolha ao relógio. O helper só grava o status se a linha ainda estiver aberta
  // (pending/sending/erro/failed); quando já avançou, grava apenas os ids.
  const gravacao = await gravarResultadoDoEnvio({
    company_id,
    mensagem_id: msg.id,
    status: nextStatus,
    status_mensagem: nextStatusMensagem,
    whatsapp_id: hasTraceableId ? waMessageId : null,
    provider_queue_id: hasQueueId ? waMessageId : null,
  })

  // ACK que chegou antes já foi emitido pelo webhook: não devolver a bolha ao relógio.
  if (io && !gravacao?.jaAvancada) {
    io.to(`empresa_${company_id}`).to(`conversa_${conversa_id}`).to(`usuario_${user_id}`)
      .emit(io.EVENTS?.STATUS_MENSAGEM || 'status_mensagem', {
        mensagem_id: msg.id,
        conversa_id: Number(conversa_id),
        status: nextStatus,
        status_mensagem: nextStatusMensagem,
        ...(hasTraceableId ? { whatsapp_id: waMessageId } : {}),
      })
  }

  if (mappedResult.needsReconciliation) {
    schedulePendingOutboundReconciliation({ companyId: company_id, mensagemId: msg.id, io })
  }

  // O aceite do provedor não prova que o cartão chegou: confere depois e, se preciso, manda a
  // chave em texto sozinho.
  if (tipoFinal === 'interactive') {
    agendarConferenciaCartaoPix({ company_id, mensagem_id: msg.id, io })
  }

  if (!ok && !mappedResult.falhaTransitoria) {
    const status = Number(result?.httpStatus)
    // 401/403 do PROVEDOR não podem sair como 401/403 nosso: a tela trata 401 como sessão vencida.
    const httpOut = [400, 404, 409, 422, 429, 503].includes(status) ? status : 422
    return {
      handled: true,
      response: res.status(httpOut).json({
        ok: false,
        id: msg.id,
        error: providerErro || 'Não foi possível enviar a chave Pix ao WhatsApp.',
      }),
    }
  }

  return {
    handled: true,
    response: res.json({
      ok: true,
      id: msg.id,
      conversa_id: Number(conversa_id),
      tipo: tipoFinal,
      status: nextStatus,
      status_mensagem: nextStatusMensagem,
      ...(hasTraceableId ? { whatsapp_id: waMessageId } : {}),
    }),
  }
}
