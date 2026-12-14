-- NEXON-219 — Câmera no comando: equipamentos que cada câmera mostra (ex.: a câmera da cabine
-- mostra o DJ-MED). Editado no cadastro da câmera (`equipamentos_vigiados`); o modal do disjuntor
-- lista as câmeras por `GET /cameras/do-equipamento/:equipamentoId`.
-- Tipos iguais aos das tabelas de origem (cameras.id varchar(26), equipamentos.id char(26)) para a FK.
-- Idempotente (pode rodar de novo). Rollback:
--   DROP TABLE IF EXISTS cameras_equipamentos;
BEGIN;

CREATE TABLE IF NOT EXISTS cameras_equipamentos (
  camera_id      varchar(26) NOT NULL,
  equipamento_id char(26)    NOT NULL,
  created_at     timestamp(6) NOT NULL DEFAULT now(),
  CONSTRAINT cameras_equipamentos_pkey PRIMARY KEY (camera_id, equipamento_id)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cameras_equipamentos_camera_fk') THEN
    ALTER TABLE cameras_equipamentos
      ADD CONSTRAINT cameras_equipamentos_camera_fk FOREIGN KEY (camera_id) REFERENCES cameras(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cameras_equipamentos_equipamento_fk') THEN
    ALTER TABLE cameras_equipamentos
      ADD CONSTRAINT cameras_equipamentos_equipamento_fk FOREIGN KEY (equipamento_id) REFERENCES equipamentos(id) ON DELETE CASCADE;
  END IF;
END $$;

-- o modal do equipamento busca por equipamento
CREATE INDEX IF NOT EXISTS cameras_equipamentos_equipamento_idx ON cameras_equipamentos (equipamento_id);

COMMIT;
