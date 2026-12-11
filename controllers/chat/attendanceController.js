/**
 * Ciclo de atendimento: assumir, encerrar, reabrir, estados manuais (modo simples / aguardando /
 * pagamento), transferência (usuário e setor), fila, nota interna e participantes (co-atendentes).
 * Extraído de controllers/chatController.js (Fase 5 da modularização) sem alteração de comportamento.
 * Reexportado pela fachada controllers/chatController.js.
 */

const supabase = require('../../config/supabase')
const { registrarAtendimento } = require('../../services/atendimentosRegistroService')
const { executarAssumirConversa } = require('../../services/conversaAssumirInternoService')
const { resetAlertaSemRespostaAoAssumirReaberta } = require('../../services/atendimentoSemRespostaService')
const { getProvider } = require('../../services/providers')
const { isGroupConversation, isClosedAttendanceStatus } = require('../../helpers/conversaHelper')
const { clearReabertaFaltaInteracao } = require('../../helpers/reabertaFaltaInteracaoHelper')
const { aplicarModoSimplesNoPayload, limparAguardandoAtendenteModoSimples, getUltimaMensagemReal, resolverModoSimplesAguardando } = require('../../services/atendimentoModoSimplesService')
const { empresaModoSimplesAtivo } = require('../../helpers/empresaModoSimplesFlag')
const { rowAguardandoAtendenteModoSimples } = require('../../helpers/modoSimplesGrupoUnread')
const { marcarAguardandoClienteManual, retomarEmAtendimentoManual } = require('../../services/conversaStatusManualService')
const { marcarAguardandoPagamento, retomarDeCobrancaFinanceira } = require('../../services/conversaPagamentoFinanceiroService')
const { normalizarTimestampSemFusoAmbiguoParaApi } = require('../../helpers/timestampApiCompat')
const { mapProviderSendResult } = require('../../services/chat/outbound/providerResultMapper')
const { gravarResultadoDoEnvio } = require('../../services/chat/outbound/outboundResultPersistence')
const { INTERNAL_NOTE_PERMISSAO, INTERNAL_NOTE_STATUS, sanitizeInternalNoteTexto, buildInternalNoteInsert } = require('../../helpers/internalNote')
const { usuarioTemPermissao } = require('../../helpers/permissoesService')
const { resolveConversationWhatsappInstance, resolveConversationProvider } = require('../../services/chat/identity/conversationAddressService')
const { invalidateConversaVisibilityCache, isConversaAtendentesMissingTable, getConversaParticipanteIdsAtivos, usuarioParticipaAtivamenteDaConversa, encerrarCoAtendimentoDaConversa } = require('../../services/chat/access/conversationVisibilityService')
const { carregarMapaAcessoNumeros, atendentePodeVerNumero } = require('../../services/chat/access/usuarioWhatsappInstanceAccess')
const { emitirConversaAtualizada, emitirParaUsuariosQuePodemVerConversa, emitirEventoEmpresaConversa, emitirSincronizacaoListaConversas, emitirLock, emitirRealtimeAposAssumir, emitirParaUsuario, emitirMovimentacaoInternaAtendimento, emitirDepartamento } = require('../../services/chat/realtime/chatRealtimeGateway')
const { assertPermissaoConversa } = require('../../services/chat/access/conversationPolicy')
const { enrichMensagemComAutorUsuario } = require('../../services/chat/presentation/messageAuthorEnrichment')
const { marcarComoLidaPorUsuario, obterUnreadMap } = require('../../services/chat/unread/conversationUnreadService')

exports.assumirChat = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params

    const result = await executarAssumirConversa({
      company_id,
      conversa_id,
      user_id,
      perfil,
      departamento_ids,
      bloquearEncerrada: true
    })
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error })
    }

    const io = req.app.get('io')
    if (io) {
      emitirRealtimeAposAssumir(io, company_id, conversa_id, user_id, result.conversa)
      if (result.atendimento) {
        await emitirMovimentacaoInternaAtendimento(io, {
          company_id,
          conversa: result.conversa,
          atendimento: result.atendimento,
        })
      }
    }

    return res.json({ ok: true, conversa: result.conversa })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao assumir conversa' })
  }
}

// =====================================================
// encerrar / reabrir (padronizado)
// =====================================================
/**
 * Escolha explícita do atendente sobre a mensagem de finalização (seta do botão "Encerrar").
 * Só `true`/`false` (ou as strings equivalentes) contam; qualquer outra coisa = "seguir o padrão".
 * @returns {true|false|null}
 */
function parseEscolhaMensagemFinalizacao(body) {
  const v = body && typeof body === 'object' ? body.enviar_mensagem_finalizacao : undefined
  if (v === true || v === 'true') return true
  if (v === false || v === 'false') return false
  return null
}

/**
 * GET /chats/finalizacao-config — o mínimo que a seta do "Encerrar" precisa para marcar qual
 * opção é o padrão da empresa. Devolve só um booleano (nada do texto da mensagem): a config
 * completa (`/ia/config`) é restrita a supervisor/admin, e o atendente comum também encerra.
 */
exports.getFinalizacaoConfig = async (req, res) => {
  try {
    const { company_id } = req.user
    const { getChatbotConfig } = require('../../services/chatbotTriageService')
    const config = await getChatbotConfig(company_id)
    return res.json({ envio_automatico: !!config?.enviarMensagemFinalizacao })
  } catch (err) {
    console.warn('[getFinalizacaoConfig]', err?.message || err)
    return res.json({ envio_automatico: false })
  }
}

exports.encerrarChat = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params

    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })
    if (perm.conv && isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Grupos são apenas visuais. Não é possível encerrar conversa de grupo.' })
    }

    // Guarda idempotente (doc 40 §3.2, decidido em 11/11/2026): re-encerrar uma conversa JÁ
    // fechada é no-op com 200 — não registra atendimento nem reenvia a mensagem de finalização.
    // Antes, duplo clique em "Finalizar" (ou duas abas) dava 2 UPDATEs bem-sucedidos → 2
    // registros "encerrou" → 2 mensagens de finalização ao cliente. É 200 e não 409 de propósito:
    // o doc 32 registra que devolver erro depois de a conversa já estar fechada fazia o
    // frontend reverter o card para "Em atendimento".
    const lerConversaAtual = async () => {
      const { data: atual } = await supabase
        .from('conversas')
        .select('*')
        .eq('company_id', company_id)
        .eq('id', conversa_id)
        .maybeSingle()
      return atual || null
    }
    if (perm.conv && isClosedAttendanceStatus(perm.conv.status_atendimento)) {
      const atual = await lerConversaAtual()
      return res.json({ ok: true, conversa: atual || perm.conv, ja_encerrada: true })
    }
    // LOCK REAL (mesmo padrão do reabrirChat): o UPDATE só casa se o status ainda é o que a
    // checagem de permissão viu. NULL precisa de `.is()` — um `.eq(null)`/`NOT IN` nunca casaria
    // uma conversa sem status e ela ficaria impossível de encerrar.
    const statusAntes = perm.conv?.status_atendimento ?? null
    const comGuardaDeStatus = (q) =>
      statusAntes == null ? q.is('status_atendimento', null) : q.eq('status_atendimento', statusAntes)

    // Colunas que podem não existir em instalações sem os módulos de pagamento / falta de
    // interação. Sem o fallback (que `reabrirChat` já tinha) um "column/schema cache" derrubava
    // o encerramento INTEIRO — o atendente clicava em Encerrar e a conversa não fechava.
    const baseEncerrarPatch = {
      status_atendimento: 'fechada',
      // Ao finalizar, remove o vínculo de setor para que a conversa fique visível a todos os
      // usuários que enxergam conversas sem setor (a reabertura já volta sem setor — ver reabrirChat).
      departamento_id: null,
      finalizacao_motivo: null,
      finalizada_automaticamente: false,
      finalizada_automaticamente_em: null,
      aguardando_cliente_desde: null,
      ausencia_mensagem_enviada_em: null,
    }
    const optionalEncerrarPatch = {
      pagamento_prazo_ate: null,
      pagamento_prazo_origem: null,
      pagamento_concluido_em: null,
      reaberta_falta_interacao_em: null,
    }

    let { data, error } = await comGuardaDeStatus(
      supabase
        .from('conversas')
        .update({ ...baseEncerrarPatch, ...optionalEncerrarPatch })
        .eq('company_id', company_id)
        .eq('id', conversa_id)
    )
      .select()
      .maybeSingle()

    if (error && /column|schema cache/i.test(String(error.message || ''))) {
      ;({ data, error } = await comGuardaDeStatus(
        supabase
          .from('conversas')
          .update(baseEncerrarPatch)
          .eq('company_id', company_id)
          .eq('id', conversa_id)
      )
        .select()
        .maybeSingle())
    }

    if (error) { console.error('[chatController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }

    if (!data) {
      // Ninguém casou: o status mudou entre a checagem de permissão e o UPDATE.
      // Fechada por outra pessoa/aba no meio-tempo → o resultado desejado já existe: 200 idempotente.
      // Mudou para outro estado aberto (transferência/reabertura simultânea) → 409: o
      // encerramento NÃO aconteceu e o frontend tem de desfazer o otimista.
      const atual = await lerConversaAtual()
      if (atual && isClosedAttendanceStatus(atual.status_atendimento)) {
        return res.json({ ok: true, conversa: atual, ja_encerrada: true })
      }
      return res.status(409).json({
        error: 'A conversa mudou de estado enquanto você encerrava. Atualize e tente de novo.',
        code: 'CONVERSA_MUDOU_DE_ESTADO',
      })
    }

    // Campanha (Disparo): conversa encerrada não pode continuar "aguardando resposta de
    // campanha" — senão o próximo inbound reabre via consumirPrimeiraRespostaCampanha,
    // ignorando a política de reabertura. Best-effort em UPDATE separado: a coluna pode não
    // existir em instalações sem o módulo, e isso não pode falhar o encerramento.
    try {
      const { error: errCamp } = await supabase
        .from('conversas')
        .update({ aguardando_resposta_campanha: false })
        .eq('company_id', company_id)
        .eq('id', conversa_id)
        .eq('aguardando_resposta_campanha', true)
      if (errCamp && !/column|schema cache/i.test(String(errCamp.message || ''))) {
        console.warn('[encerrarChat] limpar aguardando_resposta_campanha:', errCamp.message)
      }
    } catch (_) {}

    const { resetOpcaoInvalidaLimitForConversa } = require('../../services/chatbotTriageService')
    const { rememberClosedConversation } = require('../webhookInbound/recentClosedConversationGuard')
    rememberClosedConversation({ companyId: company_id, conversaId: conversa_id })
    // Paralelo: resetOpcaoInvalidaLimit não tem dependência do resultado de registrarAtendimento
    const [, , resultAt] = await Promise.all([
      resetOpcaoInvalidaLimitForConversa(supabase, company_id, conversa_id),
      // Co-atendimento acaba com o atendimento (senão volta sozinho no próximo atendimento).
      encerrarCoAtendimentoDaConversa({ company_id, conversa_id, removido_por: user_id }),
      registrarAtendimento({
        conversa_id,
        company_id,
        acao: 'encerrou',
        de_usuario_id: user_id
      }),
    ])
    // A conversa JÁ está fechada no banco neste ponto. Falhar aqui por causa do registro de
    // histórico devolvia 500: o frontend revertia o card para "Em atendimento" e ninguém recebia
    // o realtime — a conversa aparecia como "não finalizada" mesmo tendo sido finalizada.
    // O protocolo (id do atendimento) é o único recurso perdido; a mensagem de finalização, que
    // depende dele, é pulada logo abaixo.
    if (resultAt.error) { console.error('[encerrarChat] registrarAtendimento:', resultAt.error?.message) }

    const io = req.app.get('io')
    if (io) {
      emitirEventoEmpresaConversa(
        io,
        company_id,
        conversa_id,
        io.EVENTS?.CONVERSA_ENCERRADA || 'conversa_encerrada',
        {
          ...data,
          lista_realtime: { minha_fila: true, motivo: 'encerrada' }
        }
      )
      emitirLock(io, conversa_id, null)
      // Evita reposicionamento para mensagens antigas após encerrar.
      emitirConversaAtualizada(io, company_id, conversa_id, { ...data }, { skipAtualizarConversa: true })
      emitirSincronizacaoListaConversas(io, company_id, conversa_id)
    }

    // Mensagem de finalização. Padrão: segue o toggle de Configurações (chatbot de triagem).
    // A seta do botão "Encerrar" permite ao atendente decidir NESTE encerramento:
    //   body.enviar_mensagem_finalizacao === true  → envia (texto configurado; sem registro, o padrão)
    //   body.enviar_mensagem_finalizacao === false → encerra sem mensagem
    //   ausente / outro valor                      → comportamento antigo (segue o toggle)
    const escolhaMensagem = parseEscolhaMensagemFinalizacao(req.body)
    const atendimentoEncerrou = resultAt.atendimento
    if (atendimentoEncerrou?.id && escolhaMensagem !== false) {
      try {
        const triage = require('../../services/chatbotTriageService')
        const { getChatbotConfig, buildMensagemFinalizacao } = triage
        const config = await getChatbotConfig(company_id)
        const textoModelo = String(
          config?.mensagemFinalizacao || triage.DEFAULT_CHATBOT_CONFIG?.mensagemFinalizacao || ''
        ).trim()
        const deveEnviar = escolhaMensagem === true ? true : !!config?.enviarMensagemFinalizacao
        if (deveEnviar && textoModelo) {
          const { data: usu } = await supabase.from('usuarios').select('nome').eq('id', user_id).maybeSingle()
          const msg = buildMensagemFinalizacao(textoModelo, {
            protocolo: atendimentoEncerrou.id,
            nome_atendente: usu?.nome || ''
          })
          if (msg) {
            rememberClosedConversation({ companyId: company_id, conversaId: conversa_id, texto: msg })
            let telefoneParaEnvio = data.telefone || ''
            const isGroup = String(data?.tipo || '').toLowerCase() === 'grupo' || String(data?.telefone || '').includes('@g.us')
            if (!isGroup && telefoneParaEnvio && !String(telefoneParaEnvio).trim().toLowerCase().startsWith('lid:')) {
              const whatsappInstanceId = await resolveConversationWhatsappInstance(company_id, data)
              const { getProvider } = require('../../services/providers')
              const instanceProvider = await resolveConversationProvider(company_id, whatsappInstanceId)
              const provider = getProvider({ provider: instanceProvider })
              if (provider?.sendText) {
                // A linha nasce ANTES do POST para que o envio leve `referenceId: crm-{id}`
                // (doc 29 §3 item 4). Sem ele a varredura de reconciliação consultava o provedor
                // por um referenceId que nunca foi enviado, concluía "nunca aceito" e REENVIAVA a
                // mensagem de finalização ao cliente; e o eco `message_create` não tinha
                // identidade forte para casar com esta linha (bolha duplicada). Mesma ordem do
                // envio normal: insert → provider → gravação condicional do resultado.
                const { data: msgInsert, error: errInsert } = await supabase
                  .from('mensagens')
                  .insert({
                    conversa_id: Number(conversa_id),
                    texto: msg,
                    direcao: 'out',
                    company_id,
                    status: 'pending',
                    status_mensagem: 'sending',
                    ...(whatsappInstanceId ? { whatsapp_instance_id: whatsappInstanceId } : {}),
                    autor_usuario_id: user_id
                  })
                  .select()
                  .single()
                if (errInsert || !msgInsert?.id) {
                  console.warn('[encerrarChat] mensagem finalização não persistida; envio cancelado para não sair sem rastro:', errInsert?.message || 'sem linha')
                } else {
                  const resultSend = await provider.sendText(telefoneParaEnvio, msg, {
                    companyId: company_id,
                    conversaId: conversa_id,
                    whatsappInstanceId: whatsappInstanceId || undefined,
                    sendOrigin: 'mensagem_finalizacao_atendimento',
                    referenceId: `crm-${msgInsert.id}`,
                  })
                  const mappedResult = mapProviderSendResult(resultSend, { failedStatusMensagem: 'failed' })
                  const finalizacaoMessageId = mappedResult.waMessageId
                  const finalizacaoTraceable = mappedResult.hasValidId
                  const statusMsg = mappedResult.nextStatus
                  const statusMensagem = mappedResult.nextStatusMensagem
                  // Condicional + guarda o id de fila (antes descartado quando não era id real):
                  // sem `provider_queue_id` o ACK da UltraMSG não tinha como casar esta linha.
                  await gravarResultadoDoEnvio({
                    company_id,
                    mensagem_id: msgInsert.id,
                    status: statusMsg,
                    status_mensagem: statusMensagem,
                    whatsapp_id: finalizacaoTraceable ? finalizacaoMessageId : null,
                    provider_queue_id: mappedResult.hasQueueId ? finalizacaoMessageId : null,
                  })
                  if (req.app?.get('io')) {
                    const io2 = req.app.get('io')
                    const payload = await enrichMensagemComAutorUsuario(supabase, company_id, {
                      ...msgInsert,
                      status: statusMsg,
                      status_mensagem: statusMensagem,
                      ...(finalizacaoTraceable ? { whatsapp_id: finalizacaoMessageId } : {}),
                    })
                    emitirEventoEmpresaConversa(io2, company_id, conversa_id, io2.EVENTS?.NOVA_MENSAGEM || 'nova_mensagem', payload)
                    emitirConversaAtualizada(io2, company_id, conversa_id, { ...data }, { skipAtualizarConversa: true })
                    emitirSincronizacaoListaConversas(io2, company_id, conversa_id)
                  }
                }
              }
            }
          }
        }
      } catch (eFinal) {
        console.warn('[encerrarChat] mensagem finalização:', eFinal?.message || eFinal)
      }
    }

    return res.json({ ok: true, conversa: data })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao encerrar conversa' })
  }
}

exports.reabrirChat = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params

    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })
    if (perm.conv && isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Grupos são apenas visuais. Não é possível reabrir conversa de grupo.' })
    }

    // Só se reabre o que está ENCERRADO. O "lock" do UPDATE abaixo compara com o status que
    // acabou de ser lido, então sem esta guarda o 2.º clique em "Reabrir" (tela defasada, outra
    // pessoa já reabriu) passava e tomava a conversa de quem está atendendo — e quem só podia
    // VER uma conversa aberta conseguia puxá-la para si, pulando o limite de chats.
    if (!isClosedAttendanceStatus(perm.conv?.status_atendimento)) {
      if (perm.conv?.atendente_id != null && Number(perm.conv.atendente_id) === Number(user_id)) {
        // Retry/duplo clique de quem já reabriu: idempotente, devolve a linha atual.
        const { data: atualRow } = await supabase
          .from('conversas')
          .select('*')
          .eq('company_id', company_id)
          .eq('id', conversa_id)
          .maybeSingle()
        return res.json({ ok: true, conversa: atualRow || perm.conv, ja_reaberta: true })
      }
      // Reaberta sem atendente (ex.: o cliente mandou mensagem): não "reabre" de novo — o caminho
      // certo é Assumir (respeita limite de chats/setor). Mensagem honesta para a tela defasada.
      if (perm.conv?.atendente_id == null) {
        return res.status(409).json({ error: 'Esta conversa já está aberta, aguardando atendimento. Use "Assumir".' })
      }
      return res.status(409).json({ error: 'Esta conversa já foi reaberta por outra pessoa' })
    }

    // Reabrir já assume automaticamente para quem clicou — sem setor (fila geral / visível a todos).
    const assumidaEm = new Date().toISOString()
    await resetAlertaSemRespostaAoAssumirReaberta(company_id, conversa_id, assumidaEm, {
      reaberta_falta_interacao_em: perm.conv?.reaberta_falta_interacao_em,
    })

    const baseReabrirPatch = {
      status_atendimento: 'em_atendimento',
      atendente_id: user_id,
      atendente_atribuido_em: assumidaEm,
      departamento_id: null,
      finalizacao_motivo: null,
      finalizada_automaticamente: false,
      finalizada_automaticamente_em: null,
      aguardando_cliente_desde: null,
      ausencia_mensagem_enviada_em: null,
    }
    const optionalReabrirPatch = {
      pagamento_prazo_ate: null,
      pagamento_prazo_origem: null,
      pagamento_concluido_em: null,
      reaberta_falta_interacao_em: null,
    }

    let { data, error } = await supabase
      .from('conversas')
      .update({ ...baseReabrirPatch, ...optionalReabrirPatch })
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .eq('status_atendimento', perm.conv.status_atendimento) // LOCK REAL: só reabre se o status não mudou desde a checagem de permissão
      .select()
      .maybeSingle()

    if (error && /column|schema cache/i.test(String(error.message || ''))) {
      ;({ data, error } = await supabase
        .from('conversas')
        .update(baseReabrirPatch)
        .eq('company_id', company_id)
        .eq('id', conversa_id)
        .eq('status_atendimento', perm.conv.status_atendimento)
        .select()
        .maybeSingle())
    }

    if (error) { console.error('[chatController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }

    if (!data) {
      return res.status(409).json({ error: 'Esta conversa já foi reaberta por outra pessoa' })
    }

    // Novo atendimento: co-atendentes do atendimento anterior não voltam junto (ex.: encerrada
    // por ausência/job, caminhos que não passam por encerrarChat).
    await encerrarCoAtendimentoDaConversa({ company_id, conversa_id, removido_por: user_id })
    await clearReabertaFaltaInteracao(company_id, conversa_id)

    const resultAt = await registrarAtendimento({
      conversa_id,
      company_id,
      acao: 'reabriu',
      de_usuario_id: user_id
    })
    // A conversa já foi reaberta no banco: devolver 500 por causa do histórico fazia o frontend
    // reverter o card para "finalizada" e ninguém recebia o realtime da reabertura.
    if (resultAt.error) { console.error('[reabrirChat] registrarAtendimento:', resultAt.error?.message) }

    const io = req.app.get('io')
    if (io) {
      emitirEventoEmpresaConversa(
        io,
        company_id,
        conversa_id,
        io.EVENTS?.CONVERSA_REABERTA || 'conversa_reaberta',
        {
          ...data,
          lista_realtime: { minha_fila: true, motivo: 'reaberta_assumida_automaticamente' }
        }
      )
      emitirLock(io, conversa_id, user_id)
      // Evita reposicionamento indevido ao reabrir.
      emitirConversaAtualizada(io, company_id, conversa_id, { ...data }, { skipAtualizarConversa: true })
      emitirSincronizacaoListaConversas(io, company_id, conversa_id)
    }

    return res.json({ ok: true, conversa: data })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao reabrir conversa' })
  }
}

// =====================================================
// Modo simples: marcar como lida (sai de Aguardando atendente)
// =====================================================
exports.marcarLidaModoSimplesChat = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const conversa_id = Number(req.params.id)
    if (!Number.isFinite(conversa_id) || conversa_id <= 0) {
      return res.status(400).json({ error: 'ID da conversa inválido' })
    }

    const modoSimplesAtivo = await empresaModoSimplesAtivo(company_id)
    if (!modoSimplesAtivo) {
      return res.status(400).json({ error: 'Modo simples de atendimento não está ativo' })
    }

    const perm = await assertPermissaoConversa({
      company_id,
      conversa_id,
      user_id,
      role: perfil,
      user_dep_ids: departamento_ids,
    })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })

    const conv = perm.conv
    const isGroup = isGroupConversation(conv)

    const { data: convModoSimples, error: convModoErr } = await supabase
      .from('conversas')
      .select('id, tipo, telefone, status_atendimento, modo_simples_aguardando')
      .eq('company_id', Number(company_id))
      .eq('id', conversa_id)
      .maybeSingle()
    if (convModoErr) {
      return res.status(500).json({ error: convModoErr.message || 'Erro ao carregar conversa' })
    }
    if (!convModoSimples) {
      return res.status(404).json({ error: 'Conversa não encontrada' })
    }

    const unreadMap = await obterUnreadMap({ company_id, usuario_id: user_id })
    const unreadCount = unreadMap[conversa_id] || 0
    let aguardandoAtendente = rowAguardandoAtendenteModoSimples(convModoSimples, unreadCount)

    if (!aguardandoAtendente && !isGroup) {
      const lastMsg = await getUltimaMensagemReal(conversa_id, company_id)
      if (resolverModoSimplesAguardando(lastMsg) === 'atendente') {
        aguardandoAtendente = true
      }
    }

    const payloadBase = {
      id: conversa_id,
      lida: true,
      tem_novas_mensagens: false,
      tem_novas_mensagens_em_atendimento: false,
      unread_count: 0,
      modo_simples_aguardando: null,
      atendimento_modo_simples: true,
    }
    const eventPayload = aplicarModoSimplesNoPayload(payloadBase, payloadBase, true)

    if (!aguardandoAtendente) {
      return res.json({ ok: true, already_cleared: true, conversa: eventPayload })
    }

    await marcarComoLidaPorUsuario({ company_id, conversa_id, usuario_id: user_id })

    const limpar = await limparAguardandoAtendenteModoSimples({
      company_id,
      conversa_id,
      isGroup,
    })
    if (!limpar.ok) return res.status(limpar.status || 500).json({ error: limpar.error })

    const io = req.app.get('io')
    if (io) {
      emitirParaUsuario(io, user_id, io.EVENTS?.MENSAGENS_LIDAS || 'mensagens_lidas', {
        conversa_id,
      })
      emitirConversaAtualizada(io, company_id, conversa_id, eventPayload, { skipAtualizarConversa: true })
    }

    return res.json({ ok: true, conversa: eventPayload })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao marcar conversa como lida' })
  }
}

// =====================================================
// Status manual: aguardando cliente / retomar em atendimento
// =====================================================
exports.marcarAguardandoClienteManualChat = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params
    const { prazo, data } = req.body || {}
    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })
    if (perm.conv && isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Indisponível para conversas de grupo' })
    }
    const result = await marcarAguardandoClienteManual({ company_id, conversa_id, usuario_id: user_id, prazo, data })
    if (!result.ok) return res.status(result.status).json({ error: result.error })
    const io = req.app.get('io')
    if (io && result.conversa) {
      const payloadAtualizacao = {
        ...result.conversa,
        status_atendimento_real: result.conversa.status_atendimento ?? null,
        aguardando_cliente_desde: result.conversa.aguardando_cliente_desde ?? null,
        aguardando_cliente_prazo_ate: result.conversa.aguardando_cliente_prazo_ate ?? null,
        aguardando_cliente_prazo_desde: result.conversa.aguardando_cliente_prazo_desde ?? null,
        aguardando_cliente_prazo_origem: result.conversa.aguardando_cliente_prazo_origem ?? null,
        aguardando_cliente_nivel: result.conversa.aguardando_cliente_nivel ?? null,
        lista_realtime: { minha_fila: true, motivo: 'manual_aguardando_cliente' },
      }
      emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.CONVERSA_ATUALIZADA || 'conversa_atualizada', {
        ...payloadAtualizacao,
      })
      emitirConversaAtualizada(io, company_id, conversa_id, payloadAtualizacao, { skipAtualizarConversa: true })
      emitirSincronizacaoListaConversas(io, company_id, conversa_id)
    }
    return res.json({ ok: true, conversa: result.conversa, idempotent: !!result.idempotent })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao marcar aguardando cliente' })
  }
}

exports.marcarAguardandoPagamentoFinanceiroChat = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params
    const { prazo, data } = req.body || {}
    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })
    if (perm.conv && isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Indisponível para conversas de grupo' })
    }
    const result = await marcarAguardandoPagamento({
      company_id,
      conversa_id,
      usuario_id: user_id,
      departamento_ids,
      prazo,
      data,
    })
    if (!result.ok) return res.status(result.status).json({ error: result.error })
    const io = req.app.get('io')
    if (io && result.conversa) {
      const payloadAtualizacao = {
        ...result.conversa,
        status_atendimento_real: result.conversa.status_atendimento ?? null,
        pagamento_prazo_ate: result.conversa.pagamento_prazo_ate ?? null,
        pagamento_prazo_origem: result.conversa.pagamento_prazo_origem ?? null,
        pagamento_concluido_em: null,
        lista_realtime: { minha_fila: true, motivo: 'financeiro_aguardando_pagamento' },
      }
      emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.CONVERSA_ATUALIZADA || 'conversa_atualizada', {
        ...payloadAtualizacao,
      })
      emitirConversaAtualizada(io, company_id, conversa_id, payloadAtualizacao, { skipAtualizarConversa: true })
      emitirSincronizacaoListaConversas(io, company_id, conversa_id)
    }
    return res.json({ ok: true, conversa: result.conversa, idempotent: !!result.idempotent })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao marcar aguardando pagamento' })
  }
}

exports.retomarEmAtendimentoManualChat = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params
    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })
    if (perm.conv && isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Indisponível para conversas de grupo' })
    }

    const stConv = String(perm.conv?.status_atendimento || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '_')
    const isCobrancaFinanceira =
      stConv === 'pagamento_pendente' || stConv === 'em_atraso'
    const result = isCobrancaFinanceira
        ? await retomarDeCobrancaFinanceira({
            company_id,
            conversa_id,
            usuario_id: user_id,
            departamento_ids,
          })
        : await retomarEmAtendimentoManual({ company_id, conversa_id, usuario_id: user_id })
    if (!result.ok) return res.status(result.status).json({ error: result.error })
    const io = req.app.get('io')
    if (io && result.conversa) {
      const payloadAtualizacao = {
        ...result.conversa,
        status_atendimento_real: result.conversa.status_atendimento ?? null,
        aguardando_cliente_desde: result.conversa.aguardando_cliente_desde ?? null,
        pagamento_prazo_ate: result.conversa.pagamento_prazo_ate ?? null,
        pagamento_prazo_origem: result.conversa.pagamento_prazo_origem ?? null,
        pagamento_concluido_em: result.conversa.pagamento_concluido_em ?? null,
        lista_realtime: { minha_fila: true, motivo: 'manual_retomar_em_atendimento' },
      }
      emitirEventoEmpresaConversa(io, company_id, conversa_id, io.EVENTS?.CONVERSA_ATUALIZADA || 'conversa_atualizada', {
        ...payloadAtualizacao,
      })
      emitirConversaAtualizada(io, company_id, conversa_id, payloadAtualizacao, { skipAtualizarConversa: true })
      emitirSincronizacaoListaConversas(io, company_id, conversa_id)
    }
    return res.json({ ok: true, conversa: result.conversa, idempotent: !!result.idempotent })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao retomar em atendimento' })
  }
}

// =====================================================
// transferir (padronizado)
// =====================================================
exports.transferirChat = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params
    const { para_usuario_id, observacao } = req.body

    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })
    if (perm.conv && isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Grupos são apenas visuais. Não é possível transferir conversa de grupo.' })
    }

    if (!para_usuario_id) {
      return res.status(400).json({ error: 'para_usuario_id é obrigatório' })
    }

    // Validar se o usuário de destino existe e está ativo na mesma empresa
    const { data: targetUser, error: userError } = await supabase
      .from('usuarios')
      .select('id, nome, ativo, departamento_id')
      .eq('company_id', company_id)
      .eq('id', para_usuario_id)
      .eq('ativo', true)
      .maybeSingle()

    if (userError) {
      return res.status(500).json({ error: 'Erro ao validar usuário de destino' })
    }

    if (!targetUser) {
      return res.status(400).json({ error: 'Usuário de destino não encontrado ou inativo' })
    }

    // Conversa encerrada não se transfere (o botão nem aparece): o UPDATE abaixo a punha em
    // "em_atendimento" sem limpar finalização/pagamento e sem registrar "reabriu" (doc 32 §3.1).
    if (isClosedAttendanceStatus(perm.conv?.status_atendimento)) {
      return res.status(409).json({ error: 'Esta conversa já foi finalizada. Reabra antes de transferir.' })
    }

    // Trava por número WhatsApp: mesmo gate de adicionarAtendenteConversa. Transferir para quem
    // não vê o número "dava certo" (200), mas a pessoa recebia 403 na própria conversa.
    const mapaNumerosTransfer = await carregarMapaAcessoNumeros(company_id)
    if (!usuarioVeNumeroDaConversa(mapaNumerosTransfer, targetUser.id, perm.conv?.whatsapp_instance_id)) {
      return res.status(409).json({ error: 'Este atendente não tem acesso ao número WhatsApp desta conversa.' })
    }

    // LOCK REAL: só transfere se o atendente atual ainda for o mesmo observado na checagem de permissão
    let queryTransferir = supabase
      .from('conversas')
      .update({
        atendente_id: para_usuario_id,
        status_atendimento: 'em_atendimento',
        atendente_atribuido_em: new Date().toISOString()
      })
      .eq('company_id', company_id)
      .eq('id', conversa_id)
    queryTransferir = perm.conv.atendente_id == null
      ? queryTransferir.is('atendente_id', null)
      : queryTransferir.eq('atendente_id', perm.conv.atendente_id)

    const { data, error } = await queryTransferir.select().maybeSingle()

    if (error) { console.error('[chatController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }

    if (!data) {
      return res.status(409).json({ error: 'Esta conversa já foi transferida ou assumida por outra pessoa' })
    }

    // Saindo da fila (sem responsável) = atendimento novo: não herda co-atendentes que sobraram.
    // Com responsável: a equipe continua, mas quem RECEBEU deixa de ser co-atendente — senão
    // aparecia duas vezes no modal (Responsável e Co-atendente) e ocupava uma das 3 vagas.
    await encerrarCoAtendimentoDaConversa({
      company_id,
      conversa_id,
      removido_por: user_id,
      usuario_id: perm.conv.atendente_id == null ? null : para_usuario_id,
    })

    const resultAt = await registrarAtendimento({
      conversa_id,
      company_id,
      acao: 'transferiu',
      de_usuario_id: user_id,
      para_usuario_id,
      observacao
    })
    // Transferência já efetivada no banco: não virar 500 por causa do histórico (o frontend
    // revertia a tela e a 2ª tentativa batia em 409 "já foi transferida").
    if (resultAt.error) { console.error('[transferirChat] registrarAtendimento:', resultAt.error?.message) }

    const io = req.app.get('io')
    if (io) {
      // Buscar nome de quem transferiu (notificação rica + texto sugerido)
      const { data: fromUser } = await supabase
        .from('usuarios')
        .select('nome')
        .eq('id', user_id)
        .maybeSingle()

      const fromNome = (fromUser?.nome && String(fromUser.nome).trim()) || 'Um colega'
      const nomeCliente =
        (data?.nome_contato_cache && String(data.nome_contato_cache).trim()) ||
        (data?.contato_nome && String(data.contato_nome).trim()) ||
        null
      const ts = new Date().toISOString()

      // Broadcast empresa + room da conversa: sincroniza lista/UI. O som/toast “de transferência”
      // deve usar só `conversa_atribuida` na room `usuario_${destino}` (emitirParaUsuario).
      emitirEventoEmpresaConversa(
        io,
        company_id,
        conversa_id,
        io.EVENTS?.CONVERSA_TRANSFERIDA || 'conversa_transferida',
        {
          ...data,
          company_id: Number(company_id),
          lista_realtime: { minha_fila: true, motivo: 'transferencia', novo_atendente_id: Number(para_usuario_id) },
          /** Quem deve tratar alerta sonoro/toast específico é este usuário (via evento privado). */
          notificacao_rica_usuario_id: Number(para_usuario_id),
          /** Front: em `conversa_transferida` não repetir som de nova msg para o destinatário. */
          suprimir_som_nova_mensagem_para_usuario_id: Number(para_usuario_id)
        }
      )

      // Lock para o novo atendente
      emitirLock(io, conversa_id, para_usuario_id)

      // Destinatário exclusivo (room usuario_*): aqui vai o contrato completo para som/título distintos
      const corpoLinha = nomeCliente
        ? `${fromNome} encaminhou «${nomeCliente}» pra você — é sua vez de brilhar ✨`
        : `${fromNome} te passou um atendimento. Bora responder com estilo 🚀`

      emitirParaUsuario(io, para_usuario_id, io.EVENTS?.CONVERSA_ATRIBUIDA || 'conversa_atribuida', {
        conversa_id: Number(conversa_id),
        company_id: Number(company_id),
        motivo: 'transferencia_recebida',
        transferido_por: user_id,
        transferido_por_nome: fromNome,
        observacao: observacao || null,
        timestamp: ts,
        cliente_preview: nomeCliente
          ? { nome: nomeCliente, telefone: data?.telefone ?? null }
          : { nome: null, telefone: data?.telefone ?? null },
        /** Front: incluir na “Minha fila” (em atendimento com você) sem esperar polling */
        lista_realtime: { minha_fila: true, motivo: 'recebeu_transferencia' },
        /** Contrato estável para o front mapear áudio / vibra / Notification API */
        ui: {
          variant: 'handoff',
          soundId: 'atendimento-transferido',
          titulo: '🎯 Passaram o bastão pra você!',
          corpo: corpoLinha,
          vibratePatternMs: [100, 60, 140, 60, 180],
          priority: 'high',
          tag: `handoff-${company_id}-${conversa_id}-${Date.now()}`
        }
      })

      try {
        const { scheduleHandoffFcmPush } = require('../../services/pushNotificationService')
        scheduleHandoffFcmPush({
          empresa_id: Number(company_id),
          usuario_id: Number(para_usuario_id),
          conversa_id: Number(conversa_id),
          nomeCliente,
          transferido_por_nome: fromNome,
        })
      } catch (_) {}
      
      // Notificar o usuário que transferiu
      emitirParaUsuario(io, user_id, 'conversa_transferida_sucesso', {
        conversa_id: Number(conversa_id),
        para_usuario_id: para_usuario_id,
        para_usuario_nome: targetUser.nome,
        timestamp: new Date().toISOString(),
        /** Front: refetch ou patch “Minha fila” — conversa deixa de ser “minha” após transferir */
        lista_realtime: {
          minha_fila: true,
          motivo: 'transferiu_para_outro',
          novo_atendente_id: Number(para_usuario_id)
        }
      })
      
      // Linha completa da conversa (setor, nome, status, atendente) para botões e filtros em tempo real
      emitirConversaAtualizada(io, company_id, conversa_id, {
        ...data,
        company_id: Number(company_id)
      })
      await emitirMovimentacaoInternaAtendimento(io, {
        company_id,
        conversa: data,
        atendimento: resultAt.atendimento,
      })
    }

    return res.json({ ok: true, conversa: data })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao transferir conversa' })
  }
}

// =====================================================
// transferirSetor — altera departamento da conversa e registra no histórico
// =====================================================
// =====================================================
// participantes do atendimento (nao transfere atendente principal)
// =====================================================

function podeRemoverCoAtendente({ perfil, user_id, conv, participante, uidRemover }) {
  if (['admin', 'supervisor'].includes(String(perfil || '').toLowerCase())) return true
  const uid = Number(user_id)
  if (uidRemover === uid) return true
  if (conv?.atendente_id != null && Number(conv.atendente_id) === uid) return true
  if (participante?.adicionado_por != null && Number(participante.adicionado_por) === uid) return true
  return false
}

/**
 * Trava de visão por número WhatsApp (gate mais externo): quem não vê o número da conversa não
 * a vê em lugar nenhum — nem sendo co-atendente. Incluir essa pessoa "dava certo" (201), mas a
 * conversa nunca aparecia na Minha fila dela e abrir dava 403.
 */
function usuarioVeNumeroDaConversa(mapaNumeros, usuario_id, whatsapp_instance_id) {
  const permitidas = mapaNumeros?.get?.(Number(usuario_id))
  return atendentePodeVerNumero(permitidas && permitidas.size > 0 ? permitidas : null, whatsapp_instance_id)
}

/**
 * Avisa TODOS que veem a conversa (e quem está com ela aberta) que a lista de
 * atendentes mudou. Antes só o incluído/removido recebia evento: o responsável
 * e o supervisor com o modal aberto ficavam com a lista velha até reabrir.
 * Nunca derruba a resposta HTTP — a mudança já está gravada.
 */
async function emitirParticipantesAtualizados(io, company_id, conversa_id, motivo) {
  try {
    await emitirParaUsuariosQuePodemVerConversa(io, company_id, conversa_id, 'conversa_participantes_atualizados', {
      conversa_id: Number(conversa_id),
      company_id: Number(company_id),
      motivo,
    })
  } catch (err) {
    console.warn('[conversa_participantes_atualizados] realtime:', err?.message || err)
  }
}
exports.listarAtendentesDisponiveisConversa = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params

    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })
    if (perm.conv && isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Nao e possivel adicionar atendente em conversa de grupo.' })
    }

    const participanteIds = new Set(await getConversaParticipanteIdsAtivos(company_id, conversa_id))
    if (perm.conv?.atendente_id != null) participanteIds.add(Number(perm.conv.atendente_id))

    const { data, error } = await supabase
      .from('usuarios')
      .select('id, nome, email, perfil, departamento_id')
      .eq('company_id', Number(company_id))
      .eq('ativo', true)
      .order('nome', { ascending: true })

    if (error) { console.error('[chatController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }

    const mapaNumeros = await carregarMapaAcessoNumeros(company_id)

    return res.json((data || [])
      .filter((u) => ['atendente', 'supervisor', 'admin'].includes(String(u.perfil || '').toLowerCase()))
      .filter((u) => !participanteIds.has(Number(u.id)))
      .filter((u) => usuarioVeNumeroDaConversa(mapaNumeros, u.id, perm.conv?.whatsapp_instance_id))
      .map((u) => ({
        usuario_id: Number(u.id),
        id: Number(u.id),
        nome: u.nome || null,
        email: u.email || null,
        perfil: u.perfil || null,
        departamento_id: u.departamento_id ?? null,
      })))
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao listar atendentes disponiveis' })
  }
}

exports.criarNotaInterna = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params

    let texto
    try {
      texto = sanitizeInternalNoteTexto(req.body?.texto)
    } catch (e) {
      return res.status(400).json({ error: e.message })
    }

    const podeAnotar = await usuarioTemPermissao({
      usuario_id: user_id,
      company_id,
      perfil,
      permissao_codigo: INTERNAL_NOTE_PERMISSAO,
    })
    if (!podeAnotar) {
      return res.status(403).json({ error: 'Sem permissão para criar nota interna' })
    }

    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })

    if (perm.conv && isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Notas internas não são suportadas em grupos' })
    }

    const { data: nota, error: insertErr } = await supabase
      .from('mensagens')
      .insert(buildInternalNoteInsert({ company_id, conversa_id, autor_usuario_id: user_id, texto }))
      .select('id, company_id, conversa_id, texto, tipo, direcao, autor_usuario_id, criado_em')
      .single()

    if (insertErr) {
      console.error('[criarNotaInterna] insert error:', insertErr?.message, insertErr?.details, insertErr?.hint, insertErr?.code)
      const _debug = [insertErr?.code, insertErr?.message, insertErr?.details, insertErr?.hint].filter(Boolean).join(' | ')
      return res.status(500).json({ error: 'Erro ao salvar nota interna', _debug })
    }

    const { data: autorRow } = await supabase
      .from('usuarios')
      .select('id, nome')
      .eq('company_id', Number(company_id))
      .eq('id', Number(user_id))
      .maybeSingle()

    const notaEnriquecida = {
      ...nota,
      status: INTERNAL_NOTE_STATUS,
      criado_em: normalizarTimestampSemFusoAmbiguoParaApi(nota.criado_em),
      usuario_id: Number(user_id),
      usuario_nome: autorRow?.nome || null,
      enviado_por_usuario: false,
      fromMe: false,
    }

    const io = req.app.get('io')
    if (io) {
      try {
        await emitirParaUsuariosQuePodemVerConversa(io, company_id, conversa_id, 'mensagem_interna_atendimento', notaEnriquecida)
      } catch (emitErr) {
        // A nota já foi confirmada no banco. Falha de realtime não pode virar
        // HTTP 500 (o cliente repetiria o envio e criaria uma nota duplicada).
        console.warn('[criarNotaInterna] realtime:', emitErr?.message || emitErr)
      }
    }

    return res.status(201).json({ ok: true, nota: notaEnriquecida })
  } catch (err) {
    console.error('[criarNotaInterna]', err)
    return res.status(500).json({ error: 'Erro ao criar nota interna' })
  }
}

exports.removerAtendenteConversa = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id, usuario_id: usuarioParaRemoverId } = req.params

    const uidRemover = Number(usuarioParaRemoverId)
    if (!Number.isInteger(uidRemover) || uidRemover <= 0) {
      return res.status(400).json({ error: 'usuario_id inválido' })
    }

    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })

    // Responsável principal não pode ser removido — transferir é o fluxo correto
    if (perm.conv?.atendente_id && Number(perm.conv.atendente_id) === uidRemover) {
      return res.status(409).json({ error: 'O responsável principal não pode ser removido. Use Transferir.' })
    }

    // Verifica se existe participação ativa
    const { data: participante } = await supabase
      .from('conversa_atendentes')
      .select('id, adicionado_por')
      .eq('company_id', Number(company_id))
      .eq('conversa_id', Number(conversa_id))
      .eq('usuario_id', uidRemover)
      .eq('ativo', true)
      .maybeSingle()

    if (!participante) {
      return res.status(404).json({ error: 'Participante não encontrado nesta conversa' })
    }

    // Quem pode tirar alguém do atendimento: admin/supervisor, o responsável
    // principal, quem incluiu essa pessoa, ou a própria pessoa (sair).
    // Antes bastava ter visibilidade da conversa (ex.: mesmo setor) para
    // remover qualquer co-atendente — inclusive de um atendimento alheio.
    if (!podeRemoverCoAtendente({ perfil, user_id, conv: perm.conv, participante, uidRemover })) {
      return res.status(403).json({ error: 'Só o responsável, quem incluiu o co-atendente ou um supervisor pode removê-lo.' })
    }

    // Soft-delete: marca como inativo com timestamp e quem removeu
    const updatePayload = { ativo: false }
    try {
      updatePayload.removido_em = new Date().toISOString()
      updatePayload.removido_por = Number(user_id)
    } catch (_) {}

    const { data: updated, error: updateErr } = await supabase
      .from('conversa_atendentes')
      .update(updatePayload)
      .eq('id', participante.id)
      .eq('ativo', true)
      .select('id')
      .maybeSingle()

    if (updateErr) {
      return res.status(500).json({ error: 'Erro ao remover atendente' })
    }

    if (!updated) {
      return res.status(409).json({ error: 'Conflito: participante já foi removido por outra operação' })
    }

    const { data: removedUser } = await supabase
      .from('usuarios')
      .select('nome')
      .eq('company_id', Number(company_id))
      .eq('id', uidRemover)
      .maybeSingle()
    const { data: byUser } = await supabase
      .from('usuarios')
      .select('nome')
      .eq('company_id', Number(company_id))
      .eq('id', Number(user_id))
      .maybeSingle()

    await registrarAtendimento({
      conversa_id,
      company_id,
      acao: 'removeu_atendente',
      de_usuario_id: user_id,
      para_usuario_id: uidRemover,
      observacao: `${byUser?.nome || 'Usuário'} removeu ${removedUser?.nome || 'atendente'} do atendimento.`,
    })

    invalidateConversaVisibilityCache(company_id, conversa_id)

    const io = req.app.get('io')
    if (io) {
      const payload = {
        conversa_id: Number(conversa_id),
        company_id: Number(company_id),
        usuario_id: uidRemover,
        removido_por: Number(user_id),
      }
      emitirParaUsuario(io, uidRemover, 'conversa_atendente_removido', payload)
      emitirConversaAtualizada(io, company_id, conversa_id, { id: Number(conversa_id), company_id: Number(company_id) })
      emitirSincronizacaoListaConversas(io, company_id, conversa_id)
      await emitirParticipantesAtualizados(io, company_id, conversa_id, 'removido')
    }

    return res.json({ ok: true })
  } catch (err) {
    console.error('[removerAtendenteConversa]', err)
    return res.status(500).json({ error: 'Erro ao remover atendente da conversa' })
  }
}

exports.listarAtendentesConversa = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params

    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })

    const { data: participantes, error } = await supabase
      .from('conversa_atendentes')
      .select('id, usuario_id, adicionado_por, ativo, criado_em')
      .eq('company_id', Number(company_id))
      .eq('conversa_id', Number(conversa_id))
      .eq('ativo', true)
      .order('criado_em', { ascending: true })

    if (error) {
      if (isConversaAtendentesMissingTable(error)) return res.json([])
      console.error('[chatController] conversa_atendentes', error?.message)
      return res.status(500).json({ error: 'Erro interno' })
    }

    const ids = [...new Set([
      ...(perm.conv?.atendente_id != null ? [Number(perm.conv.atendente_id)] : []),
      ...(participantes || []).map((p) => Number(p.usuario_id)),
      ...(participantes || []).map((p) => Number(p.adicionado_por)).filter(Boolean),
    ])]

    let userMap = new Map()
    if (ids.length > 0) {
      const { data: usuarios } = await supabase
        .from('usuarios')
        .select('id, nome, email, perfil')
        .eq('company_id', Number(company_id))
        .in('id', ids)
      userMap = new Map((usuarios || []).map((u) => [Number(u.id), u]))
    }

    const principal = perm.conv?.atendente_id != null
      ? [{
          usuario_id: Number(perm.conv.atendente_id),
          id: null,
          tipo: 'principal',
          ativo: true,
          criado_em: null,
          usuario: userMap.get(Number(perm.conv.atendente_id)) || null,
          adicionado_por_usuario: null,
        }]
      : []

    // Defesa: quem é o responsável principal nunca é listado também como co-atendente
    // (resíduo de transferência para um co-atendente antes da correção de 25/11/2026).
    const principalId = perm.conv?.atendente_id != null ? Number(perm.conv.atendente_id) : null
    const adicionais = (participantes || []).filter((p) => Number(p.usuario_id) !== principalId).map((p) => ({
      id: Number(p.id),
      usuario_id: Number(p.usuario_id),
      tipo: 'participante',
      ativo: p.ativo === true,
      criado_em: p.criado_em,
      usuario: userMap.get(Number(p.usuario_id)) || null,
      adicionado_por_usuario: p.adicionado_por ? (userMap.get(Number(p.adicionado_por)) || null) : null,
    }))

    return res.json([...principal, ...adicionais])
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao listar atendentes da conversa' })
  }
}

exports.adicionarAtendenteConversa = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params
    const usuario_id = Number(req.body?.usuario_id ?? req.body?.para_usuario_id)

    if (!Number.isInteger(usuario_id) || usuario_id <= 0) {
      return res.status(400).json({ error: 'usuario_id e obrigatorio' })
    }

    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })
    if (perm.conv && isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Nao e possivel adicionar atendente em conversa de grupo.' })
    }
    if (isClosedAttendanceStatus(perm.conv?.status_atendimento)) {
      return res.status(409).json({ error: 'Reabra a conversa antes de adicionar atendente.' })
    }
    if (!perm.conv?.atendente_id) {
      return res.status(409).json({ error: 'Assuma a conversa antes de adicionar co-atendente.' })
    }
    const podeAdicionarOutro = ['admin', 'supervisor'].includes(String(perfil || '').toLowerCase())
      || Number(perm.conv.atendente_id) === Number(user_id)
      || await usuarioParticipaAtivamenteDaConversa(company_id, conversa_id, user_id)
    // Quem transferiu mantém acesso à conversa para voltar a participar,
    // mas essa exceção não autoriza incluir terceiros no atendimento.
    if (!podeAdicionarOutro && usuario_id !== Number(user_id)) {
      return res.status(403).json({ error: 'Você só pode puxar esta conversa para o próprio atendimento.' })
    }
    if (perm.conv?.atendente_id && Number(perm.conv.atendente_id) === usuario_id) {
      return res.json({ ok: true, already_assigned: true })
    }

    const { data: targetUser, error: userError } = await supabase
      .from('usuarios')
      .select('id, nome, email, perfil, ativo')
      .eq('company_id', Number(company_id))
      .eq('id', usuario_id)
      .eq('ativo', true)
      .maybeSingle()

    if (userError) return res.status(500).json({ error: 'Erro ao validar atendente' })
    if (!targetUser) return res.status(404).json({ error: 'Atendente nao encontrado ou inativo' })

    const perfilDestino = String(targetUser.perfil || '').toLowerCase()
    if (!['atendente', 'supervisor', 'admin'].includes(perfilDestino)) {
      return res.status(400).json({ error: 'Usuario selecionado nao possui perfil de atendimento' })
    }

    const mapaNumeros = await carregarMapaAcessoNumeros(company_id)
    if (!usuarioVeNumeroDaConversa(mapaNumeros, usuario_id, perm.conv?.whatsapp_instance_id)) {
      const nomeAlvo = (targetUser?.nome && String(targetUser.nome).trim()) || 'Este atendente'
      return res.status(409).json({
        error: `${nomeAlvo} não tem acesso ao número WhatsApp desta conversa. Libere o número para ele antes de adicioná-lo.`,
        code: 'CO_ATENDENTE_SEM_ACESSO_AO_NUMERO',
      })
    }

    if (await usuarioParticipaAtivamenteDaConversa(company_id, conversa_id, usuario_id)) {
      return res.json({ ok: true, already_participant: true })
    }

    const participantesAtivos = (await getConversaParticipanteIdsAtivos(company_id, conversa_id))
      .filter((id) => Number(id) !== Number(perm.conv.atendente_id))
    if (participantesAtivos.length >= 3) {
      return res.status(409).json({ error: 'Limite de 4 atendentes por conversa atingido (1 principal + 3 co-atendentes).' })
    }

    const { data: inserted, error: insertError } = await supabase
      .from('conversa_atendentes')
      .insert({
        company_id: Number(company_id),
        conversa_id: Number(conversa_id),
        usuario_id,
        adicionado_por: Number(user_id),
        ativo: true,
      })
      .select('id, company_id, conversa_id, usuario_id, adicionado_por, ativo, criado_em')
      .single()

    if (insertError) {
      if (String(insertError?.code || '') === '23505') {
        // Só confirma sucesso se a participação ativa realmente existe.
        if (await usuarioParticipaAtivamenteDaConversa(company_id, conversa_id, usuario_id)) {
          invalidateConversaVisibilityCache(company_id, conversa_id)
          return res.json({ ok: true, already_participant: true })
        }
        return res.status(409).json({ error: 'A participação mudou durante a operação. Tente novamente.' })
      }
      if (String(insertError?.code || '') === 'P0001') {
        return res.status(409).json({ error: insertError.message })
      }
      console.error('[adicionarAtendenteConversa] insert:', insertError?.code, insertError?.message)
      return res.status(500).json({ error: 'Erro ao adicionar atendente. Tente novamente.' })
    }

    const { data: fromUser } = await supabase
      .from('usuarios')
      .select('nome')
      .eq('company_id', Number(company_id))
      .eq('id', Number(user_id))
      .maybeSingle()
    const fromNome = (fromUser?.nome && String(fromUser.nome).trim()) || 'Atendente'
    const targetNome = (targetUser?.nome && String(targetUser.nome).trim()) || 'atendente'

    await registrarAtendimento({
      conversa_id,
      company_id,
      acao: 'adicionou_atendente',
      de_usuario_id: user_id,
      para_usuario_id: usuario_id,
      observacao: `${fromNome} adicionou ${targetNome} ao atendimento.`,
    })

    invalidateConversaVisibilityCache(company_id, conversa_id)

    const io = req.app.get('io')
    if (io) {
      const payload = {
        conversa_id: Number(conversa_id),
        company_id: Number(company_id),
        usuario_id,
        adicionado_por: Number(user_id),
        participante: inserted,
        lista_realtime: { minha_fila: true, motivo: 'atendente_adicionado' },
      }
      emitirParaUsuario(io, usuario_id, 'conversa_atendente_adicionado', payload)
      emitirConversaAtualizada(io, company_id, conversa_id, { id: Number(conversa_id), company_id: Number(company_id) })
      emitirSincronizacaoListaConversas(io, company_id, conversa_id)
      await emitirParticipantesAtualizados(io, company_id, conversa_id, 'adicionado')
    }

    return res.status(201).json({
      ok: true,
      participante: inserted,
      usuario: {
        id: Number(targetUser.id),
        nome: targetUser.nome || null,
        email: targetUser.email || null,
        perfil: targetUser.perfil || null,
      },
    })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao adicionar atendente a conversa' })
  }
}

exports.transferirSetor = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user
    const { id: conversa_id } = req.params
    const { departamento_id: novo_departamento_id, remover_setor } = req.body

    const perm = await assertPermissaoConversa({ company_id, conversa_id, user_id, role: perfil, user_dep_ids: departamento_ids })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })
    if (perm.conv && isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Grupos são apenas visuais. Não é possível alterar setor de conversa de grupo.' })
    }

    const remover = remover_setor === true || (req.body.hasOwnProperty('departamento_id') && novo_departamento_id == null)

    if (!remover && (novo_departamento_id == null || novo_departamento_id === '')) {
      return res.status(400).json({ error: 'departamento_id é obrigatório. Use remover_setor: true para remover o setor.' })
    }

    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('id, departamento_id, departamentos(nome)')
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .single()
    if (errConv || !conversa) {
      return res.status(404).json({ error: 'Conversa não encontrada' })
    }

    const depAntigoId = conversa.departamento_id ?? null
    const depAntigoNome = conversa.departamentos?.nome ?? 'Sem setor'

    let novoDep = null
    let departamentoIdFinal = null

    if (remover) {
      if (depAntigoId == null) {
        return res.status(400).json({ error: 'Conversa já está sem setor' })
      }
      departamentoIdFinal = null
    } else {
      if (Number(depAntigoId) === Number(novo_departamento_id)) {
        return res.status(400).json({ error: 'Conversa já está neste setor' })
      }
      const { data: dep } = await supabase
        .from('departamentos')
        .select('id, nome')
        .eq('company_id', company_id)
        .eq('id', novo_departamento_id)
        .single()
      if (!dep) return res.status(400).json({ error: 'Setor de destino inválido' })
      novoDep = dep
      departamentoIdFinal = Number(novo_departamento_id)
    }

    const { data: atualizada, error: errUpd } = await supabase
      .from('conversas')
      .update({
        departamento_id: departamentoIdFinal,
        atendente_id: null,
        status_atendimento: 'aberta'
      })
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .select()
      .single()

    if (errUpd) return res.status(500).json({ error: errUpd.message })

    // Voltou para a fila (sem responsável): quem assumir começa um atendimento novo, sem herdar
    // os co-atendentes de agora.
    await encerrarCoAtendimentoDaConversa({ company_id, conversa_id, removido_por: user_id })

    const observacaoTexto = remover ? `${depAntigoNome} → Sem setor` : `${depAntigoNome} → ${novoDep.nome}`
    await supabase.from('historico_atendimentos').insert({
      conversa_id: Number(conversa_id),
      usuario_id: user_id,
      acao: 'transferiu_setor',
      observacao: observacaoTexto
    })

    const io = req.app.get('io')
    if (io) {
      const payload = {
        ...atualizada,
        departamento_id: departamentoIdFinal,
        setor: remover ? null : novoDep?.nome ?? null,
        lista_realtime: { minha_fila: true, motivo: 'transferiu_setor' }
      }
      emitirConversaAtualizada(io, company_id, conversa_id, payload)
      emitirLock(io, conversa_id, null)
      if (depAntigoId != null) {
        emitirDepartamento(io, depAntigoId, io.EVENTS?.CONVERSA_ATUALIZADA || 'conversa_atualizada', payload)
      }
      if (departamentoIdFinal != null) {
        emitirDepartamento(io, departamentoIdFinal, io.EVENTS?.CONVERSA_ATUALIZADA || 'conversa_atualizada', payload)
      }
      // Room da empresa: quem perdeu o setor precisa receber o payload para dropar o card.
      // `emitirConversaAtualizada` só entrega a quem ainda pode ver.
      io.to(`empresa_${company_id}`).emit(io.EVENTS?.CONVERSA_ATUALIZADA || 'conversa_atualizada', payload)
    }

    return res.json({
      ok: true,
      conversa: atualizada,
      setor: remover ? null : novoDep.nome,
      observacao: observacaoTexto
    })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao transferir setor' })
  }
}
