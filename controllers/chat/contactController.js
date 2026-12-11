/**
 * Contatos e grupos: criar grupo/comunidade, vincular cliente, renomear contato, observação,
 * abrir conversa por cliente e criar contato (cliente + conversa).
 * Extraído de controllers/chatController.js (Fase 5 da modularização) sem alteração de comportamento.
 * Reexportado pela fachada controllers/chatController.js.
 */

const supabase = require('../../config/supabase')
const { isGroupConversation } = require('../../helpers/conversaHelper')
const { normalizeName, isBadName } = require('../../helpers/contactEnrichment')
const { updateClienteResiliente } = require('../../helpers/clienteNomeColunas')
const { ensureConversaForCliente } = require('../../services/conversaAbrirClienteService')
const { resolveWhatsappInstanceForManualAction } = require('../../services/whatsappInstanceService')
const { resolveConversationWhatsappInstance, resolveConversationProvider } = require('../../services/chat/identity/conversationAddressService')
const { getProvider } = require('../../services/providers')
const { getCanonicalPhone, getCanonicalPhoneAnyIntl, getOrCreateCliente, findOrCreateConversation } = require('../../helpers/conversationSync')
const { corrigirTroncoZeroBR } = require('../../helpers/phoneHelper')
const { emitirEventoEmpresaConversa, emitirConversaAtualizada } = require('../../services/chat/realtime/chatRealtimeGateway')
const { assertPermissaoConversa, assertPodeEnviarMensagem } = require('../../services/chat/access/conversationPolicy')
const { loadWhatsappInstanceMetaMap } = require('../../services/chat/read/conversationLookups')
const { safeWhatsappInstanceMeta } = require('../../services/chat/presentation/chatDto')
const { resolverEnderecosWhatsapp } = require('../../services/chat/identity/enderecoWhatsappService')
const { participantesNaoAdicionados } = require('../../services/chat/identity/resultadoCriacaoGrupo')
const { instanciasPermitidasDoUsuario, atendentePodeVerNumero } = require('../../services/chat/access/usuarioWhatsappInstanceAccess')

// Limite do WhatsApp para o nome (subject) de grupo.
const GRUPO_NOME_MAX = 100

/** Participantes vindos do front: dígitos únicos, na ordem em que chegaram. */
function normalizarParticipantes(bruto) {
  const arr = Array.isArray(bruto) ? bruto : (bruto != null && bruto !== '' ? [bruto] : [])
  const out = []
  for (const item of arr) {
    const d = String(item ?? '').replace(/@[^@]+$/, '').replace(/\D/g, '')
    if (d.length >= 8 && !out.includes(d)) out.push(d)
  }
  return out
}

exports.criarGrupo = async (req, res) => {
  try {
    const io = req.app.get('io')
    const { company_id, id: usuario_id } = req.user
    const nome = String(req.body?.nome || req.body?.subject || '').trim()
    if (!nome) return res.status(400).json({ codigo: 'NOME_OBRIGATORIO', error: 'Informe o nome do grupo.' })
    if (nome.length > GRUPO_NOME_MAX) {
      return res.status(400).json({ codigo: 'NOME_LONGO', error: `O nome do grupo pode ter no máximo ${GRUPO_NOME_MAX} caracteres.` })
    }
    const phones = normalizarParticipantes(req.body?.participantes ?? req.body?.participants)
    if (!phones.length) {
      return res.status(400).json({ codigo: 'SEM_PARTICIPANTES', error: 'Selecione ao menos um participante para criar o grupo.' })
    }

    // Empresa com 2+ números: o grupo nasce no número ESCOLHIDO. Antes, sem a escolha a
    // instância vinha nula, o provider também, e a função caía num insert local — um "grupo"
    // que só existia no banco (telefone `grupo_<ts>`), sem ninguém dentro e sem receber nada.
    // O mesmo acontecia com número sem suporte a grupos (UltraMSG) e sem número conectado.
    //
    // Trava "visibilidade por número": quem só enxerga alguns números não pode criar grupo nos
    // outros — o grupo nasceria num número que ele não vê (403 ao abrir, some da lista dele).
    const permitidas = await instanciasPermitidasDoUsuario(company_id, usuario_id)
    let pedido = req.body?.whatsapp_instance_id
    const semPedido = pedido == null || String(pedido).trim() === ''
    // Sem escolha e liberado para um número só: é esse (não há o que perguntar).
    if (semPedido && permitidas && permitidas.size === 1) pedido = [...permitidas][0]

    const instanceRes = await resolveWhatsappInstanceForManualAction(company_id, pedido)
    if (instanceRes?.code === 'SELECIONE_WHATSAPP_INSTANCE') {
      return res.status(400).json({
        codigo: 'SELECIONE_WHATSAPP_INSTANCE',
        error: 'Escolha por qual número WhatsApp o grupo será criado.',
        instances: (instanceRes.instances || []).filter((i) => atendentePodeVerNumero(permitidas, i?.id)),
      })
    }
    if (instanceRes?.code === 'INSTANCE_NOT_FOUND' || instanceRes?.code === 'INVALID_INSTANCE') {
      return res.status(400).json({
        codigo: 'SELECIONE_WHATSAPP_INSTANCE',
        error: 'O número escolhido não está mais ativo. Escolha outro.',
        instances: (instanceRes.instances || []).filter((i) => atendentePodeVerNumero(permitidas, i?.id)),
      })
    }
    const instance = instanceRes?.instance
    if (instanceRes?.error || !instance?.id) {
      return res.status(409).json({
        codigo: instanceRes?.code || 'SEM_INSTANCIA',
        error: 'Nenhum número WhatsApp disponível para criar o grupo. Conecte um número e tente de novo.',
      })
    }
    if (!atendentePodeVerNumero(permitidas, instance.id)) {
      return res.status(403).json({
        codigo: 'NUMERO_SEM_ACESSO',
        error: 'Você não tem acesso a este número WhatsApp. Escolha um dos seus números.',
      })
    }
    const provider = getProvider({ provider: instance.provider })
    if (!provider || typeof provider.createGroup !== 'function') {
      return res.status(422).json({
        codigo: 'CRIAR_GRUPO_NAO_SUPORTADO',
        error: 'Este número não permite criar grupos pelo sistema. Crie o grupo no celular — ele aparece aqui automaticamente.',
      })
    }
    const opts = { companyId: company_id, whatsappInstanceId: instance.id }

    // Endereço REAL de cada participante (o JID do WhatsApp pode não ter o 9º dígito). Mesmo
    // defeito que derrubava "adicionar ao grupo" — ver enderecoWhatsappService.
    const enderecos = await resolverEnderecosWhatsapp(provider, phones, opts)
    const semWhatsapp = enderecos.filter((e) => e.existe === false).map((e) => e.original)
    const alvos = enderecos.filter((e) => e.existe !== false)
    if (!alvos.length) {
      return res.status(422).json({
        codigo: 'SEM_WHATSAPP',
        error: semWhatsapp.length === 1
          ? 'Este número não tem WhatsApp. Escolha outro participante.'
          : 'Nenhum dos números escolhidos tem WhatsApp.',
        sem_whatsapp: semWhatsapp,
      })
    }

    // JID completo quando verificado: número cru passa por `toWhapiRecipient`, que reinsere o 9º.
    const created = await provider.createGroup(nome, alvos.map((e) => e.chatId || e.jid), opts)
    if (!created?.ok) {
      const raw = Number(created?.httpStatus)
      // 401 da Whapi = número desconectado; não devolver 401 (o front deslogaria). Vira 409.
      if (raw === 401) {
        return res.status(409).json({ codigo: 'WHATSAPP_DESCONECTADO', error: 'WhatsApp desconectado. Reconecte o número para criar o grupo.' })
      }
      const status = [400, 404, 429].includes(raw) ? raw : 422
      return res.status(status).json({ error: created?.error || 'Não foi possível criar o grupo no WhatsApp.' })
    }
    const gid = String(created.data?.id || created.data?.group_id || created.data?.chat_id || '').trim()
    if (!gid) {
      // Grupo nasceu no WhatsApp mas o provedor não devolveu o id. Criar uma conversa com
      // telefone `grupo_<timestamp>` aqui seria pior que o erro: ela não aponta para grupo
      // nenhum, não recebe mensagem e ainda aparece duplicada ao lado da conversa real.
      console.error('[criarGrupo] provedor criou o grupo sem devolver id', created?.data)
      return res.status(502).json({
        error: 'O grupo foi criado no WhatsApp, mas o provedor não devolveu o identificador. Sincronize os grupos para trazê-lo.',
      })
    }
    const phone = gid.toLowerCase().endsWith('@g.us') ? gid : `${gid.replace(/@g\.us$/i, '')}@g.us`
    // findOrCreateConversation devolve { conversa, created } — e NÃO a conversa direto.
    // Lendo `conv?.id` o resultado era sempre undefined e TODO grupo criado pelo sistema nascia
    // DUPLICADO (a conversa certa + uma fantasma `grupo_<timestamp>`). Medido em 10/11/2026.
    const resultado = await findOrCreateConversation(supabase, {
      company_id,
      phone,
      isGroup: true,
      nomeGrupo: created.data?.name || created.data?.subject || nome,
      whatsapp_instance_id: instance.id,
      io,
    })
    const conv = resultado?.conversa || null
    if (!conv?.id) {
      console.error('[criarGrupo] não foi possível criar a conversa do grupo', phone)
      return res.status(500).json({ error: 'O grupo foi criado no WhatsApp, mas não foi possível abrir a conversa aqui.' })
    }
    emitirEventoEmpresaConversa(io, company_id, conv.id, 'nova_conversa', conv)

    // 200 da Whapi não quer dizer que todos entraram: a privacidade do contato recusa em silêncio.
    const naoAdicionados = participantesNaoAdicionados(created.data, alvos)
    return res.json({
      ...conv,
      participantes_resultado: {
        enviados: alvos.length,
        adicionados: Math.max(0, alvos.length - naoAdicionados.length),
        nao_adicionados: naoAdicionados,
        sem_whatsapp: semWhatsapp,
      },
    })
  } catch (err) {
    console.error('[criarGrupo]', err)
    return res.status(500).json({ error: 'Erro ao criar grupo' })
  }
}
// =====================================================
// 5) CRIAR COMUNIDADE
// =====================================================
exports.criarComunidade = async (req, res) => {
  try {
    const io = req.app.get('io')
    const { company_id, id: usuario_id } = req.user
    const { nome } = req.body

    const { data, error } = await supabase
      .from('conversas')
      .insert({
        company_id,
        tipo: 'comunidade',
        nome_grupo: nome,
        telefone: `comunidade_${Date.now()}`,
        status_atendimento: 'aberta',
        usuario_id
      })
      .select()
      .single()

    if (error) { console.error('[chatController]', error?.message); return res.status(500).json({ error: 'Erro interno' }) }

    emitirEventoEmpresaConversa(io, company_id, data.id, 'nova_conversa', data)

    return res.json(data)
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao criar comunidade' })
  }
}

// =====================================================
// Vincular cliente existente a uma conversa — PUT /chats/:id/cliente
// =====================================================
exports.vincularClienteConversa = async (req, res) => {
  try {
    const conversa_id = Number(req.params.id)
    const cliente_id = Number(req.body?.cliente_id)
    const { company_id, id: user_id, perfil, departamento_ids = [] } = req.user

    if (!Number.isFinite(conversa_id) || conversa_id <= 0) {
      return res.status(400).json({ error: 'ID da conversa inválido' })
    }
    if (!Number.isFinite(cliente_id) || cliente_id <= 0) {
      return res.status(400).json({ error: 'cliente_id inválido' })
    }

    const perm = await assertPermissaoConversa({
      company_id,
      conversa_id,
      user_id,
      role: perfil,
      user_dep_ids: departamento_ids,
    })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })
    if (isGroupConversation(perm.conv)) {
      return res.status(400).json({ error: 'Não é possível vincular cliente em conversa de grupo.' })
    }

    const { data: cliente, error: errCli } = await supabase
      .from('clientes')
      .select('id, nome, telefone, email, empresa, observacoes, foto_perfil')
      .eq('id', cliente_id)
      .eq('company_id', Number(company_id))
      .maybeSingle()

    if (errCli) return res.status(500).json({ error: errCli.message })
    if (!cliente) return res.status(404).json({ error: 'Cliente não encontrado' })

    const nomeContato = normalizeName(cliente.nome || '') || null
    const patch = {
      cliente_id,
      ...(nomeContato ? { nome_contato_cache: nomeContato } : {}),
      ...(cliente.foto_perfil ? { foto_perfil_contato_cache: cliente.foto_perfil } : {}),
    }

    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .update(patch)
      .eq('id', conversa_id)
      .eq('company_id', Number(company_id))
      .select('id, cliente_id, telefone, tipo, nome_contato_cache, foto_perfil_contato_cache, status_atendimento, atendente_id, departamento_id')
      .maybeSingle()

    if (errConv) return res.status(500).json({ error: errConv.message })
    if (!conversa) return res.status(404).json({ error: 'Conversa não encontrada' })

    const payload = {
      id: conversa_id,
      cliente_id,
      contato_nome: nomeContato || undefined,
      nome_contato_cache: nomeContato || undefined,
      foto_perfil: cliente.foto_perfil || undefined,
      foto_perfil_contato_cache: cliente.foto_perfil || undefined,
      status_atendimento: conversa.status_atendimento,
      atendente_id: conversa.atendente_id,
      departamento_id: conversa.departamento_id,
    }

    const io = req.app?.get?.('io') || null
    if (io) {
      emitirConversaAtualizada(io, company_id, conversa_id, payload, { skipAtualizarConversa: true })
    }

    return res.json({ ok: true, conversa: { ...conversa, ...payload }, cliente })
  } catch (err) {
    console.error('[vincularClienteConversa]', err)
    return res.status(500).json({ error: 'Erro ao vincular cliente à conversa' })
  }
}

// =====================================================
// Nome exibido do contato (conversa + cliente vinculado) — PUT /chats/:id/nome-contato
// =====================================================
exports.atualizarNomeContato = async (req, res) => {
  const conversa_id = Number(req.params.id)
  const company_id = Number(req.user?.company_id)
  const user_id = req.user?.id
  const role = req.user?.perfil
  let gravouConversa = false
  let payload = null
  let clienteAtualizado = null

  const responderOk = () => {
    if (res.headersSent) return
    return res.json({
      ok: true,
      conversa: payload,
      cliente: clienteAtualizado,
    })
  }

  try {
    if (!Number.isFinite(conversa_id) || conversa_id <= 0) {
      return res.status(400).json({ error: 'ID da conversa inválido' })
    }
    if (!Number.isFinite(company_id) || company_id <= 0) {
      return res.status(401).json({ error: 'Tenant inválido' })
    }

    const nomeRaw = req.body?.nome != null ? String(req.body.nome) : ''
    const nome = normalizeName(nomeRaw)
    if (!nome) {
      return res.status(400).json({ error: 'Informe um nome válido para o contato.' })
    }
    let nomeInvalido = false
    try {
      nomeInvalido = isBadName(nome)
    } catch (badNameErr) {
      console.error('[atualizarNomeContato] isBadName', badNameErr)
      nomeInvalido = false
    }
    if (nomeInvalido) {
      return res.status(400).json({ error: 'Nome inválido. Use o nome do contato, não apenas números.' })
    }

    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('id, company_id, cliente_id, tipo, telefone, nome_contato_cache, atendente_id, status_atendimento')
      .eq('id', conversa_id)
      .eq('company_id', company_id)
      .maybeSingle()

    if (errConv) return res.status(500).json({ error: errConv.message })
    if (!conversa) return res.status(404).json({ error: 'Conversa não encontrada' })
    if (isGroupConversation(conversa)) {
      return res.status(400).json({ error: 'Não é possível renomear contato em conversa de grupo.' })
    }

    const isAdmin = role === 'admin' || role === 'supervisor'
    const isAtendente = conversa.atendente_id != null && Number(conversa.atendente_id) === Number(user_id)
    if (!isAdmin && !isAtendente) {
      return res.status(403).json({ error: 'Assuma a conversa para editar o nome do contato.' })
    }

    const { error: errCache } = await supabase
      .from('conversas')
      .update({ nome_contato_cache: nome })
      .eq('id', conversa_id)
      .eq('company_id', company_id)

    if (errCache) return res.status(500).json({ error: errCache.message })
    gravouConversa = true

    const clienteId = conversa.cliente_id != null ? Number(conversa.cliente_id) : null
    payload = {
      id: conversa_id,
      contato_nome: nome,
      nome_contato_cache: nome,
      cliente_nome: nome,
      ...(clienteId ? { cliente_id: clienteId } : {}),
    }

    if (clienteId) {
      try {
        const first = await updateClienteResiliente(supabase, {
          id: clienteId,
          companyId: company_id,
          updates: {
            nome,
            nome_origem: 'manual',
            nome_protegido: true,
            nome_override: true,
            atualizado_em: new Date().toISOString(),
          },
        })
        let cli = null
        let errCli = first.error
        if (!errCli) {
          let after = await supabase
            .from('clientes')
            .select('id, nome, telefone, email, empresa, observacoes, foto_perfil, nome_protegido, nome_origem')
            .eq('id', clienteId)
            .eq('company_id', company_id)
            .maybeSingle()
          if (after.error) {
            after = await supabase
              .from('clientes')
              .select('id, nome, telefone, email, empresa, observacoes, foto_perfil')
              .eq('id', clienteId)
              .eq('company_id', company_id)
              .maybeSingle()
          }
          cli = after.data
          errCli = after.error
        }

        if (errCli) {
          console.error('[atualizarNomeContato] cliente', errCli)
        } else {
          clienteAtualizado = cli
        }
      } catch (cliErr) {
        console.error('[atualizarNomeContato] cliente', cliErr)
      }
    }

    try {
      const io = req.app?.get?.('io') || null
      if (io) {
        emitirConversaAtualizada(io, company_id, conversa_id, payload, { skipAtualizarConversa: true })
      }
    } catch (emitErr) {
      console.error('[atualizarNomeContato] emit', emitErr)
    }

    return responderOk()
  } catch (err) {
    console.error('[atualizarNomeContato]', err)
    if (gravouConversa && payload) return responderOk()
    if (res.headersSent) return
    return res.status(500).json({ error: 'Erro ao atualizar nome do contato' })
  }
}

exports.atualizarObservacao = async (req, res) => {
  try {
    const { id } = req.params;
    const { observacao } = req.body;
    const { company_id, id: user_id, perfil } = req.user;

    const permEnvio = await assertPodeEnviarMensagem({ company_id, conversa_id: Number(id), user_id, role: req.user?.perfil, user_dep_ids: req.user?.departamento_ids })
    if (!permEnvio.ok) return res.status(permEnvio.status).json({ error: permEnvio.error });

    // busca cliente ligado à conversa
    const { data: conversa, error: errConv } = await supabase
      .from('conversas')
      .select('cliente_id')
      .eq('id', Number(id))
      .eq('company_id', company_id)
      .single();

    if (errConv) return res.status(500).json({ error: errConv.message });
    if (!conversa?.cliente_id) {
      return res.status(404).json({ error: 'Cliente não encontrado para esta conversa' });
    }

    const { error: errCli } = await supabase
      .from('clientes')
      .update({ observacoes: observacao ?? null })
      .eq('id', Number(conversa.cliente_id))
      .eq('company_id', company_id);

    if (errCli) return res.status(500).json({ error: errCli.message });
    return res.json({ ok: true });
  } catch (err) {
    console.error('Erro ao atualizar observação:', err);
    return res.status(500).json({ error: 'Erro ao atualizar observação' });
  }
};

exports.abrirConversaCliente = async (req, res) => {
  try {
    const io = req.app.get('io')
    const { company_id, id: usuario_id } = req.user
    const { cliente_id } = req.body
    let { whatsapp_instance_id } = req.body

    if (!cliente_id) {
      return res.status(400).json({ error: 'cliente_id é obrigatório' })
    }

    // Trava "visibilidade por número" (mesma regra de criarGrupo): quem só vê alguns números
    // não abre/cria conversa nos outros — ela nasceria num número que a pessoa não vê.
    const permitidasAbrir = await instanciasPermitidasDoUsuario(company_id, usuario_id)
    const semPedidoAbrir = whatsapp_instance_id == null || String(whatsapp_instance_id).trim() === ''
    if (semPedidoAbrir && permitidasAbrir && permitidasAbrir.size === 1) whatsapp_instance_id = [...permitidasAbrir][0]
    if (!semPedidoAbrir && !atendentePodeVerNumero(permitidasAbrir, whatsapp_instance_id)) {
      return res.status(403).json({
        codigo: 'NUMERO_SEM_ACESSO',
        error: 'Você não tem acesso a este número WhatsApp. Escolha um dos seus números.',
      })
    }

    const cid = Number(company_id)
    let clienteQuery = supabase
      .from('clientes')
      .select('id, nome, pushname, telefone, foto_perfil')
      .eq('id', Number(cliente_id))
      .eq('company_id', cid)
    const { data: cliente, error: errCli } = await clienteQuery.maybeSingle()

    if (errCli || !cliente) {
      return res.status(404).json({ error: 'Cliente não encontrado' })
    }

    const r = await ensureConversaForCliente({
      company_id,
      usuario_id,
      cliente,
      whatsapp_instance_id,
      instanciasPermitidas: permitidasAbrir,
    })
    if (!r.ok) {
      if (r.codigo === 'SELECIONE_WHATSAPP_INSTANCE') {
        return res.status(400).json({
          error: r.error,
          codigo: r.codigo,
          whatsapp_instances: (r.whatsapp_instances || []).filter((i) => atendentePodeVerNumero(permitidasAbrir, i?.id)),
        })
      }
      // Instância resolvida automaticamente (padrão/única ativa) fora dos números do usuário.
      if (r.codigo === 'NUMERO_SEM_ACESSO') {
        return res.status(403).json({ error: r.error, codigo: r.codigo })
      }
      // Telefone do contato inválido é erro de dado (400 + motivo acionável), não 500:
      // o 500 virava o toast genérico "Erro no servidor" e o atendente ficava sem saída. Doc 39.
      if (r.codigo === 'TELEFONE_CONTATO_INVALIDO') {
        return res.status(400).json({ error: r.error, codigo: r.codigo })
      }
      const st = r.error === 'Cliente sem telefone cadastrado' ? 400 : 500
      return res.status(st).json({ error: r.error })
    }

    if (r.criada && io) {
      emitirEventoEmpresaConversa(io, company_id, r.conversa.id, 'nova_conversa', r.conversa)
    }

    // Conversa JÁ existente em número que a pessoa não vê: não entrega a linha (abrir daria 403).
    if (
      !r.criada &&
      r.conversa &&
      Object.prototype.hasOwnProperty.call(r.conversa, 'whatsapp_instance_id') &&
      !atendentePodeVerNumero(permitidasAbrir, r.conversa.whatsapp_instance_id)
    ) {
      return res.status(403).json({
        codigo: 'NUMERO_SEM_ACESSO',
        error: 'A conversa deste contato está em um número WhatsApp que você não tem acesso.',
      })
    }

    return res.json({ conversa: r.conversa, criada: r.criada })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao abrir conversa' })
  }
}

// Resposta 400 padronizada — frontend pode exibir formato ao usuário (novo contato manual)
function erroTelefoneNovoContato (codigo, extra = {}) {
  const isObrigatorio = codigo === 'TELEFONE_OBRIGATORIO'
  const isCadastro = codigo === 'CADASTRO_CLIENTE_FALHOU'
  const base = {
    error: isObrigatorio
      ? 'Telefone obrigatório'
      : isCadastro
        ? 'Não foi possível salvar o contato'
        : 'Telefone inválido',
    codigo,
    detalhe: isObrigatorio
      ? 'Informe o número do contato para continuar.'
      : isCadastro
        ? 'O número parece válido, mas o cadastro não concluiu. Tente de novo em alguns segundos.'
        : 'Informe um número brasileiro válido: DDD + número (10 ou 11 dígitos), com ou sem o código do país 55 (12 ou 13 dígitos no total). Espaços, parênteses e hífens podem ser usados e serão ignorados.',
    formato_esperado:
      'Somente números do Brasil. Celular com 9 após o DDD: ex. (11) 98765-4321 → armazenado como 5511987654321. Fixo sem o 9: ex. (11) 3456-7890.',
    exemplos: ['34999999999', '(34) 99999-9999', '+55 34 99999-9999', '5534999999999'],
    ...extra
  }
  return base
}

// =====================================================
// 6) CRIAR CONTATO (cliente + conversa)
// =====================================================
exports.criarContato = async (req, res) => {
  try {
    const io = req.app.get('io')
    const { company_id, id: usuario_id } = req.user
    const { nome, telefone, whatsapp_instance_id } = req.body

    const telefoneDigitado = telefone != null ? String(telefone).trim() : ''
    if (!telefoneDigitado) {
      return res.status(400).json(erroTelefoneNovoContato('TELEFONE_OBRIGATORIO'))
    }
    // Tronco "0" antes do DDD ("(034) 9826-5514") era gravado como "5503498265514" — DDD
    // inexistente, envio que sai com ✓ e nunca chega (doc 38/39). `corrigirTroncoZeroBR`
    // devolve '' quando não há tronco, então para todo número que já entra certo hoje
    // `telefoneRaw === telefoneDigitado` e nada neste fluxo muda.
    const telefoneRaw = corrigirTroncoZeroBR(telefoneDigitado) || telefoneDigitado

    // Trava "visibilidade por número" (mesma regra de criarGrupo / abrirConversaCliente).
    const permitidasContato = await instanciasPermitidasDoUsuario(company_id, usuario_id)
    let pedidoInstancia = whatsapp_instance_id
    if ((pedidoInstancia == null || String(pedidoInstancia).trim() === '') && permitidasContato && permitidasContato.size === 1) {
      pedidoInstancia = [...permitidasContato][0]
    }
    const instanceRes = await resolveWhatsappInstanceForManualAction(company_id, pedidoInstancia)
    if (instanceRes.code === 'SELECIONE_WHATSAPP_INSTANCE') {
      return res.status(400).json({
        error: instanceRes.error,
        codigo: instanceRes.code,
        whatsapp_instances: (instanceRes.instances || []).filter((i) => atendentePodeVerNumero(permitidasContato, i?.id)),
      })
    }
    if (instanceRes.error || !instanceRes.instanceId) {
      return res.status(400).json({ error: instanceRes.error || 'Instância WhatsApp indisponível' })
    }
    if (!atendentePodeVerNumero(permitidasContato, instanceRes.instanceId)) {
      return res.status(403).json({
        codigo: 'NUMERO_SEM_ACESSO',
        error: 'Você não tem acesso a este número WhatsApp. Escolha um dos seus números.',
      })
    }

    // Bloquear apenas LID e JID de grupo — números internacionais são permitidos como fallback
    let telefoneCanonico = getCanonicalPhone(telefoneRaw)
    const isLidOrGroup = telefoneCanonico.startsWith('lid:') || telefoneCanonico.endsWith('@g.us')
    if (isLidOrGroup) {
      return res.status(400).json(
        erroTelefoneNovoContato('TELEFONE_INVALIDO', {
          detalhe: 'Grupos e identificadores internos (LID) não podem ser cadastrados por este formulário.'
        })
      )
    }

    let allowNonBR = false
    if (!telefoneCanonico) {
      const intlCanonical = getCanonicalPhoneAnyIntl(telefoneRaw)
      if (!intlCanonical) {
        return res.status(400).json(
          erroTelefoneNovoContato('TELEFONE_INVALIDO', {
            detalhe: 'Não foi possível interpretar um telefone válido. Verifique DDD e quantidade de dígitos.'
          })
        )
      }
      telefoneCanonico = intlCanonical
      allowNonBR = true
    }

    const nomeTrim = nome != null ? String(nome).trim() : ''

    // Cliente: getOrCreateCliente evita 23505 e unifica variantes (55… vs DDD…).
    const { cliente_id: clienteId, error: clienteErro } = await getOrCreateCliente(supabase, company_id, telefoneRaw, {
      ...(nomeTrim ? { nome: nomeTrim } : {}),
      allowNonBR,
    })
    if (!clienteId) {
      return res.status(400).json(
        erroTelefoneNovoContato(telefoneCanonico ? 'CADASTRO_CLIENTE_FALHOU' : 'TELEFONE_INVALIDO', {
          detalhe: telefoneCanonico
            ? (clienteErro || 'O número foi aceito, mas não foi possível gravar o contato. Tente novamente.')
            : 'Não foi possível interpretar um telefone válido. Verifique DDD e quantidade de dígitos.',
        })
      )
    }

    // Conversa: findOrCreateConversation inclui conversas fechadas e trata race (23505).
    let resultado
    try {
      resultado = await findOrCreateConversation(supabase, {
        company_id,
        phone: telefoneCanonico,
        cliente_id: clienteId,
        isGroup: false,
        whatsapp_instance_id: instanceRes.instanceId,
        whatsapp_instance_is_default: instanceRes.isDefault === true,
        logPrefix: '[criarContato]',
        allowNonBR,
      })
    } catch (e) {
      console.error(e)
      return res.status(500).json({ error: 'Erro ao criar contato' })
    }

    if (!resultado?.conversa?.id) {
      return res.status(500).json({ error: 'Erro ao criar contato' })
    }

    const convId = Number(resultado.conversa.id)
    const convNova = resultado.created === true

    if (Number(resultado.conversa.cliente_id) !== Number(clienteId)) {
      await supabase
        .from('conversas')
        .update({ cliente_id: clienteId })
        .eq('company_id', company_id)
        .eq('id', convId)
    }

    if (convNova) {
      const patch = { tipo: 'cliente', usuario_id }
      await supabase.from('conversas').update(patch).eq('company_id', company_id).eq('id', convId)
    }

    const { data: conversa, error: errFull } = await supabase
      .from('conversas')
      .select('*')
      .eq('company_id', company_id)
      .eq('id', convId)
      .single()

    if (errFull || !conversa) {
      return res.status(500).json({ error: errFull?.message || 'Erro ao carregar conversa' })
    }

    if (convNova && io) {
      emitirEventoEmpresaConversa(io, company_id, conversa.id, 'nova_conversa', conversa)
    }

    const whatsappInstanceMetaMap = await loadWhatsappInstanceMetaMap(company_id, [conversa.whatsapp_instance_id, instanceRes.instanceId])
    const whatsappInstanceMeta = safeWhatsappInstanceMeta(
      whatsappInstanceMetaMap.get(Number(conversa.whatsapp_instance_id)) ||
      whatsappInstanceMetaMap.get(Number(instanceRes.instanceId)) ||
      instanceRes.instance
    )

    // reutilizada: número já tinha conversa (ex.: fechada ou duplicata) — frontend pode só navegar, sem toast de erro.
    return res.json({ ...conversa, ...whatsappInstanceMeta, reutilizada: !convNova })

  } catch (err) {
    console.error(err)
    return res.status(500).json({ error: 'Erro ao criar contato' })
  }
}

/**
 * Bloquear / desbloquear contato no WhatsApp (opt-out real). POST /chats/:id/bloquear
 * Body: { bloquear: boolean } (default true). Só Whapi suporta blacklist; UltraMSG → 501 claro.
 * Não persiste estado local (a blacklist do WhatsApp é a fonte de verdade); o menu oferece
 * as duas ações. Bloquear impede TODA a comunicação, não só marketing.
 */
exports.bloquearContato = async (req, res) => {
  try {
    const { company_id, id: user_id, perfil, departamento_ids } = req.user
    const conversa_id = Number(req.params.id)
    if (!Number.isFinite(conversa_id) || conversa_id <= 0) {
      return res.status(400).json({ error: 'ID da conversa inválido' })
    }
    const raw = req.body?.bloquear ?? req.query?.bloquear ?? true
    const s = String(raw).trim().toLowerCase()
    const bloquear = !(s === 'false' || s === '0' || s === 'nao' || s === 'não' || s === 'no')

    const perm = await assertPermissaoConversa({
      company_id,
      conversa_id,
      user_id,
      role: perfil,
      user_dep_ids: departamento_ids,
    })
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error })

    const { data: conv, error: errC } = await supabase
      .from('conversas')
      .select('id, tipo, telefone, whatsapp_instance_id')
      .eq('company_id', company_id)
      .eq('id', conversa_id)
      .maybeSingle()
    if (errC) return res.status(500).json({ error: errC.message })
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' })
    if (isGroupConversation(conv)) {
      return res.status(400).json({ error: 'Não é possível bloquear um grupo.' })
    }
    const telefone = String(conv.telefone || '').trim()
    if (!telefone || telefone.toLowerCase().startsWith('lid:')) {
      return res.status(409).json({ error: 'Contato sem telefone válido para bloquear no WhatsApp.' })
    }

    const instanceId = conv.whatsapp_instance_id
      ? await resolveConversationWhatsappInstance(company_id, conv)
      : null
    const instanceProvider = await resolveConversationProvider(company_id, instanceId)
    const provider = getProvider({ provider: instanceProvider })
    const fn = bloquear ? provider?.blockContact : provider?.unblockContact
    if (typeof fn !== 'function') {
      return res.status(501).json({
        error: 'O provedor WhatsApp atual não suporta bloquear contato (disponível no Whapi).',
      })
    }

    const result = await fn(telefone, {
      companyId: company_id,
      ...(instanceId ? { whatsappInstanceId: instanceId } : {}),
    })
    if (!result?.ok) {
      const httpStatus = Number(result?.httpStatus)
      // 401 do PROVEDOR (ex.: Whapi desconectado) não pode chegar como 401 nosso: o frontend
      // trata 401 como sessão expirada e desloga o atendente. Vira 409, como em criarGrupo.
      const status = httpStatus === 401 ? 409 : ([400, 404, 429].includes(httpStatus) ? httpStatus : 502)
      return res.status(status).json({
        error: result?.error || 'Não foi possível atualizar o bloqueio no WhatsApp.',
      })
    }

    return res.json({ ok: true, conversa_id, bloqueado: bloquear })
  } catch (err) {
    console.error('[bloquearContato]', err)
    return res.status(500).json({ error: 'Erro ao bloquear/desbloquear contato' })
  }
}
