-- =============================================================================
-- COMPANY_9_4_APAGAR_TUDO.sql     *** APAGA DADOS -- NAO TEM UNDO ***
-- =============================================================================
-- Ultimo passo do esvaziamento da empresa 9, que vai ser substituida por outra.
--
-- Apaga TUDO que tem `company_id = 9`: conversas, mensagens, clientes,
-- atendimentos, departamentos, instancias de WhatsApp, chatbot (`ia_config`),
-- regras, respostas salvas, tags, pix, disparos, helpdesk, chat interno,
-- comunidades, push, auditoria, logs -- mais as filhas presas por FK.
--
-- SOBREVIVE SO a linha da empresa em `public.empresas` (id 9), para voce
-- renomear/reconfigurar no lugar. Para apagar tambem a linha da empresa, veja
-- o final deste arquivo.
--
-- NAO e migration. Nao roda automaticamente. Rodar no SQL Editor do Supabase.
--
-- -----------------------------------------------------------------------------
-- ORDEM OBRIGATORIA -- OS ATENDENTES SAEM ANTES
-- -----------------------------------------------------------------------------
--   0. Snapshot/backup do banco.
--   1. COMPANY_9_0_MENSAGENS_EM_LOTES.sql  (opcional, se `mensagens` for grande)
--   2. COMPANY_9_1_USUARIOS_SIMULAR.sql
--   3. COMPANY_9_2_USUARIOS_APAGAR.sql     <-- OBRIGATORIO ANTES DESTE
--   4. COMPANY_9_3_SIMULAR.sql             (confira o NOME da empresa 9)
--   5. ESTE arquivo (o bloco inteiro de uma vez)
--   6. COMPANY_9_3_SIMULAR.sql             (so pode sobrar a linha EMPRESA)
--
-- Por que os usuarios primeiro (ordem inversa a das empresas 3 e 19, onde os
-- atendentes eram preservados): `usuarios.departamento_id` referencia
-- `departamentos(id)` com NO ACTION. Se os atendentes da empresa 9 ainda
-- existirem, eles travam o DELETE de `departamentos` e ESTE script aborta
-- inteiro, sem apagar nada. O bloco checa isso logo no inicio e avisa.
--
-- -----------------------------------------------------------------------------
-- DEPOIS DE RODAR -- NAO ESQUECA
-- -----------------------------------------------------------------------------
-- - MIDIA: imagem/audio/documento ficam no R2/Storage. Este script apaga as
--   linhas de `mensagens` (com `storage_key`), mas os ARQUIVOS continuam la
--   ocupando espaco. Limpeza do bucket e separada.
-- - NUMERO DO WHATSAPP: apagar `whatsapp_instances` tira a instancia do banco,
--   mas NAO desconecta nada no painel do UltraMSG/Whapi. Enquanto o webhook de
--   la continuar apontando para ca, chega inbound de uma instancia que nao
--   resolve mais para nenhuma empresa. Desconecte ou reaponte o numero no
--   provider antes de ligar a empresa nova. Se o numero vai ser reaproveitado
--   por outra empresa ja existente, veja o MOVER_INSTANCIA_*.sql como modelo.
-- - Reinicie a API (`pm2 restart`).
--
-- -----------------------------------------------------------------------------
-- COMO ELE DECIDE O QUE APAGAR
-- -----------------------------------------------------------------------------
-- Nao tem lista fixa de tabelas. Em tempo de execucao varre o
-- `information_schema` e apaga de TODA tabela de `public` com coluna
-- `company_id`, exceto `empresas` -- entao cobre tambem tabela criada depois
-- deste script, sem precisar edita-lo.
--
-- A ETAPA A trata as filhas presas por FK NO ACTION/RESTRICT, em dois casos:
--   1. filha SEM company_id (ex.: `historico_atendimentos`) -- sai inteira
--      pelo vinculo com o pai;
--   2. filha COM company_id cuja linha esta orfa (`company_id` NULL, legado
--      anterior ao hardening) ou e de OUTRA empresa apontando para registro
--      desta. Essas nao saem pelo filtro `company_id = 9` e sao a causa
--      classica de `violates foreign key constraint` no fim do script.
-- As FK `ON DELETE CASCADE` se resolvem sozinhas quando o pai sai.
--
-- Roda em ate 12 passadas: tabela que falhar por FK e repetida na passada
-- seguinte, depois que as filhas sairem. Nao e preciso acertar ordem na mao.
-- Se abortar, a excecao diz qual foi a ultima tabela e repete a mensagem do
-- Postgres.
--
-- ATOMICO: o bloco inteiro e um unico statement, logo uma unica transacao.
-- Se a conferencia final achar sobra, ele levanta excecao e o Postgres desfaz
-- TUDO. Nao ha estado pela metade.
--
-- OBS. DE FORMATO: de proposito, o bloco nao usa dollar-quote nomeado nem
-- parametro posicional (cifrao-um) por dentro -- o SQL Editor do Supabase
-- quebra o statement no lugar errado quando encontra qualquer um dos dois.
-- =============================================================================

DO $$
DECLARE
  -- ---------------------------------------------------------------- CONFIG --
  v_company integer := 9;

  -- A UNICA tabela preservada: a linha da propria empresa.
  -- (Igual a lista `manter` do COMPANY_9_3_SIMULAR.sql -- mudou aqui, mude la.)
  v_manter text[] := ARRAY['empresas'];

  -- -------------------------------------------------------------------------
  r          record;
  v_nome     text;
  v_n        bigint;
  v_total    bigint := 0;
  v_pendente boolean;
  v_passo    integer;
  v_resto    text;
  v_ultima   text;
  v_erro     text;
  v_usuarios bigint;
BEGIN
  SELECT e.nome INTO v_nome FROM public.empresas e WHERE e.id = v_company;

  IF v_nome IS NULL THEN
    RAISE EXCEPTION
      'Empresa % nao existe -- abortado para evitar apagar a empresa errada', v_company;
  END IF;

  -- Guarda-corpo: atendente vivo trava o DELETE de `departamentos`.
  SELECT count(*) INTO v_usuarios
  FROM public.usuarios WHERE company_id = v_company;

  IF v_usuarios > 0 THEN
    RAISE EXCEPTION
      'A empresa % (%) ainda tem % atendente(s). Rode o COMPANY_9_2_USUARIOS_APAGAR.sql primeiro -- senao eles travam o DELETE de departamentos. Nada foi apagado.',
      v_company, v_nome, v_usuarios;
  END IF;

  RAISE NOTICE 'Esvaziando empresa % (%) -- so a linha em empresas fica...',
    v_company, v_nome;

  FOR v_passo IN 1..12 LOOP
    v_pendente := false;

    -- ======================================================================
    -- ETAPA A -- filhas presas por FK a pais que serao apagados.
    -- Somente FK NO ACTION ('a') / RESTRICT ('r'); CASCADE se resolve sozinha.
    -- ======================================================================
    FOR r IN
      SELECT DISTINCT
        cf.relname AS filha,
        af.attname AS col_filha,
        cp.relname AS pai,
        ap.attname AS col_pai,
        EXISTS (
          SELECT 1 FROM information_schema.columns c
          WHERE c.table_schema = 'public'
            AND c.table_name   = cf.relname
            AND c.column_name  = 'company_id') AS filha_tem_company
      FROM pg_constraint con
      JOIN pg_class     cf ON cf.oid = con.conrelid    AND cf.relkind = 'r'
      JOIN pg_namespace nf ON nf.oid = cf.relnamespace AND nf.nspname = 'public'
      JOIN pg_class     cp ON cp.oid = con.confrelid   AND cp.relkind = 'r'
      JOIN pg_namespace np ON np.oid = cp.relnamespace AND np.nspname = 'public'
      JOIN pg_attribute af ON af.attrelid = con.conrelid  AND af.attnum = con.conkey[1]
      JOIN pg_attribute ap ON ap.attrelid = con.confrelid AND ap.attnum = con.confkey[1]
      WHERE con.contype = 'f'
        AND array_length(con.conkey, 1) = 1
        AND con.confdeltype IN ('a', 'r')
        AND cf.relname <> cp.relname
        AND cf.relname <> ALL (v_manter)
        AND cp.relname <> ALL (v_manter)
        AND EXISTS (
              SELECT 1 FROM information_schema.columns c
              WHERE c.table_schema = 'public'
                AND c.table_name   = cp.relname
                AND c.column_name  = 'company_id')
    LOOP
      BEGIN
        -- Filha que TEM company_id: aqui so as linhas orfas (NULL) ou de outra
        -- empresa -- as da empresa alvo saem na ETAPA B, sem contar duas vezes.
        EXECUTE format(
          'DELETE FROM public.%I f WHERE f.%I IN '
          '(SELECT p.%I FROM public.%I p WHERE p.company_id = %s)%s',
          r.filha, r.col_filha, r.col_pai, r.pai, v_company,
          CASE WHEN r.filha_tem_company
               THEN format(' AND (f.company_id IS NULL OR f.company_id <> %s)', v_company)
               ELSE '' END);
        GET DIAGNOSTICS v_n = ROW_COUNT;

        IF v_n > 0 THEN
          v_total := v_total + v_n;
          RAISE NOTICE 'passada % | % | % linhas (via %.%)%',
            v_passo, r.filha, v_n, r.pai, r.col_pai,
            CASE WHEN r.filha_tem_company THEN ' [orfas/cross-tenant]' ELSE '' END;
        END IF;
      EXCEPTION
        WHEN foreign_key_violation THEN
          v_pendente := true;      -- repete na proxima passada
          v_ultima   := r.filha;
          v_erro     := SQLERRM;
      END;
    END LOOP;

    -- ======================================================================
    -- ETAPA B -- toda tabela de public com company_id, fora de v_manter.
    -- ======================================================================
    FOR r IN
      SELECT c.table_name
      FROM information_schema.columns c
      JOIN information_schema.tables t
        ON t.table_schema = c.table_schema
       AND t.table_name   = c.table_name
       AND t.table_type   = 'BASE TABLE'
      WHERE c.table_schema = 'public'
        AND c.column_name  = 'company_id'
        AND c.table_name  <> ALL (v_manter)
      ORDER BY c.table_name
    LOOP
      BEGIN
        EXECUTE format(
          'DELETE FROM public.%I WHERE company_id = %s', r.table_name, v_company);
        GET DIAGNOSTICS v_n = ROW_COUNT;

        IF v_n > 0 THEN
          v_total := v_total + v_n;
          RAISE NOTICE 'passada % | % | % linhas', v_passo, r.table_name, v_n;
        END IF;
      EXCEPTION
        WHEN foreign_key_violation THEN
          v_pendente := true;      -- filha ainda nao saiu; repete
          v_ultima   := r.table_name;
          v_erro     := SQLERRM;
      END;
    END LOOP;

    EXIT WHEN NOT v_pendente;
  END LOOP;

  IF v_pendente THEN
    RAISE EXCEPTION
      'FK ainda bloqueando apos 12 passadas (ultima: %) -- nada foi apagado (rollback). Postgres disse: %',
      COALESCE(v_ultima, '?'), COALESCE(v_erro, '?');
  END IF;

  -- ------------------------------------------------------------------------
  -- Conferencia final: nenhuma tabela-alvo pode ter sobrado com linhas.
  -- Se sobrou, excecao -> rollback de tudo.
  -- ------------------------------------------------------------------------
  v_resto := NULL;
  FOR r IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_schema = c.table_schema
     AND t.table_name   = c.table_name
     AND t.table_type   = 'BASE TABLE'
    WHERE c.table_schema = 'public'
      AND c.column_name  = 'company_id'
      AND c.table_name  <> ALL (v_manter)
  LOOP
    EXECUTE format(
      'SELECT count(*) FROM public.%I WHERE company_id = %s', r.table_name, v_company)
      INTO v_n;
    IF v_n > 0 THEN
      v_resto := concat_ws(', ', v_resto, r.table_name || '=' || v_n);
    END IF;
  END LOOP;

  IF v_resto IS NOT NULL THEN
    RAISE EXCEPTION
      'Sobraram linhas da empresa % em: % -- nada foi apagado (rollback)', v_company, v_resto;
  END IF;

  RAISE NOTICE 'OK: % linhas apagadas. Empresa % (%) esta vazia -- so a linha em empresas.',
    v_total, v_company, v_nome;
END
$$;


-- =============================================================================
-- OPCIONAL -- apagar tambem a LINHA da empresa 9
-- =============================================================================
-- Por padrao a linha fica, para voce reaproveitar o id 9 na empresa nova
-- (basta dar UPDATE em nome e configuracoes). Rode o DELETE abaixo so se
-- quiser a empresa fora do banco de vez -- e so DEPOIS do bloco acima ter
-- passado limpo, senao ele falha por FK.
--
-- DELETE FROM public.empresas WHERE id = 9;
--
-- Reaproveitando o id 9 em vez de apagar, confira o que ficou:
--   SELECT * FROM public.empresas WHERE id = 9;
-- =============================================================================
