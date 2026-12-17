-- NEXON-230: análise do trip. Cadastro do IED (relé) para a oscilografia e metadados por gravação.
-- O bruto do relé (`rele_oscilografias.dados`) NÃO muda: zero, linha do tempo e reescala ficam em
-- `metadados`. Contrato em docs/OSCILOGRAFIAS.md (seção «Análise do trip»).
BEGIN;

CREATE TABLE IF NOT EXISTS rele_oscilografia_config (
  rele_equipamento_id bpchar PRIMARY KEY,
  baixar_desde timestamp NULL,
  updated_at timestamp NOT NULL DEFAULT now()
);

ALTER TABLE rele_oscilografia_config
  ADD COLUMN IF NOT EXISTS mapa_digitais jsonb NULL,
  ADD COLUMN IF NOT EXISTS rtp_real numeric NULL,
  ADD COLUMN IF NOT EXISTS rtc_real numeric NULL,
  ADD COLUMN IF NOT EXISTS tensao_nominal_kv numeric NULL,
  ADD COLUMN IF NOT EXISTS ajuste_78_graus numeric NULL,
  ADD COLUMN IF NOT EXISTS atualizado_por bpchar NULL;

COMMENT ON COLUMN rele_oscilografia_config.mapa_digitais IS 'NEXON-230: mapa de canais digitais da oscilografia [{canal, ponto, descricao, tipo, funcao, fase, contato, nome_curto, cor}]; vazio = template do modelo';
COMMENT ON COLUMN rele_oscilografia_config.rtp_real IS 'NEXON-230: RTP real da instalação (reescala a oscilografia se o relé usou outra)';
COMMENT ON COLUMN rele_oscilografia_config.rtc_real IS 'NEXON-230: RTC real da instalação';
COMMENT ON COLUMN rele_oscilografia_config.tensao_nominal_kv IS 'NEXON-230: tensão nominal fase-fase (kV), aviso de RTP errada';
COMMENT ON COLUMN rele_oscilografia_config.ajuste_78_graus IS 'NEXON-230: ajuste do salto vetorial (78) no relé, em graus';

ALTER TABLE rele_oscilografias ADD COLUMN IF NOT EXISTS metadados jsonb NULL;
COMMENT ON COLUMN rele_oscilografias.metadados IS 'NEXON-230: {analise (zero, eventos, salto, avisos), chave, reescala}; o bruto em dados fica como veio do relé';

COMMIT;
