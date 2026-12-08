# ⚠️ Scripts manuais perigosos — NÃO são migrations

Os arquivos desta pasta **não fazem parte do histórico de migrations** (`backend/supabase/migrations/`)
e **não rodam automaticamente em nenhum lugar**. São scripts pontuais escritos para resolver um problema
específico em um momento específico (ex.: limpar dados de teste de uma empresa, corrigir um registro).

**Antes de rodar qualquer arquivo daqui no SQL Editor do Supabase:**

1. Leia o script inteiro e confirme que ele faz exatamente o que você precisa agora — muitos têm
   `company_id`/IDs fixos de uma situação passada (ex.: `COMPANY_4`, `EMPRESA_2`) que provavelmente
   **não se aplicam ao seu caso atual**.
2. Tire um backup/snapshot do banco antes de rodar qualquer `DELETE`.
3. Rode primeiro só os `SELECT` do script (se houver) para conferir o que seria afetado.

## `RUN_IN_SUPABASE.sql`

Script de setup histórico (criação de colunas/tabelas antigas). As linhas que reintroduziam
`company_id DEFAULT 1` em 9 tabelas foram **comentadas em 2026-06-30** porque desfaziam o hardening
multi-tenant aplicado em `backend/supabase/migrations/20260630120000_rls_company_id_hardening.sql` e
`20260630130000_drop_remaining_company_id_defaults.sql`. Se for reaproveitar partes deste script,
**não reative essas linhas**.

## `COMPANY_31_*.sql` — limpar uma empresa preservando os atendentes

Zera **todos os dados operacionais** de uma empresa (conversas, mensagens, clientes, atendimentos,
logs, disparos, helpdesk, chat interno, auditoria) **preservando os atendentes** (`usuarios`),
o acesso deles (`departamentos`, `usuario_*`) e a conexão (`whatsapp_instances`).

| Arquivo | O que faz |
|---|---|
| `COMPANY_31_1_SIMULAR.sql` | **Só leitura.** Relatório `MANTER`/`APAGAR` por tabela. Rode antes e depois. |
| `COMPANY_31_2_APAGAR.sql` | Apaga. Bloco único = transação única; sobrou linha, faz rollback de tudo. |
| `COMPANY_31_0_MENSAGENS_EM_LOTES.sql` | Opcional, só se `mensagens` for grande demais para uma transação. |

Diferente do `APAGAR_DADOS_COMPANY_4.sql` (que apaga `usuarios` e `departamentos`), estes **não**
usam lista fixa de tabelas: varrem o `information_schema` em tempo de execução e apagam de toda
tabela com `company_id` fora da lista `v_manter`, mais as filhas sem `company_id` presas por FK
`NO ACTION`/`RESTRICT`. Rodam em várias passadas, resolvendo a ordem de FK sozinhos.

Para outra empresa: troque o `31` em `cfg` (simular) e em `v_company` (apagar) — e mantenha as duas
listas `v_manter`/`manter` iguais, senão o relatório deixa de bater com a exclusão.

**Não apaga a mídia no R2/Storage** — só as linhas de `mensagens`.

⚠️ **Formato:** os blocos usam `$$` e nunca `$1` ou dollar-quote nomeado (`$nome$`) por dentro.
O SQL Editor do Supabase não reconhece esses dois e quebra o statement no `;` errado, gerando
`42601: unterminated dollar-quoted string`. Se for editar, mantenha essa restrição.

## `COMPANY_3_*.sql` — zerar o histórico da empresa 3

Mesmo escopo e mesma lista `manter`/`v_manter` dos `COMPANY_31_*` (zera dados operacionais,
preserva atendentes, acesso, conexão e configuração), já parametrizado para a empresa 3, com duas
melhorias que valem para qualquer limpeza futura — **prefira copiar estes, não os `COMPANY_31_*`**:

| Arquivo | O que faz |
|---|---|
| `COMPANY_3_0_MENSAGENS_EM_LOTES.sql` | Opcional, só se `mensagens` da empresa passar de ~500 mil linhas. |
| `COMPANY_3_1_SIMULAR.sql` | **Só leitura.** Primeira linha mostra o **nome** da empresa 3 — confira antes. Rode antes e depois. |
| `COMPANY_3_2_APAGAR.sql` | Apaga o histórico. Bloco único = transação única; travou FK ou sobrou linha, faz rollback de tudo. |
| `COMPANY_3_3_USUARIOS_SIMULAR.sql` | **Só leitura.** Lista os usuários da empresa (`MANTER`/`APAGAR`) e o efeito por FK (`SET NULL`/`APAGAR LINHA`). |
| `COMPANY_3_4_USUARIOS_APAGAR.sql` | Remove os atendentes da empresa **exceto** os ids de `v_manter_ids`. Rode depois do `_2_`. |

Os `_3_`/`_4_` existem porque o editor de tabelas do Supabase não consegue excluir usuário
referenciado por FK (`Unable to delete rows as one of them is currently referenced by a foreign key
constraint from the table atendimentos`). São 60+ FKs apontando para `usuarios`, então o script
varre `pg_constraint`: coluna que aceita NULL vira `SET NULL` (a linha filha sobrevive sem o
vínculo), coluna `NOT NULL` faz a linha filha ser apagada — e só se ela for da empresa alvo ou sem
`company_id`, nunca de outra empresa.

1. **Linhas órfãs/cross-tenant.** A ETAPA A dos `COMPANY_31_*` só olhava filha **sem** `company_id`.
   Aqui ela também apaga a linha de uma filha **com** `company_id` que esteja órfã (`company_id`
   NULL, legado anterior ao hardening multi-tenant) ou de outra empresa apontando para um registro
   da empresa alvo. É o caso real de `atendimentos` com `company_id` NULL, que fazia o script
   abortar com `violates foreign key constraint "atendimentos_para_usuario_id_fkey"`. O relatório
   marca essas linhas com `(orfas/cross-tenant)`.
2. **Erro de FK legível.** Ao abortar, a exceção cita a última tabela e a mensagem do Postgres,
   em vez de só "ainda havia FK bloqueando".

Para preservar/zerar mais alguma coisa, mexa na tabela nas **duas** listas — `manter` no simular e
`v_manter` no apagar. Para descontinuar a empresa de vez (apagar `usuarios` e `whatsapp_instances`),
deixe as duas listas só com `empresas`. Para outra empresa, troque o `3` em `cfg` (simular) e
`v_company` (apagar). Não apaga a mídia no R2/Storage e não desativa a instância no painel do
provider.

## `COMPANY_19_*.sql` — zerar o histórico da empresa 19 (Maranata)

Cópia dos `COMPANY_3_*` com `company` / `v_company` = **19**; nada mais mudou (mesmas listas
`manter`/`v_manter`, mesmo comportamento). Preserva os 11 atendentes, os departamentos, a conexão
de WhatsApp e a configuração; zera conversas, mensagens, clientes, atendimentos e logs.

| Arquivo | O que faz |
|---|---|
| `COMPANY_19_0_MENSAGENS_EM_LOTES.sql` | Desnecessário hoje — a empresa 19 tem ~9,7 mil mensagens, bem abaixo das ~500 mil. |
| `COMPANY_19_1_SIMULAR.sql` | **Só leitura.** Rode antes e depois. A primeira linha tem que mostrar `Maranata`. |
| `COMPANY_19_2_APAGAR.sql` | Apaga. Transação única: travou ou sobrou linha, faz rollback de tudo. |
| `COMPANY_19_3_USUARIOS_SIMULAR.sql` | **Só leitura.** Lista os 12 atendentes e o efeito por FK. |
| `COMPANY_19_4_USUARIOS_APAGAR.sql` | Apaga **todos** os atendentes — `v_manter_ids` está vazio de propósito. |
| `MOVER_INSTANCIA_AQUAMN_FJBTF_PARA_GJ.sql` | Move a instância Whapi da empresa 19 para a 32 (GJ), que reaproveitou o número. |

Contexto: o número 553434218097 (canal `AQUAMN-FJBTF`) foi reaproveitado pela empresa 32 (GJ), então a
Maranata está sendo descontinuada — por isso os `_3_`/`_4_` apagam **todos** os atendentes e o
`MOVER_*` transfere a instância. Ordem: `_2_` → `_4_` → `MOVER_*`.

Volume em 24/11/2026, antes de rodar: 579 conversas · 9.749 mensagens · 435 clientes · 51
atendimentos · 6 mensagens de chat interno. Preservados: 11 usuários · 8 departamentos · 1
instância de WhatsApp.

## `COMPANY_9_*.sql` — esvaziar a empresa 9 por completo (vai ser substituída)

Diferente de todos os anteriores: aqui **nada é preservado** além da linha da empresa em
`public.empresas` (id 9). Saem os atendentes, os departamentos, a instância de WhatsApp, o chatbot,
as tags, as respostas salvas e todo o histórico. A linha da empresa fica para o id 9 ser
reaproveitado pela empresa nova (é só dar `UPDATE` em nome/configurações); o `DELETE` dela está
comentado no fim do `_4_`.

**A ordem é invertida em relação aos `COMPANY_3_*`/`COMPANY_19_*`: os usuários saem ANTES.**
`usuarios.departamento_id` referencia `departamentos(id)` com `NO ACTION`, então atendente vivo
trava o `DELETE` de `departamentos` e abortaria a limpeza inteira. O `_4_` checa isso na entrada e
recusa com mensagem explícita se ainda houver atendente.

| Ordem | Arquivo | O que faz |
|---|---|---|
| 1 | `COMPANY_9_0_MENSAGENS_EM_LOTES.sql` | Opcional. Esvazia `mensagens` em lotes de 20 mil — deixa o `SET NULL` do `_2_` rápido. Repita até dar 0. |
| 2 | `COMPANY_9_1_USUARIOS_SIMULAR.sql` | **Só leitura.** Lista os atendentes e o efeito por FK. Rode antes e depois do `_2_`. |
| 3 | `COMPANY_9_2_USUARIOS_APAGAR.sql` | Apaga **todos** os atendentes — `v_manter_ids` vazio de propósito. |
| 4 | `COMPANY_9_3_SIMULAR.sql` | **Só leitura.** Primeira linha mostra o **nome** da empresa 9 — confira. Não aparece nenhum `MANTER`, é esperado. |
| 5 | `COMPANY_9_4_APAGAR_TUDO.sql` | Apaga o resto. Transação única; travou ou sobrou linha, faz rollback de tudo. |

Usa a ETAPA A corrigida dos `COMPANY_3_*` (trata também linha órfã/cross-tenant). Antes de ligar a
empresa nova: **desconecte ou reaponte o número no painel do UltraMSG/Whapi** — apagar
`whatsapp_instances` não mexe no provider, e o webhook continua chegando para uma instância que não
resolve mais para empresa nenhuma. A mídia no R2/Storage também não é apagada.

## ⚠️ `COMPANY_19_4_USUARIOS_APAGAR.sql` está corrompido

O arquivo tem **2 bytes** (conteúdo `dx`) — o script foi perdido em algum momento depois de
documentado aqui. Se precisar dele de novo, reconstrua a partir do `COMPANY_3_4_USUARIOS_APAGAR.sql`
trocando `v_company` para 19 e deixando `v_manter_ids` vazio (é o que o `COMPANY_9_2_` faz para a
empresa 9).

## `REMOVER_EMPRESA_32_GJ_DUPLICADA.sql` — tirar a GJ duplicada

Em 24/11/2026 a empresa 19 ("Maranata") foi **renomeada para GJ** e ficou com a instância
`AQUAMN-FJBTF` (553434218097). A empresa 32, criada na mesma hora com o mesmo nome, nunca foi
usada — só tem os 4 departamentos que o cadastro cria sozinho. Duas empresas "GJ" confundem a
seleção de empresa e os relatórios.

⚠️ **A GJ boa é a 19.** O script não usa o nome como guarda: exige `id = 32` **e** que a empresa
esteja vazia (varre todas as tabelas com `company_id`; só `departamentos` pode ter linha), e ainda
confere que a empresa 19 continua existindo e com instância. Qualquer divergência → rollback.

## Os demais arquivos

`APAGAR_DADOS_COMPANY_4.sql`, `EXCLUIR_CLIENTE_ESPECIFICO.sql`, `EXCLUIR_CONVERSAS_LISTA_ESPECIFICA.sql`,
`EXCLUIR_CLIENTES_SO_NUMERO_COMPANY_4.sql`, `EXCLUIR_TODOS_CLIENTES_COMPANY_4.sql`, `LIMPAR_CONVERSAS_CLIENTES.sql` fazem `DELETE` em massa.
`AUTO_CONFIGURE_CHATBOT_ALL_COMPANIES.sql`, `CONFIGURE_CHATBOT_EMPRESA_2.sql`,
`FIX_OPCAO_INVALIDA_RPC_SUPABASE.sql`, `QUICK_CHATBOT_SETUP.sql`, `VERIFY_OPCAO_INVALIDA_SETUP.sql`,
`EXEMPLOS_PRATICOS_CHATBOT.sql` fazem `INSERT`/`UPDATE`/`DELETE` pontuais de configuração de chatbot —
revise os IDs de empresa antes de rodar.

Scripts só-leitura (diagnóstico/auditoria, sem risco de alterar dados) ficam em `../diagnostico/`.

## `LIMPEZA_BANCO_*.sql` — limpeza geral (2026-11-30)

Logs antigos e órfãos (1), tabelas mortas (2) e índices duplicados (3). Cada um tem travas e deve ser
rodado separadamente, após backup. Evidências e ordem: `docs/ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md` §7.

`LIMPEZA_BANCO_4_*` (índices por prefixo) e `LIMPEZA_BANCO_5_*` (REINDEX, só via psql): mesma origem, §8.

## `SEGURANCA_BANCO_1_FECHAR_ANON.sql` — fecha `anon`, `authenticated` e `PUBLIC` (2026-11-30)

Não apaga dados. Exporte o BLOCO 1 (rollback) antes de aplicar o BLOCO 3. Ver doc 43 §8.

## `LIMPEZA_BANCO_COMPLETA.sql` — as LIMPEZAS 1 a 4 em um arquivo (2026-12-01)

Use **este** no lugar das 1 a 4; inclui também `whatsapp_envio_guard_logs`. Vem em modo `SIMULAR`; trocar para
`EXECUTAR` e repetir até `CONCLUIDO`. Exportar o resultado dessa rodada: a coluna `rollback` recria os índices e
**não aparece de novo** nas seguintes. REINDEX (LIMPEZA 5) e SEGURANÇA continuam separados.
