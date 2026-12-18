-- Configuração de bomba remota já enviada a cada TON de pivô (`pivo bomba <args>`).
-- Antes ficava só em memória: todo restart da API reenviava a config no Ligar seguinte,
-- e pelo LoRa esse passo extra falhava (Pivô 11, 17/12/2026).
CREATE TABLE IF NOT EXISTS pivo_ton_bomba_enviada (
  ton_id     char(26)    PRIMARY KEY,
  args       text        NOT NULL,
  enviado_em timestamptz NOT NULL DEFAULT now()
);
