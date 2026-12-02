-- Sungrow SG250HX-20 (250 kW, 6 MPPT / 24 strings).
-- Protocolo Modbus Sungrow é único para a linha string (input regs 5000+, strings 7013+):
-- copia o mapa validado da SG333HX e tira MPPT 7-12 (a -20 só tem 6 MPPTs).
-- O bloco 5120-5154 continua lido (bus voltage + PID moram nele).
INSERT INTO iot_device_modelos (id, tipo_id, fabricante, modelo, protocolo, connection_note, mapeamento)
SELECT substr(replace(gen_random_uuid()::text, '-', ''), 1, 26), tipo_id, 'Sungrow', 'SG250HX-20', protocolo,
       'RS485 direto (9600 8N1) ou TCP via WiNet-S/Logger. 6 MPPTs / 24 strings.',
       jsonb_set(jsonb_set(jsonb_set(jsonb_set(
         mapeamento,
         '{ai_map}', (mapeamento->'ai_map') - 'mppt7_voltage' - 'mppt8_voltage' - 'mppt9_voltage'
                                           - 'mppt10_voltage' - 'mppt11_voltage' - 'mppt12_voltage'),
         '{num_mppts}', '6'),
         '{catalog_id}', '"sungrow-sg250hx-20"'),
         '{ai_blocks,3,label}', '"Regs 5120-5154: bus voltage, PID"')
FROM iot_device_modelos
WHERE fabricante = 'Sungrow' AND modelo = 'SG333HX'
ON CONFLICT (fabricante, modelo) DO NOTHING;
