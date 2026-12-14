-- NEXON-219 — Gráfico do DJ (consumida × injetada) de semana/mês pelo resumo diário (ADR 0003).
-- Acrescenta ao equipamentos_dados_dia a energia consumida e injetada do dia, integrada da potência
-- (potencia_ativa_kw, senão dados.Pt / 1000; cada leitura vale até a próxima, no máximo 5 min).
-- fluxo_leituras NULL = fluxo ainda não calculado (linhas de antes desta migração): o
-- AgregadoDiarioService.fluxoPorDia calcula na primeira vez e grava só estas três colunas, sem mexer em
-- energia_kwh. fluxo_leituras 0 = dia já calculado sem leitura de potência (gráfico mostra lacuna).
-- Sem esta migração a API calcula o fluxo na hora, sem guardar. Idempotente (pode rodar de novo).
-- Rollback:
--   ALTER TABLE equipamentos_dados_dia DROP COLUMN IF EXISTS consumida_kwh,
--     DROP COLUMN IF EXISTS injetada_kwh, DROP COLUMN IF EXISTS fluxo_leituras;
BEGIN;

ALTER TABLE equipamentos_dados_dia
  ADD COLUMN IF NOT EXISTS consumida_kwh numeric,
  ADD COLUMN IF NOT EXISTS injetada_kwh numeric,
  ADD COLUMN IF NOT EXISTS fluxo_leituras integer;

COMMENT ON COLUMN equipamentos_dados_dia.consumida_kwh IS
  'kWh consumidos no dia (integral da potência positiva, lacuna até 5 min). NULL com fluxo_leituras NULL = não calculado (NEXON-219)';
COMMENT ON COLUMN equipamentos_dados_dia.injetada_kwh IS
  'kWh injetados no dia (integral da potência negativa, em valor positivo, lacuna até 5 min) (NEXON-219)';
COMMENT ON COLUMN equipamentos_dados_dia.fluxo_leituras IS
  'Leituras com potência usadas no fluxo do dia. NULL = fluxo não calculado; 0 = sem leitura de potência (NEXON-219)';

COMMIT;
