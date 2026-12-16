-- 1) Catálogo ABB Emax 2: o bit 8 do status 40 é o modo Local/Remote de ESCRITA do Ekip (parâmetros e
--    comandos Modbus), NÃO a seletora de comando do painel. Publicado como sel_local/sel_remoto, a ficha
--    do DJ bloquearia Abrir/Fechar ("Modo local") e o histórico criaria eventos falsos de Local/Remoto —
--    mesmo com o comando indo pelos bornes X3 (relés da TON), que não dependem disso.
--    Vira só informativo: ekip_remoto (1 = Ekip em Remote).
UPDATE iot_device_modelos
   SET mapeamento = jsonb_set(
         mapeamento #- '{ai_map,sel_local}' #- '{ai_map,sel_remoto}',
         '{ai_map,ekip_remoto}', '{"block": 1, "offset": 0, "bit": 8, "dataType": "BIT", "mode": "last"}'::jsonb),
       updated_at = now()
 WHERE id = 'iot_modelo_abbemax2_______';

-- 2) UFV SOLAR POWER: sensores do trafo (TR-02, QGBT AJEL pág. 8) nas entradas da TON3.
--    Contato NF livre 21-22 dos relés auxiliares 8KA1/2/3 → BI1/2/3. Normal = NF fechado (BI=1);
--    alarme = relé atrai, NF abre (BI=0) → invertido=true (ponto = 1 em alarme). Fio partido também alarma.
INSERT INTO equipamento_pontos (id, equipamento_id, tipo, nome, ordem, ativo, created_at, updated_at) VALUES
  ('trsp02pt0leobaixo000000001', 'cmhcg1w27000ejqo84gbjeyty', 'status', 'Nível de óleo baixo',   0, true, now(), now()),
  ('trsp02pt0tempalta000000002', 'cmhcg1w27000ejqo84gbjeyty', 'status', 'Temperatura alta',      1, true, now(), now()),
  ('trsp02pt0pressaoalta000003', 'cmhcg1w27000ejqo84gbjeyty', 'status', 'Pressão alta',          2, true, now(), now());

INSERT INTO ton_bi (id, ton_id, bi_numero, equipamento_ponto_id, invertido, ativo) VALUES
  (substr(md5(random()::text), 1, 26), 'dd6425c80463c4e0a3230045a9', 1, 'trsp02pt0leobaixo000000001', true, true),
  (substr(md5(random()::text), 1, 26), 'dd6425c80463c4e0a3230045a9', 2, 'trsp02pt0tempalta000000002', true, true),
  (substr(md5(random()::text), 1, 26), 'dd6425c80463c4e0a3230045a9', 3, 'trsp02pt0pressaoalta000003', true, true);

-- Espelho (o que resyncTonCanais('ton_bi') faz).
DELETE FROM iot_vinculos WHERE fonte_tipo = 'ton_bi' AND fonte_equipamento_id = 'dd6425c80463c4e0a3230045a9';
INSERT INTO iot_vinculos (id, equipamento_ponto_id, fonte_tipo, fonte_equipamento_id, canal, params, ativo, origem)
SELECT substr(md5(random()::text), 1, 26), b.equipamento_ponto_id, 'ton_bi', b.ton_id, b.bi_numero,
       jsonb_build_object('invertido', b.invertido), b.ativo, 'mirror'
  FROM ton_bi b WHERE b.ton_id = 'dd6425c80463c4e0a3230045a9' AND b.deleted_at IS NULL AND b.equipamento_ponto_id IS NOT NULL;
