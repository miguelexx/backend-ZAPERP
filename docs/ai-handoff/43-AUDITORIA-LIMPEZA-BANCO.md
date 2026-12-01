# Auditoria de limpeza do banco — 2026-11-30

> Banco de produção consultado via PostgREST, **somente leitura** (contagens, datas, estrutura). Nenhum DROP, DELETE, GRANT ou migration foi executado.
> Cruzado com 465 arquivos de runtime do backend. O frontend não acessa o banco.
> `=` contagem exata · `~` estimativa do planejador do Postgres.

## Resumo

- 81 tabelas: 79 visíveis à API e 2 que existem mas a API não consegue acessar.
- O peso está nos índices de `mensagens` (1.180 MB) e em dois logs sem retenção (1.228 MB), não em tabelas mortas. Ver §7.
- Só **2 tabelas** podem sair sem mexer em código: `campanha_envios` e `campanhas`.
- As legadas CRM, `planos`, `users`, `scheduler_locks`, `empresas_whatsapp`, `comunidades`, `grupos`, `ai_logs` e `ai_cache` já não existem no banco (404 `PGRST205`).
- Diagnóstico SQL executado pelo Miguel em 30/11: resultado em §7, que **prevalece** sobre as seções anteriores.

## 1. Volume: retenção de logs

| Tabela | Linhas | Mais antiga | Fora da janela sugerida |
|---|---|---|---|
| `webhook_logs` | ~950.000 (contagem exata devolveu HTTP 500) | 19/10/2026 | >30 d: ~334.000 · >15 d: ~685.000 · >7 d: ~827.000 |
| `push_inbound_delivery_log` | =715.420 | 05/09/2026 | >30 d: ~461.000 · >7 d: ~654.000 · >3 d: ~667.000 |

- `webhook_logs`: nenhuma regra de negócio lê; só o visor (`configController`) e scripts. 7 a 15 dias bastam, mas reter menos reduz o histórico para investigar incidentes. `webhook_logs_cleanup(dias, lote)` já existe no banco; o agendamento não foi confirmado.
- `push_inbound_delivery_log`: só deduplica push por `(mensagem_id, usuario_id)`. Se um webhook antigo for reprocessado depois do expurgo, o push pode repetir. 7 dias dão folga.
- **Nenhuma das duas deve ser dropada.** DELETE não devolve espaço ao disco sozinho; `VACUUM FULL` bloqueia a tabela e precisa de espaço livre.

## 2. Tabelas

| Tabela | Linhas | Situação | Decisão |
|---|---|---|---|
| `campanha_envios` | =0 | Código só tenta apagar/atualizar, e tolera a ausência | **Dropar** |
| `campanhas` | =0 | Nenhum `.from()`; única FK de entrada vem de `campanha_envios` | **Dropar** |
| `empresa_zapi` | =11 | Última alteração 15/06. Fallback em `whatsappInstanceService` e `whatsappConfigService` | Só depois de refatorar |
| `regras_automaticas` | =0 | Lida por `iaController` e `regrasAutomaticasService` | Só depois de remover o recurso |
| `push_tokens` | =0 | Push FCM nativo | Manter, salvo se abandonar o app |
| `whatsapp_envio_guard_logs` | ? | API recebe 42501; a auditoria falha em silêncio | Conceder acesso ou remover com o código |
| `usuario_permissoes` | ? | **Em uso e quebrada**, ver §4 | **Nunca dropar** |

`20260812140000_drop_campanhas_module.sql` já existe, mas não está refletida no banco.

Vazias ou quase, mas **em uso — manter**: `admin_atendimento_alerta_envios`, `cliente_nomes_vinculados`, `contato_opt_in`, `contato_opt_out`, `disparo_empresa_config`, `disparo_exclusoes`, `disparo_optout_eventos`, `disparo_reconciliacao_decisoes`, `usuario_whatsapp_instances`, `sync_locks` (a trava de abril se recupera sozinha após 10 min), `zapi_connect_guard`, `ranking_*`, `wm_orcamento_*`.

### `empresa_zapi`

Toda empresa com registro ativo aqui também tem linha em `whatsapp_instances`, exceto a 10, que está vazia. Mas o código devolve `DB_ERROR` se a tabela sumir. `whatsapp_instances.legacy_empresa_zapi_id` aponta para linha de **outra** empresa em dois casos (instância 8/empresa 5 → linha 11/empresa 11; instância 9/empresa 8 → linha 10/empresa 10). Não usar essa coluna para migrar dados.

## 3. Colunas e funções

| Objeto | Evidência | Decisão |
|---|---|---|
| `empresas.plano_id` | 0 valores, 0 citações | Dropar |
| `empresas.inicio_ciclo` | 28 valores, 0 citações | Candidata |
| `disparo_campanha_destinatarios.motivo_falha`, `.processado_em` | 0 valores, 0 citações | Candidatas |
| `conversas`: `primeiro_alerta_enviado_em`, `alerta_critico_enviado_em`, `conversa_reaberta_por_sla_em`, `atendente_original_id`, `motivo_reabertura` | 0 valores, 0 citações | Candidatas |
| `conversas.gestor_notificado_em` | 0 valores; o código usa o campo homônimo de outra tabela | Candidata, conferir `select('*')` |
| `conversas`: `status_rota`, `sla_status`, `tag_aplicada_por_sla` | Só o default na amostra das 1.000 mais recentes | Conferir triggers antes |
| `mensagens`, fila de envio abandonada: `enviando_ate`, `send_payload`, `queued_at`, `next_attempt_at`, `ultimo_erro_envio`, `ultimo_codigo_erro`, `send_status`, `tentativas_envio`, `max_tentativas_envio`, `provider_*` não citados | Não citadas; último `provider_request` em 03/08/2026 | Conferir triggers; dropar com a RPC |
| `mensagens.message_timestamp` | Preenchida em todas as linhas sem o código escrever | **Manter**: provável trigger/default |
| `mensagens.provider_queue_id`, `origem`, `url_legado` | Em uso ou sem prova de abandono | **Manter** |
| `empresas.crm_habilitado` | Em uso (reintroduzida em 20260922) | **Manter**; não aplicar o drop antigo |
| RPC `claim_whatsapp_outbound_messages` | Não citada; nem em migrations | Candidata, junto da fila acima |
| RPC `generate_chatbot_config` | Chamada por `trigger_auto_configure_chatbot` a cada nova empresa | **NUNCA dropar**: quebraria o cadastro de empresas |
| RPC `reconfigure_company_chatbot`, `toggle_company_chatbot` | Só em scripts manuais | Manter (sem ganho) |
| RPC `disparo_claim_fila_itens` com 4 argumentos | O worker envia 5; a antiga não isola `dry_run` | Candidata, com o disparo parado |
| RPC `like_escape`, `search_name_key`, `unaccent`, `unaccent_lower` | Usadas dentro de outras funções/índices | **Manter** |

Colunas rendem pouco espaço. Em `mensagens` (=752.997 linhas), `DROP COLUMN` pede lock exclusivo: fazer por último.

## 4. Problemas achados no caminho (não são limpeza)

1. **CONFIRMADO · alto — permissões individuais não funcionam.** A API recebe `42501 permission denied` em `usuario_permissoes`. `carregarPermissoesUsuario` transforma o erro em `{}`, então vale sempre o padrão do perfil: negar uma permissão a um usuário não tem efeito. A tabela está vazia (§7): o GRANT não muda o acesso de ninguém até alguém salvar uma permissão.
2. **CONFIRMADO · alto — logs de outras empresas visíveis.** `configController` (lista e detalhe de `webhook_logs`) inclui `company_id IS NULL`, hoje ~34.900 linhas, e o detalhe devolve o payload. Contraria o isolamento por tenant.
3. **CONFIRMADO · médio — `increment_conversa_unreads`** não está acessível à API (ausente ou sem EXECUTE). Cai no fallback ler-e-gravar por usuário: mais queries por mensagem e possível contagem errada em concorrência. Antes de recriar, conferir a constraint única `(company_id, conversa_id, usuario_id)`.
4. **CONFIRMADO · médio — `empresas_whatsapp`** não existe, mas `textMessageController` ainda a consulta a cada envio de texto: uma requisição perdida por mensagem.
5. **PROVÁVEL · alto — chave em claro.** `SUPABASE_URL` é HTTP pelo IP público e o HTTPS tem certificado autoassinado: a `SERVICE_ROLE_KEY` trafega sem criptografia.

## 5. Dados de empresas (decisão do Miguel)

| Empresa | Situação |
|---|---|
| 10, 27, 32 | 0 conversas, 0 clientes, 0 usuários, sem instância ativa |
| 30 (teste Whapi) | 1 conversa, 176 clientes, 0 usuários, instância **ativa** |
| 5 | 0 usuários ativos, ~14.600 mensagens, parada desde 05/08, instância **ativa** |
| 31 | 0 usuários ativos, ~17.300 mensagens, parada desde 03/11, instância **ativa** |
| 18 | 1 usuário ativo, ~24.100 mensagens, parada desde 14/09, instância **ativa** |

`disparo_campanha_destinatarios` tem =67.675 linhas de 33 campanhas, quase todas `pendente`. Há campanhas pausadas: não apagar sem confirmar que não serão retomadas. O mesmo vale para o histórico de atendimento, que alimenta relatórios e ranking.

## 6. Ordem segura

1. Backup completo e **restauração testada**.
2. Rodar o diagnóstico e revisar esta lista, inclusive se outro sistema (CRM, WM) usa o banco.
3. Retenção dos dois logs, em lotes, fora do pico.
4. `campanha_envios` e depois `campanhas`, sem CASCADE.
5. Empresas vazias, uma a uma, se o Miguel aprovar.
6. Índices sem uso ou duplicados, pelo diagnóstico.
7. Colunas, RPCs e `empresa_zapi`: só após remover o código.

## 7. Resultado do diagnóstico (30/11/2026)

Banco `postgres`: **3.116 MB**. `_supabase`: 128 MB. Estatísticas desde 22/05/2026.

| Tabela | Total | Dados | Índices |
|---|---|---|---|
| `mensagens` | 1.444 MB | 264 MB | **1.180 MB** |
| `webhook_logs` | 1.081 MB | 833 MB | 249 MB |
| `push_inbound_delivery_log` | 147 MB | 52 MB | 95 MB |
| `conversas` | 137 MB | 8,6 MB | **129 MB** |
| `clientes` | 92 MB | 10 MB | **82 MB** |

Estas cinco somam ~2,9 GB. Todas as tabelas vazias juntas não chegam a 1 MB.

**Confirmado**
- `campanhas` e `campanha_envios`: `ins=0` desde maio; nenhuma função as cita; única FK é entre elas.
- Não há views, slots de replicação nem pg_cron: a retenção **não está automatizada**.
- `mensagens.message_timestamp` e `origem` são preenchidas por trigger: **manter**.
- `increment_conversa_unreads` **não existe** no banco. A constraint única que ela exige existe.
- `usuario_permissoes` está **vazia e nunca recebeu linha**: o GRANT não ativa nada antigo. O recurso nunca gravou.
- Órfãos: `conversa_unreads` 11.243 sem usuário e 6.703 sem conversa (pode haver sobreposição); `conversa_atendentes` 3; `mensagens_ocultas` 2.
- 20 grupos de índices idênticos (21 removíveis) e 51 índices não únicos com 0 usos.

**Não concluir pelo `idx_scan=0`**: os índices trigram de `clientes` (~20 MB) sustentam a busca por nome, e índices de tabelas pequenas ou recursos novos não aparecem. Não remover só por isso.

**Segurança — CONFIRMADO no banco, exploração não testada · alto**
- 23 tabelas concedem SELECT a `anon` **sem RLS**, entre elas `empresa_zapi` (guarda tokens de instância), `empresas`, `internal_messages`, `ia_config`, `bot_logs` e `auditoria_log`. Quem tiver a anon key e alcançar o Kong público lê de todas as empresas. O frontend não usa Supabase; não se sabe se a anon key circula fora.
- `cliente_nomes_vinculados` e `conversa_atendentes`: o mesmo para `authenticated`.
- Outras tabelas concedem a `anon` com RLS ligada; as policies não foram auditadas.
- Correção: `REVOKE` de `anon`/`authenticated`, depois de confirmar que CRM/WM não usam essas roles.

**Investigar — PROVÁVEL**
- `tags`: 133.501 inserções para 41 linhas vivas e 1 exclusão. `aguardandoClienteMonitorService.ensureAutoTags` tenta inserir a cada ~60 s e, em erro, relê por empresa; se não achar, repete para sempre. Hipótese: existe unicidade em `tags` que não inclui `company_id`. Conferir as constraints.
- `clientes`: 948.864 inserções para ~45.800 vivas e 49.783 exclusões: ~850 mil tentativas desfeitas, que incham os índices.
- `disparo_worker_heartbeat`: 5,1 milhões de updates.

### Scripts preparados (testados em Postgres 17 local; NÃO executados em produção)

1. `supabase/scripts_manuais/perigosos/LIMPEZA_BANCO_1_LOGS_E_ORFAOS.sql`
2. `supabase/scripts_manuais/perigosos/LIMPEZA_BANCO_2_TABELAS.sql`
3. `supabase/scripts_manuais/perigosos/LIMPEZA_BANCO_3_INDICES_DUPLICADOS.sql`
4. `scripts/diagnostico_indices_banco.sql` (leitura): necessário antes de mexer nos 1.180 MB de `mensagens`. Índice inchado se resolve com `REINDEX INDEX CONCURRENTLY`, que não roda no SQL Editor.

## 8. Índices e fechamento de acesso (30/11/2026)

### Índices (2º diagnóstico)

`mensagens` tem 39 índices (1.179 MB). Sete contêm `whatsapp_id` e somam 543 MB; `idx_mensagens_texto_trgm` (busca) tem 117 MB. O peso vem mais da **quantidade** de índices do que de inchaço.

| Ação | Ganho | Script |
|---|---|---|
| Duplicados idênticos (nas tabelas grandes) | 172 MB, medido | LIMPEZA 3 |
| Cobertos por prefixo | 76 MB, medido | LIMPEZA 4 |
| Reconstrução (`REINDEX CONCURRENTLY`) | Não medido; há sinal claro em `conversas`, `clientes` e `idx_mensagens_company_whatsapp_id_legacy_null_unique` (12 MB para ~50 linhas) | LIMPEZA 5 (só via psql) |

**Não incluídos de propósito**
- `idx_mensagens_company_whatsapp_instance_whatsapp_id` (97 MB, 1,1 milhão de usos): o único parecido exige `whatsapp_id <> ''`; com parâmetro genérico o planejador pode não conseguir usá-lo.
- `idx_mensagens_company_conversa_criado_em` (42 MB, 17,9 milhões de usos): ordem ASC; o candidato a substituto é DESC.
- `idx_mensagens_conversa_whatsapp_id`, `clientes_tel_company_unique` e demais UNIQUE: são regra de negócio/dedup, não só desempenho.
- `idx_webhook_logs_provider_status_criado` (70 MB, 7 usos): decidir depois da retenção; encolhe sozinho no REINDEX.

### Segurança: `SEGURANCA_BANCO_1_FECHAR_ANON.sql`

- **CONFIRMADO em migration · alto:** `buscar_clientes_listagem`, `buscar_clientes_por_nome_telefone` e `buscar_conversas_por_nome_ids` são `SECURITY DEFINER`, recebem `p_company_id` de quem chama e têm GRANT a `anon`. **A RLS de `clientes`/`conversas` não as segura**: fechar só tabelas não resolveria.
- `conversa_atendentes` e `cliente_nomes_vinculados` têm GRANT a `authenticated` por migration.
- O script revoga `anon`, `authenticated` e `PUBLIC` em tabelas, sequências e funções de `public`, e os padrões para objetos futuros. Antes, dá à `service_role`, de forma explícita, só o que ela já tinha por herança. Aborta inteiro se ela ou outra role própria perder acesso, ou se algo continuar exposto.
- **Limite:** função nova nasce executável por `PUBLIC` (padrão do Postgres). Toda migration com função deve ter `REVOKE ALL ... FROM PUBLIC, anon, authenticated` e `GRANT EXECUTE ... TO service_role`. Não reaplicar as migrations antigas que concedem a `anon`.
- Quem depende dessas roles: nenhum uso no backend, no frontend ou nos docs. A chave local é `service_role`. CRM/WM: **PENDENTE DE VALIDAÇÃO**.
- Produção usa `service_role`: **PROVÁVEL**. `whatsapp_instances` não é legível por `anon`/`authenticated` e o sistema a usa. Conferir a env no Coolify antes.
- Histórico do Git: `.env` nunca foi versionado e não há JWT nos commits checados. **CONFIRMADO · médio:** `CRON_SECRET` e `WEBHOOK_VERIFY_TOKEN` do `.env` local são iguais aos do `.env.example` do primeiro commit (`0cb66f3`). Se a produção usa os mesmos, trocar.

Testado em Postgres 17 local com dono não superusuário: bloqueio de anon/authenticated, operações da `service_role` idênticas antes e depois (trigger, sequência, índice por expressão, RPC, extensão), aborto com tabela alheia e com role de outro sistema, repetição e rollback idêntico. **Não executado em produção.**

## 9. Tabelas que pareciam nunca usadas (01/12/2026)

Método: contadores do 1º CSV (desde 22/05/2026), leitura do código e das telas, execução do código real com a tabela ausente (banco simulado) e das migrations de busca em Postgres 17 descartável. Produção não foi acessada.

| Tabela | Gravações | Leituras por índice | Sem a tabela | Decisão |
|---|---|---|---|---|
| `cliente_nomes_vinculados` | 0 | 163.518.427 | **As três RPCs de busca falham** (`relation does not exist`); importação com irmãos falha. O Postgres permite o DROP sem avisar | **NUNCA** sem reescrever as RPCs |
| `zapi_connect_guard` | 3 ins, 4 upd (última 17/08) | 101 | `checkGuard` devolve bloqueado 90 s: a tela `ConnectWhatsApp` não gera QR | **Manter** |
| `usuario_whatsapp_instances` | 0 | 526.850 | Visão segue sem trava; a tela Configurações → Números dá 503 | **Manter** (recurso de outubro) |
| `admin_atendimento_alerta_envios` | 0 | 100 | Reserva falha: o alerta diário ao admin não envia | Manter, ou remover o recurso inteiro |
| `push_tokens` | 0 | 1.552.650 | Web Push segue; FCM só registra aviso a cada push | Só com decisão sobre o app nativo |
| `contato_opt_out` | 0 | 43.811 | `GET /opt-out` dá 500 (nenhuma tela usa). Flag `FEATURE_OPT_OUT_WEBHOOK` desligada por padrão | Candidata, com remoção de código |
| `contato_opt_in` | 0 | 44.302 | `POST /opt-in` dá 500 (nenhuma tela usa). Proteção desligada no código | Candidata, com remoção de código |
| `whatsapp_envio_guard_logs` | 0 | 35 | Envio não muda; já hoje recebe 42501 | **Pode dropar já** |

- As leituras de opt-in/opt-out são compatíveis com checagem de FK ao excluir clientes.
- `push_tokens` só é lida depois de `ensureFirebase()`: Firebase **provavelmente** está configurado em produção e nenhum aparelho registrou token.
- **Bug latente:** `optOutService.processarOptOut` usa `.insert(...).catch(...)`, mas o builder do Supabase não tem `.catch`. Se a flag for ligada, grava o opt-out, lança TypeError e devolve `isOptOut: false`: não confirma e o chatbot continua. O Disparo usa outro serviço (`disparoOptOutService`).

### `unaccent_lower` quebra restauração e REINDEX no Postgres 17

**CONFIRMADO em PG 17:** a função chama `unaccent()` sem schema. Com `search_path` vazio ou restrito ela falha (`function unaccent(text) does not exist`). Afeta:
- **restore de `pg_dump`** (que zera o `search_path`): os índices de busca não são recriados, em qualquer versão em que a função seja avaliada assim — conferir a lista de índices após restaurar;
- **PG 17+**: CREATE INDEX e REINDEX desses índices. A LIMPEZA 5 agora aborta nessa versão.

Correção testada em PG 17 (índice, REINDEX e dump/restore): `ALTER FUNCTION public.unaccent_lower(text) SET search_path = public, extensions, pg_temp`. **Não aplicada.** Antes, medir a busca: `SET` impede inlining da função.

### Capturas de tela de 01/12

Nas listas enviadas, `campanhas` e `campanha_envios` já não aparecem (LIMPEZA 2 aparentemente executada) e as etiquetas UNRESTRICTED continuam (SEGURANÇA 1 aparentemente ainda não). Inferência visual, não confirmada no banco.

## 10. Script único (01/12/2026)

`supabase/scripts_manuais/perigosos/LIMPEZA_BANCO_COMPLETA.sql` reúne as limpezas 1 a 4 e o DROP de `whatsapp_envio_guard_logs`. Modo `SIMULAR` por padrão, travas por item, logs em lotes de 100 mil por execução, DROPs só depois que os logs acabam. Testado em PG 17 local como transação única (26 verificações, incluindo tabela ocupada, dado inesperado, função dependente, repetição e rollback de índices). Não executado em produção.

A LIMPEZA 5 não roda no SQL Editor (`25001`, confirmado pelo Miguel em 01/12). Como a trava de versão passou antes do erro, a produção é **anterior ao PG 17**.

Fora do script de propósito: empresas vazias, colunas, RPCs, tabelas que exigem remover código, REINDEX e permissões.
