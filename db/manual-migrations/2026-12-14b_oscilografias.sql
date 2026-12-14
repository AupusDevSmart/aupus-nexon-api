-- NEXON-219 (14/12/2026): oscilografias do relé de proteção, ligadas ao trip do disjuntor (DJ).
-- A API cria a linha `baixando` quando o relé dispara (bandeirola / 52 abriu sem comando) ou quando o
-- usuário pede «Baixar nova do relé»; a TON lê o bloco de registradores, o driver do fabricante
-- decodifica e o JSON normalizado vai para OSCILOGRAFIAS_STORAGE_DIR (arquivo_dados, caminho relativo).
-- Ciclo: baixando → nova (nunca aberta) → pendente (aberta) → analisada; erro = falhou ao baixar.
-- Contrato em docs/OSCILOGRAFIAS.md. Auditoria em auditoria_acessos (acao oscilografia_*).
--
-- Ids char(26) como equipamentos/usuarios. FK só para o equipamento (some junto se ele for apagado
-- de verdade); relé, trip (logs_mqtt) e usuários ficam por valor: o log do trip pode ser expurgado.
-- Idempotente.
--
-- Rollback:
--   DROP TABLE IF EXISTS oscilografias;
BEGIN;

CREATE TABLE IF NOT EXISTS oscilografias (
  id                 char(26)     PRIMARY KEY,
  equipamento_id     char(26)     NOT NULL REFERENCES equipamentos(id) ON DELETE CASCADE,
  rele_id            char(26),
  log_mqtt_id        char(26),
  origem             varchar(30)  NOT NULL,
  status             varchar(20)  NOT NULL DEFAULT 'baixando',
  disparo_em         timestamptz  NOT NULL,
  protecao_codigo    varchar(10),
  protecao_fases     varchar(10),
  fabricante_driver  varchar(40)  NOT NULL,
  indice_rele        integer,
  taxa_hz            numeric,
  freq_nominal       numeric,
  amostras           integer,
  inicio_falta_ms    numeric,
  abertura_ms        numeric,
  arquivo_dados      text,
  progresso          integer      NOT NULL DEFAULT 0,
  erro               text,
  comentario         text,
  aberta_em          timestamptz,
  aberta_por         char(26),
  analisada_em       timestamptz,
  analisada_por      char(26),
  baixada_em         timestamptz,
  created_at         timestamptz  NOT NULL DEFAULT now(),
  updated_at         timestamptz  NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'oscilografias_origem_chk') THEN
    ALTER TABLE oscilografias ADD CONSTRAINT oscilografias_origem_chk
      CHECK (origem IN ('bandeirola', 'abertura_sem_comando', 'manual'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'oscilografias_status_chk') THEN
    ALTER TABLE oscilografias ADD CONSTRAINT oscilografias_status_chk
      CHECK (status IN ('baixando', 'nova', 'pendente', 'analisada', 'erro'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'oscilografias_progresso_chk') THEN
    ALTER TABLE oscilografias ADD CONSTRAINT oscilografias_progresso_chk
      CHECK (progresso BETWEEN 0 AND 100);
  END IF;
END $$;

-- lista do modal do DJ (mais nova primeiro) e dedupe da aquisição
CREATE INDEX IF NOT EXISTS oscilografias_equipamento_disparo_idx ON oscilografias (equipamento_id, disparo_em DESC);
-- ponto vermelho (nova/pendente) e varredura das que ficaram `baixando`
CREATE INDEX IF NOT EXISTS oscilografias_status_idx ON oscilografias (status);
-- oscilografia do trip no histórico de eventos
CREATE INDEX IF NOT EXISTS oscilografias_log_mqtt_idx ON oscilografias (log_mqtt_id) WHERE log_mqtt_id IS NOT NULL;

COMMENT ON TABLE oscilografias IS 'NEXON-219: oscilografias do relé ligadas ao trip do DJ. JSON normalizado em OSCILOGRAFIAS_STORAGE_DIR; contrato em docs/OSCILOGRAFIAS.md';
COMMENT ON COLUMN oscilografias.equipamento_id IS 'Disjuntor (DJ) do trip';
COMMENT ON COLUMN oscilografias.rele_id IS 'Relé que gravou a oscilografia';
COMMENT ON COLUMN oscilografias.log_mqtt_id IS 'Trip em logs_mqtt (sem FK: o log pode ser expurgado)';
COMMENT ON COLUMN oscilografias.origem IS 'bandeirola | abertura_sem_comando | manual';
COMMENT ON COLUMN oscilografias.status IS 'baixando | nova (nunca aberta) | pendente (aberta) | analisada | erro';
COMMENT ON COLUMN oscilografias.fabricante_driver IS 'Driver que decodificou, ex. pextron-urp6000';
COMMENT ON COLUMN oscilografias.indice_rele IS 'Índice da oscilografia na memória do relé';
COMMENT ON COLUMN oscilografias.inicio_falta_ms IS 'Início da falta, ms desde o primeiro ponto do registro';
COMMENT ON COLUMN oscilografias.abertura_ms IS '52 abriu (canal digital), ms desde o primeiro ponto do registro';
COMMENT ON COLUMN oscilografias.arquivo_dados IS 'Caminho relativo a OSCILOGRAFIAS_STORAGE_DIR: <equipamento_id>/<id>.json';
COMMENT ON COLUMN oscilografias.progresso IS '0–100 enquanto baixando';
COMMENT ON COLUMN oscilografias.aberta_em IS 'Primeira abertura da análise (nova → pendente)';

COMMIT;
