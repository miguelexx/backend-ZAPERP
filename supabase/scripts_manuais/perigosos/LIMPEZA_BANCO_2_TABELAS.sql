-- =====================================================================
-- LIMPEZA 2 — TABELAS MORTAS: campanha_envios e campanhas   (APAGA TABELAS)
-- Ver docs/ai-handoff/43-AUDITORIA-LIMPEZA-BANCO.md
--
-- São do módulo antigo; as campanhas atuais usam disparo_*.
-- Confirmado em 30/11: 0 linhas, nenhum INSERT desde 22/05, nenhuma função,
-- view ou trigger as cita. Se algo mudou, o bloco aborta sem apagar nada.
-- Sem CASCADE de propósito. Rode o arquivo inteiro, depois do backup.
-- =====================================================================
DO $$
DECLARE
  n bigint;
BEGIN
  SET LOCAL lock_timeout = '5s';

  IF to_regclass('public.campanha_envios') IS NOT NULL THEN
    LOCK TABLE public.campanha_envios IN ACCESS EXCLUSIVE MODE;
    SELECT count(*) INTO n FROM public.campanha_envios;
    IF n > 0 THEN
      RAISE EXCEPTION 'campanha_envios tem % linhas. Nada foi apagado.', n;
    END IF;
  END IF;

  IF to_regclass('public.campanhas') IS NOT NULL THEN
    LOCK TABLE public.campanhas IN ACCESS EXCLUSIVE MODE;
    SELECT count(*) INTO n FROM public.campanhas;
    IF n > 0 THEN
      RAISE EXCEPTION 'campanhas tem % linhas. Nada foi apagado.', n;
    END IF;
  END IF;

  -- Corpo de função não gera dependência no Postgres: precisa ser conferido à parte.
  SELECT count(*) INTO n
    FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
   WHERE s.nspname = 'public'
     AND p.prosrc ~ '\m(campanhas|campanha_envios)\M';
  IF n > 0 THEN
    RAISE EXCEPTION '% funcao(oes) citam as tabelas. Nada foi apagado.', n;
  END IF;

  DROP TABLE IF EXISTS public.campanha_envios;
  DROP TABLE IF EXISTS public.campanhas;
END
$$;

-- Faz a API (PostgREST) perceber que as tabelas saíram.
NOTIFY pgrst, 'reload schema';
