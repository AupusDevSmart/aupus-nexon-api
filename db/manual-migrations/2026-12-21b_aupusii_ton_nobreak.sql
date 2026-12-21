-- Aupus II: a TON (MAC 80:B5:4E:D2:DD:20) tem nobreak (confirmado pelo usuário em 21/12/2026).
-- Necessário para o NexON aceitar aviso de falta de energia dela.
UPDATE equipamentos SET tem_nobreak = true, updated_at = now()
 WHERE TRIM(id) = 'cmoj2wbqc00b7jqcduxgw1ueh' AND UPPER(TRIM(mac_address)) = '80:B5:4E:D2:DD:20';
