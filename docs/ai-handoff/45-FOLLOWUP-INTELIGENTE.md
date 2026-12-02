# 45 — Follow-up Inteligente (orçamentos do Icthus)

> Criado em 2026-12-01. **Não commitado, não deployado. Migration `20261202120000_followup_inteligente.sql` NÃO aplicada.**

## 1. O que é

Depois que um orçamento é enviado no WhatsApp, espera X minutos. Se o cliente respondeu (qualquer coisa),
cancela e avisa o vendedor. Se não, envia **uma** mensagem. Não consulta o ERP. Tela: Integrações → Icthus →
**Follow-up Inteligente**.

## 2. Desligado por padrão, em três camadas

| Camada | Como | Padrão |
|---|---|---|
| Servidor | `FOLLOWUP_ENABLED=true` no `.env` + restart | **desligado** em todas as empresas |
| Empresa | `followup_config.ativo` + módulo de orçamento ativo + atendente em `followup_usuario` | tudo desligado |
| Envio real | `modo='real'` **e** id em `FOLLOWUP_ENVIO_REAL_COMPANY_IDS` (ou `*` = todas) | **observação**: registra o que enviaria, nada sai |

O que foi criado em observação nunca é enviado depois (o modo fica gravado no acompanhamento). Ligar regrava
`ativado_em`: orçamento criado ou enviado antes disso não entra. Desligar cancela os programados na mesma transação.

## 3. Arquitetura: nenhum gancho no envio nem no recebimento

Um agendador (`services/followup/scheduler.js`, 30 s) **lê** o que já está gravado. Se falhar, o atendimento não percebe.

| Arquivo | Papel |
|---|---|
| `regras.js` | puras: horário, reconhecer o orçamento, resposta/retomada, mensagem |
| `fatos.js` | leituras (erro LANÇA: "não li" nunca vira "não respondeu") |
| `deteccaoService.js` | orçamento enviado → `followup_iniciar` |
| `avaliacaoService.js` | cancela, registra resposta, avisa, concilia entrega |
| `envioService.js` | o disparo (passo a passo no topo do arquivo) |
| `painelService.js` | configuração, painel, cancelar/reprogramar, vincular envio, avisos |
| `gate.js` · `suporte.js` · `ultimaMensagem.js` · `constantes.js` | chaves, auditoria, transparência, vocabulário |

Rotas: `/api/followup` (sem alias), atrás de `requireOrcamentoWm`. Permissões: `followup.ver`, `followup.configurar`.
Vincular envio exige também enxergar a conversa hoje (`assertPermissaoConversa`); o texto da resposta só vai no aviso a quem pode
vê-la. Quem não tem `orcamentos.ver_historico_empresa` só vê e mexe nos próprios. Tabelas: `followup_config`,
`followup_usuario`, `followup_acompanhamentos`, `followup_eventos`. Socket: `followup:resposta` → `usuario_{id}`;
`followup:mudou` → `empresa_{id}` (só "mudou").

## 4. Garantias

- **Um por orçamento, para sempre**: índice único por `operacao_id`. **Um ativo por cliente/empresa/canal**: índice
  parcial pelo telefone normalizado (com/sem o 9). Novo orçamento substitui o anterior na mesma transação.
- **Um envio no máximo**: `followup_reservar` (trava por número; limite diário e espaçamento) →
  `followup_autorizar_requisicao`, chamada pelo provedor colada ao HTTP, que numa só instrução confere reserva,
  empresa, atendente e se o cliente escreveu, e só então grava `requisicao_em`.
- **Queda**: reserva abandonada com `requisicao_em` nulo = nada saiu → volta à fila. Preenchido = **incerto, nunca reenvia**.
- **Antes do disparo**: banco (todas as conversas do telefone **e do mesmo cadastro de cliente** — conversa LID não tem telefone), descadastro (as duas listas), expediente, entrega do
  orçamento confirmada e **consulta ao próprio WhatsApp** (pega resposta que o webhook não entregou). Não confirmou → segura.
- **Prazo absoluto (`expira_em`)**: 24 h depois do programado; se isso cair fora do expediente, 2 h depois da próxima
  abertura. Adiar por horário **não** o empurra (só reprogramar à mão o refaz). Servidor parado por dias: nasce expirado.
- **Marco zero vale até o fim**: `enviado_em < ativado_em` nunca reserva, nunca passa na última barreira e nunca volta de
  uma reserva abandonada. Desligar no meio de um envio e religar não ressuscita nada.
- **Orçamento antigo vinculado depois** de um mais novo (em qualquer situação, inclusive enviado) nasce `substituido`.
- **Fila por número**: um número no limite/espaçamento nem consulta o WhatsApp e não toma a vez dos outros. Todo motivo
  de espera que exige rede tem recuo (`tentar_apos`), inclusive erro interno.
- **Consulta ao WhatsApp só vale se o próprio orçamento estiver na lista** e a última página não tiver falhado.
- `mensagens.criado_em` é UTC **sem fuso**; as colunas do follow-up são `timestamptz`. Comparar sempre por `toMs`.

## 5. A armadilha central: o follow-up é TRANSPARENTE

Sem autor, o ZapERP decide "pessoa ou robô?" pelo texto. A mensagem leva uma assinatura invisível **própria**
(`helpers/followupMarcador.js`). A do Smart Status não serve: aquela quer dizer "o cliente ainda espera uma pessoa";
esta quer dizer "ignore, use a mensagem anterior". **Não remover nenhum destes pontos:**

| Ponto | Sem ele |
|---|---|
| `absenceFinalizationService.getLastMessage` | a conversa **nunca mais encerraria** por ausência |
| `jobsController.timeoutInatividadeChatbot` | encerraria como "robô sem resposta" |
| `absenceFinalizationService.tryMarkWaitingAfterHumanOutbound` | o eco marcaria "aguardando cliente" |
| `chatbotTriageService.looksLikeBotMessage` / `hasHumanIntervenedRecently` | SLA, modo simples e triagem tratariam como humana |
| `slaCalculationService.classifyOutbound` | valeria como resposta com "contar bot" ligado |
| `disponibilidade/ultimaMensagem` (as duas funções) | Supervisão, pendências, jobs e métricas o veriam como resposta |
| `disponibilidade/autoRespostaService.jaHouveSaidaDepoisDe` | o follow-up calaria o aviso de ausência |
| `aiDashboardService` (amostra de textos e rótulo) | a IA o leria como fala do atendente |
| `atendimentoSemResposta/stateStore` · `dashboard/relatorios` | zeraria o alerta / "tempo sem responder" |
| `webhookZapiController`: reassinar o eco | provedor que remove os invisíveis devolveria texto "humano" |
| `webhookZapiController`: os 2 blocos de `mensagem_disparada` | texto > 600 **mudaria o status** de conversa encerrada |
| `conversationSync` (merge) | perderia o acompanhamento e o vínculo do orçamento |

Os invisíveis **viajam no copiar/colar**: onde houver a linha da mensagem, usar `ehMensagemFollowup` (exige `direcao` ≠ `in`
e sem autor), nunca só `ehFollowup(texto)`. Cliente ou vendedor que cola o texto continua sendo gente.

Sem autor, só casamento FORTE conta como automática em `fatos.criarFiltroAutomatica`. Não voltar a usar
`looksLikeBotMessage` ali: ela chama de robô qualquer "Perfeito! …" digitado no celular, e a retomada passaria em branco.

O envio emite só `nova_mensagem`: não muda status, atendente nem setor. O eco no webhook atualiza `ultima_atividade`
como qualquer saída, então o card **pode subir na lista**.

## 6. Regras de negócio (decisões do Miguel, 01/12/2026)

1. Resposta em conversa encerrada: só **notifica**; a reabertura (`reopenPolicy`) não mudou. Empresa com triagem ligada
   ainda pode mandar o menu quando a resposta reabre a conversa.
2. Minutos **corridos**; vencendo fora do expediente (mesma config do chatbot, sem o almoço), sai na próxima abertura.
3. Mensagem do vendedor até 10 min depois do orçamento não cancela; depois, cancela.
4. Encerrar a conversa não cancela. A mensagem de finalização sai com o nome de quem encerrou e não é retomada
   (reconhecida pelo texto **ou** por `atendimentos.acao='encerrou'` do mesmo usuário até 60 s antes).
5. Reação do cliente conta como resposta.

Reconhecimento do envio: `Orçamento: <número>` em texto/legenda, ou o número no nome do arquivo. PDF/imagem sem o
número: **Vincular envio** na tela. Status aceito: sent/enviada/delivered/read/played, sem erro.

## 7. Testes

`tests/followupInteligente.test.js`: em memória e, com
`FOLLOWUP_TEST_PG=postgres://postgres@127.0.0.1:PORTA/followup_test`, no Postgres real com as migrations (**recria o
schema `public`**; só aceita localhost e banco `followup_test`). Front: `scripts/test-followup.mjs` (inclui contratos com
o backend) e `e2e/followup-local-mock.spec.js`.

## 8. Implantar

1. Migration no SQL Editor (aditiva, idempotente). 2. Backend com `FOLLOWUP_ENABLED=true` e
`FOLLOWUP_ENVIO_REAL_COMPANY_IDS` **vazio**. 3. Frontend. 4. Empresa 1: escolher atendentes e ativar (observação).
5. Conferir por alguns dias; depois `FOLLOWUP_ENVIO_REAL_COMPANY_IDS=1` (ou `*` para todas as empresas) + restart e
escolher "Envio real" na tela. Com `*`, cada gestor decide pela própria empresa; o padrão continua sendo observação.
Desligar: tela, `UPDATE followup_config SET ativo=false`, ou a env. Apagar tudo:
`supabase/scripts_manuais/perigosos/FOLLOWUP_ROLLBACK.sql`.

## 9. Limitações conhecidas

- Resposta automática do WhatsApp **do cliente** não se distingue da dele: cancela (lado seguro).
- Resposta por ligação, balcão ou outro telefone não é vista. Orçamento feito direto no Icthus ou avulso não entra.
- Os milissegundos entre a última conferência e o WhatsApp não podem ser eliminados.
- O eco no webhook atualiza `ultima_atividade` como qualquer saída: o card pode subir na lista (o status não muda).
- Avisos na tela dependem do navegador; o vendedor offline os vê ao abrir (até 7 dias).
