-- Copia o unifilar e o projeto IoT da UFV Marina II para a UFV Marina I (28/12/2026, pedido do usuário).
-- Fica de fora: INV-04 e o DJ-04 dele (unifilar) e o 4º inversor (IoT, Modbus 4).
-- Na cópia, cada inversor do IoT aponta para o SEU equipamento (na Marina II os 4 apontam para o INV-01).
-- Tópico MQTT da TON da Marina I: MARINA/GO/UFV1 (a da Marina II vira MARINA/GO/UFV2 em 2026-12-28b).
-- Não copia dados históricos (equipamentos_dados*). Marina I estava vazia: só INSERTs.
-- Desfazer: ver bloco comentado no fim.
BEGIN;

-- trava: destino precisa estar vazio
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM equipamentos WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo' AND deleted_at IS NULL)
     OR EXISTS (SELECT 1 FROM diagramas_unitarios WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo' AND deleted_at IS NULL)
     OR EXISTS (SELECT 1 FROM iot_projetos WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo' AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'Marina I já tem equipamento/diagrama/projeto IoT: cópia abortada';
  END IF;
END $$;

-- id novo (26 caracteres, mesmo formato hex dos ids gerados pela aplicação)
CREATE TEMP TABLE mapa (velho text PRIMARY KEY, novo text NOT NULL) ON COMMIT DROP;

-- diagrama unifilar
INSERT INTO mapa VALUES ('cmy7i5ttu0iocjqycscksigla', substr(md5(random()::text || clock_timestamp()::text), 1, 26));
-- equipamentos (menos INV-04, DJ-04; a TON entra junto, origem iot)
INSERT INTO mapa
SELECT trim(id), substr(md5(random()::text || clock_timestamp()::text || id), 1, 26)
FROM equipamentos
WHERE unidade_id = 'cmy7i57d80imnjqyc9z9z3wfv' AND deleted_at IS NULL
  AND trim(id) NOT IN ('cmy7i99pe0iv8jqyclvkdst97', 'cmy7iaax60ixijqycv0145g9d');

INSERT INTO diagramas_unitarios
SELECT (SELECT novo FROM mapa WHERE velho = 'cmy7i5ttu0iocjqycscksigla'), 'cmy7i4u3r0im3jqyc21mr91qo', d.nome, d.descricao, d.versao, d.ativo,
       now(), now(), NULL, d.configuracoes, NULL
FROM diagramas_unitarios d WHERE trim(d.id) = 'cmy7i5ttu0iocjqycscksigla';

CREATE TEMP TABLE eq_tmp ON COMMIT DROP AS
SELECT e.* FROM equipamentos e JOIN mapa m ON m.velho = trim(e.id);
UPDATE eq_tmp t SET
  id = (SELECT novo FROM mapa WHERE velho = trim(t.id)),
  unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo',
  diagrama_id = CASE WHEN t.diagrama_id IS NULL THEN NULL ELSE (SELECT novo FROM mapa WHERE velho = trim(t.diagrama_id)) END,
  equipamento_pai_id = CASE WHEN t.equipamento_pai_id IS NULL THEN NULL ELSE (SELECT novo FROM mapa WHERE velho = trim(t.equipamento_pai_id)) END,
  numero_serie = NULL, mac_address = NULL, topico_mqtt = NULL, mqtt_habilitado = false, foto_url = NULL,
  created_at = now(), updated_at = now();
-- tópico MQTT da Marina I (pedido 28/12): TON = MARINA/GO/UFV1; inversores no formato do firmware <base>/Inversor_<end>/data
UPDATE eq_tmp SET topico_mqtt = 'MARINA/GO/UFV1', mqtt_habilitado = true WHERE nome = 'TON3';
UPDATE eq_tmp SET topico_mqtt = 'MARINA/GO/UFV1/Inversor_' || right(nome, 1) || '/data', mqtt_habilitado = true WHERE nome IN ('INV-01', 'INV-02', 'INV-03');
INSERT INTO equipamentos SELECT * FROM eq_tmp;

-- pontos (INV-01 e INV-02 têm 14 cada)
CREATE TEMP TABLE pt_tmp ON COMMIT DROP AS
SELECT p.* FROM equipamento_pontos p JOIN mapa m ON m.velho = trim(p.equipamento_id) WHERE p.deleted_at IS NULL;
UPDATE pt_tmp t SET id = substr(md5(random()::text || clock_timestamp()::text || t.id), 1, 26),
  equipamento_id = (SELECT novo FROM mapa WHERE velho = trim(t.equipamento_id)), created_at = now(), updated_at = now();
INSERT INTO equipamento_pontos SELECT * FROM pt_tmp;

-- ligações do unifilar (as do DJ-04/INV-04 ficam de fora; junções sem equipamento seguem pelo grid)
CREATE TEMP TABLE cx_tmp ON COMMIT DROP AS
SELECT c.* FROM equipamentos_conexoes c
WHERE trim(c.diagrama_id) = 'cmy7i5ttu0iocjqycscksigla' AND c.deleted_at IS NULL
  AND coalesce(trim(c.equipamento_origem_id), '') NOT IN ('cmy7i99pe0iv8jqyclvkdst97', 'cmy7iaax60ixijqycv0145g9d')
  AND coalesce(trim(c.equipamento_destino_id), '') NOT IN ('cmy7i99pe0iv8jqyclvkdst97', 'cmy7iaax60ixijqycv0145g9d');
UPDATE cx_tmp t SET id = substr(md5(random()::text || clock_timestamp()::text || t.id), 1, 26),
  diagrama_id = (SELECT novo FROM mapa WHERE velho = 'cmy7i5ttu0iocjqycscksigla'),
  equipamento_origem_id = CASE WHEN t.equipamento_origem_id IS NULL THEN NULL ELSE (SELECT novo FROM mapa WHERE velho = trim(t.equipamento_origem_id)) END,
  equipamento_destino_id = CASE WHEN t.equipamento_destino_id IS NULL THEN NULL ELSE (SELECT novo FROM mapa WHERE velho = trim(t.equipamento_destino_id)) END,
  created_at = now(), updated_at = now();
INSERT INTO equipamentos_conexoes SELECT * FROM cx_tmp;

-- ===== projeto IoT =====
-- inversor do IoT → equipamento certo na Marina I (cid → INV de origem)
CREATE TEMP TABLE inv_cid (cid text PRIMARY KEY, eq_velho text) ON COMMIT DROP;
INSERT INTO inv_cid VALUES ('c6', 'cmy7i8k330it8jqyc10di8w68'), ('7', 'cmy7i8nkb0iu2jqycz86gqj8h'), ('10', 'cmy7i8ugs0iuejqycqcv7d5dq');

INSERT INTO mapa VALUES ('104ab7bbd85532d112a501317f', substr(md5(random()::text || clock_timestamp()::text || 'proj'), 1, 26));
INSERT INTO mapa
SELECT trim(id), substr(md5(random()::text || clock_timestamp()::text || id), 1, 26)
FROM iot_componentes WHERE projeto_id = '104ab7bbd85532d112a501317f' AND trim(id) <> '7267c348e30e6733c35b816062';

-- JSON do diagrama IoT: sem o componente 12 (inversor 4) e sem a ligação conn13; equipamento_id remapeado
CREATE TEMP TABLE pj_tmp ON COMMIT DROP AS SELECT * FROM iot_projetos WHERE trim(id) = '104ab7bbd85532d112a501317f';
UPDATE pj_tmp t SET
  id = (SELECT novo FROM mapa WHERE velho = '104ab7bbd85532d112a501317f'),
  unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo',
  diagrama = jsonb_set(jsonb_set(t.diagrama::jsonb, '{components}', (
      SELECT jsonb_agg(
        CASE
          WHEN c->>'type' = 'inversor' THEN jsonb_set(c, '{props,equipamento_id}', to_jsonb((SELECT m.novo FROM inv_cid i JOIN mapa m ON m.velho = i.eq_velho WHERE i.cid = c->>'id')))
          WHEN c->>'type' LIKE 'ton%' THEN jsonb_set(jsonb_set(c, '{props,equipamento_id}', to_jsonb((SELECT novo FROM mapa WHERE velho = c->'props'->>'equipamento_id'))), '{props,mqtt_topic_base}', '"MARINA/GO/UFV1"')
          WHEN c->'props' ? 'equipamento_id' THEN jsonb_set(c, '{props,equipamento_id}', to_jsonb((SELECT novo FROM mapa WHERE velho = c->'props'->>'equipamento_id')))
          ELSE c END ORDER BY ord)
      FROM jsonb_array_elements(t.diagrama::jsonb->'components') WITH ORDINALITY AS x(c, ord)
      WHERE c->>'id' <> '12')),
    '{connections}', (
      SELECT coalesce(jsonb_agg(c ORDER BY ord), '[]'::jsonb)
      FROM jsonb_array_elements(t.diagrama::jsonb->'connections') WITH ORDINALITY AS x(c, ord)
      WHERE c->'to'->>'componentId' <> '12' AND c->'from'->>'componentId' <> '12'))::jsonb,
  criado_por = NULL, created_at = now(), updated_at = now();
INSERT INTO iot_projetos SELECT * FROM pj_tmp;

CREATE TEMP TABLE ic_tmp ON COMMIT DROP AS
SELECT c.* FROM iot_componentes c JOIN mapa m ON m.velho = trim(c.id);
UPDATE ic_tmp t SET
  id = (SELECT novo FROM mapa WHERE velho = trim(t.id)),
  projeto_id = (SELECT novo FROM mapa WHERE velho = '104ab7bbd85532d112a501317f'),
  equipamento_id = CASE
    WHEN t.tipo = 'inversor' THEN (SELECT m.novo FROM inv_cid i JOIN mapa m ON m.velho = i.eq_velho WHERE i.cid = t.props->>'_cid')
    WHEN t.equipamento_id IS NULL THEN NULL
    ELSE (SELECT novo FROM mapa WHERE velho = trim(t.equipamento_id)) END,
  created_at = now(), updated_at = now();
UPDATE ic_tmp t SET props = jsonb_set(t.props, '{equipamento_id}', to_jsonb(trim(t.equipamento_id))) WHERE t.props ? 'equipamento_id';
UPDATE ic_tmp SET props = jsonb_set(props, '{mqtt_topic_base}', '"MARINA/GO/UFV1"') WHERE tipo LIKE 'ton%';
INSERT INTO iot_componentes SELECT * FROM ic_tmp;

CREATE TEMP TABLE icx_tmp ON COMMIT DROP AS
SELECT x.* FROM iot_conexoes x
WHERE x.projeto_id = '104ab7bbd85532d112a501317f'
  AND trim(x.from_comp_id) <> '7267c348e30e6733c35b816062' AND trim(x.to_comp_id) <> '7267c348e30e6733c35b816062';
UPDATE icx_tmp t SET id = substr(md5(random()::text || clock_timestamp()::text || t.id), 1, 26),
  projeto_id = (SELECT novo FROM mapa WHERE velho = '104ab7bbd85532d112a501317f'),
  from_comp_id = (SELECT novo FROM mapa WHERE velho = trim(t.from_comp_id)),
  to_comp_id = (SELECT novo FROM mapa WHERE velho = trim(t.to_comp_id)),
  created_at = now();
INSERT INTO iot_conexoes SELECT * FROM icx_tmp;

-- conferência
SELECT 'equipamentos' AS o, count(*) FROM equipamentos WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo' AND deleted_at IS NULL
UNION ALL SELECT 'pontos', count(*) FROM equipamento_pontos p JOIN equipamentos e ON e.id = p.equipamento_id WHERE e.unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo'
UNION ALL SELECT 'conexoes_unifilar', count(*) FROM equipamentos_conexoes c JOIN diagramas_unitarios d ON d.id = c.diagrama_id WHERE d.unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo'
UNION ALL SELECT 'iot_componentes', count(*) FROM iot_componentes c JOIN iot_projetos p ON p.id = c.projeto_id WHERE p.unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo'
UNION ALL SELECT 'iot_conexoes', count(*) FROM iot_conexoes c JOIN iot_projetos p ON p.id = c.projeto_id WHERE p.unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo';

COMMIT;

-- Desfazer (só se preciso):
-- BEGIN;
-- DELETE FROM iot_conexoes WHERE projeto_id IN (SELECT id FROM iot_projetos WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo');
-- DELETE FROM iot_componentes WHERE projeto_id IN (SELECT id FROM iot_projetos WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo');
-- DELETE FROM iot_projetos WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo';
-- DELETE FROM equipamentos_conexoes WHERE diagrama_id IN (SELECT id FROM diagramas_unitarios WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo');
-- DELETE FROM equipamento_pontos WHERE equipamento_id IN (SELECT id FROM equipamentos WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo');
-- DELETE FROM equipamentos WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo';
-- DELETE FROM diagramas_unitarios WHERE unidade_id = 'cmy7i4u3r0im3jqyc21mr91qo';
-- COMMIT;
