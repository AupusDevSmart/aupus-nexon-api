-- NEXON-208 (14/12/2026): usuário e senha MQTT próprios de cada TON.
-- A API gera na primeira compilação do firmware da TON e grava no config.h; o broker
-- (aupus-nexon) busca usuário + hash + tópico em GET /mqtt/broker/credenciais a cada minuto
-- e monta passwd e ACL (a TON só lê/escreve em <topico_base>/#).
-- senha_cifrada: AES-256-GCM com MQTT_CRED_SECRET (só a API decifra, para recompilar).
-- senha_hash: formato $7$ do mosquitto_passwd (é o que vai para o broker).
-- Idempotente.
BEGIN;

CREATE TABLE IF NOT EXISTS mqtt_credenciais (
  equipamento_id  char(26)     PRIMARY KEY REFERENCES equipamentos(id) ON DELETE CASCADE,
  usuario         varchar(64)  NOT NULL UNIQUE,
  senha_cifrada   text         NOT NULL,
  senha_hash      text         NOT NULL,
  topico_base     varchar(200) NOT NULL,
  topico_anterior varchar(200),
  criado_em       timestamptz  NOT NULL DEFAULT now(),
  atualizado_em   timestamptz  NOT NULL DEFAULT now(),
  revogado_em     timestamptz,
  CONSTRAINT mqtt_credenciais_usuario_chk CHECK (usuario ~ '^ton-[0-9a-z]{6,40}$')
);

COMMENT ON TABLE mqtt_credenciais IS 'NEXON-208: usuário MQTT por TON (senha cifrada + hash do Mosquitto). Ver deploy/mosquitto/README.md';

COMMIT;
