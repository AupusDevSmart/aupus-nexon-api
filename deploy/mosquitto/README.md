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

## Fechar o anônimo (só depois que todas as TONs entrarem com usuário) — NEXON-222, ADR 0014

ACL da TON fica `readwrite <base>/#`: o Mosquitto não tira escrita sem tirar leitura (`deny` bloqueia
as duas) e listar tópico de escrita descartaria telemetria dinâmica em silêncio (ADR 0014).

1. Usuário para quem não é TON, em `passwd.base` + `acl.base` (o sync preserva a base):
   `mosquitto_passwd -b /etc/mosquitto/nexon/passwd.base <usuario> <senha>` e o bloco `user` na `acl.base`.
   - `equipe` (MQTTX da equipe): `topic read #` — comando vai pelo NexON.
   - API de staging/ponte (`aupus-staging-*`): usa o `root`, como prod (`MQTT_USERNAME`/`MQTT_PASSWORD`).
   - Firmware de teste de bancada (`AUPUS_TESTE/#`): precisa ser recompilado com usuário próprio
     (`bancada-teste`, `topic readwrite AUPUS_TESTE/#`) antes do fechamento; sem isso a TON que
     estiver no teste fica fora do ar.
   - `go`, `nmap`, `ONYPHE`, `test`, `iw-*`: varredura da internet, não precisam de usuário.
   - `INV-*` (179.238.89.221, conecta e sai a cada minuto) e `2` (4G): dono a confirmar.
2. `acl.base`: apagar as linhas antes de `user root` (regra dos anônimos).
3. `conf.d/default.conf`: `allow_anonymous false` no listener 1883 e no 8883.
4. `.env` da API: `MQTT_EXIGE_CREDENCIAL=true` (firmware sem usuário passa a ser recusado).
5. `systemctl reload mosquitto` e conferir de fora: `mosquitto_sub -h <broker> -t '#'` precisa dar `not authorised`.

## Troca de senha (depois do fechamento)

As senhas da transição passaram por `<base>/ota/cmd` (o anônimo lia a URL do .bin). Trocar todas
**depois** do fechamento — antes, o .bin novo vaza do mesmo jeito.

- `POST /api/v1/equipamentos/:id/ota/trocar-senha-mqtt` (equipe técnica) marca a troca.
- O próximo compilar-e-publicar (ou gravação USB) sai com a credencial pendente `ton-<id>g<n>`; o
  broker aceita a atual e a pendente até a TON voltar rodando o firmware novo, e aí a antiga sai.
- Acompanhar: `SELECT usuario, pendente_usuario, troca_pedida_em, trocada_em FROM mqtt_credenciais;`
