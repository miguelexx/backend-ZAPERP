const supabase = require('../config/supabase')
const { isGroupConversation, isClosedAttendanceStatus } = require('../helpers/conversaHelper')
const { registrarAtendimento } = require('./atendimentosRegistroService')
const { clearReabertaFaltaInteracao } = require('../helpers/reabertaFaltaInteracaoHelper')
const { resetAlertaSemRespostaAoAssumirReaberta } = require('./atendimentoSemRespostaService')
const { instanciasPermitidasDoUsuario } = require('./chat/access/usuarioWhatsappInstanceAccess')
const { atendentePodeVerNumero } = require('./chat/access/usuarioWhatsappInstanceAccessRules')

/**
 * Assumir = um humano passou a cuidar da conversa. Se ela ainda estava "aguardando resposta de
 * campanha" (Disparo), a espera acaba aqui: sem isto a conversa assumida (inclusive pelo envio
 * de um atendente que achou o contato na busca) ficava fora da Minha fila/Em atendimento, com o
 * card "Disparo enviado", e a 1.ª resposta do cliente a redistribuía para o responsável da
 * campanha — tirando-a de quem já estava atendendo. Best-effort em UPDATE separado: a coluna
 * não existe em instalações sem o módulo, e isso não pode falhar o assumir.
 */
async function encerrarEsperaDeCampanhaAoAssumir(company_id, conversa_id, row) {
  if (row && row.aguardando_resposta_campanha !== true) return
  try {
    const { error } = await supabase
      .from('conversas')
      .update({ aguardando_resposta_campanha: false })
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .eq('aguardando_resposta_campanha', true)
    if (error) {
      if (!/column|schema cache/i.test(String(error.message || ''))) {
        console.warn('[assumir] limpar aguardando_resposta_campanha:', error.message)
      }
      return
    }
    // A linha devolvida alimenta o realtime do assumir: ela tem de refletir a mudança.
    if (row) row.aguardando_resposta_campanha = false
  } catch (_) { /* best-effort */ }
}

/**
 * Mesma regra de POST /chats/:id/assumir — atualiza conversa e registra atendimento.
 * Emissões Socket.io ficam no caller (chatController ou clienteController).
 */
async function executarAssumirConversa({
  company_id,
  conversa_id,
  user_id,
  perfil,
  departamento_ids = [],
  observacao = null,
  /** true (rota POST /chats/:id/assumir): conversa encerrada responde 409 — reabrir é ação
   *  explícita (Reabrir / nova mensagem do cliente), não um clique de Assumir em tela defasada.
   *  false (fluxos internos, ex.: "Conversar" no cartão do cliente): mantém o comportamento
   *  de retomar a conversa encerrada como em_atendimento. */
  bloquearEncerrada = false,
  reabrirAoEncaminhar = false
}) {
  const isAdmin = perfil === 'admin'

  const { data: atual, error: errAtual } = await supabase
    .from('conversas')
    .select('id, atendente_id, departamento_id, tipo, telefone, status_atendimento, reaberta_falta_interacao_em, whatsapp_instance_id')
    .eq('company_id', company_id)
    .eq('id', conversa_id)
    .single()

  // Inexistente/outra empresa: `.single()` devolve PGRST116 — é 404, não 500.
  if (errAtual && String(errAtual.code || '') === 'PGRST116') {
    return { ok: false, status: 404, error: 'Conversa não encontrada', conversa: null }
  }
  if (errAtual) return { ok: false, status: 500, error: errAtual.message, conversa: null }
  if (!atual) return { ok: false, status: 404, error: 'Conversa não encontrada', conversa: null }

  if (isGroupConversation(atual)) {
    return { ok: false, status: 400, error: 'Grupos são apenas visuais. Não é possível assumir conversa de grupo.', conversa: null }
  }

  // Trava por número WhatsApp (gate mais externo, igual a assertPermissaoConversa): quem não vê
  // o número não pode assumir — a conversa ficava atribuída a alguém que recebia 403 ao abri-la.
  const permitidas = await instanciasPermitidasDoUsuario(company_id, user_id)
  if (!atendentePodeVerNumero(permitidas, atual.whatsapp_instance_id)) {
    return { ok: false, status: 403, error: 'Conversa de um número que você não pode ver', conversa: null }
  }

  if (bloquearEncerrada && isClosedAttendanceStatus(atual.status_atendimento)) {
    return { ok: false, status: 409, error: 'Esta conversa já foi finalizada. Use "Reabrir" para voltar a atendê-la.', conversa: null }
  }

  const reabrindo = reabrirAoEncaminhar && isClosedAttendanceStatus(atual.status_atendimento)
  if (!isAdmin && !reabrindo) {
    const convDep = atual.departamento_id ?? null
    const depIds = Array.isArray(departamento_ids) ? departamento_ids : []
    if (depIds.length === 0 && convDep != null) {
      return { ok: false, status: 403, error: 'Conversa pertence a um setor; atribua-se a um setor para assumir', conversa: null }
    }
    if (convDep != null && !depIds.some((d) => Number(d) === Number(convDep))) {
      return { ok: false, status: 403, error: 'Conversa de outro setor', conversa: null }
    }
  }

  if (!reabrindo && atual.atendente_id && Number(atual.atendente_id) !== Number(user_id)) {
    return { ok: false, status: 409, error: 'Conversa já está em atendimento por outro usuário', conversa: null }
  }

  const { data: emp } = await supabase.from('empresas').select('limite_chats_por_atendente').eq('id', company_id).single()
  const limite = Number(emp?.limite_chats_por_atendente ?? 0)
  if (limite > 0) {
    const { count } = await supabase
      .from('conversas')
      .select('*', { count: 'exact', head: true })
      .eq('company_id', company_id)
      .eq('atendente_id', user_id)
      .in('status_atendimento', ['em_atendimento', 'aguardando_cliente'])
    if (count >= limite) {
      return {
        ok: false,
        status: 409,
        error: `Limite de ${limite} conversas simultâneas atingido. Encerre uma antes de assumir outra.`,
        conversa: null
      }
    }
  }

  const assumidaEm = new Date().toISOString()

  await resetAlertaSemRespostaAoAssumirReaberta(company_id, conversa_id, assumidaEm, {
    reaberta_falta_interacao_em: atual.reaberta_falta_interacao_em,
  })

  let updateQuery = supabase
    .from('conversas')
    .update({
      atendente_id: user_id,
      status_atendimento: 'em_atendimento',
      lida: true,
      atendente_atribuido_em: assumidaEm,
      reaberta_falta_interacao_em: null,
      ...(reabrindo ? {
        departamento_id: null,
        finalizacao_motivo: null,
        finalizada_automaticamente: false,
        finalizada_automaticamente_em: null,
        aguardando_cliente_desde: null,
        ausencia_mensagem_enviada_em: null,
        pagamento_prazo_ate: null,
        pagamento_prazo_origem: null,
        pagamento_concluido_em: null,
      } : {}),
    })
    .eq('company_id', company_id)
    .eq('id', conversa_id)

  if (reabrindo) {
    updateQuery = updateQuery.eq('status_atendimento', atual.status_atendimento)
  } else if (atual.atendente_id == null) {
    updateQuery = updateQuery.is('atendente_id', null)
  } else {
    updateQuery = updateQuery.eq('atendente_id', user_id)
  }

  const { data, error } = await updateQuery
    .select()
    .maybeSingle()

  if (error) return { ok: false, status: 500, error: error.message, conversa: null }
  if (!data) {
    const { data: depois, error: errDepois } = await supabase
      .from('conversas')
      .select()
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .maybeSingle()

    if (errDepois) return { ok: false, status: 500, error: errDepois.message, conversa: null }
    if (depois?.atendente_id && Number(depois.atendente_id) === Number(user_id) && !isClosedAttendanceStatus(depois.status_atendimento)) {
      return { ok: true, status: 200, error: null, conversa: depois, already_assigned: true }
    }
    if (depois?.atendente_id) {
      return { ok: false, status: 409, error: 'Conversa ja esta em atendimento por outro usuario', conversa: null }
    }
    return { ok: false, status: 409, error: 'Nao foi possivel assumir a conversa. Tente novamente.', conversa: null }
  }

  // Assumir da fila (sem responsável) ou reabrindo = atendimento NOVO: co-atendentes que sobraram
  // de um atendimento anterior não podem voltar junto (reapareciam na Minha fila deles).
  if (atual.atendente_id == null || reabrindo) {
    const { encerrarCoAtendimentoDaConversa } = require('./chat/access/conversationVisibilityService')
    await encerrarCoAtendimentoDaConversa({ company_id, conversa_id, removido_por: user_id })
  }

  await clearReabertaFaltaInteracao(company_id, conversa_id)
  await encerrarEsperaDeCampanhaAoAssumir(company_id, conversa_id, data)

  const resultAt = await registrarAtendimento({
    conversa_id,
    company_id,
    acao: reabrindo ? 'reabriu' : 'assumiu',
    de_usuario_id: user_id,
    para_usuario_id: user_id,
    observacao
  })
  // A conversa JÁ está assumida no banco: devolver 500 por causa do histórico fazia o frontend
  // reverter o card para "sem responsável" sem realtime (mesmo padrão de encerrar/reabrir/transferir).
  if (resultAt.error) {
    console.error('[assumir] registrarAtendimento:', resultAt.error?.message || resultAt.error)
    return { ok: true, status: 200, error: null, conversa: data, atendimento: null }
  }

  return { ok: true, status: 200, error: null, conversa: data, atendimento: resultAt.atendimento }
}

module.exports = { executarAssumirConversa }
