# 42 — Ranking gamificado de atendentes (competição semanal)

> Criado em 2026-11-19 (no ar desde 23/11). Regra de contagem trocada em 02/12/2026 para "atendimento válido" (sem migration).

## O que é

Competição semanal por empresa: classifica os atendentes pela quantidade de atendimentos
finalizados, mostra contagem regressiva, encerra sozinho no dia/horário configurado, registra o
resultado consolidado e anuncia o campeão (uma única vez) para a empresa.

## Regra de contagem — "atendimento válido" (desde 02/12/2026)

O ranking **não tem contador próprio**: lê as finalizações já gravadas e as respostas humanas.
Regra pura em `rankingRegras.apurarAtendimentos` (testada); busca em
`rankingGamificadoService.carregarDadosApuracao`.

Fontes (sempre `company_id`):
- finalização manual: `atendimentos.acao = 'encerrou'` (`de_usuario_id` = quem encerrou);
- finalização por ausência: `historico_atendimentos.acao = 'encerramento_automatico_ausencia'`,
  atendente = `ausencia_snap.atendente_id` da `observacao`. A tabela **não tem `company_id`** → a
  empresa é confirmada filtrando `conversas.company_id`;
- resposta humana: `mensagens.direcao = 'out'` com `autor_usuario_id` (bot/automação/celular vêm sem autor).

Regra: unidade = episódio da conversa terminado por uma finalização.
1. Finalizações da mesma conversa a **< 30 min** uma da outra = **1** atendimento (cortesia "obrigado/👍").
2. Só conta se **algum atendente respondeu** no episódio. A mensagem de finalização (gravada com
   `autor_usuario_id` = quem encerrou, logo após a linha `encerrou`) é ignorada por 15 s.
3. Crédito: quem fez a última finalização do grupo (ou o atendente do snapshot de ausência), se
   respondeu no episódio; senão, quem respondeu por último.
4. Ciclo do atendimento = ciclo da **primeira** finalização do grupo (nunca conta em dois ciclos).
5. Histórico do episódio: 14 dias antes do início da janela.

| Situação | Efeito no ranking |
|---|---|
| Transferida e depois encerrada | conta para **quem encerrou**, se respondeu; senão para quem respondeu por último |
| Reaberta e encerrada de novo em < 30 min | conta **1** (o 2º vira `desconsiderados.reencerramento`) |
| Cliente volta ≥ 30 min depois e é atendido | novo atendimento |
| Encerrada sem resposta de atendente (spam, "oi", figurinha) | **não conta** (`desconsiderados.sem_resposta`) |
| Finalização automática por ausência | conta para o atendente que estava com a conversa (`detalhe.por_ausencia`) |
| Clique duplo em encerrar | não duplica (`encerrarChat` devolve `ja_encerrada` antes de registrar) |
| Conversa apagada | apaga as linhas de `atendimentos` → some do ciclo **em andamento**; ciclos encerrados guardam snapshot e não mudam |
| Respondeu só pelo celular (sem `autor_usuario_id`) | não é reconhecido como resposta. Limitação conhecida |
| **Modo simples** (`atendimento_modo_simples`) | atendentes não precisam encerrar → o ranking pode ficar zerado. Limitação conhecida |

Resposta de `GET /api/ranking/atual` ganhou `finalizacoes_no_periodo`, `desconsiderados
{ reencerramento, sem_resposta }` e, por item da classificação, `detalhe { encerrados, por_ausencia }`
(a tela mostra os dois). Ciclos encerrados **antes** de 02/12 guardam o snapshot da regra antiga
(cada linha `encerrou` = 1) e não são recalculados.

A Supervisão ("Finalizadas hoje") **continua** contando cada linha `encerrou` — é contagem de
finalizações, não de atendimentos. Os números só batem em atendimentos simples.

Auditoria de 02/12/2026 (ciclo 27/11 18h → 04/12, até 14h47): regra antiga 199 · nova 201. Larissa
65→65, Gustavo 33→36, Lincoln 24→22, Murilo 16→22, Matheus 26→20, Leticia 11→14, Alice 12→12,
Wagner 7→5, Felipe 4→4, Suzy 1→1 (26 finalizações por ausência passaram a contar; 18
reencerramentos e 6 fechamentos sem resposta deixaram de contar).

## Arquivos

Backend
- `supabase/migrations/20261119120000_ranking_gamificado.sql` — `ranking_config` (1 linha/empresa) e `ranking_ciclos` (aditiva; índice único parcial = 1 ciclo `em_andamento` por empresa).
- `services/rankingGamificado/rankingRegras.js` — puro: fim do ciclo no fuso, classificação (empates dividem a posição: 1, 1, 3), textos.
- `services/rankingGamificado/rankingGamificadoService.js` — config, ciclos, apuração, cache 15 s (coalescing por empresa+ciclo).
- `services/rankingGamificado/rankingGamificadoScheduler.js` — tick de 30 s (`RANKING_SCHEDULER_INTERVAL_SECONDS`), registrado em `index.js`.
- `controllers/rankingController.js`, `routes/rankingRoutes.js` — montado **só** em `/api/ranking` (`app.js`).
- Testes: `tests/rankingGamificado.test.js` (banco falso em memória), `tests/rankingRoutes.test.js`.

Frontend
- `src/pages/Ranking.jsx` (rota `/ranking`, todos os perfis), `src/configuracoes/sections/RankingSection.jsx` (aba "Ranking", só admin).
- `src/ranking/RankingGlobalBridge.jsx` (montado no `MainLayout`), `CampeaoCelebracao.jsx` (lazy), `rankingStore.js`, `rankingUtils.js`, `ranking.css`.
- `src/api/rankingService.js`. Testes: `scripts/test-ranking-gamificado.mjs` (na `test:node`), `e2e/ranking-local-mock.spec.js`.

## Rotas

| Método | Rota | Quem | O quê |
|---|---|---|---|
| GET | `/api/ranking/atual[?resumo=1]` | qualquer autenticado | ranking ao vivo da própria empresa; `resumo=1` sem contagem (usado no boot) |
| GET | `/api/ranking/config` | `adminOnly` | config + ciclo atual + fuso |
| PUT | `/api/ranking/config` | `adminOnly` | `{ ativo, dia_semana 0–6, horario 'HH:MM' }` |
| GET | `/api/ranking/historico` | `adminOnly` | encerrados com classificação final |

`company_id` sempre do JWT. Sem migration: GET responde `ativo:false, indisponivel:true`; PUT 503; scheduler só avisa 1×.

## Ciclo de vida

- **Ativar** → nasce um ciclo `em_andamento` com `inicio = agora` e `fim` = próxima ocorrência de (dia, horário) no fuso da empresa (`ia_config.config.chatbot_triage.timezone`) **a pelo menos 24 h** (ativar sexta 17h não cria semana de 1 h).
- A regra (dia/horário/fuso) fica **congelada no ciclo**. Mudar a config vale para o **próximo** ciclo (a tela avisa).
- **Encerrar** (scheduler ou o primeiro `GET /atual` após o fim): apura `[inicio, fim)` exato, grava snapshot (`classificacao`, `vencedores`, `total_vencedor`) com `UPDATE … WHERE status='em_andamento'`. Só quem casa esse UPDATE emite `ranking:vencedor` → **nunca anuncia duas vezes** (reinício, 2 processos, scheduler + request).
- Próximo ciclo nasce com `inicio = fim anterior` (sem buraco/sobreposição). Queda entre os dois passos: retoma do fim anterior se foi há < 7 dias.
- **Desativar** → ciclo corrente vira `cancelado` (sem vencedor, nada apagado). Religar começa do zero.
- **Empate no 1º lugar** → todos em `vencedores`. Semana sem atendimentos → sem vencedor.

## Realtime

- `ranking:vencedor` `{ ciclo }` e `ranking:config_atualizada` `{ ativo }` → sala `empresa_{id}`.
- A página recarrega (debounce 2,5 s) no `conversa_encerrada` já existente — que só chega a quem enxerga a conversa — e por poll de 30 s com a aba visível. O cache de 15 s no backend coalesce tudo.
- Celebração: uma vez por pessoa (`localStorage` `zaperp_ranking_celebrado:{company}:{user}`), inclusive para quem estava offline (resumo traz `ultimo_resultado`; janela de 3 dias).

## Deploy

1. Aplicar a migration no SQL Editor do Supabase (antes do código).
2. Deploy backend + frontend. Nada liga sozinho: o admin ativa em Configurações → Ranking.
