#!/usr/bin/env python3
"""Sincroniza usuarios e ACL do Mosquitto com a API do NexON (NEXON-208).

Roda no servidor do broker (aupus-nexon) por systemd timer, a cada minuto:

  GET {API}/api/v1/mqtt/broker/credenciais   (header X-Broker-Token)

e monta /etc/mosquitto/nexon/passwd e /etc/mosquitto/nexon/acl a partir de
passwd.base / acl.base (usuario da API, regra dos anonimos) + uma entrada por
TON (hash $7$ PBKDF2-SHA512 gerado pela API; senha em claro nunca chega aqui).

Falha de rede, resposta invalida ou dado fora do padrao: nao mexe em nada
(o broker segue com os arquivos atuais). So recarrega o Mosquitto (SIGHUP)
quando algum arquivo mudou.

Instalado em /usr/local/sbin/nexon-mqtt-sync (root, 700). Config em
/etc/nexon-mqtt-sync.env (root, 600):
  NEXON_API_URL=https://aupus-nexon-api.aupusenergia.com.br
  MQTT_BROKER_SYNC_TOKEN=...
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.request

DIR = os.environ.get("NEXON_MQTT_DIR", "/etc/mosquitto/nexon")
# Fora da pasta do broker: o usuario mosquitto le a pasta, mas nao toca no que roda como root.
ENV_FILE = os.environ.get("NEXON_MQTT_SYNC_ENV", "/etc/nexon-mqtt-sync.env")

USUARIO_RE = re.compile(r"^ton-[0-9a-z]{6,40}$")
HASH_RE = re.compile(r"^\$7\$[0-9]{2,7}\$[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]+={0,2}$")
# Topico base de TON: niveis sem curinga, sem '$' no inicio, sem espaco/controle.
TOPICO_RE = re.compile(r"^[A-Za-z0-9_.\-]+(/[A-Za-z0-9_.\-]+){0,9}$")
MAX_USUARIOS = 5000


def log(msg):
    print(f"[mqtt-sync] {msg}", flush=True)


def ler_env():
    env = {}
    with open(ENV_FILE) as f:
        for linha in f:
            linha = linha.strip()
            if not linha or linha.startswith("#") or "=" not in linha:
                continue
            k, v = linha.split("=", 1)
            env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def buscar(env):
    url = env["NEXON_API_URL"].rstrip("/") + "/api/v1/mqtt/broker/credenciais"
    req = urllib.request.Request(
        url,
        headers={
            "X-Broker-Token": env["MQTT_BROKER_SYNC_TOKEN"],
            "Accept": "application/json",
            "User-Agent": "nexon-mqtt-sync",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        if r.status != 200:
            raise RuntimeError(f"HTTP {r.status}")
        return json.loads(r.read(5_000_000))


def validar(dados):
    # A API embrulha a resposta em {"success": true, "data": {...}}.
    if isinstance(dados, dict) and isinstance(dados.get("data"), dict):
        dados = dados["data"]
    usuarios = dados.get("usuarios") if isinstance(dados, dict) else None
    if not isinstance(usuarios, list) or len(usuarios) > MAX_USUARIOS:
        raise ValueError("lista de usuarios invalida")
    vistos = set()
    saida = []
    for u in usuarios:
        nome, hsh, topicos = u.get("usuario"), u.get("hash"), u.get("topicos")
        if not isinstance(nome, str) or not USUARIO_RE.fullmatch(nome):
            raise ValueError(f"usuario invalido: {nome!r}")
        if nome in vistos:
            raise ValueError(f"usuario repetido: {nome}")
        if not isinstance(hsh, str) or not HASH_RE.fullmatch(hsh):
            raise ValueError(f"hash invalido para {nome}")
        if not isinstance(topicos, list) or not 1 <= len(topicos) <= 20:
            raise ValueError(f"topicos invalidos para {nome}")
        for t in topicos:
            if not isinstance(t, str) or len(t) > 200 or not TOPICO_RE.fullmatch(t):
                raise ValueError(f"topico invalido para {nome}: {t!r}")
        vistos.add(nome)
        saida.append((nome, hsh, sorted(set(topicos))))
    return sorted(saida)


def montar(usuarios):
    with open(os.path.join(DIR, "passwd.base")) as f:
        passwd = f.read().rstrip("\n") + "\n"
    with open(os.path.join(DIR, "acl.base")) as f:
        acl = f.read().rstrip("\n") + "\n"
    base_users = {l.split(":", 1)[0] for l in passwd.splitlines() if ":" in l}
    acl += "\n# ===== TONs (gerado pela API do NexON; nao editar a mao) =====\n"
    for nome, hsh, topicos in usuarios:
        if nome in base_users:
            raise ValueError(f"usuario {nome} colide com a base")
        passwd += f"{nome}:{hsh}\n"
        acl += f"\nuser {nome}\n"
        for t in topicos:
            acl += f"topic readwrite {t}/#\n"
    return passwd, acl


def gravar_se_mudou(nome, conteudo):
    caminho = os.path.join(DIR, nome)
    try:
        with open(caminho) as f:
            if f.read() == conteudo:
                return False
    except FileNotFoundError:
        pass
    fd, tmp = tempfile.mkstemp(dir=DIR, prefix=f".{nome}.")
    with os.fdopen(fd, "w") as f:
        f.write(conteudo)
    os.chmod(tmp, 0o600)
    try:
        import pwd, grp  # noqa: E401
        os.chown(tmp, pwd.getpwnam("mosquitto").pw_uid, grp.getgrnam("mosquitto").gr_gid)
    except KeyError:
        pass
    os.replace(tmp, caminho)
    return True


def main():
    try:
        env = ler_env()
        usuarios = validar(buscar(env))
        passwd, acl = montar(usuarios)
    except Exception as e:  # noqa: BLE001 - qualquer falha = nao mexe no broker
        log(f"sem alteracao: {e}")
        return 0
    # passwd antes da ACL: usuario novo existe antes de ganhar permissao.
    mudou = gravar_se_mudou("passwd", passwd)
    mudou = gravar_se_mudou("acl", acl) or mudou
    pendente = os.path.join(DIR, ".reload-pendente")
    if mudou or os.path.exists(pendente):
        # Marca antes: se o reload falhar, a proxima rodada tenta de novo mesmo sem mudanca.
        open(pendente, "w").close()
        r = subprocess.run(["systemctl", "reload", "mosquitto"])
        if r.returncode != 0:
            log(f"reload do mosquitto falhou (rc={r.returncode}); tenta de novo na proxima")
            return 1
        os.remove(pendente)
        log(f"broker recarregado: {len(usuarios)} TON(s) com usuario proprio")
    return 0


if __name__ == "__main__":
    sys.exit(main())
