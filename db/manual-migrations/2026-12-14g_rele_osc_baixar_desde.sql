-- Oscilografia: marco "baixar a partir de" por relé. Gravações da lista mais antigas que o marco
-- não viram linha nova (só as que já existem seguem). GYN COMERCIO: coleta a partir do acerto do
-- relógio (14/12 16:40, hora do relé); do passivo, só os 2 trips importantes (idx 72 = 78+86 de
-- 14/12 15:18; idx 59 = 59 de 13/12 11:15). Pedido do usuário em 14/12.
CREATE TABLE IF NOT EXISTS rele_oscilografia_config (
  rele_equipamento_id bpchar PRIMARY KEY,
  baixar_desde timestamp NULL,
  updated_at timestamp NOT NULL DEFAULT now()
);
INSERT INTO rele_oscilografia_config (rele_equipamento_id, baixar_desde)
VALUES ('06b80040fe35735e4fe711396f', '2026-12-14 16:40:00')
ON CONFLICT (rele_equipamento_id) DO UPDATE SET baixar_desde = EXCLUDED.baixar_desde, updated_at = now();
DELETE FROM rele_oscilografias
 WHERE rele_equipamento_id = '06b80040fe35735e4fe711396f'
   AND status IN ('pendente', 'baixando', 'erro')
   AND idx NOT IN (72, 59);
UPDATE rele_oscilografias SET status = 'pendente', tentativas = 0, erro = NULL, updated_at = now()
 WHERE rele_equipamento_id = '06b80040fe35735e4fe711396f' AND idx IN (72, 59) AND status <> 'completa';
