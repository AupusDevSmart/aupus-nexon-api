-- GYN COMERCIO (04/12, campo): a 27 atuada bloqueia o S CLOSE (coil 51) do URP6000. Decisão do
-- usuário: MOMENTANEAMENTE fechar forçando o RL3 direto (coil 42 = RL3, ignora a lógica/intertravamento
-- do relé), em PULSO de 1 s (rearm_ms: escreve 1, espera, escreve 0). Opção extra no Configurar I/O;
-- a "Fechar / CLOSE (matriz)" (coil 51) continua lá para voltar quando a 27 for corrigida.
BEGIN;
UPDATE iot_device_modelos
SET mapeamento = jsonb_set(mapeamento, '{bo_outputs}',
      (SELECT COALESCE(jsonb_agg(o), '[]'::jsonb) FROM jsonb_array_elements(mapeamento->'bo_outputs') o WHERE o->>'id' <> 'fechar_rl3_direto')
      || jsonb_build_array(jsonb_build_object('id', 'fechar_rl3_direto', 'coil', 42, 'func', 5, 'rearm_ms', 1000,
           'label', 'Fechar DIRETO no RL3 — pulso 1 s (ignora intertravamento/27)'))),
    updated_at = now()
WHERE mapeamento->>'catalog_id' = 'pextron-urp6000';
SELECT jsonb_pretty(mapeamento->'bo_outputs') FROM iot_device_modelos WHERE mapeamento->>'catalog_id' = 'pextron-urp6000';
COMMIT;
