-- Oscilografia de relé de proteção (URP6000 primeiro) — 14/12/2026.
-- A TON baixa os registradores BRUTOS da memória do relé sob comando ("osc lista|ler") e publica em
-- <base>/osc; o servidor junta, guarda o bruto e decodifica (escala/mapa de bits curáveis sem reflash).
-- Doc: docs/IOT-RELE-OSCILOGRAFIA.md

BEGIN;

CREATE TABLE IF NOT EXISTS rele_oscilografias (
  id                  char(26)     PRIMARY KEY,
  rele_equipamento_id char(26)     NOT NULL REFERENCES equipamentos(id) ON DELETE CASCADE,
  ton_equipamento_id  char(26)     REFERENCES equipamentos(id) ON DELETE SET NULL,
  device              varchar(60)  NOT NULL,
  addr                integer      NOT NULL,
  catalog_id          varchar(60),
  -- Carimbo da 1ª amostra (DNP3, 48 bit, ms desde 1970 no RELÓGIO DO RELÉ) = identidade da gravação.
  carimbo             bigint       NOT NULL,
  ts_inicio           timestamp,                 -- carimbo como hora de parede do relé
  idx                 integer,                   -- posição na memória do relé no último download
  status              varchar(20)  NOT NULL DEFAULT 'pendente',   -- pendente | baixando | completa | erro
  regs                integer      NOT NULL DEFAULT 12288,
  dados               bytea,                     -- palavras big-endian, na ordem da janela (regs × 2 bytes)
  soma                bigint,
  job                 integer,
  tentativas          integer      NOT NULL DEFAULT 0,
  erro                text,
  motivo              varchar(120),              -- "TRIP · Sobretensão (59)" (alerta de proteção mais próximo)
  vista_em            timestamp,
  analise             text,
  analisada_em        timestamp,
  analisada_por       char(26)     REFERENCES usuarios(id) ON DELETE SET NULL,
  baixada_em          timestamp,
  created_at          timestamp    NOT NULL DEFAULT now(),
  updated_at          timestamp    NOT NULL DEFAULT now(),
  CONSTRAINT rele_oscilografias_status_chk CHECK (status IN ('pendente', 'baixando', 'completa', 'erro'))
);
CREATE UNIQUE INDEX IF NOT EXISTS rele_oscilografias_rele_carimbo_uk ON rele_oscilografias (rele_equipamento_id, carimbo);
CREATE INDEX IF NOT EXISTS rele_oscilografias_rele_ts_idx ON rele_oscilografias (rele_equipamento_id, ts_inicio DESC);

-- Catálogo do URP6000: registradores da oscilografia (cap. 20 Tab. 20.29/20.30/20.33 e cap. 21).
-- `escala` e `bits` ficam vazios até a 1ª gravação real ser conferida contra o app da Pextron.
UPDATE iot_device_modelos
SET mapeamento = mapeamento || jsonb_build_object('oscilografia', jsonb_build_object(
      'inicio', 35000, 'regs', 12288, 'regs_por_amostra', 16, 'amostras_por_ciclo', 16,
      'reg_qtd', 785, 'reg_sel', 796, 'reg_status', 783, 'coil_disparo', 53, 'reg_relogio', 790,
      'reg_hab', 631, 'reg_trip', 632, 'reg_part', 635, 'max_idx', 16,
      'canais', jsonb_build_array(
        jsonb_build_object('id', 'ia', 'nome', 'IA', 'tipo', 'I', 'reg', 3),
        jsonb_build_object('id', 'ib', 'nome', 'IB', 'tipo', 'I', 'reg', 4),
        jsonb_build_object('id', 'ic', 'nome', 'IC', 'tipo', 'I', 'reg', 5),
        jsonb_build_object('id', 'id', 'nome', 'ID', 'tipo', 'I', 'reg', 6),
        jsonb_build_object('id', 'va', 'nome', 'VA', 'tipo', 'V', 'reg', 7),
        jsonb_build_object('id', 'vb', 'nome', 'VB', 'tipo', 'V', 'reg', 8),
        jsonb_build_object('id', 'vc', 'nome', 'VC', 'tipo', 'V', 'reg', 9),
        jsonb_build_object('id', 'vs', 'nome', 'VAS', 'tipo', 'V', 'reg', 10)
      ),
      'escala', jsonb_build_object(),
      'bits', jsonb_build_object()
    ))
WHERE fabricante = 'Pextron' AND modelo = 'URP6000';

COMMIT;
