-- NEXON-253 — o app demorava até 67 s para abrir o histórico do inversor.
--
-- A lista procura as leituras em falha/alarme de 30 dias; sem índice, lia as ~40 mil leituras
-- do inversor (linha de ~1 KB com o JSON) para achar algumas. Índice parcial: só as linhas em
-- falha ou alarme (~1% da tabela).
--
-- Fora de transação (CONCURRENTLY não trava a gravação das leituras). Pode rodar antes ou depois
-- do deploy. Se falhar no meio, o índice fica INVALID: dropar e repetir. Idempotente. Rollback:
--   DROP INDEX CONCURRENTLY IF EXISTS equipamentos_dados_falha_inversor_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS equipamentos_dados_falha_inversor_idx
  ON equipamentos_dados (equipamento_id, timestamp_dados)
  WHERE dados->'status'->>'work_state_text' IN ('Fault', 'Alarm Run');

-- A tabela só recebe INSERT: com o padrão (20% da tabela) o autovacuum passava a cada ~26 dias, e
-- até lá a leitura "só pelo índice" ia buscar cada linha no disco. 1% = cerca de um dia de leituras.
--   Rollback: ALTER TABLE equipamentos_dados RESET (autovacuum_vacuum_insert_scale_factor, autovacuum_analyze_scale_factor);
ALTER TABLE equipamentos_dados SET (autovacuum_vacuum_insert_scale_factor = 0.01, autovacuum_analyze_scale_factor = 0.02);
-- PARALLEL 0: o /dev/shm do container tem 64 MB e o VACUUM paralelo não cabe.
VACUUM (ANALYZE, PARALLEL 0) equipamentos_dados;
