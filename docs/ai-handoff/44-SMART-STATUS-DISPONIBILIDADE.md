# 44 — Smart Status (Disponibilidade Inteligente dos atendentes)

> Criado em 2026-12-01. Migration `20261201120000_smart_status_disponibilidade.sql` **aplicada em produção em 01/12/2026**; backend `c6b355c` no ar.

## 1. O que é

Cada atendente controla a própria disponibilidade (almoço, pausa, reunião, treinamento, indisponível,
personalizada), manual ou automática; clientes podem receber **uma** resposta automática por conversa em
cada ausência; gestores acompanham a equipe em **IA / Bot / Automação → Disponibilidade dos Atendentes**.

## 2. Feature flag (dois níveis) — tudo desligado por padrão

| Nível | Como | Efeito |
|---|---|---|
| Servidor | `SMART_STATUS_ENABLED=false` no `.env` + restart | desliga em TODAS as empresas. Ausente/`true` = segue a empresa |
| Empresa | `disponibilidade_config.ativo` (tela Configurações gerais) | nasce `false`; sem linha = desligado |

Desligado: sem botão, agendamento, resposta ou filtro de distribuição. Nada é apagado. Ao desligar a
empresa pela tela, as ausências ativas são encerradas (motivo `funcionalidade_desativada`) para ninguém
ficar "preso" quando religar. Tabelas ausentes (migration pendente) = desligado, nunca 500.
`SMART_STATUS_INTERVAL_SECONDS` (padrão 30) ajusta o agendador.

## 3. Onde mora

- `services/disponibilidade/`: `gate` (flag) · `regras` (puras) · `configService` · `sessaoService` ·
  `autoRespostaService` · `scheduler` · `filaPolicy` · `pendentesService` · `ultimaMensagem` ·
  `painelService` · `relatorioService` · `fuso` (estrito: sem fuso a volta é pulada) · `acesso` (escopo/permissões) · `suporte` (auditoria/emit)
- `helpers/respostaAusenciaMarcador.js`, `controllers/webhookInbound/disponibilidadeInbound.js`
- `routes/disponibilidadeRoutes.js` → **`/api/disponibilidade`** (sem alias legado)
- Testes: `tests/smartStatus.test.js` (165) + `tests/helpers/disponibilidadeDb.js`. A MESMA suíte roda num
  Postgres real descartável: `SMART_STATUS_TEST_PG=postgres://postgres@127.0.0.1:PORTA/banco npx jest tests/smartStatus.test.js`
  (**recria o schema `public`** — só aceita 127.0.0.1/localhost).

## 4. A armadilha central: resposta automática ≠ resposta do atendente

Sem autor, o ZapERP decide "pessoa ou robô?" **pelo texto** (o atendente pode responder pelo celular e o
eco chega sem autor). O eco da nossa resposta contaria como fala humana. Por isso o texto enviado leva uma
**assinatura invisível** (U+2063 U+2060 U+2063), inserida **depois da primeira palavra** (no fim ela sumia nas
prévias cortadas em 280/500 caracteres), e estes pontos a reconhecem — **não remover nenhum**:

| Ponto | Sem ele |
|---|---|
| `chatbotTriageService.looksLikeBotMessage` | SLA, Supervisão, modo simples e ausência tratariam como humana |
| `absenceFinalizationService.tryMarkWaitingAfterHumanOutbound` | o eco marcaria "aguardando cliente" |
| `jobsController.timeoutInatividadeChatbot` | **encerraria a conversa** ("cliente não respondeu ao robô") |
| `jobsController.timeoutInatividade` | deixaria de devolver à fila |
| `ultimaMensagemPorConversa` → `restaurarClienteAguardando` | sumiria de Minhas Pendências e Supervisão |
| `atendimentoSemResposta/stateStore.fetchUltimaMensagem` | zeraria o alerta de cliente sem resposta |
| `dashboard/relatorios` | "tempo sem responder" zerado |
| `dashboard/metrics`, `aiDashboardService` (`semRespostaAusencia`; no-op em empresa que nunca configurou) | taxa e tempo de resposta inflados |
| `chatbotTriageService.hasHumanIntervenedRecently` | a triagem se calaria achando que uma pessoa respondeu |
| `webhookZapiController` (re-assina o eco) | WhatsApp que remove os invisíveis devolveria texto "humano" |
| `conversationSync` (merge de conversas) | perderia a trava de "já respondida" e reenviaria |
| front: `utils/respostaAusencia.js` em `chatListRowAtendimento`, `chatsStore`, `socket` | o card perderia "Aguardando atendente" |

Os caracteres são duplicados no front; `scripts/test-smart-status.mjs` falha se divergirem.

## 5. Garantias da resposta automática

1. Roda **depois** de a mensagem estar gravada, contada e emitida, em `setImmediate` e dentro de uma cadeia de
   promessas (exceção síncrona em `setImmediate` derruba o processo — a suíte pegou isso).
2. Só mensagem privada real (mesma régua do chatbot), inserida agora (não reentrega/eco), ≤ 10 min, posterior
   ao início da ausência, conversa aberta, não-grupo, com responsável ausente.
3. Se QUALQUER saída (triagem, regra, opt-out, pessoa) já respondeu aquela mensagem, não envia.
4. `disponibilidade_respostas` tem `UNIQUE (sessao_id, conversa_id)` e é **reservada antes do envio**. Caiu entre
   reservar e enviar → não envia (nunca arrisca duplicar).
5. Revalida tudo antes do envio (flag, ausência vencida, responsável, conversa, opt-out, usuário ativo) e de novo no
   `beforeRequest` do provider, colado ao HTTP.
6. Recusa definitiva → tenta de novo só na próxima mensagem do cliente, mesma sessão, máx. 3. Timeout/rede =
   `incerta` → nunca reenvia. O reconciliador já não reenvia mensagem sem autor.

## 6. Agendador

Sem estado em memória: cada volta reconcilia relógio × banco. `disponibilidade_abrir_automatica` consome o
período do dia e abre a sessão na mesma transação; `ux_disponibilidade_sessao_ativa` permite uma ausência ativa
por pessoa. Manual tem prioridade e **consome** o período (não inicia depois). Retorno antecipado também.
Almoço manual até 4 h antes do programado conta como o almoço do dia. Nada é retroativo.
Fuso = `ia_config.chatbot_triage.timezone` (o mesmo do resto do sistema).

## 7. Filas

`filaPolicy` atua **só** no sorteio de `transferToDepartment` (round robin / menor carga). `bloquear` sem
ninguém disponível → conversa aberta no setor. `redistribuir` sem ninguém → regra original. Não há transferência
automática de conversa em andamento (não implementada de propósito). Reabertura por ausência do cliente
continua voltando ao mesmo atendente.

## 8. Permissões e escopo

9 códigos `disponibilidade.*` no catálogo. Gestor não-admin vê quem divide setor com ele (setores lidos do
banco, não do JWT); fora do escopo e de outra empresa respondem o mesmo 404. `POST /minha/retornar` não exige
permissão: voltar a atender nunca é bloqueado.

⚠️ A rota `/ia` do front usa `chatbot_acessar`/`config_acessar` (dialeto com underscore, doc 13): um atendente com
`disponibilidade.equipe_ver` concedida não alcança a tela. A API o atende.

## 9. Realtime

`disponibilidade:minha` e `disponibilidade:aviso` → sala `usuario_{id}`. `disponibilidade:equipe` → `empresa_{id}`
levando só "mudou" (nunca o tipo/motivo da ausência).

## 10. Limitações conhecidas

- SLA com "contar bot como resposta" ligado pela empresa passa a contar também a resposta automática.
- Conversa na fila sem responsável não recebe resposta automática (por definição).
- Aviso de almoço/retorno exige o navegador aberto; a saudação de retorno espera até 24 h.

## 11. Telas dizem o que acontece (revisão de 01/12)

A tela nunca promete o que o servidor não faz. Ao mexer, preserve:
- **Próximo almoço** = `proximosAlmocos` (7 dias, pula o já feito hoje, mostra o adiado). `janelasProximas` continua em
  ontem/hoje/amanhã para o agendador: `diasAdiante` é só exibição.
- **Aviso ao cliente** = `automacao_ativa` E tipo ligado. **Começa sozinho** = modo automático E `automacao_ativa` E
  `permite_automatico` da empresa. **Texto** = o próprio só se `permite_mensagens_proprias`.
- `sem_previsao: true` no início do almoço ignora o horário programado. `permite_prorrogar` é do GESTOR (vindo do atendente
  é ignorado). `POST /equipe/:id/iniciar` coloca alguém em ausência e avisa a pessoa (`origem: 'gestor'`).

## 12. Implantar / desligar / reverter

1. **Banco primeiro:** rodar a migration no SQL Editor (aditiva, idempotente). 2. Deploy do backend. 3. Deploy do
front (`npm run build`). 4. Ativar **uma** empresa piloto na tela.
Desligar: tela, ou `UPDATE disponibilidade_config SET ativo=false`, ou env. Reverter código: deploy anterior
(as tabelas podem ficar). Remover tabelas (apaga histórico): `supabase/scripts_manuais/perigosos/SMART_STATUS_ROLLBACK.sql`.
