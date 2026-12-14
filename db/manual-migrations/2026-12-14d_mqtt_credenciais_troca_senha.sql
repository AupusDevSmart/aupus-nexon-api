-- NEXON-222 (14/12/2026): troca de senha MQTT da TON sem derrubar a TON.
-- Pedida a troca (troca_pedida_em), a próxima compilação do firmware gera uma credencial
-- PENDENTE: usuário novo (`ton-<id>g<n>`) e senha nova. O broker passa a aceitar as duas
-- (mesma ACL); o firmware novo sai com a pendente. Quando a TON volta anunciando a versão
-- gravada (OTA confirmado), a pendente vira a atual e a antiga sai do broker.
-- Idempotente.
BEGIN;

ALTER TABLE mqtt_credenciais
  ADD COLUMN IF NOT EXISTS geracao                integer     NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS troca_pedida_em        timestamptz,
  ADD COLUMN IF NOT EXISTS pendente_usuario       varchar(64),
  ADD COLUMN IF NOT EXISTS pendente_senha_cifrada text,
  ADD COLUMN IF NOT EXISTS pendente_hash          text,
  ADD COLUMN IF NOT EXISTS pendente_desde         timestamptz,
  ADD COLUMN IF NOT EXISTS trocada_em             timestamptz;

DO $$ BEGIN
  ALTER TABLE mqtt_credenciais ADD CONSTRAINT mqtt_credenciais_pendente_usuario_chk
    CHECK (pendente_usuario IS NULL OR pendente_usuario ~ '^ton-[0-9a-z]{6,40}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS mqtt_credenciais_pendente_usuario_key
  ON mqtt_credenciais (pendente_usuario) WHERE pendente_usuario IS NOT NULL;

COMMENT ON COLUMN mqtt_credenciais.troca_pedida_em IS 'NEXON-222: troca de senha pedida; a próxima compilação gera a credencial pendente';
COMMENT ON COLUMN mqtt_credenciais.pendente_usuario IS 'NEXON-222: usuário novo aceito pelo broker junto do atual até o OTA ser confirmado';

COMMIT;
