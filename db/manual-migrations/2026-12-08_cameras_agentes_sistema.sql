-- NEXON-179 — Memória (RAM) e armazenamento do aparelho das câmeras (Raspberry), do último heartbeat:
-- { memoria: {total_mb, usada_mb, disponivel_mb}, armazenamento: {total_gb, usado_gb, livre_gb}, hd: {...}, em }.
-- Rodar ANTES do deploy da API (o Prisma passa a ler a coluna). Idempotente. Rollback:
--   ALTER TABLE cameras_agentes DROP COLUMN IF EXISTS sistema;
BEGIN;
ALTER TABLE cameras_agentes ADD COLUMN IF NOT EXISTS sistema jsonb;
COMMIT;
