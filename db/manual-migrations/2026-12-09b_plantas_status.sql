-- 09/12/2026 — NEXON-184: status da planta no cadastro (ativa | prototipo | inativa).
-- Só planta "ativa" entra na lista e nos totais do Início dos apps. Planta real sem
-- comunicação continua "ativa" (o estado de comunicação é outra coisa).
-- Idempotente.
BEGIN;

ALTER TABLE plantas ADD COLUMN IF NOT EXISTS status varchar(20) NOT NULL DEFAULT 'ativa';

DO $$ BEGIN
  ALTER TABLE plantas ADD CONSTRAINT plantas_status_check CHECK (status IN ('ativa', 'prototipo', 'inativa'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Plantas de bancada/teste conhecidas em 09/12/2026.
UPDATE plantas SET status = 'prototipo', updated_at = now()
 WHERE deleted_at IS NULL AND status = 'ativa' AND nome IN ('Aupus Charge', 'Aupus Energia');

COMMIT;
