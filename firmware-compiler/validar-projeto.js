'use strict';
// Validação do projeto enviado ao compilador (NEXON-204).
//
// O compilador roda `pio run` como root no servidor. Sem esta trava, qualquer
// `platformio.ini` com `extra_scripts`, flag dinâmica (`!comando`), plataforma
// ou biblioteca por URL executava código arbitrário na máquina. O gerador de
// firmware do NexON só produz .cpp/.h + um platformio.ini fixo, então a lista
// abaixo cobre tudo que é legítimo e recusa o resto.

const path = require('path');

const EXTENSOES = new Set(['.c', '.cpp', '.h', '.hpp', '.ino']);
const PASTAS = ['src/', 'include/'];
const MAX_ARQUIVOS = 200;

// Chaves de [env] que o firmware usa. Nada que aponte para script, pasta ou pacote externo.
const CHAVES = new Set([
    'platform', 'board', 'framework', 'lib_deps', 'build_flags', 'build_unflags',
    'build_type', 'monitor_speed', 'monitor_filters', 'upload_speed', 'upload_protocol',
    'lib_ldf_mode', 'lib_compat_mode',
]);
const PREFIXOS = ['board_build.', 'board_upload.'];

const PLATAFORMA = /^espressif32(@[\w.^~<>=-]+)?$/;
// owner/Nome da Lib@^1.2.3 — só registro do PlatformIO, nunca URL ou caminho.
const LIB = /^[\w.-]+\/[\w .+-]+(@\s*[\w.^~<>=*-]+)?$/;
const PARTICAO = /^[\w.-]+\.csv$/;
const FLAG = /^(-D[A-Za-z_]\w*(=[\w.:+-]*|="[\w .:\/+-]*")?|-U[A-Za-z_]\w*|-O[0-3sgz]?|-std=[\w+]+|-W(no-)?[a-z0-9-]+(=\w+)?|-Wall|-Wextra)$/;

function recusa(msg) {
    return { status: 400, error: `Projeto recusado: ${msg}` };
}

function validarIni(conteudo) {
    let secao = null;
    let chave = null;
    for (const bruta of String(conteudo).split(/\r?\n/)) {
        const linha = bruta.replace(/\s[;#].*$/, '').replace(/^\s*[;#].*$/, '');
        if (!linha.trim()) continue;

        const sec = linha.match(/^\s*\[([^\]]+)\]\s*$/);
        if (sec) {
            secao = sec[1].trim();
            if (secao !== 'env' && !/^env:[\w-]+$/.test(secao)) throw recusa(`seção [${secao}] não permitida`);
            chave = null;
            continue;
        }
        if (!secao) throw recusa('platformio.ini com conteúdo fora de [env]');

        let valor;
        const kv = linha.match(/^(\S[^=]*?)\s*=\s*(.*)$/);
        if (kv && !/^\s/.test(linha)) {
            chave = kv[1].trim();
            valor = kv[2].trim();
            if (!CHAVES.has(chave) && !PREFIXOS.some((p) => chave.startsWith(p))) {
                throw recusa(`opção "${chave}" não permitida`);
            }
        } else if (/^\s/.test(linha) && chave) {
            valor = linha.trim(); // continuação de lista (lib_deps, build_flags)
        } else {
            throw recusa(`linha inválida no platformio.ini: ${linha.trim().slice(0, 60)}`);
        }
        if (!valor) continue;

        if (valor.startsWith('!') || valor.includes('$(') || valor.includes('`')) {
            throw recusa(`comando em "${chave}" não permitido`);
        }
        if (/\$\{/.test(valor)) throw recusa(`interpolação em "${chave}" não permitida`);
        if (chave === 'build_flags' || chave === 'build_unflags') {
            // Só define/otimização/aviso: -wrapper, -include, -Wl,..., -fplugin etc. rodam ou leem arquivo do servidor.
            for (const flag of valor.split(/\s+/).filter(Boolean)) {
                if (!FLAG.test(flag)) throw recusa(`flag "${flag}" não permitida`);
            }
        }
        if (chave === 'platform' && !PLATAFORMA.test(valor)) throw recusa(`plataforma "${valor}" não permitida`);
        if (chave === 'lib_deps') {
            for (const lib of valor.split(',').map((v) => v.trim()).filter(Boolean)) {
                if (!LIB.test(lib) || lib.includes('://')) throw recusa(`biblioteca "${lib}" não permitida`);
            }
        }
        if (chave === 'board_build.partitions' && !PARTICAO.test(valor)) {
            throw recusa('tabela de partição fora das embutidas');
        }
        if (chave.startsWith('board_build.') && (valor.includes('/') || valor.includes('..'))) {
            throw recusa(`caminho em "${chave}" não permitido`);
        }
    }
}

function validarProjeto(files) {
    if (!files || typeof files !== 'object' || Array.isArray(files)) {
        throw { status: 400, error: 'Campo "files" obrigatório (objeto com path->conteudo)' };
    }
    const nomes = Object.keys(files);
    if (nomes.length === 0 || nomes.length > MAX_ARQUIVOS) throw recusa('quantidade de arquivos inválida');
    if (!nomes.includes('platformio.ini')) throw recusa('platformio.ini ausente');

    for (const nome of nomes) {
        if (typeof files[nome] !== 'string') throw recusa(`conteúdo de ${nome} inválido`);
        if (nome === 'platformio.ini') { validarIni(files[nome]); continue; }
        const norm = path.posix.normalize(nome);
        if (norm !== nome || nome.includes('..') || nome.includes('\\') || path.isAbsolute(nome)) {
            throw recusa(`caminho inválido: ${nome}`);
        }
        if (!PASTAS.some((p) => nome.startsWith(p)) || !EXTENSOES.has(path.extname(nome).toLowerCase())) {
            throw recusa(`arquivo não permitido: ${nome}`);
        }
        // Código-fonte não pode puxar arquivo do servidor para o binário ou para a mensagem de erro.
        const fonte = files[nome];
        if (
            /#\s*include(_next)?(?!\s*[<"])/.test(fonte) // include por macro (#define P "/etc/x" / #include P)
            || /#\s*include(_next)?\s*[<"]\s*(\/|[A-Za-z]:|[^>"\n]*\.\.)/.test(fonte)
            || /#\s*(embed|import)\b/.test(fonte)
            || /\b(asm|__asm__|__asm|_Pragma)\b|incbin|__has_include/i.test(fonte)
        ) {
            throw recusa(`inclusão de arquivo externo ou assembly em ${nome}`);
        }
    }
}

module.exports = { validarProjeto, validarIni };
