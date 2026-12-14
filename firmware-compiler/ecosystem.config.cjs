// PM2 entry para o aupus-firmware-compiler.
// Rodado pelo deploy.sh via:  bash firmware-compiler/sandbox.sh  (cria o usuário e sobe o processo)
// Pasta cwd:    /var/www/service-nexon/aupus-nexon-api/firmware-compiler/
//
// NEXON-209: o processo (e o `pio` que ele chama) roda como `fwbuild`, usuário de
// sistema sem privilégio, com toolchain própria em /home/fwbuild/.platformio. Ele não
// lê o .env da API (600, root); o PM2 (root) lê o token aqui e passa por variável.
const fs = require('fs');
const path = require('path');

function tokenDoEnvDaApi() {
  try {
    const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    const m = env.match(/^\s*IOT_COMPILER_TOKEN\s*=\s*["']?([^"'\r\n]+)["']?\s*$/m);
    return m ? m[1].trim() : '';
  } catch (_) {
    return '';
  }
}

const USUARIO = process.env.FW_USER || 'fwbuild';
const HOME = `/home/${USUARIO}`;

module.exports = {
  apps: [
    {
      name: 'aupus-firmware-compiler',
      script: 'server.js',
      cwd: __dirname,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      uid: USUARIO,
      gid: USUARIO,
      env: {
        NODE_ENV: 'production',
        PORT: '3211',
        ARTIFACTS_PUBLIC_PATH: '/iot-compile/artifacts',
        HOME,
        USER: USUARIO,
        FW_TMP_DIR: `${HOME}/tmp`,
        PATH: '/usr/local/bin:/usr/bin:/bin',
        COMPILER_TOKEN: tokenDoEnvDaApi(),
      },
    },
  ],
};
