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
# Nada de chown/chmod recursivo em caminho que o fwbuild controla (ele poderia trocar
# por symlink para /etc e o root mudaria o dono do alvo): só cria o que não existe.
[ -e "$HOME_FW/tmp" ] || [ -L "$HOME_FW/tmp" ] || install -d -o "$USUARIO" -g "$USUARIO" -m 700 "$HOME_FW/tmp"

if [ ! -e "$HOME_FW/.platformio" ] && [ ! -L "$HOME_FW/.platformio" ] && [ -d /root/.platformio ]; then
  echo "copiando /root/.platformio para $HOME_FW/.platformio"
  # Cópia montada em pasta do root (/home, mesmo disco) e só depois movida para a home dele.
  NOVO="$(mktemp -d /home/.platformio-fwbuild.XXXXXX)"
  cp -a /root/.platformio/. "$NOVO/"
  chown -R -P "$USUARIO:$USUARIO" "$NOVO"
  chmod 755 "$NOVO"
  mv -T "$NOVO" "$HOME_FW/.platformio"
fi

# artifacts/ fica dentro de pasta do root (o fwbuild não troca a pasta): só a pasta muda de
# dono; .bin antigos do root ele apaga pelo GC porque tem escrita na pasta.
install -d -m 755 "$DIR/artifacts"
chown -h "$USUARIO:$USUARIO" "$DIR/artifacts"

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
