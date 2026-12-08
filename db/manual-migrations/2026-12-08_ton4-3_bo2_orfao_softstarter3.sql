-- 08/12/2026 — Chimarrão bombeamento: a BO2 da TON4-3 ainda apontava para "Desligar" do SoftStarter_3
-- (equipamento apagado em 09/2026). O Pivô 11 passou a comandar a bomba só pela BO01 (ON/OFF, no lugar
-- do cabo de ligar/segurança rompido); a BO2 fica livre. Soft-delete do vínculo (ton_bo + espelho iot_vinculos).
BEGIN;
UPDATE ton_bo SET deleted_at = now(), updated_at = now()
 WHERE id = 'cmqgx0p3n3zymjqvse3vu8qm4' AND ton_id = 'cmqgntgwc3t64jqvsy389wob1' AND bo_numero = 2 AND deleted_at IS NULL;
UPDATE iot_vinculos SET deleted_at = now(), updated_at = now()
 WHERE fonte_tipo = 'ton_bo' AND fonte_equipamento_id = 'cmqgntgwc3t64jqvsy389wob1' AND canal = 2
   AND equipamento_ponto_id = (SELECT equipamento_ponto_id FROM ton_bo WHERE id = 'cmqgx0p3n3zymjqvse3vu8qm4')
   AND deleted_at IS NULL;
SELECT t.nome, b.bo_numero, p.nome, e.nome FROM ton_bo b JOIN equipamentos t ON t.id=b.ton_id
  LEFT JOIN equipamento_pontos p ON p.id=b.equipamento_ponto_id LEFT JOIN equipamentos e ON e.id=p.equipamento_id
 WHERE b.ton_id='cmqgntgwc3t64jqvsy389wob1' AND b.deleted_at IS NULL;
COMMIT;
