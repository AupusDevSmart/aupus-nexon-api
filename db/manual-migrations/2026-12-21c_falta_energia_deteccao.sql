-- Detecção de falta de energia / falta de fase / DJ caído por unidade, combinando a BI do relé 27
-- (contato na TON) com as tensões dos inversores. Começa em modo 'registrar': só grava o que faria,
-- não abre chamado, não manda nada à Equatorial nem a ninguém. 'ativo' fica para depois do teste.
BEGIN;

CREATE TABLE IF NOT EXISTS falta_energia_regra_unidade (
  unidade_id        varchar(26) PRIMARY KEY,
  ton_id            varchar(26) NOT NULL,           -- TON que lê o contato do 27
  bi                varchar(8)  NOT NULL DEFAULT 'd1',
  bi_ok_valor       smallint    NOT NULL DEFAULT 1, -- valor da BI com tensão OK
  tensao_nominal_v  numeric(8,1) NOT NULL DEFAULT 220,   -- tensão de linha nominal no inversor
  fase_ok_pct       numeric(5,1) NOT NULL DEFAULT 90,
  fase_baixa_pct    numeric(5,1) NOT NULL DEFAULT 60,
  sem_tensao_pct    numeric(5,1) NOT NULL DEFAULT 20,
  confirmar_s       integer     NOT NULL DEFAULT 30,
  dia_inicio_h      smallint    NOT NULL DEFAULT 6,  -- DJ caído só é avisado nesta janela (Brasília)
  dia_fim_h         smallint    NOT NULL DEFAULT 18,
  modo              varchar(10) NOT NULL DEFAULT 'registrar' CHECK (modo IN ('registrar', 'ativo')),
  created_at        timestamp(0) NOT NULL DEFAULT now(),
  updated_at        timestamp(0) NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS falta_energia_deteccoes (
  id          varchar(26) PRIMARY KEY,
  unidade_id  varchar(26) NOT NULL,
  tipo        varchar(16) NOT NULL CHECK (tipo IN ('FALTA_ENERGIA', 'FALTA_FASE', 'DJ_CAIDO')),
  modo        varchar(10) NOT NULL,
  inicio_em   timestamp(0) NOT NULL,
  fim_em      timestamp(0),
  detalhes    jsonb,
  created_at  timestamp(0) NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS falta_energia_deteccoes_unid_idx ON falta_energia_deteccoes (unidade_id, inicio_em DESC);
CREATE INDEX IF NOT EXISTS falta_energia_deteccoes_abertas_idx ON falta_energia_deteccoes (unidade_id) WHERE fim_em IS NULL;

-- UFV Aupus II: TON 80:B5:4E:D2:DD:20, contato do 27 na BI1 (1 = tensão OK).
INSERT INTO falta_energia_regra_unidade (unidade_id, ton_id)
VALUES ('cmms9jyyr0ui5jqnnewv8twae', 'cmoj2wbqc00b7jqcduxgw1ueh')
ON CONFLICT (unidade_id) DO NOTHING;

COMMIT;
