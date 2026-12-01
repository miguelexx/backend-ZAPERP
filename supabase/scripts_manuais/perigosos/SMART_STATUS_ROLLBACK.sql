-- Smart Status — rollback COMPLETO do banco (APAGA o histórico de disponibilidade).
--
-- NÃO é necessário para desligar a funcionalidade. Para desligar sem perder nada:
--   1) tela IA / Bot / Automação → Disponibilidade dos Atendentes → Regras da empresa → desligar; ou
--   2) UPDATE public.disponibilidade_config SET ativo = false;   -- todas as empresas (vale em até 15 s)
--      UPDATE public.disponibilidade_sessoes SET status='encerrada', fim=GREATEST(now(), inicio),
--             motivo_fim='funcionalidade_desativada', retorno_visto_em=now() WHERE status='ativa';
--      (a tela já faz as duas coisas; pelo SQL, sem a 2ª ninguém volta a ficar disponível ao religar)
--   3) .env: SMART_STATUS_ENABLED=false  (e reiniciar a API)
--
-- Rode este arquivo só se quiser remover as tabelas. Nenhuma tabela existente é tocada.
-- Faça backup antes. O código tolera as tabelas ausentes.

BEGIN;
DROP FUNCTION IF EXISTS public.disponibilidade_resolver(integer, jsonb);
DROP FUNCTION IF EXISTS public.disponibilidade_encerrar(integer, bigint, text, integer);
DROP FUNCTION IF EXISTS public.disponibilidade_registrar_inbound(integer, bigint, integer, integer, timestamptz);
DROP FUNCTION IF EXISTS public.disponibilidade_abrir_automatica(integer, integer, text, timestamptz, timestamptz, boolean, text, integer, text);
DROP TABLE IF EXISTS public.disponibilidade_respostas;
DROP TABLE IF EXISTS public.disponibilidade_atendimentos;
DROP TABLE IF EXISTS public.disponibilidade_sessoes;
DROP TABLE IF EXISTS public.disponibilidade_periodos;
DROP TABLE IF EXISTS public.disponibilidade_mensagens;
DROP TABLE IF EXISTS public.disponibilidade_horarios;
DROP TABLE IF EXISTS public.disponibilidade_usuario;
DROP TABLE IF EXISTS public.disponibilidade_cobertura;
DROP TABLE IF EXISTS public.disponibilidade_auditoria;
DROP TABLE IF EXISTS public.disponibilidade_config;
COMMIT;

NOTIFY pgrst, 'reload schema';
