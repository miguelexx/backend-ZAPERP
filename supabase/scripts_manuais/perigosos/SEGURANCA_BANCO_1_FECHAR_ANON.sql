-- =====================================================================
-- SEGURANÇA 1 — FECHAR anon, authenticated E PUBLIC NO SCHEMA public
-- Ver docs/ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md §8
--
-- Não apaga dados. Muda quem pode acessar tabelas, sequências e funções.
-- O backend usa service_role, que é conferida antes e depois: se ela, ou
-- qualquer role própria de outro sistema, perder um acesso, TUDO é desfeito.
--
-- RODE UM BLOCO POR VEZ, com o usuário dono das tabelas (normalmente postgres):
--   BLOCO 1  guarda o rollback. EXPORTE o CSV antes de continuar.
--   BLOCO 2  mostra o que está exposto (só leitura).
--   BLOCO 3  aplica.
--   BLOCO 4  confere (só leitura). Deve voltar vazio.
--
-- ANTES: confirme que nenhum outro sistema (CRM, WM, site, n8n) usa a anon key
-- ou um JWT "authenticated" deste Supabase. Isso o banco não consegue provar.
-- =====================================================================


-- ---------------------------------------------------------------------
-- BLOCO 1 — ROLLBACK. Exporte em CSV: a coluna "comando" desfaz o BLOCO 3.
-- ---------------------------------------------------------------------
WITH alvo AS (
  SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE ' ELSE 'TABLE ' END || format('%I.%I', n.nspname, c.relname) AS obj, c.relacl AS acl
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','S')
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
  UNION ALL
  SELECT 'ROUTINE ' || p.oid::regprocedure::text, coalesce(p.proacl, acldefault('f', p.proowner))
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
),
papel AS (
  SELECT a.oid, a.rolname::text AS nome FROM pg_roles a WHERE a.rolname IN ('anon','authenticated')
  UNION ALL SELECT 0, 'PUBLIC'
)
SELECT format('GRANT %s ON %s TO %s%s;', x.privilege_type, alvo.obj,
              CASE WHEN papel.oid = 0 THEN 'PUBLIC' ELSE quote_ident(papel.nome) END,
              CASE WHEN x.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) AS comando
  FROM alvo CROSS JOIN LATERAL aclexplode(alvo.acl) x JOIN papel ON papel.oid = x.grantee
UNION ALL
SELECT format('GRANT %s (%I) ON TABLE public.%I TO %s;', x.privilege_type, a.attname, c.relname,
              CASE WHEN papel.oid = 0 THEN 'PUBLIC' ELSE quote_ident(papel.nome) END)
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
 CROSS JOIN LATERAL aclexplode(a.attacl) x JOIN papel ON papel.oid = x.grantee
 WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT %s ON %s TO %I;',
              pg_get_userbyid(d.defaclrole), x.privilege_type,
              CASE d.defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' ELSE 'FUNCTIONS' END, papel.nome)
  FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
 CROSS JOIN LATERAL aclexplode(d.defaclacl) x JOIN papel ON papel.oid = x.grantee AND papel.oid <> 0
 WHERE n.nspname = 'public' AND d.defaclobjtype IN ('r','S','f')
 ORDER BY 1;


-- ---------------------------------------------------------------------
-- BLOCO 2 — O QUE ESTÁ EXPOSTO (só leitura)
-- ---------------------------------------------------------------------
SELECT 'tabela' AS tipo, c.relname::text AS objeto, r.rolname::text AS papel,
       concat_ws(',', CASE WHEN has_table_privilege(r.oid, c.oid, 'SELECT') THEN 'ler' END,
                      CASE WHEN has_table_privilege(r.oid, c.oid, 'INSERT') THEN 'inserir' END,
                      CASE WHEN has_table_privilege(r.oid, c.oid, 'UPDATE') THEN 'alterar' END,
                      CASE WHEN has_table_privilege(r.oid, c.oid, 'DELETE') THEN 'apagar' END,
                      CASE WHEN has_table_privilege(r.oid, c.oid, 'TRUNCATE') THEN 'esvaziar' END) AS pode,
       CASE WHEN c.relrowsecurity THEN 'RLS ligada' ELSE 'SEM RLS' END AS protecao
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 CROSS JOIN pg_roles r
 WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') AND r.rolname IN ('anon','authenticated')
   AND (has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') OR has_any_column_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE'))
UNION ALL
SELECT 'funcao', p.oid::regprocedure::text, r.rolname::text, 'executar',
       CASE WHEN p.prosecdef THEN 'SECURITY DEFINER: ignora RLS' ELSE 'usa permissao de quem chama' END
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 CROSS JOIN pg_roles r
 WHERE n.nspname = 'public' AND r.rolname IN ('anon','authenticated')
   AND has_function_privilege(r.oid, p.oid, 'EXECUTE')
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
 ORDER BY 1, 5 DESC, 2, 3;


-- ---------------------------------------------------------------------
-- BLOCO 3 — APLICA (uma transação: ou tudo, ou nada)
-- ---------------------------------------------------------------------
DO $$
DECLARE
  o record; faltou text; restou text;
BEGIN
  SET LOCAL lock_timeout = '5s';

  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')) <> 3 THEN
    RAISE EXCEPTION 'Roles esperadas nao existem. Nada foi alterado.';
  END IF;

  -- Acessos efetivos ANTES (inclui os herdados de PUBLIC) de quem precisa continuar.
  -- Ficam fora: anon/authenticated, superusuários, roles pg_* e as internas do Supabase,
  -- exceto service_role e as roles próprias de outros sistemas.
  CREATE TEMP TABLE _seg_papel ON COMMIT DROP AS
    SELECT r.oid, r.rolname::text AS nome FROM pg_roles r
     WHERE NOT r.rolsuper
       AND r.rolname NOT IN ('anon','authenticated','authenticator','pgbouncer','dashboard_user','supabase_auth_admin',
                             'supabase_storage_admin','supabase_functions_admin','supabase_realtime_admin',
                             'supabase_replication_admin','supabase_read_only_user','supabase_etl_admin','supabase_privileged_role')
       AND r.rolname !~ '^pg_' AND r.rolname !~ '^pgsodium' AND r.rolname !~ '^pgtle';

  CREATE TEMP TABLE _seg_antes ON COMMIT DROP AS
    SELECT p.oid AS papel, p.nome, 'r'::text AS tipo, c.oid AS obj, c.oid::regclass::text AS nome_obj, v.priv
      FROM _seg_papel p CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('REFERENCES'),('TRIGGER')) v(priv)
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') AND has_table_privilege(p.oid, c.oid, v.priv)
    UNION ALL
    SELECT p.oid, p.nome, 'S', c.oid, c.oid::regclass::text, v.priv
      FROM _seg_papel p CROSS JOIN (SELECT c0.oid FROM pg_class c0 JOIN pg_namespace n0 ON n0.oid = c0.relnamespace
                                     WHERE n0.nspname = 'public' AND c0.relkind = 'S') c
     CROSS JOIN (VALUES ('USAGE'),('SELECT'),('UPDATE')) v(priv)
     WHERE has_sequence_privilege(p.oid, c.oid, v.priv)
    UNION ALL
    SELECT p.oid, p.nome, 'f', f.oid, f.oid::regprocedure::text, 'EXECUTE'
      FROM _seg_papel p CROSS JOIN pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace
     WHERE n.nspname = 'public' AND has_function_privilege(p.oid, f.oid, 'EXECUTE');

  -- service_role recebe EXPLICITAMENTE o que hoje tem só por herança de PUBLIC. Nada além disso.
  FOR o IN SELECT * FROM _seg_antes WHERE nome = 'service_role' LOOP
    IF o.tipo = 'f' THEN
      IF NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = o.obj AND d.deptype = 'e') THEN
        EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO service_role', o.nome_obj);
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = o.obj AND d.deptype = 'e') THEN
      EXECUTE format('GRANT %s ON %s %s TO service_role', o.priv, CASE o.tipo WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, o.nome_obj);
    END IF;
  END LOOP;

  -- Revoga objeto por objeto, pulando o que pertence a extensões (unaccent, pg_trgm...).
  FOR o IN
    SELECT c.oid::regclass::text AS nome, CASE c.relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS tipo
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','S')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('REVOKE ALL ON %s %s FROM anon, authenticated, PUBLIC', o.tipo, o.nome);
  END LOOP;

  FOR o IN
    SELECT p.oid::regprocedure::text AS nome
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('REVOKE ALL ON ROUTINE %s FROM anon, authenticated, PUBLIC', o.nome);
  END LOOP;

  -- Tabelas/sequências/funções FUTURAS criadas por cada role que hoje libera anon/authenticated.
  FOR o IN
    SELECT DISTINCT d.defaclrole, pg_get_userbyid(d.defaclrole)::text AS dono,
           CASE d.defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' ELSE 'FUNCTIONS' END AS tipo
      FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
     CROSS JOIN LATERAL aclexplode(d.defaclacl) x
      JOIN pg_roles r ON r.oid = x.grantee AND r.rolname IN ('anon','authenticated')
     WHERE n.nspname = 'public' AND d.defaclobjtype IN ('r','S','f')
  LOOP
    IF pg_has_role(current_user, o.defaclrole, 'MEMBER') THEN
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON %s FROM anon, authenticated', o.dono, o.tipo);
    ELSE
      RAISE WARNING 'Sem permissao para mudar o padrao de % criadas por %. Novas continuarao liberadas.', o.tipo, o.dono;
    END IF;
  END LOOP;

  -- TRAVA A: ninguém que precisa pode ter perdido acesso.
  SELECT string_agg(a.nome || ' perdeu ' || a.priv || ' em ' || a.nome_obj, '; ') INTO faltou
    FROM (SELECT * FROM _seg_antes a0
           WHERE NOT CASE a0.tipo
                       WHEN 'r' THEN has_table_privilege(a0.papel, a0.obj, a0.priv)
                       WHEN 'S' THEN has_sequence_privilege(a0.papel, a0.obj, a0.priv)
                       ELSE has_function_privilege(a0.papel, a0.obj, a0.priv) END
           LIMIT 10) a;
  IF faltou IS NOT NULL THEN
    RAISE EXCEPTION 'TUDO DESFEITO. %', faltou;
  END IF;

  -- TRAVA B: nada pode ter sobrado (ex.: objeto de outro dono, que este usuário não consegue fechar).
  SELECT string_agg(z.item, '; ') INTO restou FROM (
    SELECT r.rolname || ' em ' || c.oid::regclass::text AS item
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN pg_roles r
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') AND r.rolname IN ('anon','authenticated')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
       AND (has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_any_column_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
    UNION ALL
    SELECT r.rolname || ' em ' || s.oid::regclass::text
      FROM (SELECT c0.oid FROM pg_class c0 JOIN pg_namespace n0 ON n0.oid = c0.relnamespace
             WHERE n0.nspname = 'public' AND c0.relkind = 'S') s CROSS JOIN pg_roles r
     WHERE r.rolname IN ('anon','authenticated') AND has_sequence_privilege(r.oid, s.oid, 'USAGE,SELECT,UPDATE')
    UNION ALL
    SELECT r.rolname || ' em ' || p.oid::regprocedure::text
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace CROSS JOIN pg_roles r
     WHERE n.nspname = 'public' AND r.rolname IN ('anon','authenticated') AND has_function_privilege(r.oid, p.oid, 'EXECUTE')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    LIMIT 10) z;
  IF restou IS NOT NULL THEN
    RAISE EXCEPTION 'TUDO DESFEITO. Ainda exposto: %', restou;
  END IF;

  NOTIFY pgrst, 'reload schema';
  RAISE NOTICE 'OK: anon, authenticated e PUBLIC fechados; service_role conferida.';
END
$$;


-- ---------------------------------------------------------------------
-- BLOCO 4 — CONFERE (só leitura). Vazio = fechado.
-- ---------------------------------------------------------------------
SELECT r.rolname::text AS papel, c.relname::text AS objeto
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN pg_roles r
 WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') AND r.rolname IN ('anon','authenticated')
   AND has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
UNION ALL
SELECT r.rolname::text, p.oid::regprocedure::text
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace CROSS JOIN pg_roles r
 WHERE n.nspname = 'public' AND r.rolname IN ('anon','authenticated') AND has_function_privilege(r.oid, p.oid, 'EXECUTE')
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e');
