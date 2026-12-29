-- Marina I e II: INV-02/03/04 estavam cadastrados como Growatt (sem modelo) no unifilar,
-- mas são Sungrow SG75CX (igual ao INV-01 e ao catálogo IoT). Pedido do usuário 29/12.
BEGIN;
UPDATE equipamentos
   SET fabricante = 'Sungrow', modelo = 'SG75CX', updated_at = now()
 WHERE trim(unidade_id) IN ('cmy7i57d80imnjqyc9z9z3wfv', 'cmy7i4u3r0im3jqyc21mr91qo')
   AND deleted_at IS NULL
   AND nome IN ('INV-02', 'INV-03', 'INV-04')
   AND fabricante = 'Growatt';
SELECT u.nome AS unidade, e.nome, e.fabricante, e.modelo
  FROM equipamentos e JOIN unidades u ON u.id = e.unidade_id
 WHERE trim(e.unidade_id) IN ('cmy7i57d80imnjqyc9z9z3wfv', 'cmy7i4u3r0im3jqyc21mr91qo')
   AND e.deleted_at IS NULL AND e.nome LIKE 'INV-%'
 ORDER BY 1, 2;
COMMIT;
-- Desfazer: UPDATE equipamentos SET fabricante='Growatt', modelo=NULL WHERE ... (mesmos filtros, fabricante='Sungrow' AND nome IN ('INV-02','INV-03','INV-04'))
