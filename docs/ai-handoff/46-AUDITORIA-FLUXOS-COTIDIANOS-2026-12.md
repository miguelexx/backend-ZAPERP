# 46 — Auditoria dos fluxos cotidianos (atendente e gestor) — 2026-12-11

> Escopo: o que atendentes e gestores usam o dia todo — lista/detalhe de conversas, assumir,
> puxar, transferir, encerrar/reabrir, envio de mensagens (texto, link, mídia, reenvio,
> encaminhar), Contatos, usuários, dashboard/SLA. Análise estática + testes Jest (mock).
> **Nada commitado, nada deployado, nenhuma migration.** Nenhuma correção exige migration.

## 1. Corrigido nesta rodada (código + testes)

| # | Onde | Defeito | Correção |
|---|------|---------|----------|
| 1 | `attendanceController.reabrirChat` | O "lock" do UPDATE comparava com o status recém-lido → 2.º clique em Reabrir (ou quem só podia ver uma conversa aberta) tomava a conversa do atendente atual, pulando o limite de chats | Exige status encerrado. Já aberta com o próprio usuário → 200 idempotente (`ja_reaberta`); com outro → 409 |
| 2 | `conversaAssumirInternoService` + `attendanceQueueController.puxarChatFila` | Assumir/Puxar ignoravam a trava por número WhatsApp → conversa atribuída a quem recebe 403 ao abrir | Gate `instanciasPermitidasDoUsuario`/`aplicarFiltroNumerosPermitidos` (mesmo da lista/detalhe) |
| 3 | idem | Falha ao gravar `atendimentos` DEPOIS de assumir/puxar virava 500 (frontend revertia, sem realtime) | Loga e segue (padrão já usado em encerrar/reabrir/transferir). `.single()` mantido, PGRST116 → 404 (em vez de 500) |
| 4 | `attendanceController.transferirChat` | Transferia para quem não vê o número (200, depois 403 para o destino); transferia conversa **encerrada** reabrindo-a sem limpar finalização | 409 nos dois casos (gate igual ao de co-atendente) |
| 5 | `textMessageController` (link) | `sendLink` sem `referenceId` → timeout pós-aceite + reconciliação = **link duplicado ao cliente** | `referenceId: crm-{id}` + `phoneId` como no texto |
| 6 | `forwardController.encaminharMensagem` | Mensagens de origem só filtravam empresa → encaminhar (e ler) mensagens de outro setor/número/atendente enumerando ids | `assertPermissaoConversa` por conversa de origem (404 genérico). Ela já aplica "assumida por outro" com as exceções (quem transferiu, participante, encerrada) — **não duplicar a regra no controller** |
| 7 | `retryController` | Reenvio manual mandava contato/enquete/ligação/produto como TEXTO (o resumo) e localização como arquivo | 400 para esses tipos (`TIPOS_SEM_REENVIO_TEXTO`), como a reconciliação já faz |
| 8 | `outboundController` (ligação/enquete/catálogo) e `contactController.bloquearContato` | 401 do **provedor** (canal desconectado) devolvido como 401 nosso → frontend **deslogava** o atendente | 401 do provedor → 409 |
| 9 | `conversationListController` | `X-Total-Count` com contexto incompleto: 0 na aba Campanhas e em "Aguardando atendente" do modo simples; ignorava filtro por número | `countsCtx` com os mesmos campos de `buildCountsContext` |
| 10 | `messageReadController` (busca na conversa) | `has_more` calculado depois de filtrar movimentações legadas → busca parava cedo | has_more/cursor das linhas cruas, filtro depois |
| 11 | `contactController.abrirConversaCliente` / `criarContato` | Ignoravam trava por número (abria/criava conversa em número que a pessoa não vê; lista de escolha mostrava todos) | Mesmo gate de `criarGrupo`; instância resolvida automaticamente é checada **antes** de criar (`ensureConversaForCliente({ instanciasPermitidas })` → `NUMERO_SEM_ACESSO` 403). `POST /clientes` (abrir_conversa) não passa a trava — inalterado |
| 12 | `helpers/mensagemEditHelper` | Janela de 15 min de edição lia `criado_em` (sem fuso) como hora local do servidor | `parseTimestampSemFusoComoUtc` |
| 13 | `clienteController.atualizarCliente` | Telefone editado gravado cru ("(34) 99999-9999") → inbound não casava e criava contato duplicado | Mesma normalização do cadastro; telefone igual ao atual (mesmos dígitos) não é reescrito; inválido → 400 |
| 14 | `clienteController.apagarTodosClientes` | `.neq('cliente_id', null)` não desvincula nada e o erro era ignorado → DELETE falhava na FK | `.not('cliente_id','is',null)` + erro aborta |
| 15 | `slaCalculationService.buildSlaAnalytics` | SELECT de conversas sem paginação/ordem → no máximo 1000 (as mais antigas): SLA%/tempos errados para empresas grandes (overview, aba SLA, export) | Só conversas com `ultima_atividade` no período, mais recentes primeiro, paginadas até `SLA_MAX_CONVERSAS` (default 1000 — mesma carga máxima de antes). Resposta ganha `amostra_truncada` |
| 16 | `dashboard/overview.js` | "Conversas por hora" mostrava hora UTC (+3h) | Hora em America/Sao_Paulo a partir de `criado_em` como UTC |
| 17 | `userController` | Dava para rebaixar/desativar o **último admin ativo**; e-mail repetido no cadastro = 500; setores de outra empresa aceitos em silêncio | Guarda `deixariaEmpresaSemAdmin` (422); 23505 → 422; `filtrarDepartamentosDaEmpresa` |

Testes novos/ajustados: `clienteAtualizarTelefone.test.js`, `usuarioUltimoAdmin.test.js`,
`conversaAssumirInternoService.test.js` (+4), `chatConversaLock.test.js` (+3), `abrirConversaTravaNumero.test.js`.

Nova env opcional: `SLA_MAX_CONVERSAS` (teto do motor de SLA; default 1000, mínimo 1000).

## 1b. Verificação independente (2.ª rodada, mesmo dia)

Duas revisões sem viés do diff + suíte completa (319 suítes, 4570 testes ok). Ajustes:

- **Encaminhar**: a cópia da regra "assumida por outro" no `forwardController` não tinha a exceção
  de quem transferiu → quem transferiu (e ainda vê a conversa no detalhe) recebia 404 ao encaminhar.
  Removida; vale só `assertPermissaoConversa`.
- **Abrir conversa**: sem número pedido e com 2+ números permitidos, a instância padrão era resolvida
  e a conversa criada sem checar a trava. Agora checa antes de criar.
- **Reabrir em tela defasada**: conversa já reaberta **sem atendente** (cliente escreveu) responde
  409 "já está aberta, aguardando atendimento. Use Assumir" (antes: "reaberta por outra pessoa").
- **SLA**: teto padrão voltou a **1000** (era 5000). Cada conversa carrega o histórico inteiro de
  mensagens (sem filtro de data) e a aba SLA calcula 2× (tendência) → 5000 multiplicava a carga no
  fork único do PM2. Riscos residuais do SLA (baixos, não alterados): com o teto atingido, o período
  anterior da tendência perde primeiro as conversas mais antigas; `amostra_truncada` não é exibido
  pelo frontend; `mergeConversasIntoCanonico` não atualiza `ultima_atividade` da canônica (conversa
  mesclada por ACK pode sair do SLA até a próxima atividade); paginação por offset em coluna que muda
  pode pular uma conversa recém-ativa numa leitura.
- **Último admin**: a guarda é checa-depois-grava; dois admins se rebaixando no mesmo instante ainda
  podem zerar admins (exigiria trigger/RPC no banco).

## 2. Encontrado e NÃO alterado (precisa de decisão do Miguel)

- **Chave Pix editável por qualquer atendente** (`PUT /chats/pix-config` só tem `auth`). Já listado
  em aberto no doc 25. O modal de Pix fica na conversa e é aberto a todos; travar só no backend
  quebraria o atendente que configura hoje. Recomendado: `supervisorOrAdmin` + esconder o botão
  "editar" no frontend para atendente.
- **JWT sem revogação**: usuário desativado/rebaixado mantém acesso até o token expirar (30 dias).
  Sugestão: checagem cacheada (~60 s) de `ativo`/`perfil` no `middleware/auth.js`.
- **Reenvio manual de mensagem "incerta"** (`pending` sem ids) é permitido sem consultar o provedor
  por `crm-{id}` → pode duplicar. O frontend oferece o botão de propósito (`envio_incerto`).
  Correção certa: consultar o provedor antes de reenviar (como a reconciliação).
- **Quem já transferiu uma conversa** mantém permissão de AÇÃO (encerrar/transferir) para sempre
  (`conversationPolicy`, razão `usuario_transferiu_conversa`). O código diz que é para "voltar a
  participar"; se a intenção for só ver, restringir as ações mutantes.
- **`transferirSetor` em conversa encerrada** a devolve para a fila como `aberta` sem limpar campos
  de finalização. Não alterado: pode ser uso intencional ("mandar encerrada para o setor X").
- **Fuso do servidor**: "Hoje" da lista (`getStartOfTodayIso`), relatórios e `supervisaoService` usam
  meia-noite LOCAL do processo; `ecosystem.config.js` não define `TZ`. Em VPS UTC o "Hoje" vira às
  21:00 de Brasília. Corrigir exige padronizar todos os módulos de uma vez.
- **Relatórios (`controllers/dashboard/relatorios.js`) e alertas de SLA (`dashboard/sla.js`)** ainda
  buscam linhas sem paginar (teto 1000) e o alerta não confere resposta posterior do atendente.
- **Contagem "Minha fila" × lista em grupos**: lista inclui grupos do setor; contadores só os fixados.
- `atualizarNomeContato` não chama `assertPermissaoConversa` (supervisor renomeia em outro setor).
- `listarAtendimentos` (histórico) só checa empresa, não acesso à conversa.
- Sem `client_temp_id` em contato/localização/enquete/catálogo/encaminhar (duplo toque duplica).
- `PUT /config/empresa` (supervisor) altera `sla_minutos_sem_resposta`, `ativo`, `crm_habilitado`,
  enquanto `PUT /dashboard/sla/config` é adminOnly. `empresas.ativo` não é aplicado em lugar nenhum.

## 3. Conferido e correto

Filtro `company_id` em todas as queries dos fluxos auditados (inclusive IN-lists); escape da
busca (`quoteOrValue` + `escapeIlikePattern`); idempotência de texto/mídia/Pix por
`client_temp_id`; status nunca regride (`gravarResultadoDoEnvio`); encerrar idempotente e com
lock; assumir com lock `.is('atendente_id', null)`; co-atendentes (limite 3, trava por número);
edição/exclusão para todos (autor, janela, provedor confirma antes); perfis/rotas de usuários
adminOnly; `percent`/`avg` sem divisão por zero.
