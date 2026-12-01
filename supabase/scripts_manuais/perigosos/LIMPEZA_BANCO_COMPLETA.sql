-- =====================================================================
-- LIMPEZA COMPLETA DO BANCO ZAPERP        (substitui as LIMPEZAS 1 a 4)
-- Ver docs/ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md
--
-- COMO USAR (SQL Editor do Supabase, fora do horário de pico)
--   1. Faça backup e teste a restauração. O que for apagado só volta por ele.
--   2. Cole tudo e rode como está: com 'SIMULAR' ele só MOSTRA o que faria.
--   3. Confira. Troque 'SIMULAR' por 'EXECUTAR' na linha marcada e rode.
--   4. Rode de novo enquanto a primeira linha disser "RODE DE NOVO"
--      (cerca de 8 vezes). Depois EXPORTE o CSV: a coluna rollback recria os índices.
--
-- Cada item tem trava própria: se algo não bater, aquele item é pulado e os
-- outros seguem. Pode rodar quantas vezes quiser.
--
-- NÃO mexe em: mensagens, conversas, clientes, histórico, empresas, colunas,
-- funções, permissões, nem nas tabelas vazias que o sistema usa.
-- =====================================================================
SET LOCAL statement_timeout = '5min';

DROP TABLE IF EXISTS pg_temp.limpeza_modo;
CREATE TEMP TABLE limpeza_modo AS SELECT

  'SIMULAR'      -- <<<<<< TROQUE POR 'EXECUTAR' DEPOIS DE CONFERIR

  ::text AS modo;

DROP TABLE IF EXISTS pg_temp.limpeza_resultado;
CREATE TEMP TABLE limpeza_resultado (
  ordem serial, etapa text, item text, resultado text, rollback text
);

DO $limpeza$
DECLARE
  executar  boolean;
  dias_webhook constant int := 15;
  dias_push    constant int := 7;
  lote         constant int := 100000;
  n bigint; n2 bigint; pendentes bigint := 0;
  par record; tab text; motivo text; tamanho text;
  r pg_index; m pg_index; i int; def_r text; def_m text;
  padrao constant text := '^CREATE (UNIQUE )?INDEX [^ ]+ ON (ONLY )?';
BEGIN
  SELECT upper(btrim(modo)) = 'EXECUTAR' INTO executar FROM pg_temp.limpeza_modo;
  SET LOCAL lock_timeout = '500ms';

  -- ===================================================================
  -- 1. LOGS ANTIGOS (no máximo 100 mil linhas de cada por execução)
  -- ===================================================================
  SELECT count(*) INTO n FROM public.webhook_logs WHERE criado_em < now() - make_interval(days => dias_webhook);
  IF executar AND n > 0 THEN
    DELETE FROM public.webhook_logs WHERE ctid = ANY (ARRAY(
      SELECT ctid FROM public.webhook_logs
       WHERE criado_em < now() - make_interval(days => dias_webhook) ORDER BY criado_em LIMIT lote));
    GET DIAGNOSTICS n2 = ROW_COUNT;
    pendentes := pendentes + (n - n2);
    INSERT INTO pg_temp.limpeza_resultado(etapa, item, resultado)
    VALUES ('1 logs', 'webhook_logs com mais de 15 dias', format('apagadas %s, faltam %s', n2, n - n2));
  ELSE
    INSERT INTO pg_temp.limpeza_resultado(etapa, item, resultado)
    VALUES ('1 logs', 'webhook_logs com mais de 15 dias', CASE WHEN n = 0 THEN 'nada a fazer' ELSE format('apagaria %s', n) END);
  END IF;

  SELECT count(*) INTO n FROM public.push_inbound_delivery_log WHERE created_at < now() - make_interval(days => dias_push);
  IF executar AND n > 0 THEN
    DELETE FROM public.push_inbound_delivery_log WHERE ctid = ANY (ARRAY(
      SELECT ctid FROM public.push_inbound_delivery_log
       WHERE created_at < now() - make_interval(days => dias_push) ORDER BY created_at LIMIT lote));
    GET DIAGNOSTICS n2 = ROW_COUNT;
    pendentes := pendentes + (n - n2);
    INSERT INTO pg_temp.limpeza_resultado(etapa, item, resultado)
    VALUES ('1 logs', 'push_inbound_delivery_log com mais de 7 dias', format('apagadas %s, faltam %s', n2, n - n2));
  ELSE
    INSERT INTO pg_temp.limpeza_resultado(etapa, item, resultado)
    VALUES ('1 logs', 'push_inbound_delivery_log com mais de 7 dias', CASE WHEN n = 0 THEN 'nada a fazer' ELSE format('apagaria %s', n) END);
  END IF;

  -- Enquanto houver log antigo, para aqui: assim os DROPs de baixo, que travam
  -- tabela por um instante, nunca ficam na mesma transação de um DELETE grande.
  IF executar AND pendentes > 0 THEN
    INSERT INTO pg_temp.limpeza_resultado(ordem, etapa, item, resultado)
    VALUES (0, '>>> RODE DE NOVO', 'ainda ha logs antigos', format('faltam %s linhas', pendentes));
    RETURN;
  END IF;

  -- ===================================================================
  -- 2. LINHAS ÓRFÃS (apontam para conversa, usuário ou mensagem inexistente)
  -- ===================================================================
  FOR par IN SELECT * FROM (VALUES
    ('conversa_unreads',    25000, 'NOT EXISTS (SELECT 1 FROM public.conversas c WHERE c.id = x.conversa_id) OR NOT EXISTS (SELECT 1 FROM public.usuarios u WHERE u.id = x.usuario_id)'),
    ('conversa_atendentes',   100, 'NOT EXISTS (SELECT 1 FROM public.conversas c WHERE c.id = x.conversa_id)'),
    ('mensagens_ocultas',     100, 'NOT EXISTS (SELECT 1 FROM public.mensagens g WHERE g.id = x.mensagem_id)')
  ) AS v(tabela, limite, filtro)
  LOOP
    BEGIN
      EXECUTE format('SELECT count(*) FROM public.%I x WHERE %s', par.tabela, par.filtro) INTO n;
      IF n = 0 THEN
        motivo := 'nada a fazer';
      ELSIF n > par.limite THEN
        motivo := format('PULADO: %s linhas, acima do limite de %s', n, par.limite);
      ELSIF NOT executar THEN
        motivo := format('apagaria %s', n);
      ELSE
        EXECUTE format('DELETE FROM public.%I x WHERE %s', par.tabela, par.filtro);
        GET DIAGNOSTICS n2 = ROW_COUNT;
        IF n2 > par.limite THEN RAISE EXCEPTION 'apagaria % linhas, acima do limite', n2; END IF;
        motivo := format('apagadas %s', n2);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      motivo := 'PULADO: ' || SQLERRM;
    END;
    INSERT INTO pg_temp.limpeza_resultado(etapa, item, resultado) VALUES ('2 orfaos', par.tabela, motivo);
  END LOOP;

  -- ===================================================================
  -- 3. TABELAS MORTAS (vazias, sem nenhum uso real no sistema)
  -- ===================================================================
  FOR par IN SELECT * FROM (VALUES
    ('campanha_envios',           '20260310000000_opt_in_opt_out_campanhas_auditoria.sql'),
    ('campanhas',                 '20260310000000_opt_in_opt_out_campanhas_auditoria.sql'),
    ('whatsapp_envio_guard_logs', '20260527000000_whatsapp_send_guard_logs.sql')
  ) AS v(tabela, migration)
  LOOP
    tab := par.tabela; motivo := NULL;
    BEGIN
      IF to_regclass('public.' || quote_ident(tab)) IS NULL THEN
        motivo := 'ja removida';
      ELSE
        IF executar THEN
          EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', tab);
        END IF;
        EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM public.%I LIMIT 1) z', tab) INTO n;
        SELECT count(*) INTO n2
          FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
         WHERE s.nspname = 'public' AND p.prosrc ~ ('[[:<:]]' || tab || '[[:>:]]');
        IF n > 0 THEN
          motivo := 'PULADO: a tabela tem dados';
        ELSIF n2 > 0 THEN
          motivo := format('PULADO: %s funcao(oes) usam a tabela', n2);
        ELSIF NOT executar THEN
          motivo := 'apagaria a tabela';
        ELSE
          EXECUTE format('DROP TABLE public.%I', tab);
          motivo := 'tabela apagada';
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      motivo := 'PULADO: ' || SQLERRM;
    END;
    INSERT INTO pg_temp.limpeza_resultado(etapa, item, resultado, rollback)
    VALUES ('3 tabelas', tab, motivo, CASE WHEN motivo = 'tabela apagada' THEN '-- recriar pela migration ' || par.migration END);
  END LOOP;

  -- ===================================================================
  -- 4. ÍNDICES REDUNDANTES
  --    igual   = existe outro com definição idêntica
  --    prefixo = (a, b) quando existe (a, b, c) com as mesmas opções
  -- ===================================================================
  FOR par IN SELECT * FROM (VALUES
    ('igual', 'idx_mensagens_company_whatsappid', 'idx_mensagens_company_whatsapp_unique'),
    ('igual', 'idx_mensagens_company_conversa_data', 'idx_mensagens_company_conversa_criado_id'),
    ('igual', 'idx_conversas_company_atividade', 'idx_conversas_company_atividade_id'),
    ('igual', 'idx_conversas_company_status_atendente', 'idx_conversas_company_status_atendente_atividade'),
    ('igual', 'conversas_company_id_status_atendimento_ultima_atividade_idx', 'idx_conversas_company_status_atividade'),
    ('igual', 'idx_conversas_cliente', 'idx_conversas_cliente_id'),
    ('igual', 'idx_conversa_unreads_unique', 'conversa_unreads_company_id_conversa_id_usuario_id_key'),
    ('igual', 'idx_clientes_company_telefone', 'clientes_company_telefone_unique'),
    ('igual', 'idx_atendimentos_company_de_acao', 'idx_atendimentos_company_de_usuario_acao'),
    ('igual', 'idx_conversa_atendentes_conversa_active', 'conversa_atendentes_active_unique'),
    ('igual', 'idx_internal_reads_conversation_user', 'internal_conversation_reads_conv_user_uq'),
    ('igual', 'idx_internal_reads_company_user', 'internal_conversation_reads_conv_user_uq'),
    ('igual', 'idx_checkpoints_company_tipo', 'checkpoints_sync_company_id_tipo_key'),
    ('igual', 'idx_config_operacionais_company', 'configuracoes_operacionais_company_id_key'),
    ('igual', 'idx_departamento_grupos_company_dep', 'departamento_grupos_unique'),
    ('igual', 'idx_empresa_pix_config_company_id', 'empresa_pix_config_pkey'),
    ('igual', 'idx_push_subscriptions_company_usuario', 'idx_push_subscriptions_company_user'),
    ('igual', 'idx_sync_locks_company_tipo', 'sync_locks_company_id_tipo_key'),
    ('igual', 'idx_whapi_triage_config_company', 'uq_whapi_triage_config_company_instance'),
    ('igual', 'idx_contato_opt_in_company_cliente', 'contato_opt_in_company_id_cliente_id_key'),
    ('igual', 'idx_push_tokens_token', 'push_tokens_token_uq'),
    ('prefixo', 'idx_webhook_logs_company_criado', 'idx_webhook_logs_company_criado_id'),
    ('prefixo', 'idx_webhook_logs_company', 'idx_webhook_logs_company_criado_id'),
    ('prefixo', 'idx_mensagens_conversa', 'idx_mensagens_conversa_criado'),
    ('prefixo', 'idx_atendimentos_company_criado', 'idx_atendimentos_company_criado_id')
  ) AS v(tipo, remover, manter)
  LOOP
    r := NULL; m := NULL; motivo := NULL; def_r := NULL; tamanho := NULL;
    BEGIN
      SELECT * INTO r FROM pg_index WHERE indexrelid = to_regclass('public.' || quote_ident(par.remover));
      SELECT * INTO m FROM pg_index WHERE indexrelid = to_regclass('public.' || quote_ident(par.manter));
      def_r := pg_get_indexdef(r.indexrelid);
      def_m := pg_get_indexdef(m.indexrelid);

      IF r.indexrelid IS NULL THEN
        motivo := 'ja removido';
      ELSIF m.indexrelid IS NULL THEN
        motivo := 'PULADO: o substituto nao existe';
      ELSIF r.indrelid <> m.indrelid THEN
        motivo := 'PULADO: tabelas diferentes';
      ELSIF NOT (r.indisvalid AND m.indisvalid AND m.indisready) THEN
        motivo := 'PULADO: indice invalido';
      ELSIF r.indisprimary OR r.indisreplident
         OR EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = r.indexrelid) THEN
        motivo := 'PULADO: sustenta chave ou constraint';
      ELSIF par.tipo = 'igual' THEN
        IF r.indisunique AND NOT m.indisunique THEN
          motivo := 'PULADO: perderia a unicidade';
        ELSIF regexp_replace(def_r, padrao, '') <> regexp_replace(def_m, padrao, '') THEN
          motivo := 'PULADO: definicoes diferentes';
        END IF;
      ELSE
        IF r.indisunique OR r.indexprs IS NOT NULL OR m.indexprs IS NOT NULL
           OR r.indpred IS NOT NULL OR m.indpred IS NOT NULL
           OR r.indnatts <> r.indnkeyatts OR r.indnkeyatts >= m.indnkeyatts
           OR (SELECT count(*) FROM pg_class c JOIN pg_am a ON a.oid = c.relam
                WHERE c.oid IN (r.indexrelid, m.indexrelid) AND a.amname = 'btree') <> 2 THEN
          motivo := 'PULADO: nao e um prefixo simples';
        ELSE
          FOR i IN 0 .. r.indnkeyatts - 1 LOOP
            IF r.indkey[i] <> m.indkey[i] OR r.indclass[i] <> m.indclass[i]
               OR r.indcollation[i] <> m.indcollation[i] OR r.indoption[i] <> m.indoption[i] THEN
              motivo := 'PULADO: colunas ou ordem diferentes';
            END IF;
          END LOOP;
        END IF;
      END IF;

      IF motivo IS NULL THEN
        tamanho := pg_size_pretty(pg_relation_size(r.indexrelid));
        IF executar THEN
          EXECUTE format('DROP INDEX public.%I', par.remover);
          motivo := format('removido (%s); fica %s', tamanho, par.manter);
        ELSE
          motivo := format('removeria (%s); fica %s', tamanho, par.manter);
        END IF;
      END IF;
    EXCEPTION
      WHEN lock_not_available THEN motivo := 'PULADO: tabela ocupada agora. Rode de novo';
      WHEN OTHERS THEN motivo := 'PULADO: ' || SQLERRM;
    END;
    INSERT INTO pg_temp.limpeza_resultado(etapa, item, resultado, rollback)
    VALUES ('4 indices', par.remover, motivo, CASE WHEN motivo LIKE 'removido%' THEN def_r || ';' END);
  END LOOP;

  -- A API (PostgREST) precisa perceber que tabelas e índices mudaram.
  IF executar THEN NOTIFY pgrst, 'reload schema'; END IF;

  SELECT count(*) INTO n FROM pg_temp.limpeza_resultado WHERE resultado LIKE 'PULADO%';
  INSERT INTO pg_temp.limpeza_resultado(ordem, etapa, item, resultado)
  VALUES (0,
    CASE WHEN executar THEN '>>> CONCLUIDO' ELSE '>>> SIMULACAO: NADA FOI ALTERADO' END,
    CASE WHEN executar THEN 'exporte este resultado em CSV' ELSE 'confira e troque SIMULAR por EXECUTAR' END,
    format('%s item(ns) pulado(s)', n));
END
$limpeza$;

SELECT etapa, item, resultado, rollback
  FROM pg_temp.limpeza_resultado
 ORDER BY ordem;
