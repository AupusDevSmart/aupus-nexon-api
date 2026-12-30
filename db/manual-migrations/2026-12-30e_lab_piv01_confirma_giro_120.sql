-- Lab PIV-01 (Supremo): confirmação do giro/segurança 30 → 120 s (bancada: BI03/BI04/BI05 fechadas à mão).
-- Firmware passou a usar confirma_giro como prazo do Supremo (mínimo 15 s). Vale depois de regravar a TON4v2. Pedido do usuário 30/12/2026.
BEGIN;
UPDATE pivo_config SET sequencia = COALESCE(sequencia, '{}'::jsonb) || '{"confirma_giro_s":120}'::jsonb
 WHERE equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v';
SELECT sequencia FROM pivo_config WHERE equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v';
COMMIT;
