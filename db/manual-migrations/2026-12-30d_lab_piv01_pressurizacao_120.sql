-- Lab PIV-01: espera da pressão 10 → 120 s (bancada: a BI01 é fechada à mão com chave de fenda). Pedido do usuário 30/12/2026.
-- Vai na configuração embutida da TON4v2 (LoRa binário): vale depois de regravar.
BEGIN;
UPDATE pivo_config SET sequencia = COALESCE(sequencia, '{}'::jsonb) || '{"pressurizacao_s":120}'::jsonb
 WHERE equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v';
SELECT sequencia FROM pivo_config WHERE equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v';
COMMIT;
