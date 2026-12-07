-- 07/12: e-mail do Helcio cadastrado errado (elciodeavila@) → helciodeavila@gmail.com.
-- Busca em todas as colunas texto: só usuarios.email (+ 1 linha de auditoria_acessos, histórico, não mexe).
BEGIN;
UPDATE usuarios SET email = 'helciodeavila@gmail.com', updated_at = now()
WHERE id = 'zsblvz4ec9ghiof2wdup56wji5' AND email = 'elciodeavila@gmail.com';
SELECT TRIM(id) AS id, nome, email FROM usuarios WHERE id = 'zsblvz4ec9ghiof2wdup56wji5';
COMMIT;
