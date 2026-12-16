-- Inventário das placas TON (etiqueta A): o SN físico. Substitui a tabela do mac-scanner que
-- vivia só no localStorage do navegador. seq = sequencial GLOBAL (00001…), nunca reaproveitado.
CREATE TABLE IF NOT EXISTS ton_inventario (
  seq         integer PRIMARY KEY CHECK (seq BETWEEN 1 AND 999999),
  tipo        smallint NOT NULL CHECK (tipo BETWEEN 1 AND 4),
  versao      varchar(4) NOT NULL CHECK (versao IN ('V1', 'V2')),
  mac         varchar(17) NOT NULL UNIQUE CHECK (mac ~ '^([0-9A-F]{2}:){5}[0-9A-F]{2}$'),
  observacao  text NULL,
  criado_em   timestamptz NOT NULL DEFAULT now(),
  criado_por  varchar(64) NULL,
  impresso_em timestamptz NULL
);
