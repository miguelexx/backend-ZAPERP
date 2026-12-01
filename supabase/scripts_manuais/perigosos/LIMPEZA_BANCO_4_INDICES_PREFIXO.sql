-- =====================================================================
-- LIMPEZA 4 — ÍNDICES COBERTOS POR OUTRO (prefixo)   (REMOVE ÍNDICES)
-- Ver docs/ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md §8. Não apaga dados.
--
-- Um índice (a, b) é dispensável quando existe (a, b, c) com as mesmas opções.
-- Medido em 30/11: ~76 MB. Rode fora do pico, depois da LIMPEZA 3.
-- Cada par é conferido na hora e pulado se qualquer condição falhar.
-- COPIE as linhas ROLLBACK que aparecem em Messages.
-- =====================================================================
DO $$
DECLARE
  par record; r pg_index; m pg_index; ok boolean; i int; removidos int := 0;
BEGIN
  SET LOCAL lock_timeout = '3s';
  FOR par IN SELECT * FROM (VALUES
    ('idx_webhook_logs_company_criado', 'idx_webhook_logs_company_criado_id'),
    ('idx_webhook_logs_company',        'idx_webhook_logs_company_criado_id'),
    ('idx_mensagens_conversa',          'idx_mensagens_conversa_criado'),
    ('idx_atendimentos_company_criado', 'idx_atendimentos_company_criado_id')
  ) AS v(remover, manter)
  LOOP
    r := NULL; m := NULL;
    SELECT * INTO r FROM pg_index WHERE indexrelid = to_regclass('public.' || par.remover);
    SELECT * INTO m FROM pg_index WHERE indexrelid = to_regclass('public.' || par.manter);

    ok := r.indexrelid IS NOT NULL AND m.indexrelid IS NOT NULL
      AND r.indrelid = m.indrelid
      AND r.indisvalid AND m.indisvalid AND m.indisready
      AND NOT r.indisunique AND NOT r.indisprimary AND NOT r.indisreplident
      AND r.indexprs IS NULL AND m.indexprs IS NULL
      AND r.indpred IS NULL AND m.indpred IS NULL
      AND r.indnatts = r.indnkeyatts AND r.indnkeyatts < m.indnkeyatts
      AND (SELECT count(DISTINCT am.amname) = 1 AND min(am.amname) = 'btree'
             FROM pg_class c JOIN pg_am am ON am.oid = c.relam
            WHERE c.oid IN (r.indexrelid, m.indexrelid))
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = r.indexrelid);

    IF ok IS TRUE THEN
      FOR i IN 0 .. r.indnkeyatts - 1 LOOP
        ok := ok AND r.indkey[i] = m.indkey[i] AND r.indclass[i] = m.indclass[i]
                 AND r.indcollation[i] = m.indcollation[i] AND r.indoption[i] = m.indoption[i];
      END LOOP;
    END IF;

    IF ok IS NOT TRUE THEN
      RAISE NOTICE 'PULADO % (coberto por: %)', par.remover, par.manter;
      CONTINUE;
    END IF;

    RAISE NOTICE 'ROLLBACK: %;', pg_get_indexdef(r.indexrelid);
    EXECUTE format('DROP INDEX public.%I', par.remover);
    removidos := removidos + 1;
  END LOOP;
  RAISE NOTICE 'Indices removidos: %', removidos;
END
$$;
