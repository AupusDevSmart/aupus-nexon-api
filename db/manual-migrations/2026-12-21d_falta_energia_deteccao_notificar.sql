-- Detecção de falta de energia: aviso às pessoas escolhidas (Configurações › Notificações, eventos
-- falta_energia / falta_fase / dj_caido). Nasce DESLIGADO (notificar = false) até o teste aprovado.
ALTER TABLE falta_energia_regra_unidade ADD COLUMN IF NOT EXISTS notificar boolean NOT NULL DEFAULT false;
ALTER TABLE falta_energia_deteccoes ADD COLUMN IF NOT EXISTS notificado_em timestamp(0);
ALTER TABLE falta_energia_deteccoes ADD COLUMN IF NOT EXISTS retorno_notificado_em timestamp(0);
