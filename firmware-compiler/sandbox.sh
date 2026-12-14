#!/usr/bin/env bash
# Sobe o aupus-firmware-compiler sem root (NEXON-209). Idempotente; roda como root
# no servidor, chamado pelo deploy.sh.
#
# - usuário de sistema `fwbuild` (sem login, sem sudo), home /home/fwbuild (700)
# - toolchain própria em /home/fwbuild/.platformio (cópia da de /root na 1a vez)
# - artifacts/ e /home/fwbuild/tmp com dono fwbuild; código do compilador continua do root
# - .env* da API em 600 root: o `pio` não consegue ler por #include
# - processo PM2 com uid fwbuild (troca o processo antigo que rodava como root)
set -euo pipefail

USUARIO="${FW_USER:-fwbuild}"
HOME_FW="/home/$USUARIO"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API_DIR="$(dirname "$DIR")"
APP=aupus-firmware-compiler

[ "$(id -u)" = 0 ] || { echo "sandbox.sh: rodar como root" >&2; exit 1; }

if ! id "$USUARIO" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$HOME_FW" --shell /usr/sbin/nologin "$USUARIO"
fi
chmod 700 "$HOME_FW"
install -d -o "$USUARIO" -g "$USUARIO" -m 700 "$HOME_FW/tmp"

if [ ! -d "$HOME_FW/.platformio/packages" ] && [ -d /root/.platformio ]; then
  echo "copiando /root/.platformio para $HOME_FW/.platformio"
  cp -a /root/.platformio "$HOME_FW/.platformio"
fi
[ -d "$HOME_FW/.platformio" ] && chown -R "$USUARIO:$USUARIO" "$HOME_FW/.platformio"

install -d -o "$USUARIO" -g "$USUARIO" -m 755 "$DIR/artifacts"
chown -R "$USUARIO:$USUARIO" "$DIR/artifacts"

# Segredos da API: só root lê.
for f in "$API_DIR"/.env "$API_DIR"/.env.*; do
  [ -f "$f" ] || continue
  case "$f" in *.example) continue ;; esac
  chown root:root "$f"; chmod 600 "$f"
done

# /var/www tem .env de outros sistemas legíveis por todos (CRM, staging, BDO...). O fwbuild
# só atravessa o caminho até esta pasta (--x, sem listar) e não entra em nada ao lado.
# Arquivo trocado por deploy perde a ACL: este script roda em todo deploy e reaplica.
command -v setfacl >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -q acl >/dev/null
case "$DIR" in /var/www/*/*) ;; *) echo "sandbox.sh: esperado em /var/www/..." >&2; exit 1 ;; esac
ATUAL_DIR=/var/www
RESTO="${DIR#/var/www/}"
while :; do
  setfacl -m "u:$USUARIO:--x" "$ATUAL_DIR"
  PROXIMO="${RESTO%%/*}"
  for e in "$ATUAL_DIR"/* "$ATUAL_DIR"/.[!.]* "$ATUAL_DIR"/..?*; do
    [ -e "$e" ] && [ ! -L "$e" ] || continue
    [ "$(basename "$e")" = "$PROXIMO" ] && continue
    setfacl -m "u:$USUARIO:---" "$e"
  done
  ATUAL_DIR="$ATUAL_DIR/$PROXIMO"
  [ "$ATUAL_DIR" = "$DIR" ] && break
  RESTO="${RESTO#*/}"
done

# Processo antigo como root? Apaga e sobe de novo (reload não troca o uid).
ATUAL="$(pm2 jlist 2>/dev/null | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  try{const a=JSON.parse(s).find(p=>p.name===process.argv[1]);
  process.stdout.write(a?String(a.pm2_env.uid||a.pm2_env.username||""):"")}catch(_){}})' "$APP" || true)"
if [ -n "$ATUAL" ] && [ "$ATUAL" != "$USUARIO" ]; then
  pm2 delete "$APP" >/dev/null
fi
pm2 startOrReload "$DIR/ecosystem.config.cjs" --update-env
pm2 save >/dev/null 2>&1 || true
