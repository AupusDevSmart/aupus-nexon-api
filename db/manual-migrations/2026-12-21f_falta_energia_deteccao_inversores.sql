-- Pontos da detecção escolhidos na tela (Configurações › Notificações): inversores usados para a
-- tensão. NULL = todos os inversores da unidade.
ALTER TABLE falta_energia_regra_unidade ADD COLUMN IF NOT EXISTS inversor_ids text[];
