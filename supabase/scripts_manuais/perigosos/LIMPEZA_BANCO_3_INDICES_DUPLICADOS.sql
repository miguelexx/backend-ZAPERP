-- =====================================================================
-- LIMPEZA 3 — ÍNDICES DUPLICADOS                    (REMOVE ÍNDICES)
-- Ver docs/ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md
--
-- Não apaga dados. Só remove um índice quando existe um gêmeo que continua.
-- Cada par é conferido na hora; se QUALQUER condição falhar, aquele par é pulado:
--   * os dois existem, na mesma tabela, válidos e prontos;
--   * mesma definição (colunas, ordem, expressão, filtro, INCLUDE, opções);
--   * se o removido é UNIQUE, o que fica também é UNIQUE;
--   * o removido não sustenta PK, UNIQUE, FK nem replica identity.
--
-- Fora do pico: cada DROP trava a tabela por um instante. Com lock_timeout de
-- 3s, se a tabela estiver ocupada o bloco inteiro é desfeito; tente mais tarde.
--
-- BLOCO 1 mostra o plano (não altera nada). BLOCO 2 executa e guarda o CREATE
-- de cada índice removido no resultado da aba Messages: COPIE, é o rollback.
-- =====================================================================


-- ---------------------------------------------------------------------
-- BLOCO 1 — PLANO (só leitura). Confira antes de rodar o bloco 2.
-- ---------------------------------------------------------------------
WITH pares(remover, manter) AS (VALUES
  ('idx_mensagens_company_whatsappid', 'idx_mensagens_company_whatsapp_unique'),
  ('idx_mensagens_company_conversa_data', 'idx_mensagens_company_conversa_criado_id'),
  ('idx_conversas_company_atividade', 'idx_conversas_company_atividade_id'),
  ('idx_conversas_company_status_atendente', 'idx_conversas_company_status_atendente_atividade'),
  ('conversas_company_id_status_atendimento_ultima_atividade_idx', 'idx_conversas_company_status_atividade'),
  ('idx_conversas_cliente', 'idx_conversas_cliente_id'),
  ('idx_conversa_unreads_unique', 'conversa_unreads_company_id_conversa_id_usuario_id_key'),
  ('idx_clientes_company_telefone', 'clientes_company_telefone_unique'),
  ('idx_atendimentos_company_de_acao', 'idx_atendimentos_company_de_usuario_acao'),
  ('idx_conversa_atendentes_conversa_active', 'conversa_atendentes_active_unique'),
  ('idx_internal_reads_conversation_user', 'internal_conversation_reads_conv_user_uq'),
  ('idx_internal_reads_company_user', 'internal_conversation_reads_conv_user_uq'),
  ('idx_checkpoints_company_tipo', 'checkpoints_sync_company_id_tipo_key'),
  ('idx_config_operacionais_company', 'configuracoes_operacionais_company_id_key'),
  ('idx_departamento_grupos_company_dep', 'departamento_grupos_unique'),
  ('idx_empresa_pix_config_company_id', 'empresa_pix_config_pkey'),
  ('idx_push_subscriptions_company_usuario', 'idx_push_subscriptions_company_user'),
  ('idx_sync_locks_company_tipo', 'sync_locks_company_id_tipo_key'),
  ('idx_whapi_triage_config_company', 'uq_whapi_triage_config_company_instance'),
  ('idx_contato_opt_in_company_cliente', 'contato_opt_in_company_id_cliente_id_key'),
  ('idx_push_tokens_token', 'push_tokens_token_uq')
)
SELECT p.remover, p.manter,
       pg_size_pretty(pg_relation_size(r.indexrelid)) AS libera,
       sr.idx_scan AS usos_do_removido, sm.idx_scan AS usos_do_mantido,
       CASE WHEN r.indexrelid IS NULL THEN 'pular: removido nao existe'
            WHEN m.indexrelid IS NULL THEN 'pular: mantido nao existe'
            WHEN NOT (r.indisvalid AND m.indisvalid AND m.indisready) THEN 'pular: indice invalido'
            WHEN r.indisunique AND NOT m.indisunique THEN 'pular: perderia unicidade'
            WHEN r.indisprimary OR r.indisreplident THEN 'pular: PK ou replica identity'
            WHEN EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = r.indexrelid) THEN 'pular: sustenta constraint'
            WHEN r.indrelid <> m.indrelid
              OR regexp_replace(pg_get_indexdef(r.indexrelid), '^CREATE (UNIQUE )?INDEX [^ ]+ ON (ONLY )?', '')
              <> regexp_replace(pg_get_indexdef(m.indexrelid), '^CREATE (UNIQUE )?INDEX [^ ]+ ON (ONLY )?', '')
              THEN 'pular: definicoes diferentes'
            ELSE 'REMOVER' END AS decisao,
       pg_get_indexdef(r.indexrelid) || ';' AS rollback
  FROM pares p
  LEFT JOIN pg_index r ON r.indexrelid = to_regclass('public.' || p.remover)
  LEFT JOIN pg_index m ON m.indexrelid = to_regclass('public.' || p.manter)
  LEFT JOIN pg_stat_user_indexes sr ON sr.indexrelid = r.indexrelid
  LEFT JOIN pg_stat_user_indexes sm ON sm.indexrelid = m.indexrelid
 ORDER BY decisao, p.remover;


-- ---------------------------------------------------------------------
-- BLOCO 2 — EXECUTA
-- ---------------------------------------------------------------------
DO $$
DECLARE
  par record; r pg_index; m pg_index; def_r text; def_m text;
  padrao constant text := '^CREATE (UNIQUE )?INDEX [^ ]+ ON (ONLY )?';
  removidos int := 0;
BEGIN
  SET LOCAL lock_timeout = '3s';
  FOR par IN SELECT * FROM (VALUES
    ('idx_mensagens_company_whatsappid', 'idx_mensagens_company_whatsapp_unique'),
    ('idx_mensagens_company_conversa_data', 'idx_mensagens_company_conversa_criado_id'),
    ('idx_conversas_company_atividade', 'idx_conversas_company_atividade_id'),
    ('idx_conversas_company_status_atendente', 'idx_conversas_company_status_atendente_atividade'),
    ('conversas_company_id_status_atendimento_ultima_atividade_idx', 'idx_conversas_company_status_atividade'),
    ('idx_conversas_cliente', 'idx_conversas_cliente_id'),
    ('idx_conversa_unreads_unique', 'conversa_unreads_company_id_conversa_id_usuario_id_key'),
    ('idx_clientes_company_telefone', 'clientes_company_telefone_unique'),
    ('idx_atendimentos_company_de_acao', 'idx_atendimentos_company_de_usuario_acao'),
    ('idx_conversa_atendentes_conversa_active', 'conversa_atendentes_active_unique'),
    ('idx_internal_reads_conversation_user', 'internal_conversation_reads_conv_user_uq'),
    ('idx_internal_reads_company_user', 'internal_conversation_reads_conv_user_uq'),
    ('idx_checkpoints_company_tipo', 'checkpoints_sync_company_id_tipo_key'),
    ('idx_config_operacionais_company', 'configuracoes_operacionais_company_id_key'),
    ('idx_departamento_grupos_company_dep', 'departamento_grupos_unique'),
    ('idx_empresa_pix_config_company_id', 'empresa_pix_config_pkey'),
    ('idx_push_subscriptions_company_usuario', 'idx_push_subscriptions_company_user'),
    ('idx_sync_locks_company_tipo', 'sync_locks_company_id_tipo_key'),
    ('idx_whapi_triage_config_company', 'uq_whapi_triage_config_company_instance'),
    ('idx_contato_opt_in_company_cliente', 'contato_opt_in_company_id_cliente_id_key'),
    ('idx_push_tokens_token', 'push_tokens_token_uq')
  ) AS v(remover, manter)
  LOOP
    r := NULL; m := NULL;
    SELECT * INTO r FROM pg_index WHERE indexrelid = to_regclass('public.' || par.remover);
    SELECT * INTO m FROM pg_index WHERE indexrelid = to_regclass('public.' || par.manter);
    def_r := pg_get_indexdef(r.indexrelid);
    def_m := pg_get_indexdef(m.indexrelid);

    IF def_r IS NULL OR def_m IS NULL
       OR r.indrelid <> m.indrelid
       OR NOT (r.indisvalid AND m.indisvalid AND m.indisready)
       OR (r.indisunique AND NOT m.indisunique)
       OR r.indisprimary OR r.indisreplident
       OR EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = r.indexrelid)
       OR regexp_replace(def_r, padrao, '') <> regexp_replace(def_m, padrao, '')
    THEN
      RAISE NOTICE 'PULADO % (mantido: %)', par.remover, par.manter;
      CONTINUE;
    END IF;

    EXECUTE format('DROP INDEX public.%I', par.remover);
    removidos := removidos + 1;
    RAISE NOTICE 'ROLLBACK: %;', def_r;
  END LOOP;
  RAISE NOTICE 'Indices removidos: %', removidos;
END
$$;
