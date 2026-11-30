-- ============================================================================
-- NEXON-152 — Usuários por conta (ADR 0008). Idempotente; rodar ANTES do
-- deploy da API.
--
-- Conta = cliente da Aupus (fazenda, condomínio). O titular (super usuário) é
-- o proprietário; as plantas da conta são as plantas do titular
-- (plantas.proprietario_id = contas.titular_id).
--
-- 1. Papéis novos: admin_conta (Administrador da conta, alocado em plantas) e
--    morador (só a própria recarga). admin_conta recebe as permissões do
--    proprietário; o escopo (plantas alocadas) fica no código.
-- 2. Tabelas: contas, conta_usuarios (membros), conta_admin_plantas.
-- 3. Migração: 1 conta por proprietário ativo; operadores dos vínculos ativos
--    e moradores com usuário viram membros da conta do dono da planta.
--
-- ROLLBACK:
--   DROP TABLE IF EXISTS conta_admin_plantas, conta_usuarios, contas;
--   (papéis: devolver os usuários admin_conta/morador a outro papel em
--    model_has_roles/usuarios.role e então
--    DELETE FROM roles WHERE name IN ('admin_conta','morador');)
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Papéis
-- ---------------------------------------------------------------------------
INSERT INTO roles (name, guard_name, created_at, updated_at)
SELECT n, 'api', now(), now()
FROM unnest(ARRAY['admin_conta', 'morador']) n
WHERE NOT EXISTS (SELECT 1 FROM roles r WHERE r.name = n AND r.guard_name = 'api');

-- Administrador da conta: as mesmas permissões do proprietário.
INSERT INTO role_has_permissions (permission_id, role_id)
SELECT rhp.permission_id, ra.id
FROM role_has_permissions rhp
JOIN roles rprop ON rprop.id = rhp.role_id AND rprop.name = 'proprietario' AND rprop.guard_name = 'api'
JOIN roles ra ON ra.name = 'admin_conta' AND ra.guard_name = 'api'
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Tabelas
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS contas (
  id           char(26)     PRIMARY KEY DEFAULT substr(md5(random()::text || clock_timestamp()::text), 1, 26),
  nome         varchar(200) NOT NULL,
  documento    varchar(20),
  -- Super usuário da conta (papel proprietario). As plantas dele são as da conta.
  titular_id   char(26)     NOT NULL REFERENCES usuarios(id),
  ativo        boolean      NOT NULL DEFAULT true,
  criado_por   char(26),
  created_at   timestamp    NOT NULL DEFAULT now(),
  updated_at   timestamp    NOT NULL DEFAULT now(),
  removido_em  timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS contas_titular_ativo_uq ON contas (titular_id) WHERE removido_em IS NULL;

CREATE TABLE IF NOT EXISTS conta_usuarios (
  id           char(26)     PRIMARY KEY DEFAULT substr(md5(random()::text || clock_timestamp()::text), 1, 26),
  conta_id     char(26)     NOT NULL REFERENCES contas(id),
  usuario_id   char(26)     NOT NULL REFERENCES usuarios(id),
  papel        varchar(20)  NOT NULL CHECK (papel IN ('titular', 'admin', 'operador', 'morador')),
  criado_por   char(26),
  created_at   timestamp    NOT NULL DEFAULT now(),
  removido_em  timestamp,
  removido_por char(26)
);
CREATE UNIQUE INDEX IF NOT EXISTS conta_usuarios_ativo_uq ON conta_usuarios (conta_id, usuario_id) WHERE removido_em IS NULL;
CREATE INDEX IF NOT EXISTS conta_usuarios_usuario_idx ON conta_usuarios (usuario_id) WHERE removido_em IS NULL;

-- Plantas em que cada Administrador da conta atua.
CREATE TABLE IF NOT EXISTS conta_admin_plantas (
  conta_id     char(26)     NOT NULL REFERENCES contas(id),
  usuario_id   char(26)     NOT NULL REFERENCES usuarios(id),
  planta_id    char(26)     NOT NULL,
  criado_por   char(26),
  created_at   timestamp    NOT NULL DEFAULT now(),
  PRIMARY KEY (conta_id, usuario_id, planta_id)
);
CREATE INDEX IF NOT EXISTS conta_admin_plantas_usuario_idx ON conta_admin_plantas (usuario_id);

-- ---------------------------------------------------------------------------
-- 3. Migração dos usuários de hoje
-- ---------------------------------------------------------------------------
-- 3a. Uma conta por proprietário ativo (papel na coluna role OU em model_has_roles).
WITH props AS (
  SELECT u.id, u.nome, u.cpf_cnpj, u.created_by
  FROM usuarios u
  WHERE u.deleted_at IS NULL
    AND (
      lower(coalesce(u.role, '')) IN ('proprietario', 'propietario')
      OR EXISTS (
        SELECT 1 FROM model_has_roles mr JOIN roles r ON r.id = mr.role_id
        WHERE mr.model_id = u.id AND r.name IN ('proprietario', 'propietario')
      )
    )
    -- Aupus (admin/analista) nunca vira titular, mesmo com papel duplicado.
    AND lower(coalesce(u.role, '')) NOT IN ('super_admin', 'admin', 'analista', 'analista_automacao', 'analista_operacao', 'gerente')
)
INSERT INTO contas (nome, documento, titular_id, criado_por)
SELECT p.nome, left(p.cpf_cnpj, 20), p.id, p.created_by
FROM props p
WHERE NOT EXISTS (SELECT 1 FROM contas c WHERE c.titular_id = p.id AND c.removido_em IS NULL);

-- 3b. Titular como membro.
INSERT INTO conta_usuarios (conta_id, usuario_id, papel, criado_por)
SELECT c.id, c.titular_id, 'titular', c.criado_por
FROM contas c
WHERE c.removido_em IS NULL
  AND NOT EXISTS (SELECT 1 FROM conta_usuarios m WHERE m.conta_id = c.id AND m.usuario_id = c.titular_id AND m.removido_em IS NULL);

-- 3c. Operadores dos vínculos ativos (um operador pode estar em várias contas).
INSERT INTO conta_usuarios (conta_id, usuario_id, papel, criado_por)
SELECT DISTINCT c.id, v.operador_id, 'operador', v.criado_por
FROM operador_vinculos v
JOIN contas c ON c.titular_id = v.proprietario_id AND c.removido_em IS NULL
JOIN usuarios u ON u.id = v.operador_id AND u.deleted_at IS NULL
WHERE v.removido_em IS NULL
  AND NOT EXISTS (SELECT 1 FROM conta_usuarios m WHERE m.conta_id = c.id AND m.usuario_id = v.operador_id AND m.removido_em IS NULL);

-- 3d. Moradores com usuário, na conta do dono da planta do carregador.
INSERT INTO conta_usuarios (conta_id, usuario_id, papel)
SELECT DISTINCT c.id, mo.usuario_id, 'morador'
FROM moradores mo
JOIN plantas p ON TRIM(p.id) = TRIM(mo.planta_id) AND p.deleted_at IS NULL
JOIN contas c ON c.titular_id = p.proprietario_id AND c.removido_em IS NULL
JOIN usuarios u ON u.id = mo.usuario_id AND u.deleted_at IS NULL
WHERE mo.deleted_at IS NULL AND mo.usuario_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM conta_usuarios m WHERE m.conta_id = c.id AND m.usuario_id = mo.usuario_id AND m.removido_em IS NULL);

COMMIT;
