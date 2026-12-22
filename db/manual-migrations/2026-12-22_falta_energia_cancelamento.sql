-- Aviso de cancelamento ao WhatsAupus quando a energia volta com a conversa da Clara em andamento.
-- cancelar_status: NULL (não precisa) | PENDENTE | ENVIADO | FALHOU. Idempotente.
-- Rollback: ALTER TABLE falta_energia_eventos DROP COLUMN IF EXISTS cancelar_status,
--   DROP COLUMN IF EXISTS cancelar_tentativas, DROP COLUMN IF EXISTS cancelar_em, DROP COLUMN IF EXISTS cancelar_erro;
BEGIN;
ALTER TABLE falta_energia_eventos ADD COLUMN IF NOT EXISTS cancelar_status varchar(10);
ALTER TABLE falta_energia_eventos ADD COLUMN IF NOT EXISTS cancelar_tentativas int NOT NULL DEFAULT 0;
ALTER TABLE falta_energia_eventos ADD COLUMN IF NOT EXISTS cancelar_em timestamp(0);
ALTER TABLE falta_energia_eventos ADD COLUMN IF NOT EXISTS cancelar_erro varchar(500);
CREATE INDEX IF NOT EXISTS falta_energia_eventos_cancelar_idx ON falta_energia_eventos (cancelar_status) WHERE cancelar_status = 'PENDENTE';
COMMIT;
