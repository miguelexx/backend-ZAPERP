# WhatsApp, UltraMSG e webhooks

> Análise estática: 2026-08-23 · `master` · `66e0771d9f61f840524cd4b0645e742df374a77a` · fontes principais: **`services/providers/ultramsg.js`** (shim; pasta `ultramsg/`; **não** existe `ultramsgProvider.js`), `services/whatsappInstanceService.js`, `controllers/webhookUltramsgController.js`, `controllers/webhookZapiController.js`, `controllers/chatController.js` + `controllers/chat/` ([23](23-CHAT-CONTROLLER-MODULARIZACAO.md)), `middleware/requireWebhookToken.js`, `middleware/resolveWebhookInstance.js` e testes `*Ultramsg*`, `*Webhook*`, `*Ack*`.
>
> Mapa interno do adapter (envio, JID, HTTP, pastas): [21](21-ULTRAMSG-PROVIDER-MODULARIZACAO.md). Mapa interno do **inbound/ACK** (`webhookZapiController`, ainda monolito): [24](24-WEBHOOK-INBOUND-MODULARIZACAO.md). Este doc 06 cobre o fluxo ponta a ponta (chat → provider → webhook).

## Modelo da integração

UltraMSG é o provider efetivamente instanciado. Cada registro ativo de `whatsapp_instances` associa uma empresa a `instance_id` e token, com uma instância default. `whatsappInstanceService` resolve credenciais; respostas HTTP e logs devem usar versões sanitizadas. Rotas sob `/integrations/whatsapp` (e alias legado `/integrations/zapi`) consultam status, QR code, reiniciam, sincronizam e configuram callbacks.

```mermaid
sequenceDiagram
  participant U as Usuário/API
  participant B as Backend
  participant DB as Supabase
  participant W as UltraMSG
  participant S as Socket.IO
  U->>B: envia texto/mídia
  B->>DB: cria/atualiza mensagem
  B->>W: chamada com referenceId
  W-->>B: resposta com message id/erro
  B->>DB: reconcilia id e status
  B-->>S: nova_mensagem/status_mensagem
  W->>B: webhook inbound ou ACK
  B->>DB: upsert/idempotência/transição
  B-->>S: mensagem/conversa/status
```

## Envio

- Texto, arquivo, contato, localização, reação, ligação, encaminhamento e PIX saem de `chatController.js` e de `controllers/chat/` (mapa: [23](23-CHAT-CONTROLLER-MODULARIZACAO.md)); o provider escolhe o endpoint UltraMSG conforme o tipo.
- A mensagem local guarda direção, conteúdo/tipo, conversa, tenant, instância, identificadores externos e status. Mídia pode passar por disco/R2 antes ou depois da chamada conforme o fluxo.
- Envios manuais usam `referenceId` no formato `crm-<id da mensagem>`; itens do worker de campanha usam `disp-<id do item da fila>`. O prefixo identifica a origem na reconciliação.
- `client_temp_id` tem dedupe local de 30 segundos e índice único no banco. O cache em memória só reduz duplo clique no mesmo processo; o índice é a garantia persistente.
- Não existe transação distribuída entre PostgreSQL e UltraMSG. Se a chamada externa ocorrer e a persistência falhar, o resultado pode ficar incerto; não reenviar cegamente.

## Recebimento e resolução do tenant

`POST /webhooks/ultramsg` e `/webhooks/whatsapp` passam por rate limit, token compartilhado e resolução da instância. O token pode vir em header, Bearer ou query; a comparação é timing-safe. Em produção, fallback sem `instanceId` fica desligado por padrão; fora de produção seu default é permissivo. A instância determina `company_id` — payload não pode escolher o tenant.

`webhookUltramsgController` normaliza formatos UltraMSG e delega a lógica histórica de domínio a `webhookZapiController`. O fluxo:

1. identifica tipo/inbound/ACK e instância;
2. normaliza telefone, participante de grupo, ids, conteúdo e mídia;
3. deduplica/localiza contato, conversa e mensagem pelo tenant/instância/ids;
4. persiste a mensagem e atualiza conversa, não lidos e atendimento/triagem;
5. agenda alguns efeitos laterais com `setImmediate` e emite sockets/push;
6. responde HTTP.

Inbound não tratado com sucesso retorna `500`, permitindo tentativa do provider; ACK com falha interna é capturado e responde `200` para evitar tempestade de retry. A idempotência deve tornar novas entregas seguras, mas os cenários reais do provider são **PENDENTE DE VALIDAÇÃO**.

## ACKs e estados

Mapeamento confirmado de ACK UltraMSG: `pending → pending`, `server → sent`, `device → delivered`, `read → read`, `played → played`. O helper canônico aceita `pending`, `sending`, `sent`, `delivered`, `read`, `played`, `erro` e `failed`; aliases em português/legados são normalizados nos pontos de entrada. Um ranking impede regressão por ACK fora de ordem. Em grupos, `read/played` são limitados a `delivered` porque o ACK não representa leitura por todos.

O reconciliador usa id externo, `referenceId` e dados de instância para localizar a mensagem. A identidade deve sempre considerar empresa e, quando disponível, `whatsapp_instance_id`. O banco contém constraints/índices de idempotência; linhas legadas com instância nula exigem compatibilidade.

## Mídia

Inbound usa `inboundMediaPersistenceService`: URL somente HTTPS, host/caminho permitido, limite e redirects revalidados; baixa e persiste localmente/R2 conforme rollout. Outbound valida tipo/extensão/tamanho antes do provider. A rota proxy não deve virar fetch genérico; detalhes em [08](08-AUTENTICACAO-SEGURANCA-E-MULTITENANCY.md).

## Campanhas, resposta e opt-out

O worker monta `referenceId disp-*`, registra provider id e datas na fila. **Enviada** = o provedor aceitou (ou dry-run). **Entregue/lida** só avançam com ACK (`device`/`read`). O ACK da UltraMSG quase nunca ecoa `referenceId` e em geral traz o **wamid** (`true_5534…@c.us_SID`), enquanto o `POST /messages/chat` devolve id **numérico de fila**. O disparo grava esse número em `provider_queue_id` (como o chat), não em `whatsapp_id`. O fallback global de ACK só aplicava se existisse **1** outbound pendente na empresa — na campanha o 1º contato ia a entregue e os demais ficavam em enviada. Há fallback por **telefone extraído do wamid** (uma conversa). Recibos já no chat são copiados para a fila em `sincronizarFilaComAckDoChat`. A 1ª inbound numa conversa com `aguardando_resposta_campanha` consome a flag (some a tag “disparo enviado”). Se `iniciado_por` da execução ou `criado_por` da campanha for usuário ativo da mesma empresa, a conversa vai para `em_atendimento` na Minha fila dele; senão fica `aberta` na fila geral. Palavras normalizadas de descadastro geram opt-out e impedem futuros envios. Itens com lease vencido em `enviando` passam a `incerta` na Etapa 9 (código **no Git**; aplicação no banco = `PENDENTE DE VALIDAÇÃO`); se já têm `provider_message_id` ou `enviado_em`, o worker não reenvia. Decisão manual e reconciliação ficam nas rotas da Etapa 8. Dry-run (`DISPARO_DRY_RUN` default true / live off) nunca chama UltraMSG — a fila fica em enviada e **não chega no WhatsApp**.

## Falhas, reenvio e observabilidade

- Erro conhecido antes de qualquer aceitação do provider pode marcar falha e aplicar backoff.
- Resultado ambíguo deve permanecer incerto/reconciliável; reenvio manual exige verificar provider id/data.
- Webhook logger guarda resumo por padrão; payload completo depende de configuração e aumenta risco de PII.
- Logs não devem incluir tokens, headers de autenticação, URLs assinadas ou corpo completo de clientes.
- A disponibilidade/semântica exata da UltraMSG, entrega de mídia, callbacks duplicados e janela de retry são **PENDENTE DE VALIDAÇÃO em ambiente controlado**. O código não implementa nem presume HMAC da UltraMSG; a proteção confirmada é token compartilhado + instância.

## Invariantes

1. Resolver tenant pela instância confiável, não pelo body.
2. Persistir ids externos e `referenceId`; não descartar estado incerto.
3. Nunca regredir status por ACK atrasado.
4. Não emitir mensagem para outro tenant; incluir instância na identidade.
5. Não testar envio/restart/configuração de webhook contra instância real sem autorização explícita.
6. Foto de perfil: consultar com o JID real (`profilePictureChatIdCandidates`), nunca `phoneToChatId`/`toZapiSendFormat`. Não gravar `payload.photo` de mensagem como avatar.
7. HTTP 200 com `{ error }` ou `sent=false` não é sucesso (`normalizeUltraMsgSendResult`). Retry de POST de mensagem só em falha de conexão; upload de mídia pode retentar.
8. Chatbot/URA de boas-vindas: só mensagem **real** do contato na conversa **privada** (texto, áudio, imagem, vídeo, documento, etc.). **CONFIRMADO:** reação (emoji), Status/`status@broadcast`, grupo, ACK/sistema e `fromMe` não disparam. A origem do chat é o JID do chat (`to`/`from`/`chatId`/`quotedMsg` em reação), **não** o telefone do `participant`. Helper: `controllers/webhookInbound/chatbotInboundGuard.js`. Testes: `tests/chatbotInboundGuard.test.js` + casos em `receberZapiInbound.test.js`.
9. Conversa **encerrada pelo atendente** permanece `fechada` se o webhook for eco da finalização/última outbound (ou `self` sem `fromMe`). Não reabrir nem reenviar o menu de boas-vindas nesse caso. Demanda nova do cliente continua reabrindo. Código: `closedConversationEcho.js`, `recentClosedConversationGuard.js`, `resolveUltramsgFromMe`. A heurística `looksLikeAtendimentoFinalizacao` também reconhece templates sem "finalizado/encerrado" (ex.: "Protocolo deste atendimento: NNN") — vale fora da janela de 2-3 min.
10. **Campanha (Disparo) × encerrar:** `encerrarChat` limpa `aguardando_resposta_campanha`, e `consumirPrimeiraRespostaCampanha` nunca reabre conversa `fechada`/`finalizada` (só solta a flag) nem roda para inbound reentregue (`inboundReentregue`). Sem essas guardas, qualquer inbound — até replay — ressuscitava conversa de campanha finalizada como `aberta` sem atendente. O job `timeout-inatividade` também recheca `status_atendimento='em_atendimento'` no UPDATE (corrida com finalizar). Testes: `disparoConversaOrigemService.test.js`, `reopenPolicy.test.js`, `conversaAssumirInternoService.test.js`.

11. **Encerramento automático emite realtime:** toda finalização automática (`finalizeConversationsByAbsence`/`finalizeAbsenceForConversaIds` em `absenceFinalizationService`, e `timeoutInatividadeChatbot` em `jobsController`) espelha o realtime do `encerrarChat` via `emitirRealtimeEncerramentoAutomatico` (ordem: `conversa_encerrada` com `lista_realtime {minha_fila:true}` → lock null → `nova_mensagem` da mensagem de encerramento → `conversa_atualizada` skip → sync). Sem isso o card ficava "Em atendimento"/"Aguardando cliente" na lista de todos até F5. O scheduler recebe `io` em `startAbsenceFinalizationScheduler(io)` (index.js) e os endpoints de cron usam `req.app.get('io')`. `timeoutInatividadeChatbot` também revalida o `status_atendimento` imediatamente antes de enviar/fechar e usa lock no UPDATE (`.eq` status da revalidação) — antes podia fechar conversa recém-assumida com snapshot velho da varredura. O `timeout-inatividade` (reabre p/ fila) também emite `conversa_atualizada`+sync.

## Citação (responder) em mensagens de saída — 29/11/2026

Texto e mídia usam o mesmo módulo, `services/chat/outbound/outboundReply.js`:

- `normalizarReplyMeta(raw)` — objeto ou string JSON (multipart) → só os campos da citação
  (`name, snippet, ts, replyToId, thumb, reply_kind`), com cortes. Malformado vira `null`: citação
  nunca impede envio. Lista fechada: o cliente não grava `poll`/`pix`/`product` por aqui. Tira meio
  emoji (corte por tamanho) e NUL: o `jsonb` recusava a linha inteira e a mídia nunca saía (30/11).
- `resolverIdDaCitacao(...)` — `replyToId` (id do WhatsApp ou `mensagens.id`) → id do WhatsApp,
  filtrando por `company_id` **e** `conversa_id`. Sem id → envia sem citar.
- `resolverIdDaCitacaoGravada(...)` — idem a partir do `reply_meta` já gravado. Usado no
  `retry-media`, na varredura (`pendingOutboundReconciliationService`, só mídia) e na linha órfã de
  restart. É consulta à parte, só na hora de reenviar: a varredura não carrega `reply_meta`.
- `enviarComCitacao({ enviar, replyMessageId })` — se o provedor recusar **de vez** por causa da
  citação (erro ou corpo citam `quoted`/`msgId`, ou dizem que a mensagem não existe), reenvia UMA
  vez sem ela. Nunca em timeout/5xx/429 nem quando já há id: a mensagem pode ter saído e duplicaria
  no cliente. Com `tentarSemEm4xx` (só o "Tentar novamente"), qualquer 400/404/422 definitivo e sem
  id também vai sem a citação: o texto do erro dos provedores não é documentado (30/11).

Os provedores leem `opts.replyMessageId`:

| Provedor | Campo | Onde |
|---|---|---|
| Whapi | `quoted` | todo `POST /messages/*` de envio (`applyQuoted` em `whapi/send.js`) |
| UltraMSG | `msgId` | `chat, image, document, video, audio, voice, sticker` (`ultramsg/reply.js`) |

**Armadilha da documentação da UltraMSG:** `msgId` (e `referenceId`, `priority`, `mentions`) só
aparece com o **Advanced Mode** ligado na página (cookie `docs_advanced_mode=1`). Sem ele os
endpoints parecem não aceitar citação — nem o de texto, que usa `msgId` há meses. Os SDKs PHP e Node
oficiais também não expõem o campo.

`POST /chats/:id/arquivo`: `reply_meta` no multipart; lote cita só o 1.º arquivo (como a legenda).
A linha, o `nova_mensagem` e a resposta HTTP levam `reply_meta`. No fallback de coluna ausente a
checagem de `reply_meta` vem ANTES das outras e exige que o erro cite a coluna — o teste genérico
("does not exist") desligaria `audio_duracao_sec`/`client_temp_id` por um problema que não é delas.

**Residual:** o reenvio de TEXTO (manual e varredura) ainda não leva a citação. Quando o provedor
recusa a citação, o arquivo vai sem ela e só o log registra (a resposta HTTP já foi).

**Testes:** `tests/citacaoComMidia.test.js` (63). Homologação live: **PENDENTE DE VALIDAÇÃO**.
