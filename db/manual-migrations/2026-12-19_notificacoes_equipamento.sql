-- NEXON-213 — Relatórios › Notificações: o que cada equipamento notifica, por qual canal e para quem.
--
-- equipamentos.tem_nobreak: a TON tem nobreak (sente a falta de rede). Sem nobreak, falta de energia
--   não existe para ela: nem notificação nem reclamação automática na distribuidora.
-- notificacoes_equipamento: uma linha por (equipamento, evento). Sem linha = padrão do app
--   (push para quem tem acesso em Falha, sem comunicação e DJ aberto por proteção).
-- notificacoes_ocorrencias: cada evento notificado (dedupe, lembrete e aviso de retorno).
--
-- Idempotente. Rollback:
--   DROP TABLE IF EXISTS notificacoes_ocorrencias; DROP TABLE IF EXISTS notificacoes_equipamento;
--   ALTER TABLE equipamentos DROP COLUMN IF EXISTS tem_nobreak;

BEGIN;

ALTER TABLE equipamentos ADD COLUMN IF NOT EXISTS tem_nobreak boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS notificacoes_equipamento (
  equipamento_id  varchar(26) NOT NULL,
  evento          varchar(40) NOT NULL,
  ativo           boolean     NOT NULL DEFAULT true,
  canais          text[]      NOT NULL DEFAULT '{}',
  usuario_ids     text[]      NOT NULL DEFAULT '{}',
  lembrete        boolean     NOT NULL DEFAULT false,
  lembrete_min    integer     NOT NULL DEFAULT 60 CHECK (lembrete_min BETWEEN 5 AND 1440),
  atualizado_por  varchar(26),
  created_at      timestamp(0) NOT NULL DEFAULT now(),
  updated_at      timestamp(0) NOT NULL DEFAULT now(),
  PRIMARY KEY (equipamento_id, evento)
);

CREATE TABLE IF NOT EXISTS notificacoes_ocorrencias (
  id                  varchar(26) PRIMARY KEY,
  equipamento_id      varchar(26) NOT NULL,
  unidade_id          varchar(26),
  evento              varchar(40) NOT NULL,
  origem_tipo         varchar(10) NOT NULL CHECK (origem_tipo IN ('log', 'falta')),
  origem_id           varchar(26) NOT NULL,
  inicio_em           timestamp(0) NOT NULL,
  fim_em              timestamp(0),
  visto_em            timestamp(0) NOT NULL DEFAULT now(),
  ultimo_envio_em     timestamp(0),
  envios              integer NOT NULL DEFAULT 0,
  usuario_ids         text[] NOT NULL DEFAULT '{}',
  canais              text[] NOT NULL DEFAULT '{}',
  mensagem            varchar(600),
  retorno_enviado_em  timestamp(0),
  created_at          timestamp(0) NOT NULL DEFAULT now(),
  UNIQUE (origem_tipo, origem_id, equipamento_id)
);
CREATE INDEX IF NOT EXISTS notificacoes_ocorrencias_abertas_idx ON notificacoes_ocorrencias (evento) WHERE fim_em IS NULL;

COMMIT;
