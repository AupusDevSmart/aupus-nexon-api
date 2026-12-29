-- Lab - NexON: o PIV-01 do unifilar (recriado por copiar/colar em 02/12) ficou sem as marcações de SCS
-- (comando/status/automação) — o modal "Vínculos" da TON4 aparecia vazio. Copia as do PIV-01 antigo.
BEGIN;
UPDATE equipamentos n SET scs = o.scs, scs_comando = o.scs_comando, scs_status = o.scs_status,
       scs_medicao = o.scs_medicao, automacao = o.automacao, updated_at = now()
  FROM equipamentos o
 WHERE n.id = 'cmx66v8mv2zrvjqrz3tfiba5v' AND o.id = 'cmvuy3l1i7jx5jq9z7secirve';
SELECT nome, scs, scs_comando, scs_status, scs_medicao, automacao FROM equipamentos WHERE id = 'cmx66v8mv2zrvjqrz3tfiba5v';
COMMIT;
