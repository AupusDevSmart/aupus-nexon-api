-- 07/12 (pedido do usuário): GYN COMERCIO passa de Diego Augusto (conta proprietário
-- diegosantanaeel@) para HELCIO DE AVILA MENDONÇA. Instalações derivam o dono da planta.
BEGIN;
UPDATE plantas SET proprietario_id = 'zsblvz4ec9ghiof2wdup56wji5', updated_at = now()
WHERE id = 'cmx67mawv31cijqrz9a0aqltb' AND proprietario_id = 'e908eeca93ae4a1ea2ded9ad33';
SELECT p.nome, u.nome AS proprietario, u.email FROM plantas p JOIN usuarios u ON u.id = p.proprietario_id
WHERE p.id = 'cmx67mawv31cijqrz9a0aqltb';
COMMIT;
