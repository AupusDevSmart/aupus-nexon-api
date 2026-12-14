import type { OscDecodificada } from './osc-decoder';

/**
 * COMTRADE (IEEE C37.111-1999, ASCII) a partir da oscilografia decodificada: .cfg + .dat num .zip
 * (o formato que qualquer visualizador de proteção abre). Os analógicos vão em CONTAGENS com
 * `a` = fator (V/A por contagem): o arquivo carrega o bruto e a escala usada, sem perder nada.
 */

const dois = (n: number) => String(n).padStart(2, '0');
/** Carimbo do relé (ms, hora de parede) → "dd/mm/aaaa,hh:mm:ss.ssssss". */
function dataHora(ms: number): string {
  const d = new Date(ms);
  const us = String(Math.round((ms % 1000) * 1000)).padStart(6, '0');
  return `${dois(d.getUTCDate())}/${dois(d.getUTCMonth() + 1)}/${d.getUTCFullYear()},${dois(d.getUTCHours())}:${dois(d.getUTCMinutes())}:${dois(d.getUTCSeconds())}.${us}`;
}
const limpa = (s: string) => String(s ?? '').replace(/[,\r\n]/g, ' ').trim().slice(0, 64) || 'x';

export function gerarComtrade(o: OscDecodificada, estacao: string, dispositivo: string): { cfg: string; dat: string } {
  const A = o.canais.length;
  const D = o.bits.length;
  const L: string[] = [];
  L.push(`${limpa(estacao)},${limpa(dispositivo)},1999`);
  L.push(`${A + D},${A}A,${D}D`);
  o.canais.forEach((c, i) => {
    const fase = /[abc]$/i.test(c.id) ? c.id.slice(-1).toUpperCase() : '';
    const uu = c.fator ? (c.tipo === 'V' ? 'V' : 'A') : 'cnt';
    L.push(`${i + 1},${limpa(c.nome)},${fase},,${uu},${c.fator ?? 1},0,0,-2048,4095,1,1,P`);
  });
  o.bits.forEach((b, i) => L.push(`${i + 1},${limpa(b.nome)},,,0`));
  L.push(String(o.freq_hz));
  L.push('1');
  L.push(`${o.freq_hz * o.amostras_por_ciclo},${o.amostras}`);
  const t0 = o.carimbo;
  const tGat = o.carimbo + (o.t_ms[o.gatilho_idx] - o.t_ms[0]);
  L.push(dataHora(t0));
  L.push(dataHora(tGat));
  L.push('ASCII');
  L.push('1');
  const cfg = L.join('\r\n') + '\r\n';

  // Estado de cada bit amostra a amostra (a partir das transições).
  const estado = o.bits.map((b) => {
    const v = new Uint8Array(o.amostras);
    for (let k = 0; k < b.transicoes.length; k++) {
      const [ini, val] = b.transicoes[k];
      const fim = k + 1 < b.transicoes.length ? b.transicoes[k + 1][0] : o.amostras;
      if (val) v.fill(1, ini, fim);
    }
    return v;
  });
  const linhas: string[] = [];
  for (let i = 0; i < o.amostras; i++) {
    const us = Math.round((o.t_ms[i] - o.t_ms[0]) * 1000);
    const a = o.canais.map((c) => c.contagens[i]);
    const d = estado.map((v) => v[i]);
    linhas.push([i + 1, us, ...a, ...d].join(','));
  }
  return { cfg, dat: linhas.join('\r\n') + '\r\n' };
}

// ---------------------------------------------------------------- zip (sem compressão)
let TABELA: Uint32Array | null = null;
function crc32(b: Buffer): number {
  if (!TABELA) {
    TABELA = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; TABELA[n] = c >>> 0; }
  }
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = TABELA[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** ZIP "stored" (método 0): suficiente para 2 arquivos de texto, sem dependência nova. */
export function zipArquivos(arqs: Array<{ nome: string; conteudo: string | Buffer }>): Buffer {
  const partes: Buffer[] = [];
  const central: Buffer[] = [];
  let off = 0;
  for (const a of arqs) {
    const nome = Buffer.from(a.nome, 'utf8');
    const dados = Buffer.isBuffer(a.conteudo) ? a.conteudo : Buffer.from(a.conteudo, 'utf8');
    const crc = crc32(dados);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(20, 4); loc.writeUInt16LE(0x0800, 6); loc.writeUInt16LE(0, 8);
    loc.writeUInt16LE(0, 10); loc.writeUInt16LE(0x21, 12);
    loc.writeUInt32LE(crc, 14); loc.writeUInt32LE(dados.length, 18); loc.writeUInt32LE(dados.length, 22);
    loc.writeUInt16LE(nome.length, 26); loc.writeUInt16LE(0, 28);
    partes.push(loc, nome, dados);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10); cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(dados.length, 20); cen.writeUInt32LE(dados.length, 24);
    cen.writeUInt16LE(nome.length, 28); cen.writeUInt32LE(off, 42);
    central.push(cen, nome);
    off += 30 + nome.length + dados.length;
  }
  const cd = Buffer.concat(central);
  const fim = Buffer.alloc(22);
  fim.writeUInt32LE(0x06054b50, 0); fim.writeUInt16LE(arqs.length, 8); fim.writeUInt16LE(arqs.length, 10);
  fim.writeUInt32LE(cd.length, 12); fim.writeUInt32LE(off, 16);
  return Buffer.concat([...partes, cd, fim]);
}
