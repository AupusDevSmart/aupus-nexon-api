-- Pivô: ponto de status "Fluxometro" PREVISTO como opcional (01/12/2026).
-- Aparece DESMARCADO no cadastro do pivô (padrao=false): nenhum pivô ganha o ponto sozinho.
-- Quem precisar marca no cadastro e liga a uma BI (ex.: BI08) em "Configurar BIs" da TON.
-- Só leitura de estado por enquanto: a sequência e o firmware ainda não usam (tratamento depois).
-- Idempotente.
UPDATE tipos_equipamentos
SET propriedades_schema = jsonb_set(
      propriedades_schema, '{pontos_nativos,status}',
      (propriedades_schema->'pontos_nativos'->'status') || '[{"id": "fluxometro", "label": "Fluxometro", "padrao": false}]'::jsonb),
    updated_at = now()
WHERE codigo = 'PIVO'
  AND NOT (propriedades_schema->'pontos_nativos'->'status' @> '[{"id": "fluxometro"}]'::jsonb);

SELECT jsonb_path_query_array(propriedades_schema, '$.pontos_nativos.status[*].label') AS status_nativos
FROM tipos_equipamentos WHERE codigo = 'PIVO';
