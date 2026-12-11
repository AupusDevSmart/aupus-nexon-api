'use strict';
// Token compartilhado com a API (NEXON-204). Vem de COMPILER_TOKEN ou de
// IOT_COMPILER_TOKEN no .env da aupus-nexon-api (pasta acima). Sem token
// configurado, nenhuma compilação é aceita.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function lerToken() {
    if (process.env.COMPILER_TOKEN) return process.env.COMPILER_TOKEN.trim();
    try {
        const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
        const m = env.match(/^\s*IOT_COMPILER_TOKEN\s*=\s*["']?([^"'\r\n]+)["']?\s*$/m);
        return m ? m[1].trim() : '';
    } catch (_) {
        return '';
    }
}

function tokenValido(recebido) {
    const esperado = lerToken();
    if (!esperado || esperado.length < 24 || typeof recebido !== 'string') return false;
    const a = crypto.createHash('sha256').update(recebido).digest();
    const b = crypto.createHash('sha256').update(esperado).digest();
    return crypto.timingSafeEqual(a, b);
}

module.exports = { tokenValido };
