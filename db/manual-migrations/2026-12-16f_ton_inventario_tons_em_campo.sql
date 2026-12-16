-- TONs instaladas e enviando (iot_dispositivos_online, última mensagem ≤ 2 min em 16/12/2026 ~20:30 UTC,
-- fora bancada/TESTE) que NÃO estavam na lista importada do mac-scanner (SN 1–30).
-- Seguem a sequência a partir de 31. Tipo/versão = modelo do componente no diagrama IoT.
-- (Já cadastradas e conferidas: 28:37:2F:9D:5D:10=1, 98:A3:16:EB:3C:88=2, 28:37:2F:9D:8D:B8=5, 98:A3:16:EB:34:FC=10.)
INSERT INTO ton_inventario (seq, tipo, versao, mac, observacao) VALUES
  (31, 1, 'V1', '80:B5:4E:D2:DD:20', 'Em campo: AUPUS/GO/AUPUSII/UFV_AUPUSII'),
  (32, 4, 'V1', '28:37:2F:9D:8C:5C', 'Em campo: OLI/GO/CHIMARRAO/BOMBAS, satélite TON4-1'),
  (33, 4, 'V1', '28:37:2F:9D:82:C0', 'Em campo: OLI/GO/CHIMARRAO/BOMBAS, satélite TON4-3'),
  (34, 4, 'V2', '98:A3:16:EB:E1:A0', 'Em campo: OLI/GO/CHIMARRAO/BOMBAS, satélite TON4v2'),
  (35, 1, 'V1', '98:A3:16:EB:11:8C', 'Em campo: OLI/GO/CHIMARRAO_SECADOR/UFV'),
  (36, 1, 'V1', '98:A3:16:EB:2E:3C', 'Em campo: OLI/GO/CHIMARRAO_UBS/UFV'),
  (37, 1, 'V1', '98:A3:16:EB:34:F8', 'Em campo: OLI/GO/NSA/BOMBAS'),
  (38, 1, 'V1', '98:A3:16:EB:3A:EC', 'Em campo: OLI/GO/NSA/UFV')
ON CONFLICT DO NOTHING;
