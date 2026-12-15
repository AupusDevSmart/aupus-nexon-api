-- URP6000: oscilografia dada como validada (tira o aviso "Leitura do relé ainda não validada em bancada").
-- Pedido do usuário em 15/12/2026; RTP do relé será corrigido para 63 em campo.
UPDATE iot_device_modelos
   SET mapeamento = jsonb_set(mapeamento, '{oscilografia,validado_em_bancada}', 'true'::jsonb)
 WHERE mapeamento->>'catalog_id' = 'pextron-urp6000'
   AND mapeamento ? 'oscilografia';
