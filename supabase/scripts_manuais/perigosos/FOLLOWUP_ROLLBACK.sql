-- PERIGOSO: apaga TODO o histórico do Follow-up Inteligente (doc 45). Irreversível.
-- NÃO é necessário para desligar: use a chave da empresa ou FOLLOWUP_ENABLED=false.
-- Só rode depois de publicar um backend sem o módulo (ou com FOLLOWUP_ENABLED desligado).
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP FUNCTION IF EXISTS public.followup_indicadores(integer, integer, timestamptz);
DROP FUNCTION IF EXISTS public.followup_recuperar(integer);
DROP FUNCTION IF EXISTS public.followup_vaga(integer, integer, timestamptz);
DROP FUNCTION IF EXISTS public.followup_autorizar_requisicao(integer, bigint, uuid);
DROP FUNCTION IF EXISTS public.followup_reservar(integer, bigint, uuid, integer, timestamptz);
DROP FUNCTION IF EXISTS public.followup_iniciar(integer, jsonb);
DROP FUNCTION IF EXISTS public.followup_definir_ativo(integer, boolean, integer);
DROP TABLE IF EXISTS public.followup_eventos;
DROP TABLE IF EXISTS public.followup_acompanhamentos;
DROP TABLE IF EXISTS public.followup_usuario;
DROP TABLE IF EXISTS public.followup_config;
COMMIT;
NOTIFY pgrst, 'reload schema';
