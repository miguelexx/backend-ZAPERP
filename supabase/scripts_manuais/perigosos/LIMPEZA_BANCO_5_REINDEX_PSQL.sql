-- =====================================================================
-- LIMPEZA 5 — RECONSTRUIR ÍNDICES INCHADOS          (NÃO RODA NO SQL EDITOR)
-- Ver docs/ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md §8. Não apaga dados.
--
-- CONCURRENTLY não bloqueia leitura nem escrita, mas não pode rodar dentro de
-- transação, e o SQL Editor sempre abre uma. Na VPS:
--
--   docker exec -i CONTAINER_DB psql -U postgres -d postgres -v ON_ERROR_STOP=1 < LIMPEZA_BANCO_5_REINDEX_PSQL.sql
--
-- * De madrugada, DEPOIS das limpezas 1, 3 e 4.
-- * Precisa de espaço livre igual aos índices da tabela (mensagens: ~1 GB).
-- * Usa bastante CPU e disco. Se precisar parar, Ctrl+C é seguro: os dados não
--   mudam, mas podem sobrar índices "_ccnew"; a consulta do final os mostra.
-- =====================================================================
-- TRAVA: no Postgres 17+ o REINDEX roda com search_path restrito e falha nos índices
-- que usam unaccent_lower()/search_name_key() (doc 43 §9). Nada é alterado.
DO $trava$
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    RAISE EXCEPTION 'Postgres 17+: corrija o search_path de unaccent_lower antes (doc 43 §9). Nada foi alterado.';
  END IF;
END
$trava$;

SET statement_timeout = 0;
SET lock_timeout = '30s';

-- Da menor para a maior. Cada tabela é independente.
REINDEX TABLE CONCURRENTLY public.conversa_unreads;
REINDEX TABLE CONCURRENTLY public.clientes;
REINDEX TABLE CONCURRENTLY public.conversas;
REINDEX TABLE CONCURRENTLY public.push_inbound_delivery_log;
REINDEX TABLE CONCURRENTLY public.webhook_logs;
REINDEX TABLE CONCURRENTLY public.mensagens;

-- Deve voltar vazio. Se aparecer índice "_ccnew": DROP INDEX CONCURRENTLY public.<nome>;
SELECT i.indexrelid::regclass AS indice_invalido, i.indrelid::regclass AS tabela
  FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND NOT i.indisvalid;
