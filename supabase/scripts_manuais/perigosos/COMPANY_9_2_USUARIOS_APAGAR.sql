-- =============================================================================
-- COMPANY_9_2_USUARIOS_APAGAR.sql     *** APAGA DADOS -- NAO TEM UNDO ***
-- =============================================================================
-- Remove TODOS os atendentes da empresa 9 (`v_manter_ids` vazio de proposito:
-- a empresa 9 vai ser esvaziada para dar lugar a outra).
--
-- NAO e migration. Nao roda automaticamente. Rodar no SQL Editor do Supabase.
--
-- -----------------------------------------------------------------------------
-- POR QUE OS USUARIOS SAEM ANTES DO RESTO (ordem diferente da empresa 3/19)
-- -----------------------------------------------------------------------------
-- `usuarios.departamento_id` referencia `departamentos(id)` com NO ACTION. Como
-- aqui tambem vamos apagar os departamentos, se os usuarios ficassem por ultimo
-- eles travariam o DELETE de `departamentos` e a limpeza abortaria inteira.
-- Nas empresas 3 e 19 os atendentes eram PRESERVADOS, por isso la a ordem e a
-- inversa. Aqui: usuarios primeiro, resto depois.
--
-- -----------------------------------------------------------------------------
-- O QUE ELE FAZ COM CADA TABELA QUE APONTA PARA `usuarios`
-- -----------------------------------------------------------------------------
-- Sao 60+ FKs apontando para `usuarios` -- nao da para lista fixa. O script
-- varre `pg_constraint` e trata cada FK de coluna unica conforme a coluna:
--
--   coluna ACEITA NULL  -> UPDATE ... SET coluna = NULL
--      A linha filha SOBREVIVE, so perde o vinculo (ex.: conversas.atendente_id,
--      mensagens.autor_usuario_id). Nao tem problema: o
--      COMPANY_9_4_APAGAR_TUDO.sql apaga essas linhas na sequencia.
--
--   coluna NOT NULL     -> DELETE da linha filha
--      A linha nao existe sem o usuario (ex.: usuario_permissoes,
--      usuario_departamentos, push_tokens). So apaga linha da empresa 9 ou sem
--      `company_id`; linha de OUTRA empresa nunca e apagada aqui.
--
-- Se sobrar alguma linha NOT NULL de outra empresa apontando para um usuario
-- removido (vazamento cross-tenant), o DELETE final falha e a transacao inteira
-- volta atras, com a mensagem do Postgres dizendo qual constraint travou.
--
-- -----------------------------------------------------------------------------
-- ORDEM OBRIGATORIA (limpeza total da empresa 9)
-- -----------------------------------------------------------------------------
--   0. Snapshot/backup do banco.
--   1. COMPANY_9_0_MENSAGENS_EM_LOTES.sql  (opcional, se `mensagens` for grande)
--   2. COMPANY_9_1_USUARIOS_SIMULAR.sql    (conferir a lista de atendentes)
--   3. ESTE arquivo                        (o bloco inteiro de uma vez)
--   4. COMPANY_9_1_USUARIOS_SIMULAR.sql    (tem que vir vazio)
--   5. COMPANY_9_3_SIMULAR.sql
--   6. COMPANY_9_4_APAGAR_TUDO.sql
--   7. COMPANY_9_3_SIMULAR.sql             (tem que vir vazio)
--
-- -----------------------------------------------------------------------------
-- DEPOIS DE RODAR
-- -----------------------------------------------------------------------------
-- - Reinicie a API (`pm2 restart`). Sessao JWT de usuario apagado continua
--   valida ate expirar: nao ha revogacao de token no sistema. Se algum desses
--   atendentes estiver logado agora, ele segue com token aceito ate vencer --
--   se isso for problema, rode antes
--   `UPDATE public.usuarios SET ativo = false WHERE company_id = 9;`
--   e espere o vencimento.
-- =============================================================================

DO $$
DECLARE
  -- ---------------------------------------------------------------- CONFIG --
  v_company integer := 9;

  -- VAZIO = apagar TODOS os atendentes da empresa 9.
  -- (Se quiser poupar alguem, ponha o id aqui E no COMPANY_9_1_USUARIOS_SIMULAR.sql.)
  v_manter_ids integer[] := ARRAY[]::integer[];

  -- -------------------------------------------------------------------------
  r          record;
  v_alvo     integer[];
  v_n        bigint;
  v_apagou   bigint := 0;
  v_nulou    bigint := 0;
  v_sobrou   bigint;
  v_id       integer;
  v_passo    integer;
  v_pendente boolean;
  v_ultima   text;
  v_erro     text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.empresas WHERE id = v_company) THEN
    RAISE EXCEPTION
      'Empresa % nao existe -- abortado para evitar mexer na empresa errada', v_company;
  END IF;

  -- Todo id preservado tem que ser da empresa alvo (pega engano de digitacao).
  FOREACH v_id IN ARRAY v_manter_ids LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public.usuarios u WHERE u.id = v_id AND u.company_id = v_company
    ) THEN
      RAISE EXCEPTION
        'Usuario % nao existe ou nao e da empresa % -- confira v_manter_ids', v_id, v_company;
    END IF;
  END LOOP;

  SELECT array_agg(u.id ORDER BY u.id) INTO v_alvo
  FROM public.usuarios u
  WHERE u.company_id = v_company
    AND NOT (u.id = ANY (v_manter_ids));

  IF v_alvo IS NULL THEN
    RAISE NOTICE 'Nada a fazer: empresa % nao tem usuario fora de v_manter_ids.', v_company;
    RETURN;
  END IF;

  RAISE NOTICE 'Removendo % usuario(s) da empresa %: %',
    array_length(v_alvo, 1), v_company, v_alvo;

  -- ========================================================================
  -- Desfaz os vinculos de toda FK de coluna unica que aponta para usuarios.
  -- Ate 6 passadas: linha filha que tiver neta propria so sai depois que a
  -- neta sair (ex.: helpdesk_tickets -> helpdesk_mensagens).
  -- ========================================================================
  FOR v_passo IN 1..6 LOOP
  v_pendente := false;

  FOR r IN
    SELECT DISTINCT
      cf.relname AS filha,
      af.attname AS col,
      af.attnotnull AS obrigatorio,
      EXISTS (
        SELECT 1 FROM information_schema.columns c
        WHERE c.table_schema = 'public'
          AND c.table_name   = cf.relname
          AND c.column_name  = 'company_id') AS tem_company
    FROM pg_constraint con
    JOIN pg_class     cu ON cu.oid = con.confrelid   AND cu.relname = 'usuarios'
    JOIN pg_namespace nu ON nu.oid = cu.relnamespace AND nu.nspname = 'public'
    JOIN pg_class     cf ON cf.oid = con.conrelid    AND cf.relkind = 'r'
    JOIN pg_namespace nf ON nf.oid = cf.relnamespace AND nf.nspname = 'public'
    JOIN pg_attribute af ON af.attrelid = con.conrelid AND af.attnum = con.conkey[1]
    WHERE con.contype = 'f'
      AND array_length(con.conkey, 1) = 1
    ORDER BY cf.relname, af.attname
  LOOP
    IF r.obrigatorio THEN
      -- Coluna NOT NULL: a linha nao sobrevive sem o usuario -> apaga.
      -- Nunca apaga linha de outra empresa.
      BEGIN
        EXECUTE format(
          'DELETE FROM public.%I f WHERE f.%I = ANY (%L::integer[])%s',
          r.filha, r.col, v_alvo,
          CASE WHEN r.tem_company
               THEN format(' AND (f.company_id IS NULL OR f.company_id = %s)', v_company)
               ELSE '' END);
        GET DIAGNOSTICS v_n = ROW_COUNT;
        IF v_n > 0 THEN
          v_apagou := v_apagou + v_n;
          RAISE NOTICE 'passada % | apagou   | %.% | % linhas', v_passo, r.filha, r.col, v_n;
        END IF;
      EXCEPTION
        WHEN foreign_key_violation THEN
          v_pendente := true;      -- neta ainda nao saiu; repete na proxima
          v_ultima   := r.filha || '.' || r.col;
          v_erro     := SQLERRM;
      END;
    ELSE
      -- Coluna aceita NULL: preserva a linha, so solta o vinculo.
      EXECUTE format(
        'UPDATE public.%I f SET %I = NULL WHERE f.%I = ANY (%L::integer[])',
        r.filha, r.col, r.col, v_alvo);
      GET DIAGNOSTICS v_n = ROW_COUNT;
      IF v_n > 0 THEN
        v_nulou := v_nulou + v_n;
        RAISE NOTICE 'passada % | set null | %.% | % linhas', v_passo, r.filha, r.col, v_n;
      END IF;
    END IF;
  END LOOP;

  EXIT WHEN NOT v_pendente;
  END LOOP;

  IF v_pendente THEN
    RAISE EXCEPTION
      'FK ainda bloqueando apos 6 passadas (ultima: %) -- nada foi apagado (rollback). Postgres disse: %',
      COALESCE(v_ultima, '?'), COALESCE(v_erro, '?');
  END IF;

  -- ========================================================================
  -- Agora sim, os usuarios.
  -- ========================================================================
  BEGIN
    DELETE FROM public.usuarios u WHERE u.id = ANY (v_alvo);
    GET DIAGNOSTICS v_n = ROW_COUNT;
  EXCEPTION
    WHEN foreign_key_violation THEN
      RAISE EXCEPTION
        'Ainda ha linha apontando para usuario removido -- provavelmente de OUTRA empresa (cross-tenant) ou FK composta. Nada foi apagado (rollback). Postgres disse: %',
        SQLERRM;
  END;

  IF v_n <> array_length(v_alvo, 1) THEN
    RAISE EXCEPTION
      'Esperava remover % usuario(s), removeu % -- nada foi apagado (rollback)',
      array_length(v_alvo, 1), v_n;
  END IF;

  SELECT count(*) INTO v_sobrou
  FROM public.usuarios u
  WHERE u.company_id = v_company
    AND NOT (u.id = ANY (v_manter_ids));

  IF v_sobrou > 0 THEN
    RAISE EXCEPTION
      'Sobraram % usuario(s) da empresa % -- nada foi apagado (rollback)', v_sobrou, v_company;
  END IF;

  RAISE NOTICE 'OK: % usuario(s) removido(s) da empresa %. % linhas filhas apagadas, % vinculos zerados.',
    array_length(v_alvo, 1), v_company, v_apagou, v_nulou;
END
$$;
