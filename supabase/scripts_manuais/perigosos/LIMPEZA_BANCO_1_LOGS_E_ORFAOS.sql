-- =====================================================================
-- LIMPEZA 1 — LOGS ANTIGOS E LINHAS ÓRFÃS          (APAGA DADOS)
-- Ver docs/ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md
--
-- ANTES: backup completo com restauração testada. Fora do horário de pico.
-- NÃO rode o arquivo inteiro: selecione e execute UM bloco por vez.
-- O que for apagado aqui não volta, a não ser pelo backup.
-- =====================================================================


-- ---------------------------------------------------------------------
-- BLOCO A — conferir quanto sai (só leitura)
-- ---------------------------------------------------------------------
SELECT 'webhook_logs > 15 dias' AS alvo, count(*) AS linhas
  FROM public.webhook_logs WHERE criado_em < now() - interval '15 days'
UNION ALL
SELECT 'push_inbound_delivery_log > 7 dias', count(*)
  FROM public.push_inbound_delivery_log WHERE created_at < now() - interval '7 days'
UNION ALL
SELECT 'conversa_unreads orfas', count(*)
  FROM public.conversa_unreads u
 WHERE NOT EXISTS (SELECT 1 FROM public.conversas c WHERE c.id = u.conversa_id)
    OR NOT EXISTS (SELECT 1 FROM public.usuarios x WHERE x.id = u.usuario_id)
UNION ALL
SELECT 'conversa_atendentes sem conversa', count(*)
  FROM public.conversa_atendentes a
 WHERE NOT EXISTS (SELECT 1 FROM public.conversas c WHERE c.id = a.conversa_id)
UNION ALL
SELECT 'mensagens_ocultas sem mensagem', count(*)
  FROM public.mensagens_ocultas o
 WHERE NOT EXISTS (SELECT 1 FROM public.mensagens m WHERE m.id = o.mensagem_id);


-- ---------------------------------------------------------------------
-- BLOCO B — webhook_logs: mantém 15 dias, 50 mil linhas por execução.
-- Repita até devolver 0 (cerca de 14 vezes na primeira limpeza).
-- ---------------------------------------------------------------------
SELECT public.webhook_logs_cleanup(15, 50000) AS apagadas;


-- ---------------------------------------------------------------------
-- BLOCO C — push_inbound_delivery_log: mantém 7 dias, 50 mil por execução.
-- Repita até devolver 0 (cerca de 14 vezes na primeira limpeza).
-- ---------------------------------------------------------------------
WITH apagadas AS (
  DELETE FROM public.push_inbound_delivery_log
   WHERE ctid = ANY (ARRAY(
           SELECT ctid FROM public.push_inbound_delivery_log
            WHERE created_at < now() - interval '7 days'
            ORDER BY created_at
            LIMIT 50000))
  RETURNING 1
)
SELECT count(*) AS apagadas FROM apagadas;


-- ---------------------------------------------------------------------
-- BLOCO D — linhas órfãs (conversa, usuário ou mensagem que não existe mais).
-- Se algum total passar do limite, nada é apagado.
-- ---------------------------------------------------------------------
DO $$
DECLARE
  n_unreads bigint; n_atend bigint; n_ocultas bigint;
BEGIN
  SET LOCAL lock_timeout = '5s';

  DELETE FROM public.conversa_unreads u
   WHERE NOT EXISTS (SELECT 1 FROM public.conversas c WHERE c.id = u.conversa_id)
      OR NOT EXISTS (SELECT 1 FROM public.usuarios x WHERE x.id = u.usuario_id);
  GET DIAGNOSTICS n_unreads = ROW_COUNT;

  DELETE FROM public.conversa_atendentes a
   WHERE NOT EXISTS (SELECT 1 FROM public.conversas c WHERE c.id = a.conversa_id);
  GET DIAGNOSTICS n_atend = ROW_COUNT;

  DELETE FROM public.mensagens_ocultas o
   WHERE NOT EXISTS (SELECT 1 FROM public.mensagens m WHERE m.id = o.mensagem_id);
  GET DIAGNOSTICS n_ocultas = ROW_COUNT;

  -- Medido em 30/11: 11.243 sem usuário + 6.703 sem conversa, 3 e 2.
  IF n_unreads > 25000 OR n_atend > 100 OR n_ocultas > 100 THEN
    RAISE EXCEPTION 'Acima do esperado (unreads=%, atendentes=%, ocultas=%). Nada foi apagado.',
      n_unreads, n_atend, n_ocultas;
  END IF;

  RAISE NOTICE 'Apagadas: unreads=%, atendentes=%, ocultas=%', n_unreads, n_atend, n_ocultas;
END
$$;


-- ---------------------------------------------------------------------
-- DEPOIS — o espaço fica livre para o banco REUTILIZAR; o arquivo em disco não
-- encolhe. Não use VACUUM FULL com o sistema no ar: ele trava a tabela inteira.
-- ANALYZE pode rodar no SQL Editor; o VACUUM comum fica por conta do autovacuum.
-- ---------------------------------------------------------------------
ANALYZE public.webhook_logs;
ANALYZE public.push_inbound_delivery_log;
ANALYZE public.conversa_unreads;
