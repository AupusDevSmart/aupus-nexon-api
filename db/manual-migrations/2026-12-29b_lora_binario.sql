-- Protocolo LoRa NexON binario (rev 16) — docs/IOT-LORA-PROTOCOLO-BINARIO.md
-- Rede = uma TM (TON gateway) com as suas SLs. Chave unica por instalacao (16 bytes), gerada no NexON,
-- enviada a TM pelo MQTT ("lnx chave") e gravada nas SLs na instalacao (Serial). Nunca no firmware.
BEGIN;

CREATE TABLE IF NOT EXISTS iot_lora_redes (
  tm_id             char(26) PRIMARY KEY REFERENCES equipamentos(id),
  chave_hex         char(32) NOT NULL CHECK (chave_hex ~ '^[0-9A-F]{32}$'),
  rede              smallint NOT NULL DEFAULT 0 CHECK (rede BETWEEN 0 AND 3),
  chave_enviada_em  timestamptz,
  criado_em         timestamptz NOT NULL DEFAULT now(),
  atualizado_em     timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE iot_lora_redes IS 'Protocolo LoRa binario: uma linha por TM (gateway). chave_hex = segredo da instalacao (nao expor fora de admin).';

CREATE TABLE IF NOT EXISTS iot_lora_tons (
  ton_id        char(26) PRIMARY KEY REFERENCES equipamentos(id),
  tm_id         char(26) NOT NULL REFERENCES iot_lora_redes(tm_id) ON DELETE CASCADE,
  endereco      smallint NOT NULL CHECK (endereco BETWEEN 1 AND 30),
  driver        smallint NOT NULL DEFAULT 0 CHECK (driver BETWEEN 0 AND 2),   -- 0 descobrir · 1 pivo · 2 bombeamento
  par_endereco  smallint CHECK (par_endereco BETWEEN 1 AND 30),             -- pump do pivo (Parar no alarme)
  rota          smallint NOT NULL DEFAULT 0 CHECK (rota BETWEEN 0 AND 30),   -- repetidora (0 = direto)
  criado_em     timestamptz NOT NULL DEFAULT now(),
  atualizado_em timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tm_id, endereco)
);
COMMENT ON TABLE iot_lora_tons IS 'Protocolo LoRa binario: SL (TON) -> TM + endereco 1-30. TON aqui = comandada pelo binario.';

CREATE TABLE IF NOT EXISTS iot_lora_eventos (
  id         bigserial PRIMARY KEY,
  tm_id      char(26) NOT NULL,
  endereco   smallint NOT NULL,
  ev         text NOT NULL,
  dados      jsonb NOT NULL,
  criado_em  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS iot_lora_eventos_tm_end_idx ON iot_lora_eventos (tm_id, endereco, criado_em DESC);
COMMENT ON TABLE iot_lora_eventos IS 'Protocolo LoRa binario: eventos da TM (lnx/evento) exceto respostas de consulta de rotina.';

COMMIT;
