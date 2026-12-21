-- Inventário TON: marcar placa com defeito (no cadastro ou depois), com descrição opcional.
ALTER TABLE ton_inventario ADD COLUMN IF NOT EXISTS defeito     boolean     NOT NULL DEFAULT false;
ALTER TABLE ton_inventario ADD COLUMN IF NOT EXISTS defeito_obs text        NULL;
ALTER TABLE ton_inventario ADD COLUMN IF NOT EXISTS defeito_em  timestamptz NULL;
