-- =============================================================================
-- COMPANY_9_0_MENSAGENS_EM_LOTES.sql     *** APAGA DADOS ***
-- =============================================================================
-- OPCIONAL, mas RECOMENDADO aqui. Primeiro passo da limpeza total da empresa 9.
--
-- Por que rodar antes de tudo: o COMPANY_9_2_USUARIOS_APAGAR.sql faz
-- `UPDATE ... SET NULL` em toda coluna que aponta para `usuarios`, e uma delas
-- e `mensagens.autor_usuario_id`. Com a tabela `mensagens` ainda cheia, esse
-- UPDATE varre tudo e fica lento. Tirando o grosso das mensagens primeiro, o
-- resto da limpeza fica rapido.
--
-- COMO USAR: rode o statement abaixo e repita (botao Run de novo) ate ele
-- retornar 0 linhas afetadas. Cada execucao e independente e commita sozinha
-- -- pode parar no meio sem deixar o banco inconsistente, porque mensagem nao
-- tem tabela filha com FK.
--
-- Nao use loop com COMMIT dentro de DO block aqui: o SQL Editor do Supabase
-- roda o buffer dentro de uma transacao e o COMMIT falha.
-- =============================================================================

DELETE FROM public.mensagens
WHERE ctid IN (
  SELECT ctid
  FROM public.mensagens
  WHERE company_id = 9
  LIMIT 20000
);

-- Quanto falta:
-- SELECT count(*) FROM public.mensagens WHERE company_id = 9;
