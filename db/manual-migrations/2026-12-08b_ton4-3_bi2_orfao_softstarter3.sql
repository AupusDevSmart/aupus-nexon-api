-- 08/12/2026 — Chimarrão bombeamento: BI2 da TON4-3 ainda ligada ao "Erro" do SoftStarter_3 (equipamento
-- apagado em 09/2026). Pedido do usuário: liberar. Soft-delete do vínculo (ton_bi + espelho iot_vinculos).
-- A BI1 (Pivô 11 · Bomba_ligada) fica.
BEGIN;
UPDATE ton_bi SET deleted_at = now(), updated_at = now()
 WHERE id = 'lrobntr9eezrw2k9cu9jvevsn' AND ton_id = 'cmqgntgwc3t64jqvsy389wob1' AND bi_numero = 2 AND deleted_at IS NULL;
UPDATE iot_vinculos SET deleted_at = now(), updated_at = now()
 WHERE id = 'e9f20a36a701cb1a2efa188e85' AND fonte_tipo = 'ton_bi' AND canal = 2 AND deleted_at IS NULL;
SELECT b.bi_numero, p.nome, e.nome FROM ton_bi b LEFT JOIN equipamento_pontos p ON p.id=b.equipamento_ponto_id
  LEFT JOIN equipamentos e ON e.id=p.equipamento_id
 WHERE b.ton_id='cmqgntgwc3t64jqvsy389wob1' AND b.deleted_at IS NULL;
COMMIT;
