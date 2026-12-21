-- NEXON-250 — pontos por equipamento: Medição, Comandos, Estados e origem do aviso de Operação.
--
-- equipamento_pontos.parametro: limite do alarme (geração abaixo de X %, veículo conectado há X min) e,
-- em comando, o prazo do retorno em segundos. O tipo 'operacao' é comando ou estado que o NexON executa
-- ou calcula sem saída nem entrada própria (pivô: Ligar, Irrigando…); fica fora da automação, que
-- procura 'comando' e 'status' pelo nome.
-- regras_notificacao.origens: de onde vem o comando ou estado que avisa.
--
-- Não marca nada em equipamento já cadastrado: os grupos novos começam desmarcados.
-- Rodar ANTES do deploy. Idempotente. Rollback:
--   ALTER TABLE regras_notificacao DROP COLUMN IF EXISTS origens;
--   DELETE FROM equipamento_pontos WHERE tipo = 'operacao';
--   ALTER TABLE equipamento_pontos DROP CONSTRAINT IF EXISTS equipamento_pontos_operacao_chk;
--   ALTER TABLE equipamento_pontos DROP COLUMN IF EXISTS parametro;
BEGIN;

ALTER TABLE equipamento_pontos ADD COLUMN IF NOT EXISTS parametro numeric(10,2);

ALTER TABLE equipamento_pontos DROP CONSTRAINT IF EXISTS equipamento_pontos_operacao_chk;
ALTER TABLE equipamento_pontos ADD CONSTRAINT equipamento_pontos_operacao_chk
  CHECK (tipo <> 'operacao' OR (evento IS NOT NULL AND evento IN ('comando', 'estado')));

ALTER TABLE regras_notificacao ADD COLUMN IF NOT EXISTS origens text[] NOT NULL
  DEFAULT ARRAY['pessoas', 'agendamento', 'sistema', 'painel'];

COMMIT;
