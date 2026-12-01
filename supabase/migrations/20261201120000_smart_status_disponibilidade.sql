-- Smart Status — Disponibilidade Inteligente dos atendentes.
-- Doc: docs/ai-handoff/44-SMART-STATUS-DISPONIBILIDADE.md
--
-- ADITIVA E SEGURA: só cria tabelas, índices e funções NOVOS (prefixo `disponibilidade_`).
-- Não altera, não recria e não apaga nenhuma tabela existente; não toca em conversas,
-- mensagens, atendimentos, filas, SLA ou chatbot. Pode ser rodada mais de uma vez.
--
-- DESLIGADA POR PADRÃO: `disponibilidade_config.ativo` nasce false. Sem linha = desligado.
--
-- ATENÇÃO multitenancy: o backend usa SERVICE_ROLE (bypassa RLS). O RLS abaixo é defesa em
-- profundidade contra anon/authenticated — NÃO substitui o .eq('company_id', …) do código.
--
-- Ordem de deploy: aplicar ANTES do código. Mesmo assim o código tolera as tabelas ausentes
-- (a funcionalidade aparece como "não instalada" e nada é executado).
--
-- ROLLBACK (não é necessário para DESLIGAR — use a chave da empresa ou SMART_STATUS_ENABLED=false):
-- supabase/scripts_manuais/perigosos/SMART_STATUS_ROLLBACK.sql

BEGIN;

-- As FKs pedem um lock breve em conversas/usuarios/empresas. Se houver transação longa na frente,
-- desiste em 5 s (basta rodar de novo) em vez de enfileirar o recebimento de mensagens.
SET LOCAL lock_timeout = '5s';

-- =========================================================
-- 1. REGRAS DA EMPRESA
-- =========================================================
CREATE TABLE IF NOT EXISTS public.disponibilidade_config (
  company_id                  integer PRIMARY KEY REFERENCES public.empresas(id) ON DELETE CASCADE,
  ativo                       boolean  NOT NULL DEFAULT false,
  permite_horarios_proprios   boolean  NOT NULL DEFAULT true,
  permite_mensagens_proprias  boolean  NOT NULL DEFAULT true,
  permite_manual              boolean  NOT NULL DEFAULT true,
  permite_automatico          boolean  NOT NULL DEFAULT true,
  permite_prorrogacao         boolean  NOT NULL DEFAULT true,
  permite_alterar_retorno     boolean  NOT NULL DEFAULT true,
  -- manter = não mexe na distribuição; bloquear = ausente não recebe; redistribuir = prefere
  -- os disponíveis e, se não houver nenhum, volta ao comportamento original.
  modo_filas                  text     NOT NULL DEFAULT 'manter'
                                CHECK (modo_filas IN ('manter', 'bloquear', 'redistribuir')),
  notificar_retorno           boolean  NOT NULL DEFAULT true,
  alerta_cobertura            boolean  NOT NULL DEFAULT false,
  alerta_cobertura_intervalo_min integer NOT NULL DEFAULT 60
                                CHECK (alerta_cobertura_intervalo_min BETWEEN 10 AND 1440),
  sla_considerar_ausencias    boolean  NOT NULL DEFAULT false,
  -- { almoco: 'texto', pausa: 'texto', … } — ausência da chave = texto padrão do sistema.
  mensagens                   jsonb    NOT NULL DEFAULT '{}'::jsonb,
  atualizado_por              integer  REFERENCES public.usuarios(id) ON DELETE SET NULL,
  criado_em                   timestamptz NOT NULL DEFAULT now(),
  atualizado_em               timestamptz NOT NULL DEFAULT now()
);

-- =========================================================
-- 2. CONFIGURAÇÃO INDIVIDUAL
-- =========================================================
CREATE TABLE IF NOT EXISTS public.disponibilidade_usuario (
  company_id                integer NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  usuario_id                integer NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  -- Chave geral das automações da pessoa (início automático, resposta automática, lembretes).
  automacao_ativa           boolean NOT NULL DEFAULT true,
  modo                      text    NOT NULL DEFAULT 'manual' CHECK (modo IN ('manual', 'automatico')),
  retorno_automatico        boolean NOT NULL DEFAULT true,
  lembrete_ativo            boolean NOT NULL DEFAULT false,
  lembrete_antecedencia_min integer NOT NULL DEFAULT 5 CHECK (lembrete_antecedencia_min BETWEEN 1 AND 60),
  permite_prorrogar         boolean NOT NULL DEFAULT true,
  -- Só com true a variável {motivo_ausencia} revela o motivo real ao cliente.
  expor_motivo              boolean NOT NULL DEFAULT false,
  personalizado_rotulo      text,
  personalizado_cor         text,
  -- true = só o gestor altera esta configuração.
  bloqueado_gestor          boolean NOT NULL DEFAULT false,
  atualizado_por            integer REFERENCES public.usuarios(id) ON DELETE SET NULL,
  criado_em                 timestamptz NOT NULL DEFAULT now(),
  atualizado_em             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, usuario_id)
);

CREATE INDEX IF NOT EXISTS idx_disponibilidade_usuario_agenda
  ON public.disponibilidade_usuario (company_id)
  WHERE automacao_ativa AND (modo = 'automatico' OR lembrete_ativo);

-- =========================================================
-- 3. HORÁRIOS RECORRENTES (um por dia da semana)
-- =========================================================
-- fim < inicio = atravessa a meia-noite (termina no dia seguinte).
CREATE TABLE IF NOT EXISTS public.disponibilidade_horarios (
  company_id  integer  NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  usuario_id  integer  NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  dia_semana  smallint NOT NULL CHECK (dia_semana BETWEEN 0 AND 6),
  ativo       boolean  NOT NULL DEFAULT true,
  inicio      text     NOT NULL CHECK (inicio ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  fim         text     NOT NULL CHECK (fim ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  PRIMARY KEY (company_id, usuario_id, dia_semana),
  CONSTRAINT disponibilidade_horarios_intervalo CHECK (inicio <> fim)
);

-- =========================================================
-- 4. MENSAGENS PERSONALIZADAS POR TIPO DE AUSÊNCIA
-- =========================================================
CREATE TABLE IF NOT EXISTS public.disponibilidade_mensagens (
  company_id    integer NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  usuario_id    integer NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  tipo          text    NOT NULL CHECK (tipo IN ('almoco', 'pausa', 'reuniao', 'treinamento', 'indisponivel', 'personalizada')),
  ativa         boolean NOT NULL DEFAULT false,
  texto         text    CHECK (texto IS NULL OR char_length(texto) <= 1000),
  atualizado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, usuario_id, tipo)
);

-- =========================================================
-- 5. SESSÕES DE AUSÊNCIA (e histórico)
-- =========================================================
CREATE TABLE IF NOT EXISTS public.disponibilidade_sessoes (
  id                   bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  company_id           integer NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  usuario_id           integer REFERENCES public.usuarios(id) ON DELETE SET NULL,
  -- fotografia do momento: o histórico não muda se a pessoa trocar de nome/setor
  usuario_nome         text,
  departamento_id      integer,
  departamento_nome    text,
  tipo                 text NOT NULL CHECK (tipo IN ('almoco', 'pausa', 'reuniao', 'treinamento', 'indisponivel', 'personalizada')),
  rotulo               text,
  cor                  text,
  origem               text NOT NULL CHECK (origem IN ('manual', 'automatica', 'gestor')),
  status               text NOT NULL DEFAULT 'ativa' CHECK (status IN ('ativa', 'encerrada')),
  chave_periodo        text,
  inicio               timestamptz NOT NULL DEFAULT now(),
  retorno_previsto     timestamptz,
  retorno_automatico   boolean NOT NULL DEFAULT true,
  -- horário de retorno mexido à mão: mudar a agenda não o sobrescreve
  retorno_ajustado     boolean NOT NULL DEFAULT false,
  fim                  timestamptz,
  motivo_fim           text,
  iniciado_por         integer,
  encerrado_por        integer,
  prorrogacoes         integer NOT NULL DEFAULT 0,
  minutos_prorrogados  integer NOT NULL DEFAULT 0,
  clientes_mensagens   integer NOT NULL DEFAULT 0,
  respostas_enviadas   integer NOT NULL DEFAULT 0,
  aviso_retorno_em     timestamptz,
  retorno_visto_em     timestamptz,
  criado_em            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT disponibilidade_sessoes_fim_valido CHECK (fim IS NULL OR fim >= inicio)
);

-- TRAVA: no máximo UMA ausência ativa por atendente (duplo clique, dois dispositivos,
-- manual × automático, dois processos do agendador).
CREATE UNIQUE INDEX IF NOT EXISTS ux_disponibilidade_sessao_ativa
  ON public.disponibilidade_sessoes (company_id, usuario_id)
  WHERE status = 'ativa';

CREATE INDEX IF NOT EXISTS idx_disponibilidade_sessoes_historico
  ON public.disponibilidade_sessoes (company_id, inicio DESC);

CREATE INDEX IF NOT EXISTS idx_disponibilidade_sessoes_usuario
  ON public.disponibilidade_sessoes (company_id, usuario_id, inicio DESC);

-- =========================================================
-- 6. PERÍODOS PROGRAMADOS JÁ TRATADOS
-- =========================================================
-- Uma linha por pessoa/dia ('almoco:2026-12-01'). `consumido_em` preenchido = este almoço não
-- pode mais ser iniciado sozinho (já começou, foi retomado antes, ou havia ausência manual).
CREATE TABLE IF NOT EXISTS public.disponibilidade_periodos (
  company_id   integer NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  usuario_id   integer NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  chave        text    NOT NULL,
  lembrete_em  timestamptz,
  consumido_em timestamptz,
  motivo       text,
  adiado_ate   timestamptz,
  criado_em    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, usuario_id, chave)
);

-- =========================================================
-- 7. CONVERSAS QUE RECEBERAM MENSAGEM DURANTE A AUSÊNCIA
-- =========================================================
CREATE TABLE IF NOT EXISTS public.disponibilidade_atendimentos (
  id               bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  company_id       integer NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  sessao_id        bigint  NOT NULL REFERENCES public.disponibilidade_sessoes(id) ON DELETE CASCADE,
  usuario_id       integer NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  conversa_id      integer NOT NULL REFERENCES public.conversas(id) ON DELETE CASCADE,
  primeira_msg_em  timestamptz NOT NULL,
  ultima_msg_em    timestamptz NOT NULL,
  total_mensagens  integer NOT NULL DEFAULT 1,
  -- respondida | finalizada | transferida (gravado por quem consulta as pendências)
  resolvida_em     timestamptz,
  resolvida_motivo text,
  CONSTRAINT ux_disponibilidade_atendimentos UNIQUE (sessao_id, conversa_id)
);

CREATE INDEX IF NOT EXISTS idx_disponibilidade_atendimentos_pendentes
  ON public.disponibilidade_atendimentos (company_id, usuario_id, ultima_msg_em)
  WHERE resolvida_em IS NULL;

CREATE INDEX IF NOT EXISTS idx_disponibilidade_atendimentos_conversa
  ON public.disponibilidade_atendimentos (conversa_id);

-- =========================================================
-- 8. CONTROLE DE RESPOSTAS AUTOMÁTICAS (idempotência)
-- =========================================================
-- A linha é RESERVADA antes do envio: quem não consegue inserir não envia. Uma por conversa e
-- por sessão, para sempre — nem reinício nem mensagens simultâneas do cliente duplicam.
CREATE TABLE IF NOT EXISTS public.disponibilidade_respostas (
  id                    bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  company_id            integer NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  sessao_id             bigint  NOT NULL REFERENCES public.disponibilidade_sessoes(id) ON DELETE CASCADE,
  usuario_id            integer NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  conversa_id           integer NOT NULL REFERENCES public.conversas(id) ON DELETE CASCADE,
  estado                text NOT NULL DEFAULT 'reservada'
                          CHECK (estado IN ('reservada', 'enviada', 'incerta', 'falhou', 'cancelada')),
  mensagem_gatilho_id   bigint NOT NULL,
  gatilho_em            timestamptz NOT NULL,
  mensagem_id           bigint,
  provider              text,
  provider_message_id   text,
  whatsapp_instance_id  integer,
  tentativas            integer NOT NULL DEFAULT 1,
  erro                  text,
  criado_em             timestamptz NOT NULL DEFAULT now(),
  enviado_em            timestamptz,
  CONSTRAINT ux_disponibilidade_respostas UNIQUE (sessao_id, conversa_id)
);

CREATE INDEX IF NOT EXISTS idx_disponibilidade_respostas_conversa
  ON public.disponibilidade_respostas (company_id, conversa_id, criado_em DESC);

-- Apagar conversa faz ON DELETE CASCADE por conversa_id.
CREATE INDEX IF NOT EXISTS idx_disponibilidade_respostas_conversa_fk
  ON public.disponibilidade_respostas (conversa_id);

-- =========================================================
-- 9. ALERTA DE COBERTURA (anti-repetição)
-- =========================================================
CREATE TABLE IF NOT EXISTS public.disponibilidade_cobertura (
  company_id       integer NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  departamento_id  integer NOT NULL REFERENCES public.departamentos(id) ON DELETE CASCADE,
  descoberto       boolean NOT NULL DEFAULT false,
  ultimo_alerta_em timestamptz,
  PRIMARY KEY (company_id, departamento_id)
);

-- =========================================================
-- 10. AUDITORIA
-- =========================================================
CREATE TABLE IF NOT EXISTS public.disponibilidade_auditoria (
  id          bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  company_id  integer NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  usuario_id  integer,          -- de quem é a disponibilidade (null = empresa)
  autor_id    integer,          -- quem fez (null = sistema)
  sessao_id   bigint,
  acao        text NOT NULL,
  detalhes    jsonb NOT NULL DEFAULT '{}'::jsonb,
  criado_em   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_disponibilidade_auditoria
  ON public.disponibilidade_auditoria (company_id, usuario_id, criado_em DESC);

-- =========================================================
-- 11. FUNÇÕES (operações que precisam ser atômicas)
-- =========================================================

-- Início AUTOMÁTICO do período: consome a chave do dia e abre a sessão na MESMA transação.
-- Devolve o id da sessão, ou NULL quando não abriu (período já tratado, adiado, ou já existe
-- ausência ativa — neste caso o período fica consumido: a ausência manual tem prioridade).
CREATE OR REPLACE FUNCTION public.disponibilidade_abrir_automatica(
  p_company_id integer, p_usuario_id integer, p_chave text,
  p_inicio timestamptz, p_retorno timestamptz, p_retorno_automatico boolean,
  p_usuario_nome text, p_departamento_id integer, p_departamento_nome text
) RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  v_chave text;
  v_id bigint;
BEGIN
  INSERT INTO public.disponibilidade_periodos AS p (company_id, usuario_id, chave, consumido_em, motivo)
  VALUES (p_company_id, p_usuario_id, p_chave, now(), 'inicio_automatico')
  ON CONFLICT (company_id, usuario_id, chave) DO UPDATE
    SET consumido_em = now(), motivo = 'inicio_automatico'
    WHERE p.consumido_em IS NULL AND (p.adiado_ate IS NULL OR p.adiado_ate <= p_inicio)
  RETURNING p.chave INTO v_chave;

  IF v_chave IS NULL THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.disponibilidade_sessoes
    (company_id, usuario_id, usuario_nome, departamento_id, departamento_nome, tipo, origem,
     chave_periodo, inicio, retorno_previsto, retorno_automatico)
  VALUES
    (p_company_id, p_usuario_id, p_usuario_nome, p_departamento_id, p_departamento_nome, 'almoco', 'automatica',
     p_chave, p_inicio, p_retorno, p_retorno_automatico)
  ON CONFLICT (company_id, usuario_id) WHERE status = 'ativa' DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    UPDATE public.disponibilidade_periodos
       SET motivo = 'ausencia_manual_em_andamento'
     WHERE company_id = p_company_id AND usuario_id = p_usuario_id AND chave = p_chave;
  END IF;

  RETURN v_id;
END;
$$;

-- Mensagem de cliente recebida durante a ausência (contagem atômica por conversa).
CREATE OR REPLACE FUNCTION public.disponibilidade_registrar_inbound(
  p_company_id integer, p_sessao_id bigint, p_usuario_id integer, p_conversa_id integer, p_em timestamptz
) RETURNS void
LANGUAGE sql
AS $$
  INSERT INTO public.disponibilidade_atendimentos AS a
    (company_id, sessao_id, usuario_id, conversa_id, primeira_msg_em, ultima_msg_em)
  SELECT p_company_id, s.id, p_usuario_id, c.id, p_em, p_em
    FROM public.disponibilidade_sessoes s
    JOIN public.conversas c ON c.id = p_conversa_id AND c.company_id = p_company_id
   WHERE s.id = p_sessao_id AND s.company_id = p_company_id AND s.status = 'ativa'
  ON CONFLICT (sessao_id, conversa_id) DO UPDATE
    SET total_mensagens = a.total_mensagens + 1,
        ultima_msg_em   = GREATEST(a.ultima_msg_em, EXCLUDED.ultima_msg_em),
        resolvida_em    = NULL,
        resolvida_motivo = NULL;
$$;

-- Encerramento: fecha a sessão e congela os totais na MESMA transação. Só a primeira chamada
-- devolve a linha (as demais não encontram sessão ativa): retorno manual e automático
-- simultâneos nunca encerram nem notificam duas vezes.
CREATE OR REPLACE FUNCTION public.disponibilidade_encerrar(
  p_company_id integer, p_sessao_id bigint, p_motivo text, p_encerrado_por integer
) RETURNS SETOF public.disponibilidade_sessoes
LANGUAGE sql
AS $$
  UPDATE public.disponibilidade_sessoes s
     SET status = 'encerrada',
         fim = GREATEST(now(), s.inicio),
         motivo_fim = p_motivo,
         encerrado_por = p_encerrado_por,
         clientes_mensagens = (SELECT count(*) FROM public.disponibilidade_atendimentos a
                                WHERE a.sessao_id = s.id AND a.company_id = p_company_id),
         respostas_enviadas = (SELECT count(*) FROM public.disponibilidade_respostas r
                                WHERE r.sessao_id = s.id AND r.company_id = p_company_id
                                  AND r.estado IN ('enviada', 'incerta'))
   WHERE s.id = p_sessao_id AND s.company_id = p_company_id AND s.status = 'ativa'
  RETURNING s.*;
$$;

-- Resolve pendências em lote. Só grava se `ultima_msg_em` ainda é a que foi lida.
CREATE OR REPLACE FUNCTION public.disponibilidade_resolver(p_company_id integer, p_itens jsonb)
RETURNS integer
LANGUAGE sql
AS $$
  WITH feito AS (
    UPDATE public.disponibilidade_atendimentos a
       SET resolvida_em = x.em, resolvida_motivo = x.motivo
      FROM jsonb_to_recordset(p_itens) AS x(id bigint, ultima timestamptz, em timestamptz, motivo text)
     WHERE a.id = x.id AND a.company_id = p_company_id
       AND a.resolvida_em IS NULL AND a.ultima_msg_em = x.ultima
    RETURNING 1
  )
  SELECT count(*)::integer FROM feito;
$$;

-- =========================================================
-- 12. PERMISSÕES (só o backend, via service_role)
-- =========================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'disponibilidade_config', 'disponibilidade_usuario', 'disponibilidade_horarios',
    'disponibilidade_mensagens', 'disponibilidade_sessoes', 'disponibilidade_periodos',
    'disponibilidade_atendimentos', 'disponibilidade_respostas', 'disponibilidade_cobertura',
    'disponibilidade_auditoria'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.disponibilidade_abrir_automatica(integer, integer, text, timestamptz, timestamptz, boolean, text, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.disponibilidade_registrar_inbound(integer, bigint, integer, integer, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.disponibilidade_encerrar(integer, bigint, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.disponibilidade_resolver(integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.disponibilidade_abrir_automatica(integer, integer, text, timestamptz, timestamptz, boolean, text, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.disponibilidade_registrar_inbound(integer, bigint, integer, integer, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.disponibilidade_encerrar(integer, bigint, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.disponibilidade_resolver(integer, jsonb) TO service_role;

COMMENT ON TABLE public.disponibilidade_sessoes IS
  'Smart Status: ausências dos atendentes (ativa + histórico). Ler sempre com .eq(company_id).';
COMMENT ON TABLE public.disponibilidade_respostas IS
  'Smart Status: reserva/registro da resposta automática — uma por conversa por sessão.';

COMMIT;

NOTIFY pgrst, 'reload schema';
