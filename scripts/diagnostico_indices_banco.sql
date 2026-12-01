-- =====================================================================
-- DIAGNÓSTICO DE ÍNDICES — SOMENTE LEITURA
-- Ver docs/ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md
--
-- Lista cada índice das tabelas em que índice pesa muito mais que dado.
-- Cole inteiro no SQL Editor, execute e exporte em CSV.
-- =====================================================================
SELECT s.relname::text AS tabela,
       s.indexrelname::text AS indice,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS tamanho,
       pg_relation_size(s.indexrelid) AS bytes,
       s.idx_scan AS usos,
       x.indisunique AS unico,
       x.indisvalid AS valido,
       EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = s.indexrelid) AS de_constraint,
       c.reltuples::bigint AS entradas_estimadas,
       pg_get_indexdef(s.indexrelid) AS definicao
  FROM pg_stat_user_indexes s
  JOIN pg_index x ON x.indexrelid = s.indexrelid
  JOIN pg_class c ON c.oid = s.indexrelid
 WHERE s.schemaname = 'public'
   AND s.relname IN ('mensagens', 'conversas', 'clientes', 'webhook_logs',
                     'push_inbound_delivery_log', 'atendimentos', 'conversa_unreads')
 ORDER BY pg_relation_size(s.indexrelid) DESC;
