# 25 — Whapi Cloud: segunda integração WhatsApp (aditiva, UltraMSG intocável)

> Criado: **2026-09-03**. **Fase A EXECUTADA em 2026-09-04**. **Fase B EXECUTADA em 2026-09-04** (mídia + contrato MCP fechado). **Fase C parcial EXECUTADA em 2026-09-04** (`configureWebhooks` real + roteamento de status/QR/restart por instância). **Fases D+E parciais EXECUTADAS em 2026-09-04** (delete/edit/read/sync reais + roteamento `getProvider({ provider })` em chatbot/encerrar/alertas/disparo; pasta `ultramsg/` intocada). **Auditoria de instâncias 2026-09-05:** `resolveConversationWhatsappInstance` + gates `getEmpresaWhatsappConfig` corrigidos para empresa só-Whapi. QR/pairing e UI de cadastro ainda plano.
> Fonte: código atual (providers/index, ultramsg shim, webhookUltramsgController, resolveWebhookCompany,
> whatsappInstanceService, outboundController) + docs 06/14/18/21/24.
> Estados: **CONFIRMADO** = li no código / MCP / OpenAPI Whapi; **INFERÊNCIA**; **PENDENTE** = homologação live.

## Objetivo (ler duas vezes)

Adicionar **Whapi Cloud** como **segundo provider WhatsApp opcional por instância** (`whatsapp_instances.provider = 'whapi'`),
sem migrar, sem substituir, sem unificar adapter. UltraMSG continua **idêntico** para toda empresa/número que já usa.
Se uma empresa não tem Whapi configurada, o comportamento é **byte-a-byte** o de hoje.

Regra de ouro: se qualquer desenho exigir editar o miolo da UltraMSG "para ficar genérico", o desenho está **errado**. Refazer aditivo.

---

## 0. Declaração pré-ação

### 0.1 Arquivos NOVOS (aditivos, não tocam UltraMSG)

```
services/providers/whapi.js                         ← shim: module.exports = require('./whapi/index.js')
services/providers/whapi/
  index.js            ← API pública Whapi (mesmos NOMES de método do contrato interno)
  constants.js        ← base url, timeouts, MIME
  http.js             ← Bearer + JSON, post/get, timeout, retry só-conexão, maskToken
  config.js           ← resolveConfig (companyId + whatsappInstanceId → channel id + token)
  phones.js           ← regras de JID Whapi (internacional s/ +, grupos @g.us) — NÃO importa phones da ultramsg
  result.js           ← normalizeWhapiSendResult ({ ok, messageId, error })
  send.js             ← sendText + mídia/reação/contato/localização (Fase B)
  messages.js         ← delete/edit/mark-read/getMessages (DELETE/POST edit/PUT read)
  chatsAdmin.js       ← archive/read/deleteChat + getChats/getGroups/getGroup
  groups.js           ← create/update/leave/settings/invite/participants/admins/icon/applications
  contacts.js         ← getContacts/getContactMetadata/getProfilePicture
  chatMessages.js     ← getChatMessages (GET /messages/list/{ChatID})
  parse.js            ← extractArray / sucesso HTTP
  upload.js           ← POST /media (Fase B)
  instanceAdmin.js    ← getConnectionStatus/health/QR-pairing/configureWebhooks/perfil
controllers/webhookWhapiController.js               ← normalizeWhapiToInternal + delega a receberZapi/statusZapi
middleware/resolveWhapiWebhookCompany.js            ← channel id → company_id (provider='whapi')
routes/webhookWhapiRoutes.js                        ← POST /webhooks/whapi
supabase/migrations/2026XXXXHHMMSS_whatsapp_instances_provider_whapi.sql  ← ALTER CHECK (NÃO aplicar)
tests/whapiProvider*.test.js, tests/whapiWebhook*.test.js, tests/providerRouting.test.js
```

### 0.2 Arquivos EXISTENTES que o desenho pode editar (só aditivo)

| Arquivo | Edição permitida | Invariante preservada |
|---|---|---|
| `services/providers/index.js` | `getProvider(opts)` roteia por `opts.provider`; **default e no-arg → ultramsg** | `getProvider()` sem arg = ultramsg; `jest.mock('../services/providers/ultramsg')` intacto |
| `services/whatsappInstanceService.js` | `normalizeProvider` ganha allowlist `['ultramsg','whapi']` (desconhecido→ultramsg) | Já é parametrizado por provider em todas as queries; DEFAULT_PROVIDER='ultramsg' |
| `app.js` | montar `app.use('/webhooks/whapi', webhookLimiter, webhookWhapiRoutes)` NOVO | **Não** tocar `/webhooks/ultramsg` nem o alias `/webhooks/whatsapp` |
| chat controllers (`outbound/text/media/...`) | trocar `getProvider()` → `getProvider({ provider })`, passando o provider da instância **já resolvida** | Fallback: sem provider conhecido → ultramsg. Fase A só faz isso para **texto** |
| frontend `ConnectWhatsApp.jsx` + API instâncias | escolher Provider (UltraMSG default \| Whapi) + campos Channel ID/Token | Não tocar lista/thread/composer/scroll (Fase C) |

### 0.3 Riscos / migration / socket

- **Precisa migration?** Sim — 1 aditiva (CHECK aceitar `'whapi'` + comentários de coluna). **Não cria colunas novas.** Reusa `provider` / `instance_id` / `instance_token`. **Escrita, NÃO aplicada.**
- **Precisa evento Socket novo?** **Não.** `nova_mensagem` / `status_mensagem` / `atualizar_conversa` bastam — o normalizador Whapi entrega o mesmo formato interno; o pipeline emite os mesmos eventos.
- **Risco de regressão UltraMSG:** meta **zero** com `provider=ultramsg`. Ver §7.
- **Risco de mensagem duplicada:** nunca cadastrar o **mesmo número** nas duas APIs simultaneamente (ambas entregariam webhook). Documentado; sem trava automática de banco (números diferentes por design).

### 0.4 Mesma tabela `whatsapp_instances` (sem colunas paralelas)

Não criar `whapi_token` / `whapi_id`. Uma linha nova, mesmos campos:

| Coluna | UltraMSG (já existe) | Whapi (mesma coluna) |
|---|---|---|
| `provider` | `ultramsg` | `whapi` |
| `instance_id` | `instance51534` | channel id `NEBULA-AER3B` |
| `instance_token` | token UltraMSG | Bearer do canal |
| `client_token` | usado | `NULL` |
| `telefone_conectado` / `status` | preenchidos no QR/health UltraMSG | preenchidos no `GET /health` após criar |
| `is_default` | default da empresa | **false** se a empresa já tem default UltraMSG (índice único por `company_id`) |

`POST /integrations/whatsapp/instances` aceita `channel_id` como alias de `instance_id`. `provider` não pode ser alterado depois (cria outra linha).

---

## 1. Arquitetura (UltraMSG intocada vs Whapi aditiva)

```
                         ┌──────────────────────────── ENVIO (outbound) ────────────────────────────┐
 chat controllers        │  resolveConversationWhatsappInstance(company, conversa) → whatsappInstanceId │
 (outbound/text/media)   │  const provider = getProvider({ provider: instancia.provider })              │
                         │        provider='ultramsg' (default/no-arg) ─────► services/providers/ultramsg (INTOCADO)
                         │        provider='whapi' ──────────────────────────► services/providers/whapi (NOVO)
                         └──────────────────────────────────────────────────────────────────────────────┘

                         ┌──────────────────────────── RECEBER (inbound/ACK) ──────────────────────────┐
 UltraMSG POST  ─► /webhooks/ultramsg ─► requireWebhookToken ─► resolveWebhookCompany('ultramsg')
                                        ─► webhookUltramsgController.normalizeUltramsgToZapi
                                        ─────────────────────────────────────────────────┐
                                                                                          ▼
 Whapi POST     ─► /webhooks/whapi     ─► requireWhapiWebhookToken ─► resolveWhapiWebhookCompany('whapi')   NÚCLEO ATIVO
                                        ─► webhookWhapiController.normalizeWhapiToInternal ─► receberZapi / statusZapi
                                                                                          ▲   (webhookZapiController —
                                        ─────────────────────────────────────────────────┘    nome legado, intocado)
```

Ponto central: **UltraMSG e Whapi convergem para o MESMO objeto interno "zapi-like"** e chamam **as mesmas** `receberZapi`/`statusZapi`.
O núcleo (chat, chatbot, mídia, disparo, socket, frontend) **nunca** sabe qual provider falou. Quem traduz é o adapter (envio) e o normalizador de webhook (recebimento).

**Fachada de roteamento** (`services/providers/index.js`) — desenho:

```js
const ultramsg = require('./ultramsg')
const whapi = require('./whapi')            // NOVO
function getProvider(opts = {}) {
  const p = String(opts.provider || '').trim().toLowerCase()
  if (p === 'whapi') return whapi
  return ultramsg                            // default + no-arg + 'ultramsg' + desconhecido
}
module.exports = { getProvider, ultramsg, whapi }
```

Invariante: **todo caller atual usa `getProvider()` sem arg → recebe ultramsg**. Nada quebra antes de os callers passarem `{ provider }`.

---

## 2. Contrato interno do provider (métodos, retornos, erros)

Fonte da verdade: `services/providers/ultramsg/index.js` (API pública). O adapter Whapi expõe **os mesmos nomes**.
Nas fases iniciais, o que não for implementado é **stub 501 explícito** (`{ ok:false, error:'not_implemented', status:501 }` ou `false`), **nunca** fingir sucesso.

### 2.1 Envio (retornos preservados por caller)

| Método | Retorno esperado (contrato UltraMSG) | Whapi Fase |
|---|---|---|
| `sendText(phone, body, opts)` | `{ ok, messageId, error, ... }` (objeto, **não** boolean) | **A (real)** |
| `sendLink` | idem (UltraMSG só chama sendText) | A |
| `sendImage/sendFile/sendVideo/sendSticker` | `false`/`true`, **ou** objeto se `opts.returnDetails===true` | **B (real)** |
| `sendAudio/sendVoice` | idem; 200 sem aceite = falha | **B (real)** |
| `sendReaction/removeReaction` | boolean (`PUT /messages/{id}/reaction`) | **B (real)** |
| `sendContact/sendLocation` | boolean/objeto | **B (real)** |
| `sendCall` | `{ ok, messageId }` — POST `/calls/outgoing` `{ to, duration }` (chamada de atenção; PATCH `outgoing_calls_enabled` antes; dígitos depois JID; 503 retenta) | **real (2026-09-07/08)** |

`opts` sempre carrega `{ companyId, whatsappInstanceId, referenceId?, returnDetails? }`.
**HTTP 401/403 / `sent=false` NÃO é sucesso** → `normalizeWhapiSendResult` exige id de mensagem ou flag de sucesso.

### 2.2 Chat admin / consultas / instância

| Grupo | Métodos | Whapi |
|---|---|---|
| Chat admin | `deleteMessage` DELETE `/messages/{id}`; `editMessage` POST `/messages/text` `{edit}`; `readChat` PATCH `/chats/{id}` `{mark_unread:false}`; `archiveChat`/`unarchiveChat` POST `{archive}`; `deleteChat` DELETE `/chats/{id}` | **real** |
| Consultas | `getContacts` GET `/contacts`; `getChats` GET `/chats`; `getGroups`/`getGroup`; `getChatMessages` GET `/messages/list/{ChatID}`; `getProfilePicture` GET `/contacts/{id}/profile`; `getContactMetadata`; `checkPhones` POST `/contacts` `{contacts}` | **real** |
| Grupos (admin WhatsApp) | `createGroup`, `updateGroupInfo`, `leaveGroup`, `updateGroupSetting`, convite, participantes, admins, ícone, applications; CRM: `/chats/:id/grupo*` | **real (2026-09-08)** |
| Opcionais (2026-09-07) | `forwardMessage` POST `/messages/{MessageID}` `{to,force?}`; `checkPhones` POST `/contacts` `{contacts,force_check?}` → `[{input,exists,waId}]`; `getLoginQr` GET `/users/login/image` (PNG→dataURI) | **real (código; live PENDENTE)** |
| Instância | `getConnectionStatus`, `configureWebhooks`, `updateProfile*` (`PATCH /users/profile`); `getLoginQr` (QR real) | A/C + perfil + QR |
| UltraMSG-only | `clearChatMessages`, `resendByStatus/Id`, `getMessagesStatistics`, `clearMessages` | stub 501 |

### 2.3 Regras de erro / rede (iguais em espírito ao UltraMSG)

- Retry de POST de mensagem **só** em erro de conexão (nunca timeout/resposta ambígua) — reusar `helpers/retryWithBackoff` (`fetchWithRetry`, `isConnectionLevelError`).
- Reusar `whatsappSendGuardService` (`beforeWhatsAppSend`/`afterWhatsAppSend`) por `whatsappInstanceId` — espaça por número.
- `uploadMedia` **pode** retentar (não dispara mensagem).
- **Segredos:** token Whapi só em `instance_token`; **nunca** logar token/Bearer/URL-com-token/mídia base64. `maskTokenInLogs` próprio.

### 2.4 Telefone / JID Whapi (NÃO reusar as 4 APIs de JID da UltraMSG)

- **Proibido** chamar `toUltramsgPhone` / `phoneToChatId` / `profilePictureChatIdCandidates` / `chatMessageCandidatesForLookup`.
- Whapi: `to` = número internacional **sem `+`** (ex. `5534999999999`), grupos `...@g.us`, contatos podem chegar `...@s.whatsapp.net`.
- Normalização BR: usar `helpers/phoneHelper` (`normalizePhoneBR`, `preferredBrSendDigits`, `possiblePhonesForWhatsappIdentity`) — mesma base que a identidade WhatsApp já usa, sem a mangueira de JID UltraMSG.
- **CONFIRMADO (OpenAPI `sendMessageText` + MCP schema):** `to` aceita dígitos puros **ou** Chat ID com sufixo (`5534…@s.whatsapp.net` / `@g.us` / `@lid`). O adapter envia dígitos no privado (sem sufixo).

---

## 3. Mapa de webhooks Whapi → formato interno

**CONFIRMADO 2026-09-04** via MCP (`checkHealth` `wakeup:false`, `getChannelSettings` GET, schemas `sendMessage*`) + OpenAPI `SentMessage` + docs oficiais de incoming webhooks. Não enviamos mensagem nem alteramos settings.

Whapi envia **arrays** por evento: `messages` (inbound e `from_me`) e `statuses` (ACK). Envelope:

```json
{
  "messages": [ { "id", "from_me", "type", "chat_id": "55…@s.whatsapp.net", "timestamp", "source", "text": { "body" }, "from": "55…", "from_name" } ],
  "event": { "type": "messages", "event": "post" },
  "channel_id": "NEBULA-AER3B"
}
```

```json
{
  "statuses": [ { "id", "code": 4, "status": "read", "recipient_id": "55…@s.whatsapp.net", "timestamp" } ],
  "event": { "type": "statuses", "event": "post" },
  "channel_id": "NEBULA-AER3B"
}
```

| Interno (zapi-like) | UltraMSG origem | Whapi origem **CONFIRMADO** |
|---|---|---|
| `instanceId` / `instance_id` | `body.instanceId` (numérico) | `channel_id` (ex. `NEBULA-AER3B`) |
| `messageId` / `id` / `zaapId` | `data.id` | `message.id` (wamid estilo `p.w30M7f…-gBgTwl0rVw`) |
| `fromMe` | `data.fromMe` | `message.from_me` |
| `phone` / `remoteJid` | JID de `from`/`to` | `message.chat_id` (privado `…@s.whatsapp.net` / grupo `…@g.us`) |
| `participantPhone` | `data.author` | `message.from` em grupo (dígitos ou JID) |
| `type` | `data.type` (`ptt`→`audio`) | `text`→`chat`; `voice`/`ptt`→`audio`; `link_preview`→`chat`; `live_location`→`location`; **reação = `type: action` + `action.type: reaction`** (não `type: reaction`) |
| `body`/`message`/`text.message` | `data.body` | `message.text.body` ou caption / `link_preview.body` |
| `imageUrl/audioUrl/videoUrl/documentUrl/stickerUrl` | `data.media` | `message.<type>.link` — **só existe com Auto Download** (canal inspecionado já tem `auto_download` de image/audio/voice/video/document/sticker) |
| `senderName` (só `!fromMe`) | `data.pushname` | `message.from_name` |
| `quotedMsg` / `referenceMessageId` | `data.quotedMsg` | `message.context.quoted_id` / `quoted_content` |
| reação | `event=reaction`+quotedMsg | `action: { type: "reaction", target, emoji }` |
| `timestamp` | `data.time*1000` | `message.timestamp*1000` (unix s) |
| ACK `status` | `data.ack` | `statuses[].status` (`failed\|pending\|sent\|delivered\|read\|played\|deleted`) + `statuses[].code` (ex. `4` = read) |

**GET /health CONFIRMADO (MCP):** `{ status: { code: 4, text: "AUTH" }, user: { id: "55…" }, channel_id, uptime, start_at, device_id }`. `AUTH` = sessão conectada.

**Escala do `status.code` (documentação Whapi, 2026-11-06)** — `1 INIT` (subindo no servidor dela), `2 LAUNCH` (conectando na conta), `3 QR` (sessão vazia, esperando leitura do QR), `4 AUTH` (conectado), `5 ERROR`; fora da escala, `STOP` (canal desativado: trial/cobrança) e `SYNC_ERROR` (falha de sync — o envio continua). **`INIT → LAUNCH → AUTH` é a reconexão NORMAL (2–3s) de oscilação de rede**, e chamadas nessa janela podem devolver 401. Por isso `GET /chats/whapi-status` só acusa desconexão com `code 3`/QR (`isWhapiDeviceUnlinked` em `controllers/chat/integrationController.js`): é o único estado que um QR Code resolve, e a tela do frontend agora mostra o QR — mandar escanear por queda de rede seria pior que não avisar. `getConnectionStatus` devolve `code` junto de `status` justamente para essa decisão; `GET /instances/:id/status` repassa como `statusCode`.

**POST /messages/* CONFIRMADO (OpenAPI `SentMessage`):** `{ sent: true, message?: { id, … } }`. `sent` obrigatório; `message.id` é o id síncrono quando presente.

**Higiene operacional (MCP GET 2026-09-04, sem PATCH):** canal `NEBULA-AER3B` em `AUTH` (`user.id` = 553499911246). O webhook do canal **ainda** aponta para `https://zapapi.wmsistemas.inf.br/webhooks/ultramsg?token=…` (token na query — vuln de log já conhecida). Eventos atuais incluem messages/statuses **e** chats/contacts/groups/calls/channel/users. **Não alteramos settings nesta sessão.** Homologação de receber **não funciona** enquanto o canal postar no parser UltraMSG.

Para receber: apontar para `POST {APP_URL}/webhooks/whapi` com header `X-Webhook-Token` = `WHATSAPP_WEBHOOK_TOKEN`, **sem** `?token=`. O adapter faz isso via `POST /integrations/whatsapp/instances/:id/configure-webhooks` (`PATCH /settings` só o campo `webhooks`; campos omitidos ficam iguais). Isso **substitui** o array `webhooks` do canal (não preserva eventos extras de chats/grupos — o CRM só processa `messages[]`/`statuses[]`). **Nunca no boot. Nunca em instância UltraMSG.** Rotacionar o token do canal **depois** da homologação.

```
POST /webhooks/whapi { messages:[...], statuses:[...], channel_id, event? }
  → resolveWhapiWebhookCompany: channel_id → company_id (provider='whapi')
  → para cada m em messages:   normalizeWhapiToInternal(m)  → req.body = {..., type:'ReceivedCallback'}   → receberZapi
  → para cada s em statuses:   normalizeWhapiStatus(s)       → req.body = {..., type:'MessageStatusCallback'} → statusZapi
```

Invariantes preservados (todos já garantidos pelo núcleo — o normalizador **não pode violá-los**):

1. **Chatbot NÃO dispara** em reação / Status/broadcast / grupo / `fromMe` / ACK. Origem = JID do chat, não `participant` (guarda `chatbotInboundGuard.js`).
2. **`fromMe`** (eco do que o CRM/celular enviou): nome/foto do payload são **nossos**, unread inicial 0, não emite `atualizar_conversa` na reconciliação.
3. **ACK sem regressão** (`pending→sent→delivered→read`), grupo capa `read/played` em `delivered` (`messageStatusHelper`).
4. **Idempotência** por `(company_id, whatsapp_instance_id, whatsapp_id)` — o `whatsapp_id` interno = id da mensagem Whapi.
5. **Mídia inbound** só por `inboundMediaPersistenceService` (HTTPS, SSRF, R2/local) — o normalizador entrega `imageUrl`/`audioUrl`/… a partir de `*.link`.
6. **HTTP:** inbound com erro interno persistente → 500 (retry provider); instância não mapeada / duplicada / ACK → 200 (igual ao UltraMSG).

**Auth webhook:** middleware **dedicado** `requireWhapiWebhookToken` (timing-safe, `WHATSAPP_WEBHOOK_TOKEN`) — aceita **só** header `X-Webhook-Token` ou `Authorization: Bearer`; **nunca `?token=` na query** (vuln de log conhecida) e **sem** o fallback por `instanceId`→`empresa_zapi` do `requireWebhookToken` (UltraMSG). Não reusa o middleware compartilhado justamente para não herdar `?token=`/fallback cross-provider. Fail-closed: env ausente → 500; token ausente/inválido → 401. Se a Whapi mandar header próprio de assinatura, validar adicionalmente. Tenant **sempre** pela instância resolvida, nunca do payload.

---

## 4. Estratégia de IDs / reconciliação / lacuna do `referenceId`

Problema: UltraMSG casa o eco `fromMe` do outbound via `referenceId` (`crm-<mensagemId>` / `disp-<filaId>`) gravado no body do send.
**Whapi não documenta campo `referenceId` no `/messages/text`.** Não inventar um.

Solução do dia-1 (mais simples e robusta que a do UltraMSG):

1. **`POST /messages/text` da Whapi retorna `{ sent: true, message?: { id } }` (CONFIRMADO OpenAPI `SentMessage`).** `message.id` é o wamid síncrono quando presente.
2. `sendText` captura esse id e o devolve em `{ ok, messageId }`. O chat **já grava `messageId` como `whatsapp_id`** na linha outbound (mesmo caminho do UltraMSG).
3. Quando o eco `fromMe` chega pelo webhook, ele traz **o mesmo id**. A reconciliação acontece por **`whatsapp_id` + idempotência** (o núcleo já deduplica por `whatsapp_id`) — **sem** depender de `referenceId`.

O que **NÃO** funciona no dia-1 (declarar explícito, vira fase posterior):

- O caminho `tryReconcileFromMeByCrmReferenceId` (janela 15min por `crm-*`) **não** dispara para Whapi. Substituto = match por `whatsapp_id` capturado no envio. Se a resposta vier só com `sent: true` **sem** `message.id`, cai no fallback já existente (candidato por texto/mídia + janela).
- **Disparo/campanha** (`disp-*`): depende do worker rotear por instância (Fase E). Não mexer agora.
- ACK Whapi ↔ fila: `provider_queue_id` continua sendo o id numérico de fila do UltraMSG; para Whapi o id é wamid — o casamento de ACK usa `whatsapp_id` (o statusZapi já tem fallbacks). Não misturar os dois espaços de id.

Regra: **não criar campo `referenceId` fake na Whapi** e **não misturar** id numérico de fila UltraMSG com wamid Whapi.

---

## 5. Lista de arquivos NOVOS e papel de cada um

Ver §0.1. Papéis-chave:

- **`services/providers/whapi/index.js`** — API pública com os nomes do §2; monta os submódulos. Espelha o `ultramsg/index.js` em forma, **sem importar** nada da pasta ultramsg.
- **`services/providers/whapi/http.js`** — `buildBaseUrl` (`https://gate.whapi.cloud`), `Authorization: Bearer <token>`, `Content-Type: application/json`, timeout via AbortSignal, retry só-conexão, `maskTokenInLogs`.
- **`services/providers/whapi/config.js`** — `resolveConfig({companyId, whatsappInstanceId})` → busca instância (`getWhatsappInstanceById`, `includeCredentials:true, requireActive:true`), **recusa instância de outra empresa**, extrai `channel_id`=`instance_id` e `token`=`instance_token`. Sem prefixo `instance` (UltraMSG-only).
- **`services/providers/whapi/send.js`** — `sendText` real (Fase A); demais sends stub 501.
- **`services/providers/whapi/instanceAdmin.js`** — `getConnectionStatus` (`GET /health?wakeup=true`; `AUTH`/`CONNECTED`/`READY` ou `status.code === 4`); `configureWebhooks` real (`PATCH /settings` só `webhooks`, header `X-Webhook-Token`, URL `/webhooks/whapi` **sem** query token, `skipSendGuard`); `getLoginQr` (`GET /users/login/image` + fallback `GET /users/login`); `getLoginCode`; `logoutUser` (`POST /users/logout`). Nunca no boot, nunca na instância UltraMSG.
- **`services/providers/whapi/partner.js`** — Partner API (`manager.whapi.cloud`). `PUT /channels` com Bearer `WHAPI_PARTNER_TOKEN`. Não mistura com o token do canal / `gate.whapi.cloud`.
- **`controllers/webhookWhapiController.js`** — `normalizeWhapiToInternal(message)` + `normalizeWhapiStatus(status)` + `handleWebhookWhapi` (itera `messages[]`/`statuses[]`, delega a `receberZapi`/`statusZapi`). Espelha `handleWebhookUltramsg`, **sem** importar o controller UltraMSG.
- **`middleware/resolveWhapiWebhookCompany.js`** — extrai `channel_id`, `getWhatsappInstanceByProviderInstanceId('whapi', channelId)`, injeta `req.webhookContext`/`req.zapiContext` com `provider:'whapi'`. (Cópia enxuta do resolver UltraMSG parametrizada — não reescrever o de UltraMSG.)
- **`routes/webhookWhapiRoutes.js`** — stack `webhookLogger('whapi') → webhookBodyResolver → requireWhapiWebhookToken → resolveWhapiWebhookCompany → handleWebhookWhapi`.
- **`middleware/requireWhapiWebhookToken.js`** — auth dedicada do webhook Whapi: timing-safe, só header `X-Webhook-Token`/`Authorization: Bearer`, **sem `?token=`** e **sem** fallback por `instanceId` (não herda a vuln/cross-provider do `requireWebhookToken` UltraMSG). Fail-closed (env ausente → 500; token ruim → 401). Testes em `tests/whapiWebhookToken.test.js`.
- **migration** — `ALTER TABLE public.whatsapp_instances DROP CONSTRAINT whatsapp_instances_provider_chk; ADD CONSTRAINT whatsapp_instances_provider_chk CHECK (provider IN ('ultramsg','whapi'));` **NÃO aplicar.**

---

## 6. Fases de implementação (ordem + critério de pronto)

### Fase A — ✅ EXECUTADA (2026-09-04)

**Arquivos criados:** `services/providers/whapi.js` (shim) + `services/providers/whapi/{constants,result,http,config,phones,send,instanceAdmin,queries,index}.js`; `controllers/webhookWhapiController.js`; `middleware/resolveWhapiWebhookCompany.js`; `routes/webhookWhapiRoutes.js`; `supabase/migrations/20260904120000_whatsapp_instances_provider_whapi.sql` (**não aplicada**); testes `tests/{providerRouting,whapiProvider,whapiWebhook}.test.js`.
**Arquivos editados (aditivo):** `services/providers/index.js` (getProvider(opts), default ultramsg); `services/whatsappInstanceService.js` (allowlist `ultramsg|whapi`); `app.js` (monta `/webhooks/whapi`); `services/chat/identity/conversationAddressService.js` (`resolveConversationProvider`, default ultramsg); `controllers/chat/textMessageController.js` (só o envio de texto passa `getProvider({ provider })`).
**Gate:** suite completa **141 suites / 1463 testes verdes** (inclui 18 novos); gate UltraMSG+webhook 191/191. Regressão zero.
**Decisões de implementação (achados):**
- `handleWebhookWhapi` reusa o MESMO `req` e muta `req.body` entre itens de `messages[]`/`statuses[]`, dando `await` completo em cada handler antes do próximo (req.body estável durante cada `receberZapi`). Um item inbound que lança → HTTP **500** (reentrega; idempotência por whatsapp_id protege). ~~ACK sempre 200.~~ **Revisado em 16/10/2026 (doc 33 §8.1):** ACK com falha de INFRA (erro de banco/exceção) também devolve **500** para o provedor reentregar — reaplicar ACK é idempotente pela guarda condicional de não-regressão. "Mensagem não encontrada", status não mapeado e `whatsapp_id` ambíguo seguem 200. Revogação (`deleted`/code 6) sai do pipeline de status e vira `apagada_para_todos` (§8.2).
- `sendText` Whapi: `POST /messages/text {to, body}`, Bearer no header (nunca na URL), retorno `{ok, messageId, error}`. `messageId` capturado da resposta síncrona = base da reconciliação (sem referenceId).
- `config.resolveConfig` tem **guarda de provider**: recusa instância que não seja `provider='whapi'` (não envia credencial UltraMSG pelo adapter Whapi).
- Mídia/sends não-texto = stub 501 (objeto `{ok:false, notImplemented, httpStatus:501}` ou `false`), nunca fingem sucesso.
**Contrato §3 (fechado 2026-09-04 via MCP+OpenAPI, sem send/settings):** `to` = dígitos (sufixo opcional); `messages[]`/`statuses[]` no formato oficial; send devolve `{ sent, message.id }`; `/health` = `{ status: { text: 'AUTH' }, user.id, channel_id }`.

### Fase B — ✅ EXECUTADA (2026-09-04) mídia inbound/outbound
- `sendImage/File/Audio/Voice/Video/Sticker/Reaction/Location/Contact` reais; `uploadMedia` (`POST /media`, data URI, `skipSendGuard`).
- HTTP ganhou `PUT` (reação: `PUT /messages/{id}/reaction`).
- Normalizador: `*.link` → `imageUrl`/`audioUrl`/… (pipeline já baixa via `inboundMediaPersistenceService`); reação oficial `type=action`; `link_preview`/`live_location`/`contact`; ACK `code`+`status`.
- **Mídia Whapi no visualizador (2026-09-07):** allowlist de inbound/proxy passa a aceitar `*.wasabisys.com` (auto-download Whapi) e `*.whapi.cloud`. Sem isso o `/media/proxy` devolvia 403, a bolha caía na URL direta e o lightbox (só a 1ª URL) mostrava o ícone quebrado “Imagem”. UltraMSG intocado.
- Chat: `mediaMessageController`, `outboundController`, `retryController`, `forwardController` passam `getProvider({ provider })` (default ultramsg).
- **Ainda stub 501:** `clearChatMessages`, `resendByStatus`/`resendById`, `getMessagesStatistics`, `clearMessages`.
- **sendCall (2026-09-07/08):** POST `/calls/outgoing` `{to,duration}` (makeCall). Não é VoIP no CRM. Ligar no perfil abre `tel:` para conversar e, no Whapi, também `POST /chats/:id/ligacao`. PATCH `outgoing_calls_enabled` antes; tenta dígitos e depois `@s.whatsapp.net`; 400/404/502 → próximo candidato; 503 retenta. Falha de negócio em `/ligacao` não usa HTTP 502 (422 ou status da Whapi). UltraMSG: só `tel:`.
- **Opcionais implementados (2026-09-07, código; live PENDENTE):** `forwardMessage` (POST `/messages/{MessageID}`), `checkPhones` (POST `/contacts`), `getLoginQr` (GET `/users/login/image` → dataURI). Testes em `tests/whapiOptionalEndpoints.test.js`.
  - **Fiação HTTP (aditiva, provider-aware):** `getLoginQr` → `GET /integrations/whatsapp/instances/:id/qrcode` (substituiu o 501; formato UltraMSG). `checkPhones` → **novo** `POST /integrations/whatsapp/instances/:id/check-phones` `{ phones:[], forceCheck? }` → `{ total, validCount, invalidCount, results:[{input,exists,waId}] }`; provider sem `checkPhones` → 501; **não** toca o loop de disparo. `forwardMessage` → **fiado (2026-09-07)** no `forwardController` como fast-path com fallback: só encaminha nativo quando `provider.forwardMessage` existe (Whapi), a origem tem `whatsapp_id` real E é da MESMA instância; caso contrário (UltraMSG, id ausente, instância diferente, ou falha do nativo) mantém a cópia atual. Preserva o selo "Encaminhada" e evita duplicar. Testes em `tests/whapiForwardNative.test.js` (função exposta via `_test`).
- **Lote de endpoints extras (2026-09-07, código+testes; live PENDENTE):** adapter Whapi ganhou (paths confirmados no OpenAPI):
  - `pinMessage` POST `/messages/{id}/pin` `{time:day|week|month}`; `starMessage` PUT `/messages/{id}/star` `{starred}`; `markMessageAsPlayed` PUT `/messages/{id}/played`.
  - `patchChat` PATCH `/chats/{id}` `{pin?,mute_until?,mark_unread?,ephemeral?}` (+ atalhos `pinChat`/`muteChat`).
  - `getContactAbout` GET `/contacts/{id}/about`; `addContact` PUT `/contacts` `{phone,name}`; `getIdByLid` GET `/contacts/ids/{lid}`; `getLidById` GET `/contacts/lids/{id}`.
  - **Lote doc Contacts/Messages (2026-09-07, adapter-only):** `checkExist` HEAD `/contacts/{id}`; `editContact` PATCH `/contacts/{id}` `{name}`; `deleteContact` DELETE `/contacts/{id}`; `getLidByIds` GET `/contacts/lids?ContactIDList=`; `sendGif` POST `/messages/gif`; `sendShortVideo`/`sendPtv` POST `/messages/short`; `sendLiveLocation` POST `/messages/live_location`. Testes: `tests/whapiDocEndpoints.test.js`. **Não** fiados em lista/thread/composer.
  - `getLoginCode` GET `/users/login/{phone}` → `{code}` (pareamento sem QR) → fiado em **novo** `POST /integrations/whatsapp/instances/:id/phone-code` (só Whapi; UltraMSG segue em `/connect/phone-code`).
  - `sendLink` melhorado: usa POST `/messages/link_preview` (card com título/mídia) quando há título; senão texto simples (que já previa a URL); fallback resiliente a texto.
  - Testes: `tests/whapiExtraEndpoints.test.js` (14). Todos exportados via `getProvider({provider}).*`. **Adapter-only** (exceto phone-code fiado); pin/star/patchChat/about/addContact aguardam UI/menu-bolha para consumo.
- **Homologação live texto (CONFIRMADO 2026-09-04):** empresa `30`, instância `30`, canal `NEBULA-AER3B`. Atendimento enviou/recebeu texto (conversa Otavio, ACK/ticks). Mídia/delete/edit/sync/disparo Whapi: código real, homologação live **PENDENTE**. Rotacionar JWT/Bearer/webhook token (vazaram na sessão).
- **Pronto de código quando:** testes Whapi + gate UltraMSG verdes. Live só com autorização.

### Fase C — painel conexão Whapi (health/QR pairing) + UI mínima cadastro — **parcial 2026-09-04**

**Feito (backend, sem PATCH live, sem UI):**
- `configureWebhooks` Whapi: `PATCH https://gate.whapi.cloud/settings` com `{ webhooks: [{ url: APP_URL/webhooks/whapi, mode: 'body', events: messages post/put/patch/delete + statuses post/put, headers: { X-Webhook-Token: WHATSAPP_WEBHOOK_TOKEN } }] }`. Recusa se o token de webhook estiver ausente. Não dispara send-guard.
- `POST /integrations/whatsapp/instances/:id/configure-webhooks` e o company-level `POST .../configure-webhooks` roteiam pelo provider da instância. Company-level: **UltraMSG primeiro**; Whapi só se a empresa não tiver default UltraMSG.
- `GET /instances/:id/status` em instância Whapi chama `GET /health` do adapter (não o QR/status UltraMSG).
- `GET /instances/:id/qrcode` em instância Whapi (2026-09-07): chama `getLoginQr` (`GET /users/login/image`) e devolve `{ imageBase64, qrBase64, dataUri }` no **mesmo formato do UltraMSG** (base64 cru; front prefixa `data:`). Se não houver QR, consulta `getConnectionStatus`: canal em AUTH → `{ alreadyConnected:true }`; senão 502 com erro claro. `POST .../restart` Whapi segue **501** (sessão gerida pelo canal). Caminho UltraMSG intocado.
- HTTP Whapi ganhou `PATCH` (`skipSendGuard` em settings) e `getBinary` (leitura de bytes p/ o QR).

**Ainda falta (C restante):** homologação live do QR/pairing (PENDENTE). UI SaaS **2026-09-07:** aba Configurações `?tab=whapi` consulta health na lista (`GET /health?wakeup=true`, `AUTH`/`code 4` = conectado), auto-seleciona a instância e gera QR se precisar. `POST /instances/provision-whapi` cria o canal via Partner (`PUT manager.whapi.cloud/channels`) — o usuário **não** cola Channel ID/token. Cadastro manual ficou em “avançado”. Passkeys Chrome/NID **fora**.

Health: `getConnectionStatus` manda `wakeup=true` por padrão (canal adormecido deixava o painel em “Desconectado”). `wakeup:false` só em checagens que não devem acordar o canal.

Partner (CONFIRMADO na doc oficial): Bearer `WHAPI_PARTNER_TOKEN`; body `{ name, projectId }`; resposta `{ id, token, apiUrl }`. Token do canal **não** volta no JSON da API ZapERP. Sem Partner configurado → `503` `WHAPI_PARTNER_OFF`. Idempotente se a empresa já tem instância Whapi.

**Pronto de C quando:** criar instância Whapi pela UI, ver health, configurar webhook, sem quebrar fluxo UltraMSG.

### Homologação send/receive (o que ainda impede o teste ao vivo)

Ordem obrigatória (não inverter):

1. **Migration** `20260904120000_whatsapp_instances_provider_whapi.sql` no banco (sem ela o INSERT `provider='whapi'` cai na CHECK).
2. **Deploy** deste código na VPS (`POST /webhooks/whapi` não existe na API antiga).
3. **Cadastrar instância** `POST /integrations/whatsapp/instances` com `{ provider: 'whapi', instance_id: 'NEBULA-AER3B', instance_token: '<Bearer do canal>', nome: 'Whapi teste' }` (`channel_id` também vale). **Não** enviar `is_default: true` se a empresa já tem UltraMSG default. Preferir empresa de teste. Não cadastrar o **mesmo número** nas duas APIs ao mesmo tempo.
4. **Apontar webhook** `POST /integrations/whatsapp/instances/:id/configure-webhooks` (exige `APP_URL` + `WHATSAPP_WEBHOOK_TOKEN`). Ou no painel Whapi: URL `{APP_URL}/webhooks/whapi`, header `X-Webhook-Token`, **sem** `?token=`.
5. **Conversar** numa conversa cujo `whatsapp_instance_id` é essa instância (senão o chat envia pela UltraMSG).
6. Enviar texto no CRM → adapter `POST /messages/text`. Receber no celular → Whapi POST `/webhooks/whapi` → `receberZapi`. Eco `from_me` também entra no pipeline (unread 0). ACK em `statuses[]`.
7. Rotacionar token do canal **depois**.

**Não feito nesta sessão (precisa autorização explícita):** aplicar migration, PATCH live no canal, deploy, commit/push, enviar WhatsApp real.

### Fase D — sync contatos/grupos/histórico — **EXECUTADA 2026-09-04 (código; live PENDENTE)**
- `getContacts` GET `/contacts` (paginação count/offset) → `{ data, hasMore, rawCount }` via `agendaContactFields`.
- **2026-09-16:** o sync de agenda **não** usa mais `resolveCompanyWhatsappProvider` (prefere UltraMSG no company-level). `resolveContactSyncInstance` escolhe a Whapi quando ela existe, passa `whatsappInstanceId`, aceita `pushname`/`saved:false` no mapper Whapi e para em 2500 únicos. Ver [25-SINCRONIZACAO](25-SINCRONIZACAO-MANUAL-CONTATOS.md) e [18 §27](18-ANTI-PADROES-E-ARMADILHAS.md).
- `getChats` GET `/chats`; `getGroups` GET `/groups`; `getGroup` GET `/groups/{id}`.
- `getChatMessages` GET `/messages/list/{ChatID}` mapeado para o formato que `oldMessagesSyncService` já lê (`from_me`, `text.body`, `image.link`).
- Foto no atendimento: `syncUltraMsgContact` em provider Whapi chama `GET /contacts/{id}/profile` **mesmo sem** o contato na agenda (`getContactMetadata` nulo). UltraMSG segue exigindo metadata antes da imagem. Novo contato e abrir conversa passam `whatsapp_instance_id`. Inbound `@lid` não é mais convertido em dígitos de telefone.
- `getProfilePicture` GET `/contacts/{digits}/profile` (`icon_full`); grupo via GET `/groups/{id}`.
- Callers de sync (`oldMessagesSyncService`, `contactSyncService`, `ultramsgContactsSyncService`, `ultramsgGroupsSyncService`, `syncFotosProgressivaService`) passam `getProvider({ provider })` por instância/empresa. Default continua ultramsg.
- `getEmpresaWhatsappConfig` (legado UltraMSG / default `provider=ultramsg`) é ignorado quando o provider da empresa/instância é Whapi — **CONFIRMADO 2026-09-05**: o gate existia em grupos/chats e **faltava** em `syncUltraMsgContact`, `contactSyncService`, `ultramsgContactsSyncService` e `POST /chats` sync de agenda. Sem isso, empresa só-Whapi (ex. instância 30) falhava com "sem instância" mesmo com o adapter Whapi roteado.
- `resolveConversationWhatsappInstance` **não** chama mais `getDefaultWhatsappInstance` primeiro. Essa função filtra `provider=ultramsg` e, se vazio, cai em `empresa_zapi` **mesmo com linha Whapi na mesma empresa**. Agora: lista `whatsapp_instances` da empresa → `is_default` ou única ativa (qualquer provider) → só então legado se **zero** ativas. Teste: `tests/conversationAddressInstance.test.js`.
- **Auto-sync de grupos/chats ao conectar (2026-10-28):** o auto-sync que o UltraMSG dispara em `ultramsgIntegrationService.getStatus` (transição desconectado→conectado) **nunca rodava para Whapi** — o controller importa `getStatus` só do serviço UltraMSG, que num canal Whapi não reporta "connected". Resultado: canal Whapi **não importava a lista de grupos**; grupos só surgiam por mensagem ao vivo (webhook cria `tipo:'grupo'`) ou ao abrir (`syncConversationGroupOnJoin`). Agora `persistWhapiHealth` (chokepoint de todo update de saúde Whapi: `getInstanceStatus`, `hydrateWhapiInstance`, logout) chama `maybeAutoSyncWhapiOnConnect`, que dispara `syncGroups`+`syncFromChats` em `setImmediate` na transição false→true. Transição detectada **por instância** (`${companyId}:${instanceId}`), throttle **por empresa** (10 min — o sync só recebe `company_id`, igual ao endpoint manual). Mapa em memória; após restart o 1º poll re-sincroniza (idempotente). Hook de teste `_test.maybeAutoSyncWhapiOnConnect` / `_test.resetWhapiAutoSyncState`; testes em `tests/whapiAutoSyncOnConnect.test.js`. OBS: `extractGroupFields` (em `ultramsgGroupsSyncService`) exige id `120…` → grupos de id legado `NNN-NNN@g.us` são pulados por `syncGroups`, mas `syncFromChats` (via `GET /chats`) os captura.

### Fase E — disparo/campanha na instância Whapi — **roteamento EXECUTADO 2026-09-04**
- `disparoSendService` e `disparoOptOutService` usam `getProvider({ provider })` da instância da campanha (`item.instancia_id`). Flags dry-run/live **não mudam**. Pasta `ultramsg/` intocada.
- Chatbot inbound, encerrar atendimento, alertas, jobs de inatividade, reconciliação pending e apagar mensagem também roteiam por instância.
- `editMessage` no adapter Whapi (POST `/messages/text` + `edit`) e **rota HTTP** `PATCH /chats/:id/mensagens/:mensagem_id` (`messageEditController.js`). Texto e **legenda** de imagem/vídeo/arquivo (não troca o arquivo; áudio/sticker/contato/localização recusados). Janela 15 min; só `direcao=out` do autor (admin pode editar outbound de outro). UltraMSG → 422 `EDIT_NOT_SUPPORTED` (adapter sem `editMessage`; pasta `ultramsg/` intocada). Nota interna edita só no CRM. Campos `mensagens.editada` / `editada_em` (migration `20260907220000_mensagens_editada.sql`, **não aplicada**). GET `/chats/:id` devolve `editada` + alias `editado`. Socket `mensagem_editada` inclui `texto`, `editado`, `editada_em`, `company_id`, `ultima_mensagem`. Webhook Whapi de edição inbound (cliente ou eco): `edited:true`, **`type:edit` (mobile)** ou **`action.type:edit`** (+ `messages_updates` com diff de texto) → `applyWhapiEditedMessage` atualiza a linha por `whatsapp_id` e emite o mesmo evento em tempo real.

---

## 7. Riscos de regressão na UltraMSG (meta: zero se `provider=ultramsg`)

| Vetor | Mitigação |
|---|---|
| `getProvider()` mudar retorno para callers atuais | no-arg e default **→ ultramsg**; teste trava isso |
| `jest.mock('../services/providers/ultramsg')` | path e shim intactos; whapi é outro path |
| `resolveConfig`/JID unificados | proibido; whapi tem `config.js`/`phones.js` próprios |
| Webhook UltraMSG afetado | rota, controller, resolver e alias `/webhooks/whatsapp` **não** tocados; whapi é rota nova |
| `normalizeProvider` rejeitar ultramsg | allowlist inclui ultramsg; desconhecido→ultramsg (não lança) |
| Migration inverter ordem | migration aplicada **antes** do deploy; sem ela, criar instância whapi falha na CHECK (não afeta ultramsg) |
| Disparo de produção | roteamento aditivo por `instancia_id`; `getProvider()` no-arg continua ultramsg; flags dry-run/live iguais |

---

## 8. Como testar sem atingir cliente

- **Jest, fetch mockado, sem token real, sem número de cliente.** Casos mínimos: default getProvider=ultramsg; provider='whapi' roteia whapi; isolamento empresa A×B; webhook whapi inbound + ACK; `sendText` Bearer+JSON; instância ultramsg não passa pelo adapter whapi; stub 501 não finge sucesso.
- **Gate obrigatório:** rodar as suites UltraMSG/webhook atuais (doc 21 §10 e doc 24 §6) — verdes.
- **MCP `user-whapi-mcp`** só para **inspecionar contrato** (`checkHealth` `wakeup:false`, `getChannelSettings` GET, schemas). **Proibido** `sendMessage*`, `updateChannelSettings`, `webhookTest`, login/QR via MCP.
- **Homologação live:** só com autorização explícita, tenant/número de teste, allowlist e teto. `PATCH /settings` (webhook) só em homologação.

---

## 9. O que NÃO fazer (anti-padrões desta tarefa)

- ❌ Editar/refatorar qualquer arquivo da UltraMSG (`providers/ultramsg*`, `webhookUltramsgController`, `ultramsgIntegrationController`/`Service`, rotas ultramsg, alias `/webhooks/whatsapp`).
- ❌ Apontar `/webhooks/whatsapp` para Whapi (é UltraMSG).
- ❌ Unificar adapter, JID, ou normalizador num "provider genérico".
- ❌ Inventar `referenceId` na Whapi; misturar id de fila numérico com wamid.
- ❌ MCP no runtime do adapter; send/settings via MCP.
- ❌ Fatiar/renomear/mover `receberZapi`/`statusZapi` (sem o mapa do doc 24).
- ❌ `company_id` de body/query; auth de webhook por `?token=`.
- ❌ Chamar UltraMSG por engano em sync/envio de instância whapi.
- ❌ Aplicar migration, commitar, pushar, deploy, mexer em `.env` de produção, enviar mensagem real, QR/restart/settings em canal de cliente.

---

## 10. Achados do código (CONFIRMADO nesta sessão)

### Auditoria de instâncias (2026-09-05) — o que estava certo vs o que quebrava

**Certo (código, não docs):**
- `getProvider({ provider })` no-arg → UltraMSG. Só `'whapi'` vai ao adapter Whapi.
- Envio texto/mídia/delete/retry/forward/disparo: `resolveConversationProvider(company_id, whatsappInstanceId)` → adapter. Conversa **com** `whatsapp_instance_id` Whapi usa Whapi (homologação texto 1:1 da empresa 30).
- Webhook `POST /webhooks/whapi` → `resolveWhapiWebhookCompany` injeta `provider='whapi'` + `whatsapp_instance_id` pelo `channel_id` (`getWhatsappInstanceByProviderInstanceId('whapi', …)`). `receberZapi` **não** re-resolve como ultramsg se o contexto já tem `company_id`.
- Adapter Whapi `resolveConfig` recusa instância que não seja `provider='whapi'`.
- Abrir conversa manual (`resolveWhatsappInstanceForManualAction`) já listava **todas** as instâncias ativas (não filtrava ultramsg) — 1 Whapi ativa é adotada.

**Bug real corrigido nesta sessão:**
- Conversa **sem** `whatsapp_instance_id` numa empresa só-Whapi: `getDefaultWhatsappInstance(company_id)` (default ultramsg) → vazio → `empresa_zapi` ou `null` → `resolveConversationProvider` caía em UltraMSG. Envio/delete/encerrar iam para o adapter errado. Inbound homologado mascarava isso porque o webhook já grava a instância 30.
- Enrichment de nome/foto (`syncUltraMsgContact`) exigia `getEmpresaWhatsappConfig` (só default UltraMSG) **depois** de já ter roteado o adapter Whapi → return null em empresa só-Whapi.

**Auditoria 2026-09-07 (código):**
- Adapter UltraMSG `resolveConfig` agora recusa `provider=whapi` (simétrico à guarda Whapi). Teste: `tests/ultramsgConfigGuard.test.js`.
- `toWhapiChatId` converte `@c.us` (UltraMSG) para `@s.whatsapp.net`. Teste: `tests/whapiPhones.test.js`.
- Webhook Whapi: `getWhatsappInstanceByProviderInstanceId(..., { allowLegacyFallback: false })` — não casa `empresa_zapi`.
- `GET /chats` status e debug-sync: empresa só-Whapi não cai mais no gate UltraMSG/`empresa_zapi`.
- Histórico (`resolveOldMessagesWhatsappInstanceId`) usa `pickInstanceForUnboundConversation` (não pega a primeira instância em empresa mista sem default).

---

- `services/providers/index.js` (14 linhas): `getProvider()` devolve sempre ultramsg. **Único ponto** a tornar consciente de `opts.provider`.
- **Todos os `getProvider()` são sem-argumento** (chat/config/ia/jobs/whatsappIntegration/webhookInbound). Trocar para `{ provider }` é aditivo e local — cada caller **já tem `whatsappInstanceId`/instância em escopo** (ex. `outboundController` linha 59/70).
- `whatsappInstanceService.getWhatsappInstanceByProviderInstanceId(provider, id)` **já filtra `.eq('provider', p)`** e trata `DUPLICATE_PROVIDER_INSTANCE`. Um resolver whapi só chama com `'whapi'`.
- `resolveWebhookCompany.js` está **hardcoded `'ultramsg'`** (não agnóstico) → resolver whapi **novo** (não editar o de ultramsg).
- `webhookBodyResolver`/`webhookLogger` são **agnósticos** → reusados na stack whapi. `requireWebhookToken` **não** é reusado: a Whapi tem `requireWhapiWebhookToken` dedicado (sem `?token=`, sem fallback por instanceId) — o compartilhado ficou intacto para o UltraMSG.
- CHECK atual: `whatsapp_instances_provider_chk CHECK (provider IN ('ultramsg'))` em `supabase/migrations/20260615000000_whatsapp_instances_phase1.sql`. Unique `(company_id, provider, instance_id)` já existe. Migration Whapi **escrita, não aplicada**.
- `webhookUltramsgController.handleWebhookUltramsg` é o **template exato** a espelhar: normaliza envelope → `webhookCoreController.statusZapi`/`receberZapi`.
- **MCP 2026-09-05:** canal `NEBULA-AER3B` status AUTH. Webhook do canal aponta para `POST /webhooks/whapi` (eventos `messages` post/put/patch/delete + `statuses` post/put). **Não** repetir token de header em logs/docs.
- Painel: `whatsappIntegrationController` roteia status/QR/restart/configure-webhooks **por instância**. QR Whapi = `getLoginQr` (PNG + fallback JSON). Restart Whapi = 501. Logout Whapi = `POST /instances/:id/logout`. Company-level configure-webhooks = UltraMSG primeiro.

---

## 11. Inventário MCP Whapi × adapter ZapERP (2026-09-05)

MCP `user-whapi-mcp`: **187 tools**. O CRM **não** precisa de todos. Critério: paridade com o que o ZapERP já faz via UltraMSG (`services/providers/ultramsg/index.js`).

### Implantado no adapter (HTTP real, não stub)

| ZapERP | MCP / HTTP Whapi |
|---|---|
| `sendText` (+ `edit` / `quoted`) | `sendMessageText` POST `/messages/text` |
| `sendImage` `sendVideo` `sendFile` `sendAudio` `sendVoice` `sendSticker` | `sendMessageImage/Video/Document/Audio/Voice/Sticker` |
| `sendLink` | `sendMessageLinkPreview` (via texto/link) |
| `sendContact` `sendLocation` | `sendMessageContact` `sendMessageLocation` |
| `sendReaction` `removeReaction` | `reactToMessage` `removeReactFromMessage` |
| `deleteMessage` `markMessageAsRead` `getMessages` | `deleteMessage` `markMessageAsRead` `getMessages`/`getMessage` |
| `getChatMessages` | `getMessagesByChatID` GET `/messages/list/{ChatID}` |
| `archiveChat` `readChat` `deleteChat` `getChats` | `archiveChat` `patchChat` `deleteChat` `getChats` |
| `getContacts` `getContactMetadata` `getProfilePicture` | `getContacts` `getContact` `getContactProfile` |
| `getGroups` `getGroup` | `getGroups` `getGroup` |
| `createGroup` `updateGroupInfo` `leaveGroup` `updateGroupSetting` | `createGroup` `updateGroupInfo` `leaveGroup` `updateGroupSetting` |
| `getGroupInvite` `revokeGroupInvite` `sendGroupInvite` `acceptGroupInvite` | `getGroupInvite` `revokeGroupInvite` `sendGroupInvite` `acceptGroupInvite` |
| `addGroupParticipant` `removeGroupParticipant` `promoteToGroupAdmin` `demoteGroupAdmin` | mesmos nomes MCP |
| `getGroupIcon` `setGroupIcon` `deleteGroupIcon` | `getGroupIcon` `setGroupIcon` `deleteGroupIcon` |
| `getGroupApplicationsList` `approveGroupApplication` `rejectGroupApplication` | `getGroupApplicationsList` / approve / reject |
| `uploadMedia` | `uploadMedia` POST `/media` |
| `getConnectionStatus` | `checkHealth` GET `/health` |
| `configureWebhooks` | `updateChannelSettings` PATCH `/settings` |
| `updateProfileName/Picture/Description` | `updateUserProfile` PATCH `/users/profile` |

Webhook inbound: texto, from_me, ACK, mídia `link`, reação `action`, edit, location, contact. Deleted inbound é ignorado (igual UltraMSG).

Vários contatos de uma vez chegam como `type: contact_list` com `contact_list.list[{ name, vcard }]`. O normalizador transforma isso em `type: contact` + `contacts[]`; o pipeline grava `contact_meta.contatos` para o cartão “Nome e N outro contato” / “Ver todos”. Contato único continua `type: contact`.

### Stub 501 / não existe no CRM

| Adapter | MCP equivalente | Precisa no ZapERP? |
|---|---|---|
| `sendCall` | `makeCall` POST `/calls/outgoing` | Sim — toque de atenção no Ligar (Whapi); conversa de voz é `tel:` no telefone; UltraMSG não tem makeCall |
| `clearChatMessages` `clearMessages` `resendBy*` `getMessagesStatistics` | não há equivalente 1:1 | Não — UltraMSG-only |

**Implementados 2026-09-07 (saíram do 501):** `getLoginQr` (`loginUserImage`), `forwardMessage`, `checkPhones` — ver §Fase D e `tests/whapiOptionalEndpoints.test.js`. Código pronto; falta ligar a controller/UI e homologar ao vivo.

### Existe no MCP, **não** implantado — só se o produto pedir

**Atendimento (gap vs canal, não vs UltraMSG):** `commentMessage`; `getPresence`. (`patchChat`/`starMessage`/`pinMessage`/`markMessageAsPlayed`/`checkExist`/`getLidById`/`getIdByLid`/`getLidByIds`/`addContact`/`editContact`/`deleteContact` já no adapter — UI/menu ainda PENDENTE salvo o que já está fiado.)

**Envio extra (WhatsApp tem, CRM não usa):** `sendMessagePoll` `sendMessageQuiz` `sendMessageQuestion` `sendMessageCarousel` `sendMessageContactList` `sendMediaMessage` (multipart). `sendGif`/`sendShortVideo`/`sendLiveLocation` e `sendInteractive` estão no adapter; composer do atendimento **não** os dispara ainda.

**Fora de escopo CRM (não implantar sem pedido):** stories, newsletters/canais, comunidades, catálogo/produtos/coleções, labels Business, bots, `createCallEvent`/`createGroupCallLink`, login/logout/reset settings. **Agrupamento admin (criar/editar grupo, participantes, convite, foto, solicitações) está no CRM** — adapter `whapi/groups.js` + rotas `GET/PUT /chats/:id/grupo*` e `POST /chats/grupos`. Blacklist **já no adapter** (`blockContact`/`unblockContact`/`getBlacklist`) — ver §26.2. `makeCall` **está** fiado no botão Ligar.

Webhook (atualizado 2026-10-19): `WHAPI_WEBHOOK_EVENTS` assina **messages** (post/put/patch/delete), **statuses** (post/put), **presences** (post) e **`chats` método `delete`** — este último é o aviso de "conversa apagada no celular", tratado em `applyWhapiRemovedChats` → doc [34](34-SINCRONIZACAO-EXCLUSAO-CONVERSA.md). `chats.post`/`chats.patch`, contacts, groups, calls, labels e service continuam **sem assinatura e sem consumidor** — não tratar antes de assinar. Canal já configurado só passa a receber `chats.delete` depois de rodar `POST /integrations/whatsapp/instances/:id/configure-webhooks`.

Homologação live ainda pendente além de texto 1:1: mídia, delete, edit, sync, disparo.

---

## 26. Recursos de valor (além de paridade) — presença + block no opt-out (2026-09-07)

Implementados (adapter + gancho, **sem frontend**, UltraMSG intocável). Contrato confirmado via MCP.

### 26.1 Presença "digitando…" — UX humana no atendimento
- Adapter `services/providers/whapi/presence.js`:
  - `sendPresence(phone, presence, { companyId, whatsappInstanceId, delay })` → `PUT /presences/{EntryID}` `{ presence, delay? }`. Presenças de chat: `typing | recording | paused` (validado; inválido = no-op). `delay` clampado 0–25s. `skipSendGuard` (sinal leve, não consome rate de envio).
  - `setMePresence('online'|'offline', opts)` → `PUT /presences/me`.
- Gancho: `controllers/chat/textMessageController.js` dispara `provider.sendPresence(..., 'typing')` **fire-and-forget e guardado** (`typeof provider.sendPresence === 'function'`) logo antes do envio de texto/link. UltraMSG não tem `sendPresence` → no-op. Nunca bloqueia nem faz throw no envio real.
- Envs: `WHAPI_TYPING_INDICATOR_ENABLED` (default `true`), `WHAPI_TYPING_INDICATOR_DELAY_S` (default `3`).

### 26.2 Blacklist / bloquear no opt-out — efeito real do opt-out
- Adapter `services/providers/whapi/blacklist.js`: `blockContact` (`PUT /blacklist/{id}`), `unblockContact` (`DELETE /blacklist/{id}`), `getBlacklist` (`GET /blacklist`). Retorno `{ ok, error? }` / array.
- Gancho: `services/disparoOptOutService.js` → `bloquearContatoNoWhatsapp()` chamado em `processInboundOptOut` (fluxo vivo via `webhookInbound/disparoInbound.js`). Gate triplo, **opt-in e seguro**:
  1. env `WHAPI_OPTOUT_BLOCK_ENABLED` (**default `false`** — sem ele, comportamento idêntico ao de hoje: opt-out só registra exclusão no CRM);
  2. `getDisparoFlags().canSendLive` (dry-run **nunca** bloqueia);
  3. provider suporta `blockContact` (Whapi sim; UltraMSG não → no-op).
  - `processInboundOptOut` agora retorna também `{ blocked, blockReason }`.
- **Ressalva de produto:** bloquear impede TODA comunicação (não só marketing) — por isso é opt-in por env. Um flag por empresa em `disparo_empresa_config` (coluna nova + migration) é o refino futuro se quiser granularidade por tenant.

### 26.3 Não implementado (planejar à parte)
- **Mensagens interativas** (`POST /messages/interactive` — botões/listas): maior valor, mas é feature completa (backend + frontend + normalização de resposta no webhook). Planejar em doc próprio.
- **Labels** Business (`/labels` + associação a chat): integrar com o sistema de tags/kanban existente. Depois.

### 26.4 Testes / gate
`tests/whapiPresenceBlacklist.test.js` (10) + `tests/disparoOptOutBlock.test.js` (5). Suite completa **152 suites / 1568 testes verdes**. Regressão zero.
Homologação live pendente (presença e block ainda não exercidos contra canal real).

### 26.5 Certificação das telas da doc Whapi (Contacts / Messages / Blacklist) — 2026-09-07

Todos no adapter `getProvider({ provider: 'whapi' })`. Homologação live **PENDENTE**. Composer/lista **não** ganhos de UI neste lote.

| Doc | Método HTTP | Path Whapi | Adapter |
|---|---|---|---|
| Get contacts | GET | `/contacts` | `getContacts` |
| Check phones | POST | `/contacts` `{contacts}` | `checkPhones` |
| Get contact | GET | `/contacts/{id}` | `getContactMetadata` |
| Add contact | PUT | `/contacts` | `addContact` |
| Send contact | POST | `/messages/contact` | `sendContact` |
| Check exist | HEAD | `/contacts/{id}` | `checkExist` |
| Get LIDs by IDs | GET | `/contacts/lids?ContactIDList=` | `getLidByIds` |
| Edit contact | PATCH | `/contacts/{id}` `{name}` | `editContact` |
| Get LID by ID | GET | `/contacts/lids/{id}` | `getLidById` |
| Delete contact | DELETE | `/contacts/{id}` | `deleteContact` |
| Get contact about | GET | `/contacts/{id}/about` | `getContactAbout` |
| Get ID by LID | GET | `/contacts/ids/{lid}` | `getIdByLid` |
| Get messages by chat ID | GET | `/messages/list/{ChatID}` | `getChatMessages` |
| Send text | POST | `/messages/text` | `sendText` |
| Send image/video/audio/voice/document | POST | `/messages/{image\|video\|audio\|voice\|document}` | `sendImage`/`sendVideo`/`sendAudio`/`sendVoice`/`sendFile` |
| Send GIF | POST | `/messages/gif` | `sendGif` |
| Send short/PTV | POST | `/messages/short` | `sendShortVideo` (`sendPtv`) |
| Send link preview | POST | `/messages/link_preview` | `sendLink` (com título) |
| Send location | POST | `/messages/location` | `sendLocation` |
| Send live location | POST | `/messages/live_location` | `sendLiveLocation` |
| Send contact | POST | `/messages/contact` | `sendContact` |
| Add/remove/get blacklist | PUT/DELETE/GET | `/blacklist` `/blacklist/{id}` | `blockContact` `unblockContact` `getBlacklist` |

Testes: `tests/whapiDocEndpoints.test.js`. `HEAD` em `http.js` (sem corpo, sem send-guard). HEAD/PATCH/DELETE de contato usam `skipSendGuard` (não enviam WhatsApp).

### 26.6 Certificação Media / Users / Channel (doc Whapi) — 2026-09-07

Adapter-only (`getProvider({ provider: 'whapi' })`). Homologação live **PENDENTE**. `DELETE /settings` exige `confirm:true` (apaga webhooks). UltraMSG / lista / thread / composer **intocados**.

| Doc | Método HTTP | Path Whapi | Adapter |
|---|---|---|---|
| Upload media | POST | `/media` | `uploadMedia` |
| Get media files | GET | `/media` | `getMediaFiles` |
| Get media | GET | `/media/{MediaID}` | `getMedia` |
| Delete media | DELETE | `/media/{MediaID}` | `deleteMedia` |
| Login QR-base64 | GET | `/users/login` | `getLoginQrBase64` (o painel usa `getLoginQr` = PNG + fallback) |
| Login QR-image | GET | `/users/login/image` | `getLoginQr` |
| Login QR-rowdata | GET | `/users/login/rowdata` | `getLoginQrRowData` |
| Auth code | GET | `/users/login/{phone}` | `getLoginCode` |
| Logout | POST | `/users/logout` | `logoutUser` |
| User info | GET | `/users/profile` | `getUserProfile` |
| Get profile | GET | `/contacts/{id}/profile` | `getContactProfile` (`getProfilePicture` já usava este path) |
| Update user info | PATCH | `/users/profile` | `updateUserProfile` (+ atalhos name/icon/about) |
| Registration date | GET | `/users/account/registration_date` | `getAccountRegistrationDate` |
| Get username | GET | `/users/username` | `getUsername` |
| Set username | PATCH | `/users/username` | `setUsername` |
| Health & launch | GET | `/health?wakeup=true` | `getConnectionStatus` |
| Get settings | GET | `/settings` | `getChannelSettings` |
| Reset settings | DELETE | `/settings` | `resetChannelSettings` (`confirm:true`) |
| Update settings | PATCH | `/settings` | `updateChannelSettings` (campos omitidos inalterados; `configureWebhooks` continua o caminho do produto) |
| Allowed events | GET | `/settings/events` | `getAllowedEvents` |
| Test webhook | POST | `/settings/webhook_test` | `testWebhook` |
| Get limits | GET | `/limits` | `getLimits` (HTTP 204 = sem limite) |

Testes: `tests/whapiMediaUsersChannel.test.js`.

---

## 27. Mensagens interativas — BACKEND executado + plano do frontend (2026-09-07)

Feature classificada como "completa (backend+frontend)". **Backend feito**; frontend do compositor = plano à parte (abaixo).

### 27.1 Envio (feito)
- `services/providers/whapi/send.js` → `sendInteractive(phone, payload, opts)` → `POST /messages/interactive`.
  - `payload`: `{ type:'button'|'list'|'product', body, header?, footer?, action }`. `body/header/footer` aceitam string ou `{text}`. Valida type/body/action antes de chamar a API (não finge sucesso). Retorna `{ ok, messageId, error }` (objeto, como sendText). `applyQuoted` suportado.
  - Exportado no `whapi/index.js` como `sendInteractive`. UltraMSG **não** ganhou o método → chamadas só fazem sentido via `getProvider({ provider:'whapi' })`.
  - Contrato MCP `sendMessageInteractive`: `button` → `action.buttons[{type:quick_reply|url|call|copy, title, id}]`; `list` → `action.list.sections[].rows[]` + `action.label`. **Ressalva do provedor:** botões no WhatsApp são instáveis (aviso oficial Whapi). Polls (`/messages/poll`) são a alternativa recomendada por eles — não implementado (fora do pedido).

### 27.2 Resposta inbound (feito — o pedaço que automatiza triagem)
- `controllers/webhookWhapiController.js` → `extractInteractiveReply(m)` lê `m.reply`/`m.interactive` (`buttons_reply`/`list_reply`/`button_reply`) → `{ id, title, description }`.
- `normalizeWhapiMessageToInternal`: `type` `reply`/`interactive` → **internalType `chat`**, `body`/`text.message` = título escolhido (a URA/chatbot trata como resposta digitada), e carrega `interactiveReplyId`/`interactiveReplyTitle` para casamento exato futuro.
- **PENDENTE (homologação live):** confirmar o shape exato do inbound de resposta (buttons_reply vs button_reply, campo do id). O extractor tolera as variações conhecidas; ajustar se o canal real divergir.

### 27.3 Frontend — PLANO À PARTE (não implementado)
Zona sensível (composer/scroll/teclado — não tocar às cegas). Escopo mínimo sugerido, isolado do fluxo de texto atual:
1. **Autoria (opcional, fase 2):** um botão "Enviar menu" no composer que abre um modal para montar botões/lista (título + até 3 botões, ou seções/linhas). Enviar via novo endpoint backend `POST /chats/:id/interactive` (a criar) que chama `getProvider({provider}).sendInteractive`. NÃO alterar o envio de texto.
2. **Exibição:** a mensagem interativa enviada aparece como bolha de texto normal (o `body.text` já vira o texto persistido) — no MVP não precisa render especial. A **resposta** do cliente já chega como texto normal (internalType chat) → aparece sem mudança de UI.
3. **Guarda:** feature só visível/possível quando a instância da conversa é `provider='whapi'` (checar via dado já existente `whatsapp_instance_id`/provider). UltraMSG não expõe o botão.
Ordem recomendada: exibição já funciona de graça; só a **autoria** (modal + endpoint) é trabalho real. Sizing: ~1 endpoint backend + 1 modal frontend, sem tocar lista/thread/scroll.

### 27.4 Testes / gate
`tests/whapiInteractive.test.js` (7): envio botão/lista, validação sem chamar API, `extractInteractiveReply` (buttons_reply/list_reply), resposta→inbound chat, mensagem normal sem campos interativos. Suite completa **1575 testes verdes**. Regressão zero.

### 27.5 Labels (ainda não implementado — próximo da lista de valor)
`GET/POST /labels` + associação a chat (`addLabelAssociation`/`deleteLabelAssociation`/`getLabelAssociations` no MCP). Casar com o sistema de tags/kanban existente do CRM. Fica para a próxima rodada de valor.

---

## 28. Auditoria pesada de certificação (2026-09-08)

Varredura completa da integração Whapi. **Resultado: correta e funcional.** Suite **158 suites / 1628 testes verdes**.

### 28.1 Verificado (sem achados)
- **Integridade de contrato:** `whapi/index.js` exporta 114 chaves; **nenhum export aponta para função inexistente** (script de integridade) — sem risco de `undefined` no contrato do provider (o tipo de bug de modularização já visto nesta base).
- **`node --check`** em toda a pasta `whapi/` + controllers/middleware/rotas: OK.
- **Segurança:** nenhum endpoint Whapi embute token na URL/query (tudo via `Authorization: Bearer` no header — `withAuth`); token mascarado em log; `getBinary` idem. `configureWebhooks`/`updateChannelSettings`/`resetChannelSettings` só são chamados por handlers HTTP explícitos (nunca no boot); `resetChannelSettings` exige `confirm:true`.
- **Roteamento:** `getProvider()` sem args continua UltraMSG (invariante); disparo não usa `getProvider()` sem args; ganchos provider-aware (`typeof provider.X === 'function'`) tornam UltraMSG no-op para presença/block.
- **Sem chamadas http sem `await`** na pasta whapi; `partner.js` sem efeito colateral no load.
- **Ganchos intactos** após merges: presença no `textMessageController` (fire-and-forget guardado) e block no `disparoOptOutService` (gate triplo).
- **Dispatch inbound:** resposta interativa (`type:reply|interactive`) normaliza para `chat` e chega ao `receberZapi` (teste e2e no controller) — não é descartada.

### 28.2 Melhoria aplicada (aditiva, não muda entrada válida)
- `send.sendInteractive`: `asTextObj` agora faz **trim consistente** (string e `{text}`) e rejeita vazio; validação nova `interactiveActionMatchesType` — `button`→`buttons[]` não-vazio, `list`→`list`, `product`→`product`. Erro claro **antes** de gastar chamada de API. Testes: `whapiInteractive.test.js` (12 no total).

### 28.3 A confirmar em homologação live (não é bug — falta de tráfego real)
- Shape exato do inbound de resposta interativa (`buttons_reply` vs `button_reply`, campo do id) — o extractor tolera as variações conhecidas.
- Eco `fromMe` de uma mensagem interativa **enviada** (o menu em si): normaliza como texto (body do menu) e reconcilia por `whatsapp_id` — verificar cosmético do balão no canal real.

---

## 29. Enquetes (Polls) + voto inbound — EXECUTADO (2026-09-08)

Alternativa ESTÁVEL aos botões interativos (a própria Whapi recomenda polls; interactive é instável).

### 29.1 Envio (feito)
- `services/providers/whapi/send.js` → `sendPoll(phone, { title, options[], count }, opts)` → `POST /messages/poll` `{ to, title, options, count }`.
  - `count`: 1 = escolha única (**default**, ideal p/ triagem), 0 = múltipla.
  - Valida `title` e ≥2 opções distintas; dedup + trim; cap 12 opções. Retorna `{ ok, messageId, error }` (objeto). Exportado no `index.js` como `sendPoll`.
  - Contrato via MCP `sendMessagePoll` (to, title, options, count) — confirmado 2026-09-04.

### 29.2 Voto inbound (feito — automatiza triagem)
- `controllers/webhookWhapiController.js`: `extractPollVote(m)` lê `m.action` (type `vote`) → `{ target, options[] }`. O guard `type==='action'` agora **não descarta** votos (`isPollVote`).
- Voto → **internalType `chat`**, `body` = opção(ões) escolhida(s) (a URA trata como resposta digitada); campos `pollVoteTarget`/`pollVoteOptions` p/ uso futuro. Sem opção legível → placeholder `(voto na enquete)` (nunca inbound vazio).
- **CONFIRMADO live 2026-09-08:** Whapi manda `action.votes` como **SHA-256 base64** do texto da opção (não o texto). `helpers/pollVoteResolve.js` mapeia hash→label via `reply_meta.poll.options` / `option_ids` / `results`. `enrichNormalizedPollVote` + `messages_updates` (poll patch) atualizam a bolha (`last_vote`, `results`) e emitem `mensagem_editada` (`editada:false` + `reply_meta`) em tempo real.

### 29.3 Testes / gate
`tests/whapiPoll.test.js` (7): envio (count 1/0, dedup, validação), `extractPollVote`, voto→inbound chat, placeholder, action não-voto ignorada. Suite completa **1635 testes verdes**. Regressão zero.

---

## 30. Backlog de endpoints de valor — PENDENTE de reconfirmação de contrato (MCP)

O `whapi-mcp` caiu (CONNECT_TIMEOUT) em 2026-09-08 e **voltou em 2026-09-08** — os 🥇 foram confirmados via OpenAPI + MCP e **implementados** (ver §31). Os demais seguem pendentes de reconfirmação de contrato antes de codar (disciplina: confirmar path/body no OpenAPI/MCP antes de escrever).

| Prioridade | Item | Escopo | A confirmar via MCP |
|---|---|---|---|
| ✅ 🥇 | **Limites anti-ban** `getNewChatLimit` / `getReachoutTimelock` | **FEITO (§31)** — adapter read-only + gate opt-in no worker | — |
| ✅ 🥇 | **Labels** `getLabels`/`createLabel`/`renameLabel`/`deleteLabel` + associações (`/labels/{id}/{chatId}`) | **FEITO (§31)** — adapter + rotas `/labels/whatsapp` | — |
| ✅ 🥈 | **Presença do contato** `getPresence`/`subscribePresence` | **FEITO (§32)** — adapter + evento `presences` no webhook + socket `presenca_contato` | — |
| ✅ 🥈 | **Perfil Business** `getBusinessProfile`/`editBusinessProfile` | **FEITO (§32)** — adapter + rotas instance-scoped | — |
| ✅ 🥈 | Quiz/Pergunta `sendMessageQuiz`/`sendMessageQuestion`; `getChat` (1 chat) | **FEITO (§32)** — adapter (quiz/question adapter-only; getChat + rota) | — |
| 🥉 | Comércio (catalog/products/orders), Stories/Status, Comunidades, Newsletters, Eventos | condicional ao roadmap | — |

⛔ Pular: `makeCall`/`createCallEvent` (instável), variantes extras de login/passkey (já há QR+pairing+code), `getAccountRegistrationDate` (cosmético).

---

## 31. Limites anti-ban + Labels Business — EXECUTADO (2026-09-08)

Os dois 🥇 do §30. Paths/shapes confirmados no OpenAPI Whapi + MCP. **Adapter + wiring; homologação live PENDENTE.** UltraMSG intocável (não tem esses métodos → no-op / 501). Enquetes (§29) já estavam prontas.

### 31.1 Limites anti-ban (read-only) — freia antes de queimar o número
- **Adapter** `services/providers/whapi/limits.js`:
  - `getNewChatLimit(opts)` → `GET /business/limits/new_chat`. Mapeia `is_capped`/`cap_status` (`none|first_warning|second_warning|capped`), `quota_limit/used/remaining`, `cycle_end_at`. Retorna `{ ok, capped, capStatus, quotaRemaining, cycleEndAt, data }`. HTTP 204 = sem cap (não é erro).
  - `getReachoutTimelock(opts)` → `GET /business/limits/reachout_timelock`. `{ ok, restricted, restrictedUntil, restrictionType }`.
  - Diferentes de `channel.getLimits` (`GET /limits`, limite genérico do canal — já existia).
- **Gate no worker de campanha** `services/disparoAntibanGuardService.js` + `workers/disparoWorker.js`:
  - `avaliarAntiban({ companyId, instanciaId })` roda no worker **só em envio live**, logo após o gate de `podeEnviarAgora` e antes do send. Se restrito/capado → `adiarItem(proxima_tentativa_em = restricted_until|cycle_end_at)` + emite `LIMITE_ATINGIDO` `{ antiban:true }` (mesmo caminho do rate-limit; **não** falha o item).
  - **Opt-in**: env `WHAPI_ANTIBAN_GATE_ENABLED` (**default false** — sem ele, comportamento idêntico ao de hoje). Cache por instância `WHAPI_ANTIBAN_CACHE_TTL_MS` (default 60s) p/ não martelar a API.
  - **Provider-aware**: só age se o adapter tem os métodos (Whapi). UltraMSG → no-op. **Fail-open**: erro de leitura libera o envio (a guarda existe p/ frear em risco reportado, não p/ travar por instabilidade).

### 31.2 Labels do WhatsApp Business — casam com tags/kanban
- **Adapter** `services/providers/whapi/labels.js`: `getLabels` (`GET /labels`), `createLabel` (`POST /labels {id,name,color}`; valida as 20 cores oficiais + id 1-2 díg opcional), `renameLabel` (`PATCH /labels/{id}`), `deleteLabel` (`DELETE /labels/{id}`), `getLabelAssociations` (`GET /labels/{id}` → `{chats,messages}`), `addLabelAssociation`/`deleteLabelAssociation` (`POST`/`DELETE /labels/{id}/{ChatID}`; telefone → ChatID via `toWhapiChatId`). Tudo `skipSendGuard` (não dispara WhatsApp).
- **Superfície HTTP** `controllers/labelsController.js` + `routes/labelsRoutes.js`, montada em `/labels` (`app.js`): `GET/POST /labels/whatsapp`, `PATCH/DELETE /labels/whatsapp/:labelId`, `GET /labels/whatsapp/:labelId/chats`, `POST/DELETE /labels/whatsapp/:labelId/associacoes {chat}`. Resolve a instância Whapi da empresa (ou `whatsapp_instance_id` explícito); empresa sem Whapi → **501** claro. Criar/editar/apagar exige admin (espelha `/tags`). **Aditivo**: não toca o sistema `tags` interno — o casamento tag↔label bidirecional persistente fica p/ próxima rodada (exigiria migration de mapeamento).

### 31.3 Testes / gate
`tests/whapiLimits.test.js` (6) + `tests/whapiLabels.test.js` (9) + `tests/disparoAntibanGuard.test.js` (7). Suítes de disparo (38/487) e Whapi adjacentes verdes; adapter exporta 124 chaves, nenhuma `undefined`. Regressão zero. Homologação live (canal real) **PENDENTE**.

### 31.4 O que falta (não feito nesta sessão — precisa autorização)
- Homologação live: ligar `WHAPI_ANTIBAN_GATE_ENABLED=true` e exercer contra o canal real (confirmar 204 vs shape do cap; `restriction_type`).
- UI: consumir `/labels/whatsapp` no kanban/tags; sync bidirecional tag↔label (migration de mapeamento).
- **HTTP UI anti-ban (feito na sessão seguinte):** `GET /integrations/whatsapp/instances/:id/limits/antiban` + card no `WhapiConnectPanel`.
- **Não** aplicado/deployado/commitado. Sem migration (features não exigem schema novo).

---

## 32. Presença + Perfil Business + Quiz/Pergunta + getChat — EXECUTADO (2026-09-08)

Os 🥈 do §30. Paths/shapes confirmados no OpenAPI Whapi + MCP. **Adapter + wiring; homologação live PENDENTE.** UltraMSG intocável (métodos só no adapter Whapi; endpoints instance-scoped respondem 501 p/ UltraMSG).

### 32.1 Presença do contato (online / visto por último)
- **Adapter** `services/providers/whapi/presence.js`: `subscribePresence(entry, opts)` → `POST /presences/{EntryID}` (precondição); `getPresence(entry, opts)` → `GET /presences/{EntryID}` → `{ ok, status: online|offline|typing|recording|pending, lastSeen, data }`. `entry` telefone ou chat id (via `toWhapiChatId`). `skipSendGuard`.
- **Webhook** `instanceAdmin.WHAPI_WEBHOOK_EVENTS` ganhou `{ type:'presences', method:'post' }` (o canal só emite após reconfigurar webhooks E `subscribePresence` de cada contato). `webhookWhapiController`: `extractEvents` agora devolve `presences[]`; `normalizeWhapiPresence` → emite socket **`presenca_contato`** `{ company_id, chat_id, telefone, status, last_seen }` na sala `empresa_{id}`. **Efêmero**: não persiste, não toca inbound/ACK, não afeta `anyServerError`. Sem `io` → no-op.
- **HTTP** (instance-scoped, Whapi-only): `GET /integrations/whatsapp/instances/:id/presence?entry=…` (assina antes de ler, salvo `subscribe=false`); `POST .../presence/subscribe { entry }`.
- **HTTP atendimento** (qualquer perfil com permissão de ver a conversa): `GET /chats/:id/presenca` — resolve instância Whapi da conversa, assina + lê. UltraMSG/grupo/LID → 400/501.
- **Frontend**: ao abrir conversa 1:1 Whapi, `useContactPresence` chama `GET /chats/:id/presenca`; socket `presenca_contato` atualiza o header (“online” / “digitando” / “gravando áudio” / “visto por último…”). Prioridade: typing de atendente CRM > presença do contato.

### 32.2 Perfil WhatsApp Business (cartão da empresa)
- **Adapter** `services/providers/whapi/business.js`: `getBusinessProfile(opts)` → `GET /business`; `editBusinessProfile(fields, opts)` → `POST /business` (só chaves conhecidas `address|description|email|websites|hours`; valida limites 256/256/128, ≤2 websites). `skipSendGuard`.
- **HTTP** (instance-scoped, Whapi-only): `GET`/`POST /integrations/whatsapp/instances/:id/business-profile`.

### 32.3 Quiz / Pergunta (pesquisas mais ricas)
- **Adapter** `services/providers/whapi/send.js`: `sendQuiz(phone, { title, options[], correctOptionIndex, hideParticipantName?, allowAddOption? }, opts)` → `POST /messages/quiz` (valida ≥2 opções + índice no range); `sendQuestion(phone, body, opts)` → `POST /messages/question`. Retornam `{ ok, messageId, error }` (como `sendPoll`). **Adapter-only** (composer/disparo ainda não os dispara — igual `sendPoll`; wiring no wizard de disparo é a próxima etapa).

### 32.4 getChat (metadados de 1 chat)
- **Adapter** `services/providers/whapi/chatsAdmin.js`: `getChat(chat, opts)` → `GET /chats/{ChatID}` → `{ ok, chat }` (id, name, type, unread, labels, last_message…). Complementa o `getChats` (lista).
- **HTTP** (instance-scoped, Whapi-only): `GET /integrations/whatsapp/instances/:id/chats/:chatId`.

### 32.5 Testes / gate
`tests/whapiQuizQuestionChat.test.js` (6) + `tests/whapiPresenceProfile.test.js` (7, inclui normalizador do webhook). Suítes de webhook Whapi + adapter adjacentes verdes (103). Adapter exporta 131 chaves, nenhuma `undefined`. Regressão zero. **Homologação live PENDENTE** (presença, perfil, quiz/pergunta, getChat contra canal real). Sem migration. Nada commitado/deployado.

---

## 33. Auditoria de mídia envio/recebimento — CORRIGIDO (2026-09-11)

Auditoria do fluxo de áudio/voz/foto/vídeo/documento/figurinha nos dois providers. **UltraMSG: nenhum bug encontrado no envio nem no recebimento (pasta `ultramsg/` intocada).** Bugs reais eram todos no caminho Whapi e em estados sem saída do controller.

| # | Bug (CONFIRMADO) | Efeito real | Correção |
|---|---|---|---|
| 1 | `uploadMedia` Whapi só lia `{ id }`/`{ link }`/`{ media: { id } }`. **Contrato oficial (OpenAPI `uploadMedia`) = `{ media: [{ id }] }` (array).** O teste antigo mockava o formato errado. | Todo upload Whapi "falhava": **vídeo nunca saía** (sem fallback → `erro`); foto/áudio/PDF caíam no fallback por URL pública (lento, depende de `APP_URL`). Mesmo efeito no encaminhar/reenviar. | `extractUploadedMediaRef` lê `media[0].link\|url\|id`. |
| 2 | Upload Whapi = base64 em JSON com o timeout padrão de 30s. | Vídeo de ~30 MB (~40 MB de JSON) estourava em uplink lento. | `sendJson({ timeoutMs })`; upload usa `WHAPI_UPLOAD_TIMEOUT_MS` (padrão 120s). Upload pode retentar (não dispara mensagem). |
| 3 | MIME do upload Whapi só conhecia mídia + PDF. | DOCX/XLSX/ZIP… chegavam ao cliente como `application/octet-stream`. | Mapa com documentos + `opts.mimeType` do multer quando a extensão não resolve (UltraMSG ignora a opção). |
| 4 | Inbound `type: gif` e `type: short` (vídeo-recado circular/PTV) não eram mapeados. | GIF e vídeo-recado do cliente viravam "(mídia)" sem arquivo. | Normalizador: `gif`/`short` → `video` com `m[type].link`. |
| 5 | `configureWebhooks` só mandava `webhooks`. Sem `media.auto_download`, o webhook traz só `{ id, mime_type }` (sem `link`) e nem o backfill (`/messages/list`) recupera. | Canal novo (Partner) sem Auto Download = foto/áudio do cliente nunca aparece. | PATCH inclui `media.auto_download` = `image,audio,voice,video,document,sticker` (enum oficial). Se o canal recusar `media` (400/422) → 2º PATCH só com `webhooks`. Reaplicar em canais existentes: `POST /integrations/whatsapp/instances/:id/configure-webhooks`. |
| 6 | `POST /chats/:id/arquivo` sem telefone (ou sem URL/arquivo para upload) só logava. | Mídia no **relógio para sempre** (a reconciliação só confirma o que o provider aceitou). | `marcarMidiaNaoEnviada` → `status=erro` + socket `status_mensagem` (igual ao texto sem telefone). |
| 7 | ffmpeg de imagem sem timeout. | Arquivo corrompido podia prender o request. | Timeout 60s (segue com a imagem original, como "normalização indisponível"). |
| 8 | Imagem convertida para JPEG deixava o upload original (PNG/HEIC) órfão em `/uploads`. | Vazamento de disco a cada foto. | Controller remove a fonte após conversão (só no upload; o encaminhamento reusa arquivo salvo e não remove). |

Testes: `tests/mediaSendReceiveAudit.test.js` (14; 11 falham no código antigo). Suíte completa 174/1742 verde. **Homologação live Whapi de mídia continua PENDENTE** — o contrato do upload vem do OpenAPI oficial, não de chamada real.

### 33.1 Documentos: enviar e salvar (2026-09-11, 2ª rodada — vale para os dois providers)

| Bug (CONFIRMADO) | Efeito | Correção |
|---|---|---|
| "Salvar como…" de arquivo em `/uploads`: frontend e API em hosts diferentes → navegador **ignora** `<a download>`; o `/uploads` mandava o nome do disco. | Arquivo salvo como `1726…-k3j2.docx` / `inbound-c1-m2-a1b2.pdf`; arquivo recebido gravado como `.bin` salvava `.bin` (não abria). | `/uploads?filename=&disposition=` (backend) + `withUploadDownloadHints` em `frontend/src/conversa/utils/conversaViewHelpers.js` (só links de arquivo; playback intocado). |
| `/media/proxy` montava `filename="<nome cru>"`. Node lança `ERR_INVALID_CHAR` para caractere > U+00FF. | Abrir/salvar arquivo com "—", aspas curvas ou emoji no nome (comuns em Word/WhatsApp) → **502**. | `helpers/contentDisposition.js`: `filename=` ASCII + `filename*=UTF-8''`. |
| Upload só aceitava pdf/office/txt/csv/zip… | ODT/ODS/ODP, OFX, CNAB (.rem/.ret), .eml/.msg, iWork, .epub, .vcf, .ics, .log, .gz/.tar recusados ("Tipo de arquivo não permitido"). | Adicionados em `middleware/upload.js` (+ `accept` do seletor de documentos no frontend). Executáveis/scripts continuam bloqueados; macro (.docm) não foi liberada. |
| Cópia local de documento recebido: extensão fora da allowlist virava `.bin`. | Card mostrava/baixava `.bin`. | `ALLOW_EXT_FROM_NAME` com os mesmos formatos de documento. Imagens exóticas (heic/bmp/tif) **de fora de propósito**: `/uploads` as serve como download e a miniatura quebraria. |
| UltraMSG não manda `fileName` no documento recebido. | Card "arquivo" → depois "inbound-c…-m….pdf". | `nomeArquivoDoTexto` (persistMensagem): se o texto É um nome de arquivo com extensão de documento, vira `nome_arquivo`. Legenda comum não casa. **Formato real do body UltraMSG para documento: NÃO CONFIRMADO** (sem payload real no repo); a heurística é inofensiva se o body for legenda. |

Testes: `tests/documentDownloadAudit.test.js` (33) + cenários 12–14 em `frontend/scripts/test-audio-playback-candidates.mjs`. `npm run test:node` do frontend: 32/34 — `test-unread-and-minha-fila.mjs` e `test-cache-reconnect.mjs` falham **igual sem a mudança** (erro do shim `import.meta.env` com o Vite; preexistente).

Risco residual tratado em 2026-09-16 (§34.5): Whapi sem ACK permanece `pending`, mas o reconciliador não faz reenvio automático cego.

Não alterado (observações para decidir depois): PNG transparente vira fundo preto no JPEG; HEIC depende do ffmpeg-static (se falhar, segue HEIC cru); documento inbound UltraMSG cujo texto é legenda (não o nome) segue com nome `inbound-c…-m….ext` (ver §33.1); voz Whapi/UltraMSG é gravada como `tipo=audio` (não `voice`) — comportamento histórico.

---

## 34. Auditoria do fluxo mensagens/conversas (2026-09-16)

Releitura do caminho completo Whapi (adapter → HTTP chat → webhook → `receberZapi`/`statusZapi` → conversa/mensagem). UltraMSG intocada. Diff local `chatListCounts*` **não** foi misturado.

### 34.1 O que está CORRETO (CONFIRMADO no código)

- Roteamento `getProvider({ provider })`: default/no-arg = UltraMSG; só `'whapi'` usa o adapter.
- Tenant do webhook: `channel_id` → `whatsapp_instances` (`provider='whapi'`), nunca body/query. Auth só header (`X-Webhook-Token` / Bearer), fail-closed.
- Inbound/ACK convergem no núcleo legado `receberZapi`/`statusZapi`. Conversa e mensagem filtradas por `whatsapp_instance_id`. Idempotência `(company, instance, whatsapp_id)`.
- Eco `from_me`: reconcilia por `whatsapp_id` síncrono (Whapi não tem `referenceId`). ACK sem regressão.
- Texto/mídia/reação/contato/localização/enquete/interativa: adapter real. `fromMe` unread 0. Chatbot não dispara em reação/grupo/`fromMe`.
- Mesmo cliente em dois números da empresa = duas conversas (índice por instância). Resposta sai pelo canal da conversa.

### 34.2 Bugs corrigidos nesta sessão (CONFIRMADO)

| # | Bug | Efeito | Correção |
|---|---|---|---|
| 1 | `recipientCandidates` fazia `Array.isArray(preferredBrSendDigits)` — a função devolve **string**. | Celular BR gravado com 12 dígitos (sem 9º) ia para a Whapi sem o 9. | Usa a string; insere o 9º como a UltraMSG. |
| 2 | Destino `lid:…` / `@lid` era strippado a dígitos. | Risco de enviar a um “telefone” falso se o LID vazasse até o adapter. | `to` = `<id>@lid`. O chat HTTP **ainda** recusa LID sem número real (`resolverTelefoneEnvioDaConversa`) — decisão de produto, não alterada. |
| 3 | Grupo no CRM grava `conversas.telefone` **só com dígitos 120…** (`normalizeGroupIdForStorage`). `toWhapiRecipient` mandava isso cru. | Envio a grupo Whapi sem `@g.us` (OpenAPI exige o JID). | Heurística 120… / Group-Owner → `@g.us`. Telefone 55… **não** vira grupo. |
| 4 | Webhook sobrescrevia `type` com `ReceivedCallback`. `extractMessage` achatava em `text`. | Enquete inbound do cliente gravava `tipo=texto`; voto não achava `tipo=poll`. Mídia já se salvava via URL. | `msgType` = tipo de conteúdo; `extractMessage` lê `msgType` no ReceivedCallback. `chat` Whapi é alias de `text` (URL continua `link`). UltraMSG sem `msgType` = igual. |

### 34.3 Lacunas conhecidas (não são regressão desta sessão)

- **Apagar no WhatsApp:** o canal assina `messages.delete`, mas o normalizador ignora `deleted`/`revoke`. A bolha permanece no CRM. (UltraMSG: mesmo espírito.)
- **Guarda anti-histórico** desligada por padrão (`WHAPI_INBOUND_MAX_AGE_MINUTES` / `metadata.sync_historico`). Reconnect com webhook persistente pode recriar conversas antigas se a config do canal não cortar.
- **Conversa só-LID:** atendente não responde até existir telefone real (irmão/cliente). A Whapi aceitaria `@lid`; o CRM bloqueia de propósito.
- **Homologação live** de mídia/grupo/edit/delete/disparo: código coberto por Jest; tráfego real continua PENDENTE onde o doc 25 já marcava.
- Endpoints MCP de stories/newsletter/comunidade/catálogo/bots: **fora** do atendimento; adapter não precisa cobrir para o fluxo de mensagens/conversas.

Testes: `tests/whapiPhones.test.js`, `tests/whapiWebhook.test.js`, `tests/webhookZapiPure.test.js`. Sem migration. Sem evento Socket novo.

### 34.4 Destino canonico outbound Whapi (2026-09-16)

Incidente real confirmou que `conversas.telefone` pode conter a forma brasileira com nono digito enquanto
`clientes.wa_id`/Whapi identifica a conta pela forma legada sem esse digito. A Whapi aceitava o POST e devolvia
`message.id`, mas a mensagem permanecia `pending` e nunca recebia ACK de entrega.

Correcao restrita ao adapter Whapi:

- mensagens associadas a uma conversa preferem `clientes.wa_id` quando presente;
- JID privado explicito (`@c.us`/`@s.whatsapp.net`) perde apenas o sufixo — seus digitos canonicos nao sao reescritos;
- sem `wa_id`, o primeiro envio consulta `checkPhones` com as duas formas do celular BR (12 e 13 dígitos), mesmo se o CRM gravou só a forma com 9º; `wa_id` de 13 dígitos também é revalidado;
- conversa sem `cliente_id` ainda consulta `checkPhones` (não exige sync/histórico);
- se o `checkPhones` falhar e a conversa já tiver a forma 12, o fallback **não** inventa o 9º;
- `postMessage` tenta no máximo a outra variante 12/13 **somente** se a Whapi recusar o destino (`Invalid to` e equivalentes). 400 de body/quoted/mídia **não** dispara segundo POST;
- grupos/LID e todo o provider UltraMSG permanecem inalterados.

Implementacao: `services/whapiRecipientResolverService.js`, aplicada no chokepoint `postMessage` de
`services/providers/whapi/send.js`. Testes: `tests/whapiRecipientResolver.test.js` + `tests/whapiPhones.test.js`.
Sem migration e sem evento Socket novo.

### 34.5 ACK real e monitoramento seguro outbound Whapi (2026-09-16)

- O resolver canônico passou a cobrir todos os endpoints que criam conteúdo/destino: texto, link, mídias,
  contato, localização, encaminhamento, interativa, enquete, quiz, pergunta, edição, convite de grupo e chamada.
  Disparos sem conversa resolvem por `cliente_id`.
- A resposta síncrona do POST Whapi agora carrega `provider='whapi'` e `ackConfirmed=false`. O `message.id`
  é persistido para rastreamento, mas a linha continua `pending/sending`; somente webhook ACK ou
  `GET /messages/{id}` com `sent|delivered|read|played` promove o status.
- O mapeamento inicial foi centralizado em `providerResultMapper` e aplicado aos fluxos manuais,
  mídia, contato, localização, encaminhamento, enquete, retry, chatbot, regras, ausência e disparos.
  UltraMSG preserva a regra histórica.
- O reconciliador busca lotes independentes: `pending|sending` de todos os providers (UltraMSG
  continua precisando disso) e `sent` só de instâncias `provider='whapi'`. A consulta Whapi é
  um único `GET /messages/{id}` — sem `referenceId` e sem repetir filtro de status.
- Para Whapi, resposta 404/lista vazia/inconclusiva mantém o estado atual. Não promove para `sent`,
  não marca falha por presunção e nunca chama o reenvio automático. Falha explícita e ACK explícito
  continuam sendo aplicados.
- Chatbot/regras/opt-out no webhook precisam devolver `provider` + `ackConfirmed` no wrapper de
  `sendText`; sem isso o mapper via `{ok, messageId}` promovia Whapi para `sent` no `message.id`.
- Edição HTTP agora passa `conversaId` ao resolver. Convite de grupo chama o resolver, mas o
  admin de grupo só envia `companyId` — sem `cliente_id` o lookup de `wa_id` não dispara.
- Chamada (`sendCall`) usa `call_id`, não passa por `normalizeWhapiSendResult` e não recebe ACK
  de mensagem. Não misturar com o tick pending→sent das bolhas.
- Menu da triagem Whapi (`sendWhapiTriageMenu` + `insertBotBubble`) também precisa preservar
  `provider`/`ackConfirmed`. Strip `{ok, messageId}` promovia o poll/lista para `sent` no POST.

Sem migration, sem endpoint novo e sem evento Socket novo.

## Auditoria de envio Whapi (2026-10-05) — exceção de transporte, ACK failed e relógio eterno

1. **`transportError: true` no adapter.** Todo `catch` de envio em `services/providers/whapi/send.js`
   ("Falha de conexão ao … (Whapi)") agora devolve `{ ok:false, transportError:true }`. Motivo: a
   UltraMSG PROPAGA a exceção (o controller cai no catch → mantém pending + reconciliação), mas o
   adapter Whapi a engolia e devolvia objeto sem `httpStatus` — o `isTransientOutboundFailure`
   classificava como recusa definitiva e a mensagem virava `erro` terminal, mesmo quando o timeout
   aconteceu DEPOIS de a Whapi processar (reenvio manual duplicaria no cliente). O classificador
   (`outboundFailureClassifier`) aceita `transportError` e os 5 call sites (texto, mídia, contato,
   localização, forward) o repassam.
2. **`sendLink` não faz mais fallback a texto na EXCEÇÃO.** O card pode ter sido aceito (timeout
   pós-processamento); o fallback duplicava conteúdo. Fallback a texto continua na recusa explícita.
3. **ACK `failed` deixou de ser engolido.** O guard de rank em `statusZapi` usava
   `statusRank('erro') = -1 < pending = 0` → o `failed` da Whapi nunca aplicava e a bolha ficava no
   relógio. Novo helper `resolveAckEffectiveStatus` (messageStatusHelper): falha explícita APLICA
   sobre pending/sending; nunca regride sent/delivered/read.
4. **Teto p/ pendente Whapi SEM id** (`pendingOutboundReconciliationService`): linha sem
   `whatsapp_id`/`provider_queue_id` (POST falhou) não tem o que consultar; se o eco from_me não
   chegou até `PENDING_OUTBOUND_RECONCILE_FAIL_AFTER_MINUTES` (60), vira `erro/failed` — sem
   reenviar. Linha COM id segue mantida (retenção/indexação do provedor).
5. **Upload `/media` retryável** (`retryUnsafe: true` em upload.js→http.js): repete timeout/5xx/429
   — upload não envia mensagem, repetir não duplica. E `createFetchOptions` agora cria o
   `AbortSignal.timeout` por TENTATIVA (getter); antes o signal único abortava as retentativas.
6. **GET /chats/:id devolve `status_mensagem`** (conversationDetailController): o frontend lê
   `status_mensagem` primeiro e o merge do refresh preservava o valor local — bolha presa em
   "verificando…"/erro mesmo com a linha `sent` no banco.
7. **Frontend** (repo frontend): `blocked` vira ícone de erro + toast com `motivo` (antes aparecia
   como enviado); rank de erro no `pickHigherStatus` caiu de 200 → 0,5 (sent/delivered/read
   confirmados sobrescrevem erro recuperado pelo backend); ciclo do "Reenviar" usa
   `patchMensagem(..., { forceStatus: true })` e sempre patcheia por id (linha vinda do GET não tem
   `tempId` — ficava presa em "Reenviando…").

Testes novos: `whapiSendTransportError.test.js`, casos extras em `outboundFailureClassifier`,
`messageStatusHelper` (resolveAckEffectiveStatus) e `pendingOutboundReconciliation` (whapi sem id).
Sem migration, sem endpoint novo e sem evento Socket novo.

### 2ª auditoria do envio (2026-10-05, mesma data) — validação + 1 correção

Auditoria independente das mudanças acima (diff completo + testes direcionados). Confirmadas
seguras: transportError, sendLink sem fallback na exceção, resolveAckEffectiveStatus, teto de
60min p/ pendente Whapi sem id, retryUnsafe/signal-por-tentativa no upload, status_mensagem no
GET, e os fixes do frontend (blocked, rank 0,5, forceStatus).

**Correção desta rodada:** `avaliarElegibilidadeReenvio` (retryEligibility.js) checava
`isRealWhatsAppId(whatsapp_id)` ANTES do status — mas na Whapi o id vem do POST sem provar
entrega, e a linha marcada `erro` pelo ACK `failed` tem id real: o Reenviar respondia "já
confirmada" (no-op eterno na bolha de erro). Agora FALHA EXPLÍCITA (status erro/failed) permite
reenvio primeiro; pending/sent com id continuam bloqueados (anti-duplicação intacta).

Testes novos: `statusZapiWhapiFailedAck.test.js` (failed aplica em pending/sending, não regride
sent+, delivered atrasado não regride read, sent tardio recupera erro), `retryEligibility.test.js`,
casos 429/5xx + upload retryUnsafe/signal em `whapiSendTransportError.test.js`, ACKs fora de ordem
em `messageStatusHelper.test.js`. Suíte completa: 2130/2130.

Riscos residuais aceitos (documentados): ACK `pending` tardio pode reverter `erro`→`pending`
(pré-existente; a reconciliação reconverge); race ms entre resposta do retry (pending forçado) e
ACK sent concorrente (o delivered seguinte corrige); webhook fora do ar >60min + resposta de POST
perdida pode marcar erro em mensagem entregue (mesma janela do comportamento UltraMSG).

## Reenvio automático confiável (2026-10-06) — Whapi por confirmação no histórico

A Whapi NÃO tem idempotência nem referenceId no envio (confirmado no MCP/OpenAPI: schemas de
sendMessage* só têm to/body|media/quoted/edit/no_*). Para TEXTO humano pendente SEM nenhum id
(POST falhou/timeout), a reconciliação agora usa `GET /messages/list/{ChatID}` como o
equivalente funcional do referenceId da UltraMSG (`consultarHistoricoWhapiPorTexto`):
 - match EXATO do corpo (texto puro OU com o prefixo do atendente reconstruído via
   formatTextoWhatsappComNomeAtendente; nunca endsWith — um match frouxo "curaria" apontando
   para outra mensagem e esconderia uma perda real) numa janela desde criado_em−2min;
 - ENCONTRADO → cura: adota o id e marca sent (`whapi_curada_pelo_historico`);
 - AUSÊNCIA confirmada (consulta ok) dentro de PENDING_OUTBOUND_RESEND_WINDOW_MINUTES →
   RELEITURA da linha (eco pode chegar na corrida; `rowAindaSemAceiteNoBanco`) e reenvio único
   via reenviarMensagemNaoAceita com `{ aguardarAck: true }` — o novo message.id vai para
   whatsapp_id mas a linha fica pending/sending até ACK (id de POST não prova envio);
 - consulta FALHOU/inconclusiva → mantém o conservador (keep; erro só no teto de 60min).
Só texto+link, só autor humano (chatbot nunca reenvia), mídia continua manual. Desligável por
WHAPI_HISTORY_RESEND_ENABLED=false (e respeita PENDING_OUTBOUND_RESEND_ENABLED).
Risco residual aceito: eco atrasado chegando entre a consulta e o POST do reenvio (janela ~1s,
mitigada pela releitura) pode duplicar; o sweep roda a cada 5min, bounded pela janela de 30min.
Testes: 7 casos novos em pendingOutboundReconciliation.test.js (cura, reenvio+pending, eco na
corrida, consulta falhou, mídia, chatbot, id real fica pending). Suíte 2145/2145.

### 2ª auditoria do reenvio automático (2026-10-06) — 1 corrida real corrigida + otimizações

Validado por revisão adversarial + testes: idempotência (client_temp_id reusado em todas as
tentativas), claim multi-aba, backoff/jitter, hydrate pós-F5, ciclo de imports
conversaStore↔mediaOutbox (uso deferido — mesmo padrão de conversaOptimisticMessage/api-http),
patchMensagem(null,{tempId}) aceito pelo guard do store.

**Corrida corrigida (afetava TAMBÉM o reenvio UltraMSG pré-existente):** o timer diferido
(90s pós-envio) e o sweep (5min) podiam reconciliar a MESMA linha em paralelo — ambos
confirmavam a ausência no provedor e ambos reenviavam (janela = duração do sendText).
Fix: lock em processo por mensagem em `reenviarMensagemNaoAceita` (`_reenviosEmAndamento`;
PM2 = 1 instância fork, cobre o processo). Teste: dois reconciles concorrentes → 1 sendText
(`keep_reenvio_em_andamento` no perdedor).

Otimizações: cache de 45s do histórico Whapi por chat (rajada de N textos pendentes da mesma
conversa = 1 GET, não N); backoff do auto-flush não infla em parada por concorrência
(em_andamento/lock_outra_aba); `initMediaOutbox()` ansioso no load do módulo (bolha de mídia
pendente aparece já na 1ª carga pós-F5, antes do hook montar).

Limitação documentada: falha DEFINITIVA (4xx) de item da outbox marca a bolha como erro SEM
id de banco → sem botão Reenviar (o conteúdo precisa ser reenviado pelo composer) — igual ao
comportamento histórico do texto offline. Suíte 2146/2146.

---

## 2026-10-07 — Auditoria do envio de mídia (foto "Não foi possível enviar") + reenvio manual

Sintoma (print do Miguel): fotos enviadas pelo mobile caíam em "Não foi possível enviar" com
"Tentar novamente". Auditoria do caminho completo upload→provedor confirmou que o fluxo original
já era resiliente (uploadMedia com retry interno nos dois provedores, fallback para URL pública,
falha transitória do send vira pending+reconciliação). Dois gaps reais corrigidos:

1. **`controllers/chat/retryController.js` — falha transitória no reenvio manual virava `failed`.**
   `aplicarResultadoReenvio` não consultava `isTransientOutboundFailure`: timeout/rede/429/5xx no
   "Tentar novamente" gravava `erro/failed` — e um novo clique podia DUPLICAR no WhatsApp
   (timeout pós-aceite). Agora: transitória → `pending/sending` + `schedulePendingOutboundReconciliation`
   + resposta `{ok:true, transient:true}` (a bolha volta ao relógio, sem toast de falha; a
   reconciliação confirma/reenvia consultando `crm-{id}`). Recusa definitiva (4xx/corpo de erro)
   continua `failed` com erro na resposta. Exceções do provedor nos dois handlers (UltraMSG
   propaga) agora viram `{ok:false, transportError:true}` e fluem como transitórias — antes caíam
   no catch 500 sem atualizar estado.

2. **`controllers/chat/mediaMessageController.js` — exceção no uploadMedia ignorava o fallback.**
   O catch marcava `erro` direto; o ramo de falha "limpa" (`result.ok===false`) já tentava a URL
   pública. Upload não dispara mensagem (nada foi enviado), então o catch agora usa o MESMO
   fallback (não-vídeo + APP_URL não-localhost) antes de desistir. Rede de segurança: os dois
   uploadMedia retornam `{ok:false}` em vez de lançar, então o catch raramente executa.

Testes: `tests/retryControllerTransient.test.js` (5 casos: 5xx→transient, exceção→transient,
400→failed, aceite whapi sem ACK→pending+reconciliação, texto exceção→transient).
Suíte completa: 206 suites / 2175 testes OK. Não deployado.

Residual já documentado: mídia Whapi sem id em pending não tem reenvio automático (sem equivalente
de histórico confiável para mídia) — cap de 60 min → erro → reenvio manual (agora transitório-safe).

### 2026-10-07 (parte 2) — Lote de fotos: nada pode derrubar o lote inteiro

Auditoria do envio em LOTE (fototeca N fotos num único POST /chats/:id/arquivo):

- **Alinhamento garantido**: `parseClientTempIdsFromBody` alinha por índice; `dedupeMulterFiles`
  usa `originalname|size|path` (path é único por upload — nunca colapsa dois arquivos distintos).
- **Falha parcial correta**: cada arquivo com erro vira linha `ok:false` em `results` com
  `client_temp_id`; o frontend marca só aquela bolha. HTTP 5xx no meio do lote → frontend
  classifica `uncertain` → mediaOutbox reenvia POR ITEM com o mesmo client_temp_id → dedupe
  cura os já inseridos e envia os faltantes (self-healing já existente).
- **Fix: exceção por arquivo não derruba mais o lote** (`mediaMessageController.enviarArquivo`):
  o loop ganhou try/catch por item — exceção inesperada vira linha `ok:false` (500) daquele
  arquivo e o loop CONTINUA. Antes, um throw no arquivo i mandava 500 geral e os arquivos
  i+1..N nunca eram processados.
- **All-or-nothing restantes ficaram no frontend** (ver doc 08 do frontend): >30 arquivos →
  controller rejeitava o lote com 400; 1 não-vídeo >32 MB → `uploadArquivo` middleware apaga
  e rejeita o LOTE todo (comportamento mantido no backend; o frontend agora filtra antes).

Residual observado (não alterado): os despachos ao provedor são `setImmediate` por arquivo —
uploads podem rodar concorrentes (base64 em memória por upload Whapi). Escalonados pelos
inserts +250ms; sem evidência de problema real. Suíte 206/2175 OK.

### 2026-10-07 (parte 3) — 2ª auditoria do lote + otimização batchCtx

2ª auditoria da parte 2 não encontrou bug novo. Otimização aplicada (velocidade do lote):
`enviarArquivo` agora resolve UMA vez por lote os valores constantes — `empresaModoSimplesAtivo`,
`getUsuarioParaEnvioCliente` (nome do atendente) e `resolveConversationProvider` — em
`Promise.all`, passando `batchCtx` a `enviarArquivoProcessarUm` (fallback interno preserva o
comportamento quando chamado sem contexto). Num lote de 30 fotos isso elimina ~90 consultas
idênticas ao Supabase dentro do loop (fork único PM2), acelerando o despacho das fotos finais.
`tryMarkWaitingAfterHumanOutbound`/`recalcularEMesclarModoSimples` continuam POR ARQUIVO
(semântica por mensagem). Suíte 206/2175 OK.

Recomendações anotadas (NÃO aplicadas — exigem validação em produção):
- `normalizeImageForWhatsapp` reconverte até JPEG já compatível (ffmpeg por foto). Pular
  re-encode para `image/jpeg` economizaria CPU/latência, mas arrisca regressão de
  compatibilidade/orientação EXIF — só mudar com teste em aparelhos reais.
- Uploads do lote ao provedor rodam concorrentes via setImmediate (base64 em RAM no caso
  Whapi); um limite de concorrência seria prudente se surgirem picos de memória.
- `enrichMensagemComAutorUsuario` consulta o autor por arquivo (lookup por PK, barato);
  hoistear exigiria mexer em helper compartilhado — não vale o risco hoje.

### 2026-10-07 (parte 4) — Auditoria avançada estabilidade/velocidade (prioridade Whapi)

Varredura dos caminhos quentes; veredito: arquitetura sólida. Verificados LIMPOS:
- Webhook /webhooks/whapi: design forense intencional (responde após processar; 500 → Whapi
  reentrega + idempotência por whatsapp_id; guarda anti-histórico com janela de recuperação
  ≤60min consultando o banco só para itens recentes). Custo por item limitado (mídia = backfill).
- Sweep de reconciliação: batch 50 (env PENDING_OUTBOUND_RECONCILE_BATCH_LIMIT, máx 200),
  ordenado por criado_em, caches TTL, lock por linha.
- whatsappSendGuardService: pacing por instância (automation 1500ms default), Maps de
  cardinalidade pequena (inst/company) — sem vazamento.
- Índices quentes de `mensagens` JÁ existem em migrations (idx_mensagens_company_whatsapp_id
  p/ ACK, idx_mensagens_out_sem_whatsapp p/ sweep, conversa+criado, trgm) — exigem migrations aplicadas.
- Frontend: poll whapi-status 60s (pausa aba oculta, 2 confirmações), presença HTTP off por default.

MELHORIA APLICADA: `middleware/resolveWhapiWebhookCompany.js` ganhou cache TTL 30s (máx 300
entradas) das resoluções channel_id→instância BEM-SUCEDIDAS — o Whapi posta um webhook por
mensagem/ACK/presença e cada POST fazia o mesmo SELECT. Erro de banco/não-mapeado/duplicado
nunca entram no cache; chave exata por canal (sem risco cross-tenant); rotação de token/metadata
propaga em ≤30s. Testes: tests/resolveWhapiWebhookCompanyCache.test.js (5 casos).

RECOMENDAÇÕES OPERACIONAIS (nada de código):
1. Deploy (pull + restart PM2) — ativa todas as blindagens das partes 1–3.
2. Rodar o SQL de índices do doc 29 no Supabase Editor (atendimentos×2, conversas, unreads).
3. Env `WHAPI_INBOUND_MAX_AGE_MINUTES=10` (anti-backlog fantasma — ainda não setada).
4. NUNCA ativar cluster no PM2: dedupe/locks/caches são em memória de processo único (incl.
   este cache novo e o _reenviosEmAndamento) — 2 forks quebrariam as garantias anti-duplicata.
5. Gzip/brotli para application/json no nginx à frente do zapapi (payloads de /chats em mobile);
   preferível a adicionar dependência `compression` no Express.
6. Futuro: mesmo padrão de cache no resolveWebhookCompany do UltraMSG (não mexido — prioridade Whapi).

### 2026-10-07 (parte 5) — Implementação das recomendações da auditoria avançada

1. **Cache TTL no resolvedor UltraMSG** (`middleware/resolveWebhookCompany.js`): mesmo padrão
   do Whapi — resoluções bem-sucedidas instanceId→instância cacheadas 30s (máx 300); erro de
   banco/não-mapeada/duplicada nunca entram; log ganha `from_cache`. Testes:
   `tests/resolveWebhookCompanyUltramsgCache.test.js` (4 casos). Suíte: 208/2184 OK.
2. **Invariante PM2 gravado no `ecosystem.config.js`**: comentário no app principal proibindo
   cluster/instances>1 (dedupe, locks, caches e Socket.IO são de processo único).
3. **Env `WHAPI_INBOUND_MAX_AGE_MINUTES`**: já documentada no `.env.example` (recomendado 10);
   falta apenas descomentar/setar no `.env` do SERVIDOR.
4. **SQL doc 29** e **gzip nginx**: ações do servidor — blocos prontos entregues ao Miguel no
   chat (SQL idempotente do §2 deste doc 29; snippet gzip para o server block do zapapi).

### 2026-10-07 (parte 6) — Compressão gzip no Express (autorizada pelo Miguel)

Dependência `compression@1.8.2` adicionada (package.json/package-lock). `app.js` aplica
`compression({ level: 5, threshold: 1024 })` logo após o trust proxy, com filtro que EXCLUI
`/media/*` e `/uploads` (Range 206/streaming de áudio e imagem — comprimir bufferizaria e
quebraria byte-range) e `text/event-stream`. Socket.IO não passa pelo middleware (listener
próprio no server). Motivo: o proxy da frente é o Traefik do Coolify, que NÃO comprime por
padrão — gzip no app é proxy-agnóstico. Kill-switch sem deploy: `COMPRESSION_DISABLED=1`
(documentado no .env.example). Suíte 208/2184 OK. Validar pós-deploy:
`curl -s -o /dev/null -D - -H "Accept-Encoding: gzip" https://zapapi.wmsistemas.inf.br/ | grep -i content-encoding`.

### 2026-10-07 (parte 7) — "Arquivo expirou" em PDF recém-recebido: CAUSA-RAIZ corrigida

Sintoma: PDF aparece na conversa e horas depois vira "Arquivo expirou — não pôde ser recuperado".
Auditoria do fluxo inbound confirmou que a arquitetura JÁ cumpre o desenho correto (cópia
imediata em background no webhook p/ /uploads + R2, gravação atômica .part→rename, update
idempotente guardado por `ilike url https%`, lock entre instâncias, backoff com estado em
colunas midia_persist_*, due-scheduler 60s + varredura ampla 3h/7 dias, schedulers ligados no
index.js, allowlist nativa cobrindo whatsapp.net/fbcdn/UltraMSG/Wasabi/whapi.cloud, e o
pipeline agenda a cópia p/ TODO tipo qualificado — documento incluído — nos dois provedores).

CAUSA-RAIZ (`helpers/inboundMediaRetryPolicy.js`): HTTP **401/403/404 na 1ª tentativa era
FALHA DEFINITIVA** → a linha saía de TODAS as varreduras para sempre. Só que o provedor posta
o webhook ANTES de o objeto terminar de subir (Whapi→Wasabi, UltraMSG→S3): a 1ª leitura pode
levar 403/404 transitório. O PDF nunca era copiado e o link expirava. Áudio escapava por
acaso (ouvido logo + cache offline). FIX: 401/403/404 agora são TEMPORÁRIAS — o teto de
tentativas (6, janela ~2h) encerra link morto de verdade em falha_definitiva; 400/410 seguem
definitivos. Testes atualizados (inboundMediaPersistence 24/24; caso novo: 404 na 1ª leitura
permanece PENDENTE com proximaEm agendada).

Checklist do pedido verificado SEM mudanças: download nunca depende de clique (setImmediate no
webhook); reinício não perde fila (estado no banco — EXIGE migration 20260804153000 aplicada;
sem ela degrade documentado p/ memória+varredura 3h); limpeza local só após espelho R2
confirmado; auth de download é a própria URL assinada; frontend troca a URL ao vivo via
nova_mensagem re-emitida pela persistência. NÃO implementado (exigiria migration não
autorizada): colunas hash/mime/tamanho — url permanente + nome já cumprem o critério de aceite.

#### Parte 7 — REFINAMENTO pela 2ª auditoria (janela de corrida por idade)

A 2ª auditoria pegou regressão no próprio fix: o reprocesso manual (inboundMediaReprocess)
depende de `tipo==='definitiva'` para responder `definitivo:true` e a bolha mostrar
"expirou"; com 404 SEMPRE temporário, mídia realmente expirada ganharia botão "tentar de
novo" eterno. Correção final: `classificarStatusHttp(status, { idadeMs })` — 401/403/404 são
TEMPORÁRIAS só dentro de `JANELA_CORRIDA_UPLOAD_MS` (6h desde criado_em da mensagem; o
service passa `criadoEm` ao classificarFalha); fora da janela, ou sem criadoEm, voltam a ser
DEFINITIVAS (semântica clássica preservada p/ reprocesso e varredura de linhas antigas —
bônus: 404 em linha velha não gasta mais 6 tentativas). 400/410 definitivos sempre.
Testes: matriz recém/antiga/sem-criadoEm por status + caso integração 404-antiga →
falha_definitiva na 1ª. 24/24; suíte 208/2184. SQL de destravamento recomendado ao Miguel
ajustado para INTERVAL '6 hours' (coerente com a janela).

## Botão "Buscar histórico" na Whapi (2026-10-08)

A Whapi permite: `GET /messages/list/{ChatID}` com `count`, `offset`, `time_from`, `time_to` e `sort` (MCP `getMessagesByChatID`). Não existe endpoint que puxe o arquivo do celular se o canal nunca armazenou a mensagem.

Só o clique em `POST /chats/:id/mensagens/sync-old` (`syncOldMessagesForConversation`) passa `timeFrom` = agora − 45 dias (1 mês + 15 dias) quando `provider=whapi`. O adapter pagina (até 40×100), descarta o que for mais antigo e, se o JID com 9º dígito vier vazio, tenta a forma de 12 dígitos. Importação segue idempotente por `whatsapp_id`. Não reabre atendimento nem dispara chatbot.

Não usa essa janela: import automático de ~25 mensagens ao abrir conversa nova (`historyImport.js`), sync da empresa e reconciliação de envio. UltraMSG ignora `timeFrom`.

Resposta do botão inclui `janela_dias: 45`. Vazio legítimo: canal sem essas mensagens (pré-conexão / só no celular).

### Grupos também buscam histórico (2026-10-08)

O botão passou a valer para **grupos**, com a **mesma janela de 45 dias** (Whapi). O chatId de grupo é o JID `@g.us` (não é telefone), então tem caminho próprio: `resolveGroupChatIdsForConversation(conversa)` monta os candidatos a partir de `conversas.telefone` (dígitos `120…`, JID `@g.us` completo ou owner-group legado `xxx-yyy`) **sem** passar por `pickRealPhoneCandidate` (que descarta `@g.us` de propósito). `historyChatIdCandidates`/`getChatMessages` da Whapi já normalizavam `@g.us`, e `chatMessageCandidatesForLookup` da UltraMSG também — então o provider não mudou.

Mudanças: removidos os gates de grupo em `messageReadController.carregarMensagensAntigasContato` e em `syncOldMessagesForConversation`; `prepareRawMessages` recebe `isGroup` (captura `remetente_telefone`/`remetente_nome` do participante); front `showContactOldSyncCta` passou a exibir o botão em grupo (`frontend/.../useConversationThreadActions.js`). Importação segue idempotente por `whatsapp_id`, não reabre atendimento nem dispara chatbot. Mensagens de retorno dizem "neste grupo". Testes: grupo em `whapiPhones`, `whapiProvider` e `oldMessagesAndSearch` (suíte 2192/2192).

### 2026-10-08 — Arquivos de arte (.cdr/.psd) liberados no envio (caso real do print)

Cliente de silk mandou `sublimacao.cdr` (chegou e abre normal), mas ENVIAR .cdr era barrado
pelo filtro de tipos ("tipo de arquivo não permitido"). `.ai`/`.eps` já eram aceitos; faltavam
`.cdr` e `.psd` — mesmo perfil (arte, não-executável; WhatsApp entrega como documento comum).
Mudanças: `middleware/upload.js` (ALLOWED_EXTENSIONS + MIMEs corel/photoshop/postscript no
ALLOWED_MIME); `inboundMediaPersistenceService.ALLOW_EXT_FROM_NAME` (+.ai/.eps/.cdr/.psd — o
.cdr recebido agora guarda a extensão no disco em vez de .bin; nome exibido já era preservado);
`whapi/upload.js` contentTypeForUploadFilename (+4 MIMEs); frontend `AttachmentInputs.jsx`
(accept dos inputs de anexo e documentos). Bloqueio de risco (exe/apk/ps1/...) INTACTO.
Testes: uploadMiddleware 11/11 (novos casos .cdr por MIME e por extensão com octet-stream);
suíte completa verde. Encaminhar o .cdr recebido já funcionava (forward não passa pelo multer).

### 2026-10-08 (parte 2) — Rajada de textos: análise do print "Não foi possível enviar" intercalado

Print do Miguel (4 textos no mesmo minuto: ✓✓ / FALHOU / ✓✓ / relógio) = assinatura de
429/instabilidade em rajada no backend ANTIGO em produção (lá 429 era erro terminal; no código
atual 429/5xx/transporte → pending+reconciliação — partes 1–3 de 2026-10-05/07). Nenhum bug
novo no caminho principal.

HARDENING aplicado no único edge que rajada expõe: cura pelo histórico Whapi com TEXTOS
IDÊNTICOS ("ok" 2x na janela). `consultarHistoricoWhapiPorTexto` agora coleta TODOS os matches
da janela e consulta quem já é DONO de cada id (`in('whatsapp_id', ids)`, excluindo a própria
linha): só cura com id LIVRE; todas as cópias reivindicadas = ausência real → reenvio seguro
(com releitura). Consulta de reivindicação falhou → inconclusivo (não cura às cegas). Antes, a
linha falhada podia "roubar" o id do irmão entregue (UNIQUE estouraria / sent sem entrega).
Testes: +2 casos (irmão-dono → reenvia; cópia livre → cura com a livre) — 33/33 no arquivo.

Recomendação de env (produção): WHATSAPP_SEND_GUARD_HUMAN_INTERVAL_MS=300 — espaça rajadas
humanas em 0,3s por instância (hoje 0ms), reduzindo 429 do provedor sem latência perceptível.

### 2026-10-08 (parte 3) — Tique demorando para atualizar: 2 causas-raiz no backend

Sintoma: mensagem entregue no cliente, mas o tique fica no relógio por minutos.

1. **Conferência diferida (~90s) era no-op** (`pendingOutboundReconciliationService`):
   `schedulePendingOutboundReconciliation` roda `runPendingOutboundReconciliation({ mensagemId })`
   90s após o envio, mas `fetchPendingOutboundRows` aplicava `criado_em <= agora - carência(3 min)`
   também nesse caminho → a linha de 90s nunca era retornada. Sem ACK, o status só andava na
   varredura (5 min, e só com idade ≥ 3 min) = 3 a 8 min de relógio. Fix: a carência do filtro
   vale só para a varredura (`mensagemId == null`). Para não antecipar reenvio, o reconcile
   ganhou `dentroDaCarencia`: conferência forçada pode CONFIRMAR status, nunca REENVIAR
   (ramos Whapi-histórico e UltraMSG sem registro seguem exclusivos da varredura pós-carência).
2. **ACK antes do id gravado era descartado para o Whapi** (`webhookInbound/statusZapi.js`):
   os fallbacks 3/3b de corrida exigem id no formato WhatsApp (`@`/`_`); id Whapi não tem →
   "mensagem não encontrada (ignorado)". Fix: `agendarAckTardio` guarda o ACK não encontrado
   (só ids fora do formato WhatsApp e fora da fila numérica) e `reaplicarAckTardio` tenta por
   match EXATO de whatsapp_id em 0,8s / 2,5s / 7s — fire-and-forget (não atrasa o webhook),
   sem regressão de status, cap de grupo (read→delivered), mapa limitado a 500, guarda o ACK
   mais avançado se chegarem vários. Desliga com `ACK_LATE_RETRY_DISABLED=1`.

Frontend verificado sem mudança: `nova_mensagem` reconcilia a bolha em microtask e o lote de
status tem 75 ms, então o status não chega antes de a bolha ter id.
Testes: `pendingOutboundReconciliationDeferred.test.js` (5) + `statusZapiAckTardio.test.js` (5).
Suíte 211/2216. Ajuste opcional: `PENDING_OUTBOUND_RECONCILE_DEFER_MS` (padrão 90000, mín. 15000).

Auditado no mesmo passe (commit externo `52f5f9e` "visibilidade de numeros"): o portão
`assertPodeEnviarMensagem` passou a consultar `usuario_whatsapp_instances`; a leitura falha
ABERTA (tabela ausente/erro → sem trava, cache 60s), então envio não é bloqueado sem a migration
`20261008170000`. Observação: atendente COM trava não envia em conversa legada sem
`whatsapp_instance_id` (regra retorna false para id nulo) — decisão da feature, não alterada.

#### Parte 3 — 2ª auditoria (adversarial sobre a conferência diferida agora ativa)

Achado: `patchMessage` gravava a partir da leitura feita no INÍCIO do ciclo. Entre ela e a
gravação há a consulta ao provedor (e, na varredura, até 50 linhas em sequência): um ACK do
webhook nesse intervalo (`read`) era sobrescrito pelo status mais antigo devolvido pela consulta
(`delivered`) — regressão de tique no banco. A conferência de 90s, agora efetiva, roda bem na
janela em que os ACKs chegam, então a exposição aumentou. Fix: `statusJaMaisAvancado` relê
status/status_mensagem logo antes de gravar e nunca rebaixa (progresso só sobe; sent→pending só
se a linha não passou de sent; erro não se aplica sobre delivered+). Leitura falhou → comporta-se
como antes. Ação nova: `keep_status_mais_avancado`. `ACK_TARDIO_MAX` reduzido de 500 para 150
(limita rajada de consultas se o Whapi reentregar statuses de mensagens fora do banco).

Verificações sem mudança: contrato Whapi conferido no schema do MCP (voice: to+media; text:
to+body; getMessage por MessageID) = corpo enviado por `sendMediaByEndpoint`/`sendText`.
Smoke real do conversor (`normalizeAudioForUltraMsg`, WebM/Opus → OGG/Opus): 3s/12s/47s →
3,01/12,01/47,01s, assinatura OggS. Testes: +3 no Deferred (8 no total). Suíte 211/2219.


---

## 2026-10-08 (parte 4) — Auditoria do fluxo INTEIRO de envio (6 frentes em paralelo)

Seis leituras completas e independentes (texto backend, mídia backend, reconciliação/ACK, texto
frontend, voz/mídia frontend, demais pontos de envio). Cada achado foi confirmado no código antes
de corrigir. Suíte: 212 suítes / 2237 testes. Teste novo: `tests/envioFluxoAuditoria.test.js` (18).

### Corrigido — backend

| # | Onde | Defeito | Correção |
|---|------|---------|----------|
| 1 | `pendingOutboundReconciliationService.fetchPendingOutboundRows` | Varredura "50 mais antigas primeiro", sem rodízio: linhas sem desfecho ocupavam o lote em todo ciclo e as novas nunca eram conferidas/reenviadas (todas as empresas) | Duas faixas: RECENTE (janela de reenvio/falha + 30 min) com lote próprio; ACÚMULO antigo em rodízio por id (`_acumuloCursor`), meio lote por ciclo |
| 2 | idem, `reconcilePendingOutboundMessage` | Whapi com id nunca confirmado não tinha desfecho (relógio por 7 dias) | Vira `erro` após `PENDING_OUTBOUND_WHAPI_UNACKED_FAIL_MINUTES` (padrão 120); ACK tardio ainda recupera |
| 3 | idem, `consultarHistoricoWhapiPorTexto` | Consulta sem `timeFrom` usava só o chat id com o 9 forçado → lista vazia para JID de 12 dígitos → "ausente" → reenvio de mensagem entregue | Passa `timeFrom` (ativa as variantes de chat id); cache só reaproveitado se cobre o instante da linha |
| 4 | idem + `whapi/chatMessages.mapWhapiMessageForSync` | Texto com URL volta como `link_preview` (corpo em `link_preview.body`) e nunca casava | Lê `link_preview.body` |
| 5 | idem | Texto encaminhado ("[Encaminhado] / texto / — Nome") nunca casava com o histórico | Formatos de encaminhamento entram nos alvos |
| 6 | idem, `_reenviar…` | Reenvio automático Whapi com falha transitória virava `erro` terminal | `keep_reenvio_falha_transitoria` |
| 7 | idem, `despacharReenvioAoProvedor` | Linha `location` pendente era reenviada via `sendFile` (link do mapa como documento) | `TIPOS_MIDIA_REENVIAVEIS`; demais tipos → `skip_reenvio_tipo_sem_reenvio_automatico` |
| 8 | idem | Varredura podia reenviar mídia cujo 1º despacho ainda rodava | `outboundDispatchRegistry` (`keep_despacho_em_andamento`) |
| 9 | `mediaMessageController` | Restart entre INSERT e envio deixava a linha órfã; o re-POST do navegador era "já existe" e ninguém enviava (Whapi: mídia nunca chegava) | `midiaOrfaDeRestart` → redespacha reaproveitando a linha (só Whapi) |
| 10 | texto + mídia | UPDATE pós-envio incondicional rebaixava status já avançado por ACK/eco e ignorava erro | `outboundResultPersistence.gravarResultadoDoEnvio` (só grava status se ainda pending/sending/erro; confere erro; agenda reconciliação) |
| 11 | `webhookWhapiController` / `webhookUltramsgController` | Eco de mensagem nossa vinha com status `RECEIVED` → ✓✓ com cliente offline | Eco usa o status do provedor, senão `sent` |
| 12 | `webhookInbound/fromMeReconcile` | Eco de texto com URL (`link`) não casava com a linha `texto` → bolha duplicada + reenvio | `link` ≡ `texto` |
| 13 | `webhookInbound/statusZapi` | Heurísticas UltraMSG (fallbacks 3/3b) aplicadas a canal Whapi quando o id tem `_` | Gate por provedor; Whapi usa só o ACK tardio |
| 14 | `ultramsg/send.getMessages` | HTTP 200 com `{error}` virava lista vazia = "sem registro" → reenvio/erro/sent sem evidência | `ok:false` |
| 15 | `ultramsg/send.sendFile/sendVideo` | Falha sem `httpStatus` → 429/5xx nunca transitório | Propaga `httpStatus` |
| 16 | `forwardController` | Sem try/catch (UltraMSG lança → 500, linha órfã, lote abortado) e sem `referenceId` (reenvio às cegas) | `providerDeEncaminhamento` (Proxy: blinda `send*` e injeta `crm-{id}`) |
| 17 | `outboundController` contato/localização | Idem sem try/catch | `enviarSemEstourar` |
| 18 | enquete, produto, catálogo, Pix | Falha transitória virava `erro`; Pix mandava o texto reserva junto com o cartão | `mapProviderSendResultComTransitoria`; texto reserva só em recusa definitiva |
| 19 | `whapiRecipientResolverService` | `wa_id` do cadastro usado sem conferir com o telefone da conversa → envio ao número antigo após edição | Só confia se `isSameWhatsappIdentity`; senão revalida e substitui |
| 20 | idades (`messageAgeMs`, política de mídia, órfã) | `Date.parse` de `timestamp without time zone` dependia do fuso do servidor | `parseTimestampSemFusoComoUtc` |
| 21 | `mediaNormalizers.convertImageToWhatsappJpeg` | PNG/WebP transparente virava fundo PRETO (comprovado por execução) | Compõe sobre branco |
| 22 | `mediaMessageController` | Upload da requisição deduplicada ficava órfão no disco | `removerUploadDescartado` |

### NÃO alterado — decisão do Miguel (automação e bordas)

- Envios de AUTOMAÇÃO (chatbot, triagem, fora do horário, finalização, regras): enviam ANTES de
  gravar; exceção UltraMSG some sem linha; `sendMessage` do webhook descarta
  `transportError/httpStatus`; job de inatividade fecha a conversa mesmo se a mensagem falhou;
  falha na mensagem de ausência desativa a finalização daquela conversa; reconciliação marca
  `sent` linha de automação sem id. Mexer aqui muda comportamento de bot (risco de duplicar
  menu) — precisa de desenho próprio.
- Conversa só-LID no Whapi responde 400 (o adapter aceita `@lid`, mas o fluxo cria cliente a
  partir do telefone); número internacional de 10/11 dígitos tratado como BR; triagem Whapi cai
  no menu de texto em falha transitória; worker de campanha reenvia timeout; endpoint CRM
  (idempotência em memória, texto após áudio descartado); cópias `-wa.*` deixadas por
  encaminhar/reenviar vídeo e imagem; `kill_timeout` do PM2 (1,6 s) e `server.requestTimeout`.

---

## 2026-10-09 — Auditoria do RECEBIMENTO (áudio recebido que só tocava após F5)

Causa principal estava no frontend (`url_absoluta` presa — ver doc 08 do frontend). No backend:

| Onde | Defeito | Correção |
|------|---------|----------|
| `mediaR2MirrorService.emitirMidiaAtualizada` | Troca `/uploads` → `/media/r2` emitida só na sala `conversa_<id>`; quem recebeu o `/uploads` pela sala do usuário ficava com URL de arquivo que seria purgado | Usa `emitirEventoConversaVisivel` (sala + usuários), `criado_em` normalizado; fallback para a sala |
| `mediaR2MirrorService.runR2LocalCleanup` | Corte pela idade da MENSAGEM: mídia antiga espelhada pela varredura perdia o arquivo local no mesmo tick | `_espelhadasEm` (id → instante da troca): respeita a janela desde a troca |
| `helpers/inboundMediaRetryPolicy` | 1ª retentativa da cópia só após 60 s (corrida com o upload do provedor deixava o áudio 1 min sem tocar) | Degrau de 10 s antes (10s, 1min, 5min, 15min, 30min, 1h; 7 tentativas) |
| `app.js` (compression) | Guarda de `/media` e `/uploads` usava `req.path` (já sem o prefixo do router) — código morto | `req.originalUrl` + nunca comprime requisição com `Range` |
| `webhookZapiController` (idempotência, mídia tardia) | `update` por `id` sem `company_id` | Filtro `company_id` |

Não alterado (decisão): mídia gravada SEM URL nunca é reparada sozinha (placeholder aceito só
`(mensagem)`, `messages_updates` com link ignorado, reprocesso responde `definitivo` para
`sem_url_remota`) — é o desenho documentado do master; `/media/proxy` bufferiza o upstream inteiro
antes do 1º byte.

---

## 2026-10-15 — "Não foi possível enviar" numa mensagem ENTREGUE (alarme falso)

Relatado com print: dois PDFs e um texto marcados em vermelho ("Enviada — o WhatsApp não
confirmou a entrega" + botão "Reenviar mesmo assim") numa conversa em que o cliente já tinha
recebido tudo.

**Causa:** a regra de 08/10 (doc, parte 4, item 2) marcava `erro` quando o prazo
`PENDING_OUTBOUND_WHAPI_UNACKED_FAIL_MINUTES` (120 min) vencia sem ACK de entrega. O `whatsapp_id`
só existe porque o provedor ACEITOU a mensagem; ausência de ACK é ausência de informação, não
recusa. Quando o canal não entrega ACKs (evento `statuses` desligado, channel-store recriado,
id de outro canal), TODA mensagem virava falha 2 h depois.

| Onde | Antes | Agora |
|------|-------|-------|
| `reconcile…` — id do provedor + sem registro + sem ACK no prazo | `erro`/`failed` | `sent` (último fato conhecido: o WhatsApp aceitou). Cura sozinha as linhas já marcadas, uma vez por linha (o guard `currentStatus !== 'sent'` impede reescrita por ciclo) |
| `reconcile…` — provedor AFIRMA `pending` após o prazo | `erro`/`failed` | nenhum desfecho inventado: nem erro (ele aceitou) nem entrega (ele diz que não saiu). Espera o ACK |
| `reconcile…` — SEM id do provedor | `erro` após a janela | inalterado: recusa real continua falha |

`erro` volta a significar "há evidência de falha". Testes: `pendingOutboundErroRepair` (13),
`envioFluxoAuditoria` (18, um reescrito). Suíte 219/2346.

### Revisão no mesmo dia — o que foi desfeito e o que foi adicionado

A primeira tentativa escondia o vermelho no FRONTEND (`erro` com `whatsapp_id` → tique de
enviada, sem botão). **Revertida.** `erro` com id também vem de falha que o provedor INFORMA
(`providerRowIndicatesFailure`: unsent/invalid/expired/failed, e o ACK `failed` do `statusZapi`,
que aplica enquanto a linha está em pending) — mascarar trocaria alarme falso por falha
silenciosa. Não há marcador confiável para separar os dois casos no cliente: a reconciliação
antiga e as falhas confirmadas gravam ambas `status_mensagem: 'failed'`.

Fica valendo: **`erro` só pode ser escrito com evidência de falha.** O backend é o único
responsável por isso, e a varredura de reparo cura as linhas antigas.

Encontrado na mesma revisão e corrigido (mesma família do alarme falso):

| Onde | Defeito | Correção |
|------|---------|----------|
| `reconcile…` — instância sem configuração (`skip_sem_instancia`) após 60 min | Marcava `erro` mesmo em linha que o provedor JÁ tinha aceitado. Token trocado / canal recriado derrubava em falha mensagens que saíram antes da queda | Só marca erro se `provedorNuncaAceitou(row)`; com id, apenas `skip_sem_instancia` |

Testes novos em `envioFluxoAuditoria`: instância sem configuração com id → `skip_sem_instancia`
sem update; sem id → `erro`.

## 2026-10-21 — Nome do contato: a agenda do celular está em `GET /chats`, não em `GET /contacts`

**Sintoma relatado:** a lista de conversas mostra número de telefone (ou um pushname inútil) em
vez do nome do cliente; o atendente não acha o cliente pelo nome.

### Contrato medido no canal de produção (MCP Whapi, só leitura)

Para o MESMO contato, os dois endpoints discordam:

| Chamada | Resposta |
|---------|----------|
| `GET /contacts/553497829258` | `{"phonebook":false,"saved":false,"id":"553497829258"}` — **sem nome** |
| `GET /chats/553497829258@s.whatsapp.net` | `{"name":"Claudia DB", …, last_message.from_name:"❤"}` |

Mais três, mesmo padrão: `553499934924` → `name: "DISTRIBUIDORA NEVADA LTDA"` (pushname
`"Rayssa"`), `553434215115` → `name: "Agro Fixo"` (pushname `"Agro Frutal"`), `5517997741156`
→ `name: "CDM FRIOS E LATÍCINIOS"`.

Conclusões, em ordem de importância:

1. **`GET /chats/{id}.name` é o nome salvo na agenda do celular conectado** — é o nome que o
   WhatsApp Web mostra e o que o atendente procura. É a fonte certa.
2. **`GET /contacts/{ContactID}` NÃO serve para isso.** Responde `saved:false` e sem nome para
   contato que claramente tem nome na agenda. Só é confiável para a entrada de agenda que o
   canal sincronizou (`GET /contacts` em lista devolve 1546 com `name`/`saved:true`).
   Quando traz `name`, pode ser **o próprio telefone formatado** (`"+55 34 3423-8595"`).
3. **O webhook (`from_name` / `notify` / `pushname`) é o pushname do CLIENTE, nunca o nome
   salvo.** `"❤"`, `"Rayssa"`, `"Agro Frutal"`. `isBadName` recusa `"❤"` → a lista caía no
   telefone cru. É esta a causa raiz do sintoma.
4. A LISTA `GET /chats` (sem id) **não** traz `name` nos itens — só o `GET /chats/{id}`. Então
   não existe backfill de nomes em 1 chamada; é uma leitura por chat.
5. `GET /chats/{id}` sofre do **9º dígito** como as ações de chat (doc 34): celular BR vive no
   canal quase sempre com 12 dígitos. `GET /chats/553497829258@…` → 200;
   `GET /chats/5534997829258@…` → 404.

### Quanto isso muda (as 9 conversas da 1ª página de `GET /chats`, 21/10)

| Chat | `/contacts/{id}` | `/chats/{id}.name` | Antes → agora |
|------|-------------------|---------------------|----------------|
| 553499709890 | sem nome | **Contador** | telefone → Contador |
| 553484143745 | sem nome | **Porto De Areia Marinheiro Lucineia** | pushname "Lucineia Rosa" → nome salvo |
| 553497829258 | sem nome | **Claudia DB** | pushname "❤" (recusado) → telefone → Claudia DB |
| 553434215115 | sem nome | **Agro Fixo** | pushname "Agro Frutal" → Agro Fixo |
| 553498157019 | **404** | sem nome | telefone (não há nome em lugar nenhum) |
| 553499000699 | **404** | sem nome | telefone (idem) |
| 5517997741156 | CDM FRIOS E LATÍCINIOS | idem | já funcionava |
| 553499934924 | DISTRIBUIDORA NEVADA LTDA | idem | já funcionava |
| 553496673937 | BORGES E PEREIRA COM DE TINTAS LTDA ME | — | já funcionava |

**4 de 9 ganham nome**; 3 já tinham; 2 não têm nome em fonte nenhuma (nunca foram salvos na
agenda e não têm pushname) e continuam no telefone — isso é o teto da API, não uma falha.
Note também os dois **404** em `/contacts/{id}`: antes faziam `getContactMetadata` devolver
`null` e abortar também a foto.

### O que mudou

| Arquivo | Mudança |
|---------|---------|
| `services/providers/whapi/chatsAdmin.js` | `getChat` passou a endereçar por `runOnChatCandidates` (antes `toWhapiChatId` sozinho → 404 silencioso no 9º dígito). `runOnChatCandidates` devolve `data` no sucesso e aceita `opts.quietNaoExistia`. Novo `getChatBookName(phone, opts)` — o nome da agenda |
| `services/providers/whapi/contacts.js` | `getContactMetadata`: quando `/contacts/{id}` não devolve nome **utilizável** (`isBadName` cobre ausente e telefone-como-nome), busca o nome em `getChatBookName` e o devolve em `name`. Opt-out por `opts.skipChatNameFallback` |
| `controllers/chat/groupAdminController.js` | Passa `skipChatNameFallback: true` — participante de grupo é chamada em leque e o 1:1 com ele quase nunca existe |
| `helpers/conversaEnrichment.js` | `needsEnrichment`: nome "ruim" conta como SEM nome. Antes o teste só pegava telefone cru, então pushname de emoji (`"❤"`) passava como nome e a conversa nunca era enriquecida |
| `helpers/contactEnrichment.js` | Novo `pickConversationDisplayName(cliente, nomeCache)`: nome bom do cliente > nome bom do cache > o que houver |
| `conversationListController.js` · `conversationDetailController.js` · `printController.js` | Usam esse helper no lugar de `clienteNome || nomeCache` cru |
| `controllers/webhookZapiController.js` | Os emits passaram a filtrar o nome cru do payload por `isBadName` — o pushname sobrescrevia no card o nome bom (o frontend aplica `nome_contato_cache` não-vazio sem reavaliar, `chatsStore.mergeConversaPartial`) e o nome certo só voltava no F5. **São 6 pontos, não 1** — ver "Revisão da mesma leva" abaixo |

**Por que o helper de exibição era necessário:** `getDisplayName` cai em `pushname` e depois no
telefone, e a ordem era `clienteNome || nome_contato_cache`. O enriquecimento da lista roda com
`skipPersistence` e grava só em `nome_contato_cache` — então um pushname ruim (`"❤"`) ganhava do
nome da agenda recém-descoberto e a conversa continuava mostrando "❤". Agora um nome **ruim** do
cliente não ganha do cache; nome bom (manual, planilha, `nome_protegido`) continua ganhando.

**Por que só esses 4 arquivos:** `getContactMetadata` é a ÚNICA porta pela qual o nome do
WhatsApp entra em `clientes.nome` / `conversas.nome_contato_cache`. Quem passa por ela:
`syncUltraMsgContact` (webhook de cada mensagem, enriquecimento da lista, cadastro manual de
contato, `groupSender`) e `syncFotosProgressivaService`. Corrigir a porta corrige todos.

O score já estava certo e não foi tocado: `contactEnrichment.SOURCE_SCORE` dá 110 a
`syncUltramsg`/`name` contra 70 de `nome_existente` — então o nome da agenda **substitui** um
nome que tinha nascido de pushname, e `manual` (120) / `import_planilha` (200) /
`nome_protegido` continuam ganhando dele.

### Revisão da mesma leva — o pushname cru vazava em 6 lugares, não em 1

A primeira versão guardou só o emit de `conversa_atualizada`. A revisão achou os outros: todo
nome cru deste payload é o **pushname do cliente**, e o cache do banco já o recusa
(`chooseBestName`/`isBadName`) — mas quem **emite** não recusava.

| Onde | Levava | Agora |
|------|--------|-------|
| `conversa_atualizada` | `nomeParaCache` | `nomeCacheExibivel` |
| `nova_conversa` | `nomeParaCache || senderName || chatName || phone` | `nomePayloadExibivel || phone` |
| `nova_mensagem` (`buildNovaMensagemPayload`) | guarda só contra telefone — "❤" passava | recebe os nomes já filtrados |
| inbox do CRM Avançado (`scheduleInboundCrmForward`) | idem | `nomePayloadExibivel` |
| lead no CRM (`scheduleInboundLeadCapture`) | idem — o lead nascia chamado "❤" | cada candidato filtrado |
| `contato_atualizado` (`textMessageController`) | `getDisplayName(cli)` ganhava do cache **e** de `synced.nome` | prioridade explícita |
| painel de supervisão (2 pontos) | `getDisplayName() || nome_contato_cache` | `pickConversationDisplayName` |

A regra agora mora em um lugar: `primeiroNomeUtilizavel(...nomes)` em `helpers/contactEnrichment.js`.
**Cada emit mantém a SUA cadeia de origem** — o filtro não foi usado para ampliar o que vai no
payload, só para recusar o que não é nome. Critério da varredura: todo lugar onde
`getDisplayName(cliente)` vinha **antes** de `nome_contato_cache` estava invertido, porque
`getDisplayName` cai em `pushname`. Sobrou zero (grep no doc).

Ficaram **de fora de propósito**: `remetente_nome` de mensagem de grupo (ali o pushname do
membro é o certo, é o que o WhatsApp mostra) e os `getDisplayName()` de relatórios, SLA, IA e
dashboard, onde não existe cache na cadeia e o pushname é só fallback de exibição.

### Replay contra as respostas medidas do canal

As 10 respostas reais de `/contacts` + `/chats` passadas pela lógica nova com o `isBadName` de
verdade: **5 mudam para melhor** (inclusive o caso de `name` = "+55 34 3423-8595"), 3 já estavam
certas **e não gastam chamada a `/chats`**, 2 não têm nome em fonte nenhuma e seguem no telefone.

### Como o passivo é recuperado (nada disso é novo)

1. **Próxima mensagem recebida** de cada conversa — o webhook chama `syncUltraMsgContact`.
2. **Abrir a lista de conversas** — `enrichConversationsWithContactData`, até 15 por request.
3. **Botão "Sincronizar fotos"** (`POST /chats/sincronizar-fotos-perfil` →
   `syncFotosFullProgressiva`) — varre até 10.000 clientes e agora grava nome junto com a foto.
   É o backfill mais completo da base existente.
4. **Botão "Sincronizar contatos do celular"** — `GET /contacts` em lista, que continua sendo a
   fonte boa para a agenda inteira (1546 nomes no canal medido).

### Custo

A chamada extra só acontece para contato **sem** nome utilizável — quem já tem nome bom não
gasta nada (teste cobre). Para quem não tem: 1 leitura de chat no caso comum (o endereço cru é
o que o canal tem), 2 no pior caso (variante do 9º dígito). Cache de 5 min por
(telefone, empresa) do `syncUltraMsgContact` vale para o resultado inteiro.

### Testes

`tests/whapiNomeAgendaDoChat.test.js` — 19 casos: nome vem do chat quando `/contacts` não tem;
telefone guardado com o 9º acha o chat sem ele (e na ordem certa); telefone formatado no `name`
não conta como nome; nome bom não consulta `/chats`; `skipChatNameFallback` não gasta chamada;
chat sem nome não inventa nome; `from_name` do chat NÃO é lido como nome; `getChat` lê o chat
sem o 9º dígito; 404 em todos os endereços é explicado. Mais 4 casos de `needsEnrichment` e
6 de `pickConversationDisplayName`. E `tests/webhookEmitNomeRuim.test.js` — 3 casos sobre o
emit (emoji e telefone não vão; pushname de verdade vai). Suíte completa: 3225 testes (251 suítes).

## 2026-10-29 — "Sincronizar contatos do celular" não puxava todos nem com o nome certo

**Sintoma (Miguel):** o botão em Configurações → Clientes não trazia todos os contatos do celular,
e parte dos que vinham ficava sem nome ou com nome errado.

### Medido no canal de produção (script só leitura, 29/10)

`GET /contacts` com `count=500` paginado, 1547 itens:

| situação na lista `/contacts` | quantos |
| --- | --- |
| `name` utilizável (`saved:true`) | 866 |
| `name` = telefone formatado ("+55 34 3423-8595", `saved:true`) | 10 |
| **sem `name`** (`saved:false`) | 670 |
| id inválido (`"0"`) | 1 |

Amostra de 25 dos 680 sem nome utilizável, consultando `GET /chats/{id}`: **7 tinham o nome da
agenda no chat** (contatos salvos que a lista reporta como `saved:false` — o mesmo furo da seção
de 21/10, agora na LISTA), 16 não têm chat, 2 têm chat sem nome. Projeção: ~190 contatos salvos
ficavam de fora a cada sincronização. Os 649 chats individuais de `GET /chats` que não estão em
`/contacts` (379) não têm nome em nenhum lugar (amostra 25/25) — não são contatos da agenda.

Antes, o provider descartava os 670 em silêncio (`mapWhapiContactForAgenda` exigia nome), os 10
nasciam sem nome (`isBadName` barra o telefone) e `pushname` — quando a lista o trouxesse — virava
nome com a prioridade máxima (`syncUltramsg`, 110), capaz de sobrescrever um nome bom.

### O que mudou

- `providers/whapi/contacts.js`
  - `getContacts` devolve também **`semNome: [ids]`**: todo item individual cujo `name` falta ou é
    ruim (`isBadName`). `pushname`/`notify` deixaram de contar como nome da agenda.
  - **`getAgendaNamesFromChats(ids, opts, { shouldStop, onProgress })`**: lê `GET /chats` paginado
    UMA vez (a lista não traz `name`; serve só como índice de quem tem conversa, chave
    `phoneKeyBR` ±9º dígito) e só então `GET /chats/{id}` por contato, 3 em paralelo, via
    `getChatBookName` (tolera o 9º dígito). Sem chat → não gasta chamada. Se a lista de chats
    falhar, consulta todos os ids. Devolve `{ names: Map, total, verificados, encontrados, semChat,
    chatSemNome, cancelado }`.
- `contactSyncService.runContactSyncFull`: nova fase **`completando_nomes`** entre "buscando" e
  "importando" (só quando o provider expõe `getAgendaNamesFromChats`; UltraMSG segue igual).
  Contato sem nome na lista + nome no chat → entra na importação com o nome da agenda; contato
  com telefone-como-nome → ganha o nome do chat; sem chat/sem nome → não nasce (não é agenda).
  Progresso e cancelamento funcionam na fase. Stats novos: `totalSemNomeNaLista`,
  `totalNomesDoChat`, `nomesVerificados`, `nomesTotal`; aviso ao final com o total completado.
- Teto `SYNC_MAX_CONTATOS` **2500 → 10000**. Cada execução relê a agenda do início, então o
  excedente NUNCA entrava em outra rodada — o aviso prometia "rode novamente para trazer o
  restante", o que era falso; agora diz para aumentar a env.
- `helpers/contactSyncStatus.js` expõe `nomes_verificados`/`nomes_total`/`nomes_do_chat`;
  frontend `ClientesSection.jsx` mostra "Completando nomes pela conversa: X de Y…".

### Custo

Para este canal: 1547 contatos → 4 chamadas `/contacts` + 2 `/chats` (índice) + ~250 `GET
/chats/{id}` (só quem tem conversa, ~9/25 da amostra), antes das fotos. Nome que entra vem com
fonte `syncUltramsg` (110): troca pushname/nome ruim, nunca nome protegido (manual/planilha).

### Fora do escopo / residual

- `ultramsgContactsSyncService.syncViaContactsApi` (usado por "sync-all" de grupos) não ganhou a
  fase de chats — só o job do botão (`runContactSyncFull`).
- `/chats/{id}` continua sem resposta para contato salvo que nunca conversou pelo canal: esse só
  entra quando a lista `/contacts` trouxer o nome.

### Testes

`tests/whapiAgendaNomesPelosChats.test.js` (6): provider (semNome, índice de chats lido 1 vez,
9º dígito, lista de chats indisponível, shouldStop) e serviço (importa pelo chat, telefone-como-
nome ganha nome, sem chat não inventa, cancelamento, UltraMSG intacto).
`tests/whapiProvider.test.js` ajustado: pushname não é nome.

---

## 2026-11-10 — "Faltam grupos no sistema": quatro perdas, nenhuma com erro na tela

Pedido do Miguel: certificar que os grupos são puxados corretamente e fazer todos aparecerem.
Medido no canal e no banco de PRODUÇÃO (MCP Whapi + script só leitura).

### O que estava acontecendo

Banco: 432 conversas `tipo='grupo'`, **zero** com id legado. O canal da empresa 1 tem 2 grupos e
um deles — "WM Sistemas de Gestão", **397 participantes** — não existia em nenhuma linha.

| # | Perda | Evidência |
|---|---|---|
| 1 | **Whapi pagina em 100 e ninguém mandava `count`** | `GET /groups` → `{"count":100,"total":2}` (o `count` ecoado é o *default*); `GET /chats?count=1` → `{"count":1,"total":723}`. `getChats`/`getGroups` não mandavam `count`/`offset`: da empresa com 723 chats chegavam 100, e do 101º grupo em diante nada |
| 2 | **Id LEGADO de grupo descartado** | `extractGroupFields` exigia `digits.startsWith('120')`. Grupo criado antes de 2021 tem id `<dono>-<criação>@g.us` (`553484079741-1553807524@g.us`) → `null`, pulado em silêncio |
| 3 | **Grupo legado casava com a conversa INDIVIDUAL do dono** | `findOrCreateConversation` gera a variante `<dono>` = `553484079741`, que é a conversa 452 (`tipo='cliente'`) da empresa 1. O grupo não era criado, as mensagens dele iriam para o individual e o `needsGroupUpdate` ainda reescrevia o telefone dessa conversa com o id do grupo |
| 4 | **Sync só varria a instância DEFAULT** | `syncGroups`/`syncFromChats` só recebem `company_id`; `resolveConfig` cai em `getDefaultWhatsappInstance`. Empresa 25 tem 2 números ativos (25 e 26) — os grupos do 26 só entravam por mensagem ao vivo |

### O que mudou

| Arquivo | Mudança |
|---|---|
| `services/providers/whapi/chatsAdmin.js` | `fetchWholeList` novo: pagina `/chats` e `/groups` por `count`/`offset` até cobrir `total` (página `WHAPI_LIST_PAGE_SIZE`, default 200; teto `WHAPI_LIST_MAX_PAGES`, default 60). Dedup por id + parada quando a página não traz nada novo (canal que ignora `offset`). `opts.count`/`opts.offset` explícitos seguem valendo como UMA página |
| `services/ultramsgGroupsSyncService.js` | `extractGroupFields` aceita id legado e devolve `telefone` **sem** `@g.us` mas **com** o hífen — o mesmo formato que `findOrCreateConversation` grava (dígitos colados criariam linha dupla). `listSyncTargets` varre todas as instâncias ATIVAS; `syncGroups`/`syncFromChats` iteram por número e falha de um não derruba o outro. `persistirGrupo` centraliza find/create: procura **sem** filtro de instância (grupo é um só por empresa, mesmo com 2 números dentro dele), carimba `whatsapp_instance_id` quando a linha estava nula e cria pelo caminho do webhook |
| `helpers/conversationSync.js` | `tipo` entrou no `CONVERSA_INSTANCE_SELECT`; `filterRowsByConversationKind` aplica-se ao caminho principal, à adoção de legada e ao refetch de corrida: **grupo nunca casa com individual e vice-versa** |

Bônus do `persistirGrupo`: `getGroupMetadata` (1–2 chamadas HTTP por grupo) só roda quando falta
nome ou falta foto. Num re-sync de empresa com ~150 grupos isso sai de ~300 chamadas para zero —
importa porque a Whapi pausa o canal em 429.

### Dry-run contra produção (10/11, nada gravado)

- empresa 1: **criaria "WM Sistemas de Gestão" (397 participantes)**; o outro grupo já existia.
- empresa 25: criaria 7 grupos entre os 2 números (inclui o legado "Somos FrutalCred") e daria
  nome a `VCTEX & FRUTALCRED` e `CREDFRANCO COMUNICADOS`, hoje com `nome_grupo = NULL`.
- empresa 31: canal devolve 0 grupos (os 34 do banco vieram de webhook) — sync nunca apaga.

### Fora do escopo / residual

- **Aba "Abertas" exige mensagem no grupo**: `conversationListController.js:1048`
  (`if (c.is_group) return c.ultima_mensagem != null`) + frontend `exibir_badge_aberta` sempre
  `false` para grupo. Grupo recém-importado sem mensagem na nossa base aparece em "Todas", não em
  "Abertas"; e na "Minha fila" o admin só vê grupo que ele fixou. É desenho ("grupo não tem estado
  de atendimento"), mexer nisso é backend+frontend acoplados — **não alterado**.
- Conversa INDIVIDUAL em `syncFromChats` segue sem carimbo de instância (carimbar ali duplicaria
  conversa de número que já tem linha com instância nula — fora do escopo de grupos).
- 23 grupos antigos com `whatsapp_instance_id IS NULL` (cid1: 3, cid26: 11, cid29: 9): o sync
  carimba na próxima passada; quem quiser antecipar, SQL no fim desta seção.
- UltraMSG: `getGroups`/`getChats` não ganharam paginação (não há sinal de teto; empresa 19 tem
  149 grupos). As 3 instâncias UltraMSG (5, 18, 19) estão **paradas por não-pagamento** — o canal
  devolve 404 com essa mensagem, então não houve como medir.
- **Achado lateral (não corrigido)**: `services/providers/ultramsg/http.js` loga a URL crua em
  qualquer resposta ≥400, e a URL do UltraMSG leva `?token=` — token em claro no log de produção
  toda vez que uma chamada falha. A redação de `helpers/redactUrlSecrets.js` não alcança esse log.

### Testes

`tests/gruposSyncCompleto.test.js` (14): paginação (`/groups` e `/chats` em várias páginas,
`count`/`offset` em toda página, anti-laço de página repetida, pedido explícito de uma página),
id legado aceito/recusado, grupo legado × conversa individual do dono nos dois sentidos + grupo
existente não duplicado, e multi-número (2 instâncias consultadas, inativa de fora, fallback de
default, falha de um número não derruba o outro). Suíte completa: **3628 testes, 279 suítes, ok**.

### SQL opcional (carimbar a instância dos grupos antigos) — o Miguel roda no editor

```sql
-- Só empresas de UM número ativo: sem ambiguidade de qual instância carimbar.
UPDATE conversas c
SET whatsapp_instance_id = i.id
FROM (
  SELECT company_id, MIN(id) AS id, COUNT(*) AS n
  FROM whatsapp_instances WHERE ativo = true GROUP BY company_id
) i
WHERE i.n = 1
  AND c.company_id = i.company_id
  AND c.tipo = 'grupo'
  AND c.whatsapp_instance_id IS NULL;
```

### Certificação contra os 25 números ativos (10/11, só leitura, nada gravado)

Varredura de todo canal ativo: `/groups` + `/chats` paginados vs. `conversas tipo='grupo'`.

```
numeros ativos auditados: 25 (erros: 0)
grupos no canal (uniao /groups + /chats): 195
   ja no banco: 118
   entrariam no sync: 77
   DESCARTADOS pela validacao: 0      ← era aqui que o id legado sumia
```

- **`/groups` fechou exato em 25/25 números** (coletado == `total` da API). É a fonte completa.
- **`soEmChats = 0` em 25/25**: nenhum grupo existe só em `/chats`. Logo o botão pode chamar
  `/groups/sync` (barato) em vez de `sync-all`.
- Os 77 que entram incluem **Caracol Uniformes: 30 grupos, nenhum no banco** (todos de id
  legado), "Classificados Gaúcha do Norte" (396 participantes), "Zurich / Seguralta" (374) e
  "WM Sistemas de Gestão" (397).

**`/chats` e o `total` que não bate.** 10 números fecham abaixo do `total` (ex. empresa 1:
708 de 723). Investigado: `GET /chats?count=50&offset=700` devolve 23 itens e **todos os 23 já
estavam coletados** — zero novos. O `total` da Whapi conta posições, não chats distintos; 708 é
a lista inteira. Mesmo assim a paginação foi endurecida: o offset passou a ser o nº de itens
**distintos** já coletados (não posições lidas nem página × tamanho), porque `/chats` é ordenado
por atividade e reordena entre as páginas — com offset por posição a cauda cairia fora. Encerra
em página vazia, página só com repetidos, ou ao cobrir o `total`.

### Botão "Sincronizar todos os grupos" (Configurações → Clientes)

- `frontend/src/configuracoes/sections/ClientesSection.jsx`: botão abaixo de "Sincronizar fotos
  de perfil", chama `syncGroups()` (`POST /integrations/whatsapp/groups/sync`, que já existia em
  `api/whatsappIntegration.js`) e, no fim, `requestChatListResync({ force: true })` para a lista
  de conversas reler — os grupos nascem durante o clique.
- `controllers/whatsappIntegrationController.js`: a resposta de `/groups/sync` passou a devolver
  `numeros` (quantos números foram varridos) e `errors` (até 5). Com multi-número o sync pode dar
  certo num canal e falhar noutro; sem isso a tela diria "OK" escondendo a falha.
- Mensagem na tela: "N grupo(s) encontrado(s) em M número(s): X novo(s), Y atualizado(s), Z sem
  alteração", mais uma linha âmbar com os avisos. Rate limit do endpoint: 3 cliques por minuto
  (429 com o motivo na tela).
- Testes: `frontend/e2e/sincronizar-grupos.spec.js` (3, Playwright com API mockada): botão não
  dispara sozinho ao abrir a tela, resultado com contagem, falha de um número vira aviso, 429
  mostra o motivo e reabilita o botão.

> **Armadilha:** `npm run build` no frontend reescreve `dist/`, que é versionado — e a memória de
> 24/10 avisa que um rebuild arrasta Orçamento/IA para produção. Para só conferir se compila use
> `npx vite build --outDir <pasta fora do repo> --emptyOutDir`.

### 2026-11-10 (parte 2) — o que faltava para o grupo APARECER, e o token no log

Depois do sync, três pendências que eu tinha deixado anotadas foram fechadas a pedido do Miguel.

**1. Grupo sem mensagem agora entra em "Abertas".** A regra `if (c.is_group) return c.ultima_mensagem != null`
(`conversationListController.js`) vinha de quando grupo só nascia por mensagem recebida. Com o
sync importando a lista do WhatsApp, o grupo recém-criado tem **0 mensagens na nossa base** e
sumia justamente da aba onde o atendente ia procurar — exatamente o sintoma do pedido original.
Grupo não tem estado de atendimento, então não há o que "aguardar": ou a empresa participa, ou não.
Mexeu em três pontos, que têm de andar juntos ou o badge discorda da lista:

| Ponto | Antes | Agora |
|---|---|---|
| `conversationListController.js` (pós-filtro "aberta") | exigia `ultima_mensagem` | grupo passa sempre |
| `chatListCountsService.js` (`rowVisibleInPostFilteredList`) | `isGroup → rowHasMessage(row)` | `isGroup → true` |
| `frontend/src/chats/chatListQueryHelpers.js` | `exibir_badge_aberta !== false` derrubava TODO grupo (o backend força `false` para grupo), nos dois portões: `chatRowIsStaleForTab` e `rowStillBelongsToActiveTab` | grupo sai antes da checagem de badge nos dois |

Sem a parte do frontend, o GET trazia o grupo e o realtime o removia em seguida.

**2. Token do UltraMSG parou de vazar no log.** `services/providers/ultramsg/http.js` logava a URL
crua e a URL do UltraMSG leva `?token=` (a API não aceita header). O log dispara em **toda**
resposta ≥ 400 — e as 3 instâncias paradas por não-pagamento respondem 404 a cada chamada, então
o token da instância ia em claro para o log de produção continuamente. Agora passa por
`helpers/redactUrlSecrets.js` (`params` já era sanitizado; a URL não era). O endpoint continua
legível no log: redige-se o VALOR, não o rastro.

**3. SQL dos dois reparos de dados:** `docs/2026-11-10-grupos-e-fila.sql` — carimbar a instância
nos grupos com `whatsapp_instance_id IS NULL` (só empresas de um número ativo) e reenfileirar as
adições que falharam pelo 9º dígito. Cada bloco tem um SELECT de conferência antes do UPDATE; o
bloco 2 só depois do deploy, senão falha igual.

Testes: `tests/grupoAbertasEUltramsgLog.test.js` (7). Suíte: **3655 testes, 283 suítes, ok**.
Frontend: 60/60 scripts Node e `e2e/configuracoes-local-mock.spec.js` 12/12.

> **Armadilha de e2e (confirmada de novo):** `configuracoes-local-mock.spec.js` falha de forma
> intermitente no arranque a frio do Vite — aqui falhou uma vez e passou nas duas conferências
> seguintes, com e sem as mudanças. Antes de atribuir a falha ao seu código, rode o arquivo de
> novo com o dev server já quente.

## 2026-11-13 — O grupo antigo não cabe no banco: `conversas.telefone varchar(20)`

Depois do deploy das correções de 10/11, o botão "Sincronizar todos os grupos" passou a devolver
aviso âmbar em vez de silêncio:

```
11 grupo(s) encontrado(s) em 1 número(s): 1 novo(s), 0 atualizado(s), 8 sem alteração.
2 aviso(s): 553484315821-1634262477: value too long for type character varying(20)
          · 553499723470-1584628565: value too long for type character varying(20)
```

**A conta fecha:** 1 + 0 + 8 = 9 gravados, 2 recusados pelo banco = os 11 do canal. Nenhum grupo
sumiu no caminho — a listagem e o filtro estão certos; quem recusa é o Postgres.

**A causa:** `conversas.telefone` é `character varying(20)` em produção
(`supabase/schema.sql` é um dump sem os comprimentos, por isso não aparece lá). O id de grupo
LEGADO é `<telefone do dono>-<timestamp da criação>` → `553484315821-1634262477` tem **23
caracteres**. O id moderno (`120363…`) tem 18 e sempre coube — por isso só os grupos pré-2021
falham, e por isso a correção de 10/11 (aceitar o id legado em `extractGroupFields`) trocou um
descarte silencioso por um erro visível: o código agora chega ao INSERT e o INSERT é que morre.

Vale para os **dois** caminhos, porque ambos passam por `findOrCreateConversation`
(`helpers/conversationSync.js`, passo 6 — `telefoneToInsert`): o botão de sync E o webhook de
inbound. Ou seja, mensagem de grupo antigo também não cria conversa. Explica a medição de 10/11
("432 grupos no banco, **zero** com ID legado") sem precisar de apagamento nenhum.

### O que mudou

1. **Migration (NÃO aplicada — o Miguel roda no SQL Editor):**
   `supabase/migrations/20261113120000_conversas_telefone_grupo_legado.sql` —
   `alter table public.conversas alter column telefone type character varying(64)`, com SELECT de
   conferência antes e depois e a query que lista os grupos legados já gravados. Nenhuma view
   depende da coluna; os índices de `telefone` são recriados pelo próprio ALTER (ACCESS EXCLUSIVE
   durante a reescrita → rodar fora do pico). **Migration antes do deploy** (anti-padrão 14) e,
   depois dela, clicar de novo em "Sincronizar todos os grupos".
2. **`services/ultramsgGroupsSyncService.js`** — novo `descreverFalhaDeGrupo()`: `22001` (ou a
   mensagem "value too long for type character varying") vira *"ID de grupo antigo não cabe na
   coluna telefone — aplicar a migration conversas.telefone"*. O aviso âmbar passa a dizer o que
   fazer em vez de despejar o erro cru do Postgres. Os outros grupos continuam entrando.

### Testes

`tests/gruposSyncCompleto.test.js` ganhou 1 caso (18 no arquivo): 22001 num grupo não derruba o
outro e o aviso cita a migration, não o `character varying`.

### Residual

- `clientes.telefone` deve ter o mesmo `varchar(20)` — nenhum caminho grava id de grupo lá
  (grupo entra com `cliente_id = null`), então ficou fora desta migration.
- Enquanto a coluna não for ampliada, grupo antigo continua sem entrar por nenhum caminho; não
  adianta re-sincronizar.

---

## Menu da Triagem aparecia como "Mensagem" — eco chegou antes do insert (18/11/2026, não deployado)

**Sintoma:** a bolha do menu interativo da Triagem Whapi ("Olá! Seja bem-vindo(a)… escolha o
setor") aparecia como **"Mensagem"**, e a citação do cliente ao responder também ("Você ·
Mensagem"). Intermitente: a mesma empresa gravou o menu certo 17 min antes (conversa 38572 ok,
27939 quebrada).

**Causa (corrida de dois lados):**
1. `webhookWhapiController.normalizeWhapiMessageToInternal` não lia o corpo de um interactive
   **enviado** (`from_me`, `interactive: { body: { text } }`) — `extractInteractiveReply` só cobre
   resposta tocada. Texto vazio → `(mídia)` → `(mensagem)` (webhookZapiController, espelhamento fromMe).
2. Se esse eco chega **antes** de `whapiTriageService.insertBotBubble`, o insert da triagem bate
   no índice único `(conversa_id, whatsapp_id)` e era só logado (`falha ao gravar bolha outbound`)
   e descartado. Pista na linha: `criado_em` sem microssegundos (timestamp do provedor) e
   `tipo='texto'` em vez de `interactive`.

**Correção:**
- Normalizador: `extractSentInteractiveBodyText` (exportado em `_test`) dá o texto do corpo ao
  eco `from_me` de `type: 'interactive'`. Inbound não muda (até 11/12 — ver "Inbound sem texto legível" no fim).
- `insertBotBubble`: em 23505 com id rastreável, `completeEchoRowWithBotContent` preenche só o que
  o eco não soube gravar — texto placeholder, `tipo` genérico, `reply_meta` ausente — nunca status
  nem texto real; emite realtime só se mudou algo.
- Teste: `tests/whapiTriageEcoAntesDoInsert.test.js` (7 casos).

**Dados antigos:** a correção não reescreve linhas já gravadas — reparar por SQL pontual.

## Anúncio "clique para WhatsApp" (Instagram/Facebook Ads) vira cartão (23/11/2026, não deployado)

**Sintoma:** no WhatsApp a mensagem do lead aparece com o cartão do anúncio (criativo + título +
texto + instagram.com) acima de "Olá! Posso ter mais informações sobre isso?"; no sistema aparecia
só o texto. **Não é `link_preview`:** é mensagem originada de anúncio (CTWA).

**Contrato (doc Whapi "Incoming message from Facebook Ads"):** `type: 'text'`, texto do cliente em
`text.body`, anúncio em `context.ad = { title, body, media_type, preview_url, media_url,
source: { id, type, url }, attrib, ctwa }` (+ `context.conversion { data, source }`). Só vem quando a
mensagem nasce do clique no anúncio. Antes o normalizador ignorava `context.ad`.

**O que mudou:**
- `extractWhapiAdMeta(m)` (puro, exportado em `_test`): `context.ad` → `adMeta { title, body,
  media_type, image, media_url, source_url, source_type, source_id, ctwa }`. Aceita também os nomes do
  `referral` da Cloud API da Meta e do `externalAdReply`. Só inbound. `image` só se URL/data URI;
  `source_url`/`media_url` só http(s) (viram `window.open` no front).
- Texto vazio + anúncio em mensagem de TEXTO → corpo sintético `📣 Anúncio: <título>` e
  `adMeta.texto_sintetico = true` (senão seria descartado como placeholder; o front não repete). Foto/
  vídeo sem legenda não ganha o rótulo. Triagem não é afetada (número só no início; setor por
  igualdade exata).
- Plumbing igual ao `link_preview`: normalize → `extractMessage` → `applyInboundMediaFields` faz
  MERGE em `reply_meta.ad` (tipo segue texto).
- Front: `AdReferralMessage.jsx` + regras puras em `bubble/utils/adReferral.js`. Prioridade:
  anúncio > link comum.

**Residual:** `preview_url` é CDN da Meta e expira (cartão cai no fundo da marca) — espelhar no R2
seria outra etapa. "Buscar histórico" (`mapWhapiMessageForSync`) não grava `reply_meta` de nenhum
cartão (produto, pedido, link, anúncio) — limitação anterior do importador.

**Testes:** `tests/whapiInboundProduto.test.js` (bloco do anúncio, 9 casos); front
`scripts/test-conversa-bubble.mjs` (classificador + regras do cartão).

## Responder (citar) com mídia (29/11/2026)

`quoted` é aceito em `/messages/image|video|document|audio|voice|sticker` (esquema do MCP oficial).
O adapter já o aplicava (`applyQuoted` em `sendMediaByEndpoint`); faltava o `POST /chats/:id/arquivo`
passar `replyMessageId`. Regras, fallback sem duplicar e reenvios em
[06 § Citação](06-WHATSAPP-ULTRAMSG-E-WEBHOOKS.md). **PENDENTE DE VALIDAÇÃO live.**

## Cartão Pix: aceite não é entrega — reserva automática em texto (01/12/2026, não deployado)

**Medido em produção (10/11 a 01/12):** 98 cartões Pix (`/messages/interactive`, botão `copy`). 20
ficaram para sempre em `sent`, com textos de antes e depois lidos na MESMA conversa; `GET
/messages/{id}` confirma `sent`. Nenhum veio como erro. Todas as falhas são em Android (id inbound de
34 caracteres), cerca de 1 em 3; iPhone (26 caracteres) zero. O resultado se repete por contato.
Payload válido: é o WhatsApp descartando o botão (a Whapi documenta botões como instáveis).

**Correção** (`services/chat/outbound/pixReservaService.js`, sem migration):
- 20 s depois do cartão (45 s a mais se ainda no relógio) confere banco + provedor; sem entrega, manda
  a chave em texto UMA vez. Reivindicação atômica em `reply_meta.pix.reserva_em`. Não manda se o
  cartão foi apagado, entregue ou se o atendente já mandou a chave. Retomada após restart (15 min).
- Último cartão da conversa sem entrega (> 60 s), ou grupo → o próximo Pix já sai em texto.
- Texto da reserva ≠ texto do cartão de propósito (o eco é casado pelo texto).
- `PIX_RESERVA_TEXTO_ENABLED=false` desliga tudo.

**Também corrigido:** bolha sai antes do provedor responder; toque duplo (trava + 8 s no servidor);
conversa sobe na lista/modo simples recalcula; 401 do provedor não desloga mais o atendente; botão
copia a chave canônica (telefone com +55 — sem ele o banco lê como CPF; CPF/CNPJ sem pontuação);
`PUT /pix-config` valida a chave (CPF, CNPJ inclusive alfanumérico, e-mail, telefone, aleatória);
`POST /:id/pix` sem config devolve `code: 'PIX_NAO_CONFIGURADO'`.

**Em aberto:** `PUT /chats/pix-config` não exige perfil — qualquer atendente troca a chave Pix da
empresa. Testes: `pixReserva.test.js`, `pixEnvioController.test.js`, `pixCard.test.js`.

## Largura × altura da mídia na mensagem — `reply_meta.media_dims` (08/12 e 11/12/2026, não deployado)

**Problema:** ao entrar numa conversa com fotos a bolha nascia quadrada e só tomava a forma real
quando o arquivo decodificava (proxy 1,3–2s), já com a conversa à vista — as bolhas em volta
"pulavam" por segundos (5.ª rodada do salto ao abrir; frontend doc 14).

**O que mudou (sem migration — `reply_meta` é jsonb e já existe):**
- `helpers/mediaDims.js`: `dimsFromWhapiMedia` (campos `width`/`height` do objeto de mídia do Whapi),
  `imageDimsFromBuffer`/`imageDimsFromFile` (cabeçalho PNG, JPEG com EXIF 5–8 trocando w/h, GIF,
  WebP — sem dependência) e `withMediaDims` (merge, não apaga citação).
- Inbound Whapi: normalizador → `mediaDims` → `extractMessage` → `applyInboundMediaFields` grava
  `reply_meta.media_dims` em `imagem`/`video`/`sticker` (gif/short entram como vídeo).
- Envio pelo sistema (`mediaMessageController`): foto/figurinha têm o cabeçalho do arquivo enviado lido.
- Fotos antigas: `services/chat/presentation/mediaDimsEnrichment.js` lê o cabeçalho do arquivo em
  `/uploads` no `GET /chats/:id` (não no `?lista=1`). Só leitura, ≤80 por página, 128 KB por arquivo,
  cache em memória por nome; falha devolve a mensagem como veio. (Desde 11/12 também R2/vídeo e grava na linha — abaixo.)
- `media_dims` NÃO é citação: as rotinas de citação olham `name`/`snippet`/`thumb`/`replyToId`.

**Testes:** `tests/mediaDimsAbertura.test.js`.

**Atualização 11/12/2026 (não deployado):**
- `videoDimsFromBuffer` lê o `tkhd` da faixa de vídeo do MP4/MOV (matriz de 90°/270° troca w/h;
  só acha o `moov` se estiver no trecho lido — vídeo "faststart", o comum no WhatsApp).
  `mediaDimsFromBuffer`/`mediaDimsFromFile` escolhem pelo tipo. Vídeo enviado pelo sistema também
  grava `media_dims`.
- `r2Client.getObjectHead(key, bytes)`: GET com `Range` sobre URL pré-assinada (o Range não entra
  na assinatura), 2,5s de timeout, nunca lança.
- `enrichMediaDimsFromUploads(mensagens, { company_id, supabase })` agora cobre `/uploads/<nome>`
  (arquivo local) **e** `/media/r2/<chave>` (R2 — a empresa 1 tem o arquivo local purgado ~5 min
  após o espelhamento, então a 1.ª versão não a cobria), foto/figurinha **e vídeo**. A resposta
  espera no máximo 350ms; o que chegar depois segue em segundo plano. **Grava** o que achou na
  linha (`reply_meta` merge, `.eq('company_id').eq('id')`, só se ainda não tinha `media_dims`) —
  cada mensagem paga a leitura uma vez. Falha de rede no R2 não fica em cache.
- Salvaguardas: só lê chave `media/<company_id do usuário>/…` (formato do `buildStorageKey`) —
  nunca objeto de outro tenant; no máximo 6 leituras simultâneas no processo; `getObjectHead` lê o
  corpo em fluxo e corta em 128 KB mesmo se o R2 ignorar o `Range` (não baixa vídeo inteiro); 404
  vira Buffer vazio e fica lembrado como "sem medidas" (erro de rede não). A gravação é
  ler-e-mesclar `reply_meta` (não atômica): uma escrita de outro campo de `reply_meta` na MESMA
  linha nos mesmos milissegundos poderia se perder — janela mínima, aceita. `mensagens` não tem
  trigger de UPDATE (a gravação não mexe em `ultima_atividade` nem na ordem da lista).
- **Não validado contra o R2 real:** o GET com `Range` em URL pré-assinada (testado com `fetch`
  simulado). Conferir após o deploy: abrir conversa antiga da empresa 1 e ver `media_dims` gravado.
- **Residual:** vídeo com `moov` no fim do arquivo, mídia com link externo, arquivo perdido.

## Inbound sem texto legível era descartado: unknown, robôs de empresa, interativa "jpeg-…" (11/12/2026, não deployado)

**Sintoma (CCAA, 10/12):** a mensagem da Kimberly das 08:16 ("Deixei as provas… no envelope")
aparecia no celular e não no ZapERP. A das 15:10, que o Miguel achou que tinha sumido, **estava**
gravada (webhook 18:10:07 UTC, `processed`, linha 1208838).

**Causa:** o Whapi entregou a de 08:16 como `type: "unknown"`, sem corpo — o aparelho vinculado não
decifrou (é o "Aguardando mensagem" do WhatsApp Web; nem o `chats.patch` de 18:07 trazia o texto).
O normalizador gerava `body: ''` → `extractMessage` → `'(mídia)'` → `soPlaceholderMidia` no
`receberZapi` → **descartada**, com `webhook_logs.status = processed`. Auditoria dos `webhook_logs`
(08–11/12, todas as empresas) achou o mesmo descarte em mais três formatos, todos em conversa 1:1:
- `list` / `buttons` / `hsm` de empresa (`source: business_api`): texto em `list.body`,
  `buttons.text`, `hsm.body`, nunca lido. Ex.: o atendente operava o robô da Energisa pelo ZapERP e
  só via os próprios cliques; a corretora não via "pagamento confirmado" da Mapfre.
- `interactive` de empresa com cabeçalho de imagem (`interactive: { id: 'jpeg-…', body }`):
  `extractInteractiveReply` tomava o `id` da mídia como id de resposta → a bolha gravada era
  `jpeg-6c6d-696869-…` (≥ 20 linhas desde 20/11, empresas 12/14/15/19/20/25/28). Sem `id`, descartada.
- `system` / `subtype: biz_content_placeholder` (aviso de OTP "só no aparelho principal").

**Correção (`webhookWhapiController`, só inbound; from_me intocado):**
- `extractInteractiveReply`: sem sub-objeto de resposta e com `body` → `null` (não é resposta).
  `button_reply` / `list_reply` / `buttons_reply` seguem iguais.
- `extractBusinessMessageText(m, type)`: corpo (+ cabeçalho de texto em negrito) + opções como
  linhas `• Opção` (até 12). Rodapé e URLs de botão ficam de fora.
- `type: 'unknown'` → `TEXTO_MENSAGEM_INDISPONIVEL` (`helpers/inboundPlaceholderTexts.js`):
  "⏳ Mensagem não pôde ser exibida aqui (o WhatsApp não liberou o conteúdo). Confira no celular."
- Esses casos viram `type: 'chat'`. Só preenchem quando nada antes produziu texto.
- `receberZapi` (idempotência): `isTextoPlaceholderInbound` inclui o aviso → se o mesmo
  `whatsapp_id` voltar com texto real, troca o texto e emite `mensagem_editada` **sem**
  `editada:true` (a bolha atualiza no lugar; antes só emitia quando chegava URL de mídia).
- OTP (`one-time passcode`) vira texto em português com 🔒.

**Automação (revisão 11/12):** a mensagem automática de EMPRESA resgatada (lista/botões/hsm/
interativa/OTP) sai do normalizador com `inboundRoboEmpresa: true`; o `receberZapi` liga
`skipReopenPorEcoFraco` → grava, conta não lida e emite realtime, mas **não reabre** conversa
encerrada nem dispara chatbot/triagem Whapi/Smart Status (antes ela era descartada, então nada disso
acontecia; sem a guarda o nosso robô responderia "Opção inválida"/boas-vindas ao robô deles).
`unknown` NÃO leva a marca: é cliente real, segue como mensagem comum (reabre, triagem).
Fora do escopo e inalterado: o texto PURO desses robôs (`type: text`) já dispara triagem hoje.
`album` (contêiner) e `system` de outros subtipos continuam descartados.

**Validação em produção (11/12):** as 34.457 mensagens `messages.post` do Whapi de 08–11/12 foram
passadas pelo normalizador antigo (HEAD) e pelo novo + `extractMessage`. Só mudaram: in:list 53,
in:buttons 53, in:hsm 23, in:interactive 17, in:system 3, in:unknown 2 (1:1) + 18 (grupo). Nenhum
texto/voz/foto/documento/enviada mudou.

**Não explicado por isto (conferido, não é perda):** Daniella/Natalia (CCAA, 10/12 manhã) — as
mensagens foram gravadas e respondidas; a conversa sumiu depois por `chats.delete` (exclusão
sincronizada, doc 34). Foto "PROMOÇÃO RELÂMPAGO" etc. = status/transmissão.

**Testes:** `tests/whapiInboundSemTextoDescartado.test.js` (18, payloads com shape real);
`tests/receberZapiInboundSemTexto.test.js` (4, ponta a ponta: gravada + chatbot só quando deve);
`tests/whapiTriageEcoAntesDoInsert.test.js` atualizado (inbound interactive de terceiro agora usa
o corpo). **Dados antigos:** as linhas `jpeg-…` podem ser reparadas a partir do payload em
`webhook_logs` (mesmo `whatsapp_id`) — script ainda não feito. A da Kimberly não tem o que
recuperar: o Whapi nunca recebeu o texto.
