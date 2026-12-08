-- =============================================================================
-- COMPANY_9_3_SIMULAR.sql   (SO LEITURA -- nao altera nada)
-- =============================================================================
-- Relatorio do que o COMPANY_9_4_APAGAR_TUDO.sql vai apagar da empresa 9.
--
-- A primeira linha (acao = EMPRESA) mostra o NOME da empresa 9. CONFIRA antes
-- de rodar qualquer apagar.
--
-- A empresa 9 vai ser ESVAZIADA para dar lugar a outra, entao a lista `manter`
-- tem SO `empresas`: a unica coisa que sobrevive e a LINHA da empresa em
-- `public.empresas` (id 9), para voce renomear/reconfigurar no lugar. Todo o
-- resto sai -- conversas, mensagens, clientes, departamentos, instancias de
-- WhatsApp, chatbot, tags, respostas salvas, push, disparos, helpdesk,
-- auditoria.
--
-- Por isso aqui NAO aparece nenhuma linha `MANTER`: e esperado. Nos scripts
-- das empresas 3 e 19 a lista era grande porque la os atendentes ficavam.
--
-- `(orfas/cross-tenant)` na coluna `via` = linha de uma tabela que TEM
-- `company_id`, mas cujo valor e NULL (legado anterior ao hardening) ou de
-- outra empresa, apontando para um registro da empresa 9. Essas nao saem pelo
-- filtro `company_id = 9` e sao a causa classica de
-- `violates foreign key constraint` no fim da limpeza.
--
-- Use este arquivo DUAS vezes:
--   ANTES  do COMPANY_9_4_APAGAR_TUDO.sql -> confira o que vai sair
--   DEPOIS do COMPANY_9_4_APAGAR_TUDO.sql -> so pode sobrar a linha EMPRESA
--
-- E um unico SELECT. Nao tem DO block, nao tem dollar-quote: o SQL Editor do
-- Supabase nao consegue quebrar no lugar errado.
-- =============================================================================

WITH cfg AS (
  SELECT
    9::integer AS company,
    -- So a linha da propria empresa fica. Nada mais.
    ARRAY['empresas']::text[] AS manter
),

-- Identificacao da empresa: confira o nome antes de apagar -------------------
empresa_alvo AS (
  SELECT
    0 AS ord,
    'EMPRESA'::text AS acao,
    ('id=' || cfg.company)::text AS tabela,
    COALESCE(
      (SELECT COALESCE(e.nome, '(sem nome)')
                || CASE WHEN e.ativo IS FALSE THEN ' (inativa)' ELSE ' (ativa)' END
         FROM public.empresas e WHERE e.id = cfg.company),
      '*** NAO EXISTE -- NAO RODE O APAGAR ***'
    )::text AS via,
    (SELECT count(*) FROM public.empresas e WHERE e.id = cfg.company)::bigint AS linhas
  FROM cfg
),

-- Toda tabela de public com company_id --------------------------------------
tabelas AS (
  SELECT
    c.table_name::text AS tabela,
    CASE WHEN c.table_name = ANY (cfg.manter) THEN 'MANTER' ELSE 'APAGAR' END AS acao,
    cfg.company
  FROM cfg
  JOIN information_schema.columns c
    ON c.table_schema = 'public'
   AND c.column_name  = 'company_id'
  JOIN information_schema.tables t
    ON t.table_schema = c.table_schema
   AND t.table_name   = c.table_name
   AND t.table_type   = 'BASE TABLE'
),
contagem_tabelas AS (
  SELECT
    1 AS ord,
    acao,
    tabela,
    'company_id'::text AS via,
    (xpath(
      '/row/c/text()',
      query_to_xml(
        format('SELECT count(*) AS c FROM public.%I WHERE company_id = %s', tabela, company),
        false, true, '')
    ))[1]::text::bigint AS linhas
  FROM tabelas
),

-- Filhas presas por FK NO ACTION/RESTRICT a um pai que sai --------------------
-- Inclui filha SEM company_id (sai inteira pelo vinculo) e filha COM
-- company_id cuja linha esta orfa (NULL) ou e de outra empresa apontando para
-- registro desta -- essas nao sao pegas pelo filtro company_id e travam a FK.
orfas AS (
  SELECT DISTINCT
    cf.relname::text AS filha,
    af.attname::text AS col_filha,
    cp.relname::text AS pai,
    ap.attname::text AS col_pai,
    EXISTS (
      SELECT 1 FROM information_schema.columns c
      WHERE c.table_schema = 'public'
        AND c.table_name   = cf.relname
        AND c.column_name  = 'company_id') AS filha_tem_company,
    cfg.company
  FROM cfg
  JOIN pg_constraint con ON con.contype = 'f'
  JOIN pg_class     cf ON cf.oid = con.conrelid    AND cf.relkind = 'r'
  JOIN pg_namespace nf ON nf.oid = cf.relnamespace AND nf.nspname = 'public'
  JOIN pg_class     cp ON cp.oid = con.confrelid   AND cp.relkind = 'r'
  JOIN pg_namespace np ON np.oid = cp.relnamespace AND np.nspname = 'public'
  JOIN pg_attribute af ON af.attrelid = con.conrelid  AND af.attnum = con.conkey[1]
  JOIN pg_attribute ap ON ap.attrelid = con.confrelid AND ap.attnum = con.confkey[1]
  WHERE array_length(con.conkey, 1) = 1
    AND con.confdeltype IN ('a', 'r')      -- sem CASCADE: trava o pai
    AND cf.relname <> cp.relname
    AND cf.relname <> ALL (cfg.manter)
    AND cp.relname <> ALL (cfg.manter)
    AND EXISTS (
          SELECT 1 FROM information_schema.columns c
          WHERE c.table_schema = 'public'
            AND c.table_name   = cp.relname
            AND c.column_name  = 'company_id')
),
contagem_orfas AS (
  SELECT
    1 AS ord,
    'APAGAR'::text AS acao,
    filha          AS tabela,
    ('FK -> ' || pai || '.' || col_pai
       || CASE WHEN filha_tem_company THEN ' (orfas/cross-tenant)' ELSE '' END)::text AS via,
    (xpath(
      '/row/c/text()',
      query_to_xml(
        format(
          'SELECT count(*) AS c FROM public.%I f WHERE f.%I IN '
          '(SELECT p.%I FROM public.%I p WHERE p.company_id = %s)%s',
          filha, col_filha, col_pai, pai, company,
          CASE WHEN filha_tem_company
               THEN format(' AND (f.company_id IS NULL OR f.company_id <> %s)', company)
               ELSE '' END),
        false, true, '')
    ))[1]::text::bigint AS linhas
  FROM orfas
)

SELECT acao, tabela, via, linhas
FROM (
  SELECT * FROM empresa_alvo
  UNION ALL
  SELECT * FROM contagem_tabelas
  UNION ALL
  SELECT * FROM contagem_orfas
) x
WHERE ord = 0 OR linhas > 0
ORDER BY ord, acao, linhas DESC, tabela;
