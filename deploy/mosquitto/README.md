# Broker MQTT (Mosquitto da aupus-nexon): usuário por TON e ACL — NEXON-208

Arquitetura e motivo: ADR 0010 (`docs/adr/` da pasta Aupus).

## Como funciona

- A API gera usuário (`ton-<id do equipamento>`) e senha da TON na primeira compilação do
  firmware (OTA ou USB) e grava no `config.h` (`MQTT_USER`/`MQTT_PASS`). Senha cifrada em
  `mqtt_credenciais` (chave `MQTT_CRED_SECRET`), hash `$7$` ao lado.
- O OTA só sai depois que o broker aceita a senha nova (a API testa a conexão por até 2,5 min).
- No broker, `sync.py` (timer de 1 min) busca `GET /api/v1/mqtt/broker/credenciais` com
  `X-Broker-Token` e monta `passwd` e `acl` em `/etc/mosquitto/nexon/` a partir de
  `passwd.base` (usuário `root` da API) e `acl.base` (regra dos anônimos + API). Falhou a busca
  ou veio dado fora do padrão: não mexe em nada.
- Cada TON só lê e escreve em `<tópico base>/#` (e no tópico anterior, se trocou).
- O firmware tenta a senha; se o broker recusar, entra anônimo enquanto o anônimo existir.

## Instalação no servidor do broker (feito em 14/12/2026)

```bash
install -o root -g root -m 700 sync.py /usr/local/sbin/nexon-mqtt-sync
install -m 644 nexon-mqtt-sync.service nexon-mqtt-sync.timer /etc/systemd/system/
# /etc/nexon-mqtt-sync.env (root, 600): NEXON_API_URL=... e MQTT_BROKER_SYNC_TOKEN=... (o mesmo do .env da API)
# /etc/mosquitto/nexon: pasta root:mosquitto 750; passwd/acl/*.base mosquitto:mosquitto 600
# (o Mosquitto avisa se dono/grupo não forem ele; a pasta do root impede troca por link)
systemctl daemon-reload && systemctl enable --now nexon-mqtt-sync.timer
journalctl -u nexon-mqtt-sync -n 20 --no-pager
```

## Quem ainda entra anônimo

```bash
grep "New client connected" /var/log/mosquitto/mosquitto.log | grep -v ", u'" | grep -oE "as [^ ]+" | sort | uniq -c
```

## Fechar o anônimo (só depois que todas as TONs entrarem com usuário)

0. Trocar a senha de todas as TONs (as da transição passaram por `<base>/ota/cmd`, que o anônimo
   lê, e o .bin ficou público por até 6 h). Exige credencial "pendente" (senha nova só vai para o
   broker depois que a TON confirma o OTA): ainda não existe, ver card de fechamento.
1. `acl.base`: apagar as linhas antes de `user root` (regra dos anônimos).
2. `conf.d/default.conf`: `allow_anonymous false` no listener 1883 e no 8883.
3. `.env` da API: `MQTT_EXIGE_CREDENCIAL=true` (firmware sem usuário passa a ser recusado).
4. `systemctl reload mosquitto` e conferir de fora: `mosquitto_sub -h <broker> -t '#'` precisa dar `not authorised`.

Antes disso, dar usuário a quem não é TON: inversores `INV-xxxx` (datalogger de terceiro),
clientes `go` e `2`, `aupus-staging-ponte-*` e o firmware de bancada (`AUPUS_TESTE/#`).
