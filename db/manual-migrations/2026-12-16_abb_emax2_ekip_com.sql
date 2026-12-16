-- ABB SACE Emax 2 (disjuntor BT com relé Ekip) via módulo Ekip Com Modbus RTU.
-- Fonte: 1SDH001140R0001 rev J "System Interface Emax 2" + planilha "System Interface Emax2 Map-J.xlsx" (aba Modbus).
-- Doc do cadastro: AupusNexOn/docs/IOT-ABB-EMAX2-CADASTRO.md
--
-- Cadastrado como TIPO rele_protecao (mesmo do URP6000): publica dj_aberto/dj_fechado/sel_local/sel_remoto,
-- então o vínculo com o DJ do unifilar, o histórico do DJ e os botões Abrir/Fechar funcionam sem código novo.
--
-- Leitura: só FC04 (input registers). Endereços = coluna "Modbus Address (DEC)" da planilha (protocolo, base 0).
-- 32 bits = palavra BAIXA primeiro (low_first). Medidas "Legacy" (inteiros com escala fixa).
-- Comando: FC16 no registrador 0, 2 palavras [tipo, parâmetro=0]: 7 = ABRIR, 8 = FECHAR, 1 = TRIP RESET.
--   Só executa com o disjuntor em REMOTO (status 40 bit 8 = 1); em LOCAL responde exceção 06.
-- Sentinelas "medida indisponível" (0xFFFF / 0x7FFF / 2^32-1) não são filtradas no firmware:
--   sem o módulo Ekip Measuring as tensões/potências aparecem absurdas (ex.: 6553,5 V).
INSERT INTO iot_device_modelos (id, tipo_id, fabricante, modelo, protocolo, connection_note, mapeamento, created_at, updated_at)
SELECT 'iot_modelo_abbemax2_______', t.id, 'ABB', 'Emax 2 (Ekip Com Modbus RTU)', 'rtu',
  'Ekip Com Modbus RTU. Padrão de fábrica 19200 8E1 end. 247 — a TON só fala 8N1/8N2: no Ekip (Ekip Connect ou display) mudar a PARIDADE p/ None e conferir baud/endereço. Comandos (abrir/fechar/reset) só com o disjuntor em REMOTO.',
  $json${
  "catalog_id": "abb-emax2",
  "word_order": "low_first",
  "ai_blocks": [
    {"func": 4, "start": 20,  "count": 6,  "label": "20-25: estatística (desgaste do contato, nº manobras/aberturas/trips)"},
    {"func": 4, "start": 40,  "count": 13, "label": "40-52: status global + trips 1/2/3 (bits)"},
    {"func": 4, "start": 100, "count": 8,  "label": "100-107: correntes L1/L2/L3/Ne (U32 ×0,1 A)"},
    {"func": 4, "start": 150, "count": 7,  "label": "150-156: tensões V1-V3 e V12/V23/V31 (×0,1 V)"},
    {"func": 4, "start": 200, "count": 24, "label": "200-223: potências P/Q/S por fase e total (S32 ×0,1 kW/kvar/kVA)"},
    {"func": 4, "start": 250, "count": 5,  "label": "250-254: FP L1/L2/L3/total (×0,001) e frequência (×0,01 Hz)"},
    {"func": 4, "start": 300, "count": 12, "label": "300-311: energias ativa/reativa +/−/total (S32 kWh/kvarh)"}
  ],
  "ai_map": {
    "desgaste_contato": {"block": 0, "offset": 0, "scale": 650, "dataType": "U16", "mode": "last"},
    "n_manobras":       {"block": 0, "offset": 1, "scale": 1, "dataType": "U16", "mode": "last"},
    "n_aberturas_cmd":  {"block": 0, "offset": 2, "scale": 1, "dataType": "U16", "mode": "last"},
    "n_trips":          {"block": 0, "offset": 3, "scale": 1, "dataType": "U16", "mode": "last"},
    "n_trips_falha":    {"block": 0, "offset": 4, "scale": 1, "dataType": "U16", "mode": "last"},

    "dj_fechado":       {"block": 1, "offset": 0, "bit": 0, "dataType": "BIT", "mode": "last"},
    "dj_inserido":      {"block": 1, "offset": 0, "bit": 1, "dataType": "BIT", "mode": "last"},
    "dj_teste":         {"block": 1, "offset": 0, "bit": 2, "dataType": "BIT", "mode": "last"},
    "dj_trip":          {"block": 1, "offset": 0, "bit": 3, "dataType": "BIT", "mode": "last"},
    "pronto_fechar":    {"block": 1, "offset": 0, "bit": 4, "dataType": "BIT", "mode": "last"},
    "dj_aberto":        {"block": 1, "offset": 0, "bit": 6, "dataType": "BIT", "mode": "last"},
    "falha_trip_cmd":   {"block": 1, "offset": 0, "bit": 7, "dataType": "BIT", "mode": "last"},
    "sel_remoto":       {"block": 1, "offset": 0, "bit": 8, "dataType": "BIT", "mode": "last"},
    "sel_local":        {"block": 1, "offset": 0, "bit": 8, "invert": true, "dataType": "BIT", "mode": "last"},
    "alerta":           {"block": 1, "offset": 0, "bit": 9, "dataType": "BIT", "mode": "last"},
    "alarme":           {"block": 1, "offset": 0, "bit": 10, "dataType": "BIT", "mode": "last"},
    "trip_ativo":       {"block": 1, "offset": 0, "bit": 12, "dataType": "BIT", "mode": "last"},

    "f49_L":            {"block": 1, "offset": 10, "bit": 0, "dataType": "BIT", "mode": "last"},
    "f51_S":            {"block": 1, "offset": 10, "bit": 1, "dataType": "BIT", "mode": "last"},
    "f50_I":            {"block": 1, "offset": 10, "bit": 2, "dataType": "BIT", "mode": "last"},
    "f51G":             {"block": 1, "offset": 10, "bit": 3, "dataType": "BIT", "mode": "last"},
    "f50_Iinst":        {"block": 1, "offset": 10, "bit": 4, "dataType": "BIT", "mode": "last"},
    "f47_IU":           {"block": 1, "offset": 10, "bit": 6, "dataType": "BIT", "mode": "last"},
    "f27":              {"block": 1, "offset": 10, "bit": 12, "dataType": "BIT", "mode": "last"},
    "f59":              {"block": 1, "offset": 10, "bit": 13, "dataType": "BIT", "mode": "last"},
    "f51_S2":           {"block": 1, "offset": 10, "bit": 14, "dataType": "BIT", "mode": "last"},
    "f51G_ext":         {"block": 1, "offset": 10, "bit": 15, "dataType": "BIT", "mode": "last"},
    "f67":              {"block": 1, "offset": 11, "bit": 0, "dataType": "BIT", "mode": "last"},
    "f32":              {"block": 1, "offset": 11, "bit": 3, "dataType": "BIT", "mode": "last"},
    "f81u":             {"block": 1, "offset": 11, "bit": 4, "dataType": "BIT", "mode": "last"},
    "f81o":             {"block": 1, "offset": 11, "bit": 5, "dataType": "BIT", "mode": "last"},
    "trip_entrada_ext": {"block": 1, "offset": 11, "bit": 8, "dataType": "BIT", "mode": "last"},
    "f27_2":            {"block": 1, "offset": 12, "bit": 7, "dataType": "BIT", "mode": "last"},
    "f59_2":            {"block": 1, "offset": 12, "bit": 8, "dataType": "BIT", "mode": "last"},
    "f81u_2":           {"block": 1, "offset": 12, "bit": 9, "dataType": "BIT", "mode": "last"},
    "f81o_2":           {"block": 1, "offset": 12, "bit": 10, "dataType": "BIT", "mode": "last"},

    "ia":  {"block": 2, "offset": 0, "scale": 10, "dataType": "U32", "mode": "avg"},
    "ib":  {"block": 2, "offset": 2, "scale": 10, "dataType": "U32", "mode": "avg"},
    "ic":  {"block": 2, "offset": 4, "scale": 10, "dataType": "U32", "mode": "avg"},
    "in":  {"block": 2, "offset": 6, "scale": 10, "dataType": "U32", "mode": "avg"},

    "va":  {"block": 3, "offset": 0, "scale": 10, "dataType": "U16", "mode": "avg"},
    "vb":  {"block": 3, "offset": 1, "scale": 10, "dataType": "U16", "mode": "avg"},
    "vc":  {"block": 3, "offset": 2, "scale": 10, "dataType": "U16", "mode": "avg"},
    "vab": {"block": 3, "offset": 4, "scale": 10, "dataType": "U16", "mode": "avg"},
    "vbc": {"block": 3, "offset": 5, "scale": 10, "dataType": "U16", "mode": "avg"},
    "vca": {"block": 3, "offset": 6, "scale": 10, "dataType": "U16", "mode": "avg"},

    "pa_total":  {"block": 4, "offset": 6,  "scale": 0.01, "dataType": "S32", "mode": "avg"},
    "pr_total":  {"block": 4, "offset": 14, "scale": 0.01, "dataType": "S32", "mode": "avg"},
    "pap_total": {"block": 4, "offset": 22, "scale": 0.01, "dataType": "S32", "mode": "avg"},

    "cosfi_a":     {"block": 5, "offset": 0, "scale": 1000, "dataType": "S16", "mode": "avg"},
    "cosfi_b":     {"block": 5, "offset": 1, "scale": 1000, "dataType": "S16", "mode": "avg"},
    "cosfi_c":     {"block": 5, "offset": 2, "scale": 1000, "dataType": "S16", "mode": "avg"},
    "cosfi_total": {"block": 5, "offset": 3, "scale": 1000, "dataType": "S16", "mode": "avg"},
    "freq":        {"block": 5, "offset": 4, "scale": 100,  "dataType": "U16", "mode": "avg"},

    "kwh_pos":    {"block": 6, "offset": 0,  "scale": 1, "dataType": "S32", "mode": "last"},
    "kwh_neg":    {"block": 6, "offset": 2,  "scale": 1, "dataType": "S32", "mode": "last"},
    "kwh_total":  {"block": 6, "offset": 4,  "scale": 1, "dataType": "S32", "mode": "last"},
    "kvarh_pos":  {"block": 6, "offset": 6,  "scale": 1, "dataType": "S32", "mode": "last"},
    "kvarh_neg":  {"block": 6, "offset": 8,  "scale": 1, "dataType": "S32", "mode": "last"},
    "kvarh_total":{"block": 6, "offset": 10, "scale": 1, "dataType": "S32", "mode": "last"}
  },
  "bo_outputs": [
    {"id": "abrir",     "func": 16, "register": 0, "values": [7, 0], "label": "Abrir DJ (FC16 reg 0 = 7 · OPEN CB)"},
    {"id": "fechar",    "func": 16, "register": 0, "values": [8, 0], "label": "Fechar DJ (FC16 reg 0 = 8 · CLOSE CB)"},
    {"id": "reset",     "func": 16, "register": 0, "values": [1, 0], "label": "Reset de trip (FC16 reg 0 = 1 · TRIP RESET)"},
    {"id": "reset_sinal","func": 16, "register": 0, "values": [2, 0], "label": "Reset de sinalizações (FC16 reg 0 = 2)"}
  ],
  "bo_map": {
    "cmd_abrir":  {"func": 16, "register": 0, "values": [7, 0]},
    "cmd_fechar": {"func": 16, "register": 0, "values": [8, 0]},
    "cmd_reset":  {"func": 16, "register": 0, "values": [1, 0]}
  }
}$json$::jsonb, now(), now()
FROM iot_device_tipos t WHERE t.codigo = 'rele_protecao'
ON CONFLICT (id) DO UPDATE SET mapeamento = EXCLUDED.mapeamento, modelo = EXCLUDED.modelo,
  connection_note = EXCLUDED.connection_note, tipo_id = EXCLUDED.tipo_id, updated_at = now();
