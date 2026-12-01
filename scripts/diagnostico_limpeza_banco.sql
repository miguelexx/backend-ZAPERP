-- =====================================================================
-- DIAGNÓSTICO DE LIMPEZA DO BANCO — SOMENTE LEITURA
-- Ver docs/ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md
--
-- É um único SELECT: não altera nada. Cole inteiro no SQL Editor do Supabase,
-- execute e exporte o resultado em CSV (Export -> CSV).
-- A seção 13 conta linhas órfãs; rode fora do horário de pico.
-- Não lê texto de mensagem, telefone, nome nem token.
-- =====================================================================
WITH candidatas(nome) AS (
  VALUES ('campanhas'), ('campanha_envios'), ('empresa_zapi'),
         ('regras_automaticas'), ('whatsapp_envio_guard_logs'), ('push_tokens')
),
tabelas AS (
  SELECT c.oid, n.nspname AS esquema, c.relname AS nome, c.relrowsecurity AS rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p')
     AND n.nspname = 'public'
),
relatorio(secao, objeto, detalhe, ordem) AS (

  -- 01: tamanho de cada database (o Supabase auto-hospedado guarda logs em outro)
  SELECT '01_databases', d.datname::text,
         pg_size_pretty(pg_database_size(d.oid)), pg_database_size(d.oid)::numeric
    FROM pg_database d
   WHERE NOT d.datistemplate
     AND has_database_privilege(d.oid, 'CONNECT')

  UNION ALL
  -- 02: tamanho por schema
  SELECT '02_schemas', n.nspname::text,
         pg_size_pretty(sum(pg_total_relation_size(c.oid))), sum(pg_total_relation_size(c.oid))
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'm')
   GROUP BY n.nspname

  UNION ALL
  -- 03: tamanho e atividade real por tabela (conta também acessos de outros sistemas)
  SELECT '03_tabelas', s.relname::text,
         format('total=%s dados=%s indices=%s vivas~%s mortas~%s ins=%s upd=%s del=%s seq_scan=%s idx_scan=%s vacuum=%s',
                pg_size_pretty(pg_total_relation_size(s.relid)), pg_size_pretty(pg_table_size(s.relid)),
                pg_size_pretty(pg_indexes_size(s.relid)), s.n_live_tup, s.n_dead_tup,
                s.n_tup_ins, s.n_tup_upd, s.n_tup_del, s.seq_scan, s.idx_scan,
                greatest(s.last_vacuum, s.last_autovacuum)),
         pg_total_relation_size(s.relid)::numeric
    FROM pg_stat_user_tables s
   WHERE s.schemaname = 'public'

  UNION ALL
  -- 04: desde quando as estatísticas acima valem
  SELECT '04_stats_desde', current_database()::text, coalesce(d.stats_reset::text, 'nunca zeradas'), 0
    FROM pg_stat_database d
   WHERE d.datname = current_database()

  UNION ALL
  -- 05: índices nunca usados (exclui PK, UNIQUE e os que sustentam constraint)
  SELECT '05_indices_sem_uso', i.relname::text || '.' || i.indexrelname::text,
         pg_size_pretty(pg_relation_size(i.indexrelid)), pg_relation_size(i.indexrelid)::numeric
    FROM pg_stat_user_indexes i
    JOIN pg_index x ON x.indexrelid = i.indexrelid
   WHERE i.schemaname = 'public'
     AND i.idx_scan = 0
     AND NOT x.indisunique
     AND NOT x.indisprimary
     AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid)

  UNION ALL
  -- 06: índices com definição idêntica na mesma tabela
  SELECT '06_indices_duplicados', g.tabela, g.nomes, g.bytes
    FROM (
      SELECT x.indrelid::regclass::text AS tabela,
             string_agg(x.indexrelid::regclass::text || CASE WHEN x.indisunique THEN ' (unique)' ELSE '' END, ' = ') AS nomes,
             sum(pg_relation_size(x.indexrelid))::numeric AS bytes
        FROM pg_index x
        JOIN tabelas t ON t.oid = x.indrelid
        JOIN pg_class ic ON ic.oid = x.indexrelid
       GROUP BY x.indrelid, ic.relam, x.indkey::text, x.indclass::text, x.indcollation::text, x.indoption::text,
                coalesce(pg_get_expr(x.indexprs, x.indrelid), ''), coalesce(pg_get_expr(x.indpred, x.indrelid), '')
      HAVING count(*) > 1
    ) g

  UNION ALL
  -- 07: permissões: service_role sem acesso, ou anon/authenticated com acesso
  SELECT '07_permissoes', t.nome::text,
         format('service_role: select=%s insert=%s | anon select=%s | authenticated select=%s | rls=%s',
                has_table_privilege('service_role', t.oid, 'SELECT'),
                has_table_privilege('service_role', t.oid, 'INSERT'),
                has_table_privilege('anon', t.oid, 'SELECT'),
                has_table_privilege('authenticated', t.oid, 'SELECT'),
                t.rls), 0
    FROM tabelas t
   WHERE NOT has_table_privilege('service_role', t.oid, 'SELECT')
      OR NOT has_table_privilege('service_role', t.oid, 'INSERT')
      OR has_table_privilege('anon', t.oid, 'SELECT')
      OR has_table_privilege('authenticated', t.oid, 'SELECT')

  UNION ALL
  -- 08: triggers (podem preencher colunas que o código não cita)
  SELECT '08_triggers', t.nome::text, pg_get_triggerdef(g.oid), 0
    FROM pg_trigger g
    JOIN tabelas t ON t.oid = g.tgrelid
   WHERE NOT g.tgisinternal

  UNION ALL
  -- 09: funções próprias (ignora as de extensões)
  SELECT '09_funcoes', p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         format('service_role executa=%s | cita candidata: %s',
                has_function_privilege('service_role', p.oid, 'EXECUTE'),
                coalesce((SELECT string_agg(c.nome, ', ') FROM candidatas c
                           WHERE p.prosrc ~ ('\m' || c.nome || '\M')), '-')), 0
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND NOT EXISTS (SELECT 1 FROM pg_depend d
                      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')

  UNION ALL
  -- 10: chaves estrangeiras que apontam para candidatas, em qualquer schema
  SELECT '10_fk_para_candidata', k.confrelid::regclass::text,
         k.conrelid::regclass::text || ' -> ' || pg_get_constraintdef(k.oid), 0
    FROM pg_constraint k
    JOIN tabelas t ON t.oid = k.confrelid
    JOIN candidatas c ON c.nome = t.nome::text
   WHERE k.contype = 'f'

  UNION ALL
  -- 11: views e materialized views
  SELECT '11_views', v.relname::text,
         CASE v.relkind WHEN 'm' THEN 'materialized ' ELSE '' END || left(pg_get_viewdef(v.oid), 300), 0
    FROM pg_class v
    JOIN pg_namespace n ON n.oid = v.relnamespace
   WHERE v.relkind IN ('v', 'm')
     AND n.nspname = 'public'
     AND NOT EXISTS (SELECT 1 FROM pg_depend d
                      WHERE d.classid = 'pg_class'::regclass AND d.objid = v.oid AND d.deptype = 'e')

  UNION ALL
  -- 12: slots de replicação que seguram WAL em disco
  SELECT '12_wal_retido', s.slot_name::text,
         format('ativo=%s retido=%s', s.active,
                pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), s.restart_lsn))), 0
    FROM pg_replication_slots s

  UNION ALL
  -- 13: linhas órfãs em tabelas sem chave estrangeira
  SELECT '13_orfaos', 'conversa_unreads sem conversa', count(*)::text, count(*)::numeric
    FROM public.conversa_unreads u
   WHERE NOT EXISTS (SELECT 1 FROM public.conversas c WHERE c.id = u.conversa_id)
  UNION ALL
  SELECT '13_orfaos', 'conversa_unreads de usuario inexistente', count(*)::text, count(*)::numeric
    FROM public.conversa_unreads u
   WHERE NOT EXISTS (SELECT 1 FROM public.usuarios x WHERE x.id = u.usuario_id)
  UNION ALL
  SELECT '13_orfaos', 'conversa_atendentes sem conversa', count(*)::text, count(*)::numeric
    FROM public.conversa_atendentes a
   WHERE NOT EXISTS (SELECT 1 FROM public.conversas c WHERE c.id = a.conversa_id)
  UNION ALL
  SELECT '13_orfaos', 'mensagens_ocultas sem mensagem', count(*)::text, count(*)::numeric
    FROM public.mensagens_ocultas o
   WHERE NOT EXISTS (SELECT 1 FROM public.mensagens m WHERE m.id = o.mensagem_id)

  UNION ALL
  -- 14: rotinas agendadas no próprio banco
  SELECT '14_pg_cron', 'cron.job',
         CASE WHEN to_regclass('cron.job') IS NULL THEN 'pg_cron nao instalado'
              ELSE query_to_xml('SELECT jobid, schedule, active, command FROM cron.job', true, true, '')::text END, 0

  UNION ALL
  -- 15: overrides de permissão hoje invisíveis para a API (ver doc 43)
  SELECT '15_usuario_permissoes', 'linhas',
         CASE WHEN to_regclass('public.usuario_permissoes') IS NULL THEN 'tabela nao existe'
              WHEN NOT has_table_privilege('public.usuario_permissoes', 'SELECT') THEN 'sem permissao para ler'
              ELSE query_to_xml('SELECT count(*) AS total, count(*) FILTER (WHERE concedido) AS concedidas, count(*) FILTER (WHERE NOT concedido) AS negadas FROM public.usuario_permissoes', true, true, '')::text END, 0
)
SELECT secao, objeto, detalhe
  FROM relatorio
 ORDER BY secao, ordem DESC NULLS LAST, objeto;
