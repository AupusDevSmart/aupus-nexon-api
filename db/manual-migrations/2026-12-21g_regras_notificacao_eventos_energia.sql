-- Libera os eventos novos (falta_energia, dj_caido) na trava de regras_notificacao.
-- Sem isso, salvar uma regra com esses eventos dava 500 (check constraint).
BEGIN;
ALTER TABLE regras_notificacao DROP CONSTRAINT IF EXISTS regras_notificacao_evento_check;
ALTER TABLE regras_notificacao ADD CONSTRAINT regras_notificacao_evento_check
  CHECK (evento IN ('falha','sem_comunicacao','vencimento_acesso_morador','falta_energia','dj_caido'));
COMMIT;
