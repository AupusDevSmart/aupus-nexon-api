-- NEXON-256 — «Custos por horário» do disjuntor só com medição (ADR 0003).
-- Consumo de cada meia hora local do dia fechado (48 posições, 00:00 → 23:30), integrado da potência com
-- a mesma conta de `consumida_kwh`. O posto e a tarifa são aplicados na leitura, não guardados.
-- NULL = ainda não calculado: a API calcula no primeiro pedido e grava só esta coluna.
-- Sem esta migração a API calcula na hora, sem guardar. Idempotente. Rollback:
--   ALTER TABLE equipamentos_dados_dia DROP COLUMN IF EXISTS consumida_meia_hora;
SET lock_timeout = '5s';
ALTER TABLE equipamentos_dados_dia ADD COLUMN IF NOT EXISTS consumida_meia_hora double precision[];
COMMENT ON COLUMN equipamentos_dados_dia.consumida_meia_hora IS
  'kWh consumidos em cada meia hora local do dia (48 posições). NULL = não calculado (NEXON-256)';
