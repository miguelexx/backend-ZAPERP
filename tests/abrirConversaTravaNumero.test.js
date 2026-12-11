/**
 * Trava "visibilidade por número" em ensureConversaForCliente (POST /chats/abrir-conversa).
 * A instância pode ser resolvida automaticamente (padrão/única ativa) sem pedido explícito;
 * quem só vê outros números não pode ter conversa criada/localizada nela. Doc 46.
 */

describe('ensureConversaForCliente — trava por número', () => {
  let findOrCreateConversation

  function montar() {
    jest.resetModules()
    jest.doMock('../config/supabase', () => ({ from: () => ({}) }))
    jest.doMock('../services/whatsappInstanceService', () => ({
      resolveWhatsappInstanceForManualAction: jest.fn(async () => ({
        error: null,
        code: null,
        instanceId: 8,
        isDefault: true,
        instance: { id: 8, nome: 'Padrão' },
        instances: [],
      })),
      sanitizeWhatsappInstance: (i) => i,
    }))
    // null → o serviço devolve TELEFONE_CONTATO_INVALIDO; basta saber se chegou a ser chamado.
    findOrCreateConversation = jest.fn(async () => null)
    jest.doMock('../helpers/conversationSync', () => ({ findOrCreateConversation }))
    return require('../services/conversaAbrirClienteService')
  }

  const cliente = { id: 5, nome: 'Contato', telefone: '5534999998888' }

  test('instância resolvida fora dos números do usuário → NUMERO_SEM_ACESSO, nada é criado', async () => {
    const { ensureConversaForCliente } = montar()
    const r = await ensureConversaForCliente({
      company_id: 1,
      usuario_id: 99,
      cliente,
      instanciasPermitidas: new Set([9, 10]),
    })
    expect(r.ok).toBe(false)
    expect(r.codigo).toBe('NUMERO_SEM_ACESSO')
    expect(r.conversa).toBeNull()
    expect(findOrCreateConversation).not.toHaveBeenCalled()
  })

  test('instância resolvida dentro dos números do usuário → segue o fluxo normal', async () => {
    const { ensureConversaForCliente } = montar()
    await ensureConversaForCliente({ company_id: 1, usuario_id: 99, cliente, instanciasPermitidas: new Set([8]) })
    expect(findOrCreateConversation).toHaveBeenCalledTimes(1)
  })

  test('sem trava (parâmetro omitido, ex.: POST /clientes) → comportamento de antes', async () => {
    const { ensureConversaForCliente } = montar()
    await ensureConversaForCliente({ company_id: 1, usuario_id: 99, cliente })
    expect(findOrCreateConversation).toHaveBeenCalledTimes(1)
  })
})
