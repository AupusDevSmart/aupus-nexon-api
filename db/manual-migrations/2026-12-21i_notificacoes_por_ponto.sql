-- NEXON-247 — Notificações por equipamento, evento e ponto (Configurações › Notificações).
--
-- regras_notificacao passa a guardar, por equipamento, os PONTOS que avisam (códigos do catálogo de
-- pontos de alarme, NEXON-248). `evento`, `limite_minutos` e `antecedencia_dias` ficam só como legado.
-- notificacoes_envios: cada aviso enviado (uma linha por notificação + ocorrência); é a trava contra
-- envio repetido e o que aparece no Histórico de eventos.
--
-- Rodar ANTES do deploy. Idempotente. Rollback:
--   DROP TABLE IF EXISTS notificacoes_envios;
--   ALTER TABLE regras_notificacao DROP COLUMN IF EXISTS itens, DROP COLUMN IF EXISTS eventos,
--     DROP COLUMN IF EXISTS equipamento_ids, DROP COLUMN IF EXISTS vale_desde;
BEGIN;

ALTER TABLE regras_notificacao ALTER COLUMN evento DROP NOT NULL;
-- [{ "equipamento_id": "...", "pontos": ["trip_59", "falha_rele"] }]
ALTER TABLE regras_notificacao ADD COLUMN IF NOT EXISTS itens jsonb NOT NULL DEFAULT '[]'::jsonb;
-- falha | alerta | sem_comunicacao | falta_energia (derivado dos pontos ao salvar; serve ao filtro)
ALTER TABLE regras_notificacao ADD COLUMN IF NOT EXISTS eventos text[] NOT NULL DEFAULT '{}';
ALTER TABLE regras_notificacao ADD COLUMN IF NOT EXISTS equipamento_ids text[] NOT NULL DEFAULT '{}';
-- Ocorrência anterior a isto não avisa (criou, religou ou trocou os pontos agora).
ALTER TABLE regras_notificacao ADD COLUMN IF NOT EXISTS vale_desde timestamp(0) NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS regras_notificacao_equipamento_ids_idx ON regras_notificacao USING gin (equipamento_ids);

CREATE TABLE IF NOT EXISTS notificacoes_envios (
  id                  varchar(26)  PRIMARY KEY,
  notificacao_id      varchar(26)  NOT NULL,
  notificacao_nome    varchar(100) NOT NULL,
  chave               varchar(160) NOT NULL,   -- ocorrência (estável entre leituras)
  evento_id           varchar(120) NOT NULL,   -- id do evento no Histórico
  equipamento_id      varchar(26)  NOT NULL,
  equipamento_ids     text[]       NOT NULL DEFAULT '{}',   -- equipamentos marcados que o aviso cobre
  unidade_id          varchar(26),
  da_unidade          boolean      NOT NULL DEFAULT false,  -- falta de energia: vale para a instalação toda
  evento              varchar(20)  NOT NULL,
  pontos              text[]       NOT NULL DEFAULT '{}',
  titulo              varchar(200) NOT NULL,
  mensagem            varchar(600) NOT NULL,
  canais              text[]       NOT NULL DEFAULT '{}',
  usuario_ids         text[]       NOT NULL DEFAULT '{}',
  entregues           jsonb        NOT NULL DEFAULT '{}'::jsonb,  -- { "whatsapp": 3, "email": 2 }
  suprimido           varchar(30),                                -- repetido | sem_destinatario | falta_de_energia
  ocorrido_em         timestamp(0) NOT NULL,
  enviado_em          timestamp(0),
  retorno_enviado_em  timestamp(0),
  created_at          timestamp(0) NOT NULL DEFAULT now(),
  UNIQUE (notificacao_id, chave)
);
CREATE INDEX IF NOT EXISTS notificacoes_envios_equipamento_idx ON notificacoes_envios (equipamento_id, ocorrido_em DESC);
CREATE INDEX IF NOT EXISTS notificacoes_envios_unidade_idx ON notificacoes_envios (unidade_id, ocorrido_em DESC);
CREATE INDEX IF NOT EXISTS notificacoes_envios_retorno_idx ON notificacoes_envios (created_at)
  WHERE evento = 'falta_energia' AND enviado_em IS NOT NULL AND retorno_enviado_em IS NULL;

-- Notificações do formato antigo (evento + planta) → equipamentos da planta com todos os pontos do
-- evento. As de disjuntor ("Abertura DJ", "Disjuntor aberto") levam só os disjuntores. Os códigos são
-- os do catálogo (catalogo-pontos.ts). Só preenche quem ainda não tem itens.
WITH catalogo (tipo, evento, pontos) AS (VALUES
  ('DISJUNTOR', 'falha', '["trip","trip_50","trip_51","trip_50n","trip_51n","trip_27","trip_59","trip_32","trip_46","trip_47","trip_67","trip_78","trip_81","trip_86","falha_rele"]'::jsonb),
  ('DISJUNTOR', 'dj_caido', '["mola_descarregada","abertura_sem_comando"]'::jsonb),
  ('DISJUNTOR', 'falta_energia', '["falta_tensao_comando"]'::jsonb),
  ('EQTL001', 'falta_energia', '["falta_tensao","falta_fase"]'::jsonb),
  ('INVERSOR', 'falta_energia', '["rede_ausente"]'::jsonb),
  ('PIVO', 'falta_energia', '["falta_energia_painel"]'::jsonb),
  ('TRANSFORMADOR', 'falta_energia', '["falta_tensao_secundario"]'::jsonb)
), alvo AS (
  SELECT r.id, r.evento, TRIM(e.id) AS equipamento_id, c.pontos
    FROM regras_notificacao r
    JOIN plantas p ON TRIM(p.id) IN (SELECT TRIM(x) FROM unnest(r.planta_ids) x)
    JOIN equipamentos e ON e.deleted_at IS NULL
    LEFT JOIN unidades u ON u.id = e.unidade_id
    JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id
    JOIN catalogo c ON c.evento = r.evento AND UPPER(TRIM(t.codigo)) LIKE c.tipo || '%'
   WHERE r.deleted_at IS NULL AND r.itens = '[]'::jsonb AND COALESCE(e.planta_id, u.planta_id) = p.id
), novo AS (
  SELECT id, jsonb_agg(jsonb_build_object('equipamento_id', equipamento_id, 'pontos', pontos) ORDER BY equipamento_id) AS itens,
         array_agg(equipamento_id ORDER BY equipamento_id) AS equipamento_ids
    FROM alvo GROUP BY id
)
UPDATE regras_notificacao r
   SET itens = n.itens, equipamento_ids = n.equipamento_ids,
       eventos = ARRAY[CASE r.evento WHEN 'dj_caido' THEN 'alerta' ELSE r.evento END], vale_desde = now()
  FROM novo n WHERE n.id = r.id;

COMMIT;
