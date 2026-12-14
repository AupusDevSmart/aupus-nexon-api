import type { OscilografiaNormalizada } from './oscilografia.types';

/**
 * Escritor COMTRADE IEEE C37.111-1999, formato ASCII (NEXON-219). Puro: recebe o formato
 * normalizado e devolve o texto do .cfg e do .dat (CRLF, só ASCII).
 *
 * Único escritor do NexON: /oscilografias/:id/comtrade e /rele-oscilografia/:id/comtrade saem daqui.
 *
 * - Analógicos VA VB VC IA IB IC IN (+ IG, VS), fase na 3ª coluna; IN calculado leva `IA+IB+IC`
 *   em ccbm. Valores primários (kV, A): no .dat vão inteiros de -99998 a 99998; por canal,
 *   `a = max|x| / 99998` e `b = 0`, então o leitor reconstrói `x = a * inteiro`. 99999 = amostra
 *   faltando (regra do 1999). Razão primário/secundário 1/1, `P` (os valores já são primários).
 * - Canal com escala `manual` (1/128 × RTC/RTP, não conferida em bancada): vai em CONTAGENS do relé,
 *   unidade `cnt`, `a = 1` — sem número inventado. Vira primário quando o catálogo trouxer o fator
 *   ou o driver for validado em bancada.
 * - Digitais: `<código> <nome>` do driver (52, trips, partidas); estado normal `y` = 1ª amostra.
 * - Datas no horário de Brasília (UTC−3, sem horário de verão desde 2019): o formato não tem fuso e
 *   os relés gravam na hora local. 1ª data = primeiro ponto; 2ª = disparo (inicio + inicio_falta_ms),
 *   como manda a C37.111 (não é a hora do fim: o fim é a 1ª + (n−1)/taxa).
 * - Uma taxa só (`nrates = 1`), `timemult = 1`, tempo do .dat em µs = round(i × 10⁶ / taxa)
 *   (nunca o carimbo do relé, que é truncado no ms).
 */

export const COMTRADE_MAX = 99998;
export const COMTRADE_FALTANDO = 99999;
const FUSO_BRASILIA_MS = -3 * 3600 * 1000;
const CRLF = '\r\n';

export interface ArquivosComtrade {
  cfg: string;
  dat: string;
}

export interface OpcoesComtrade {
  /** station_name: nome do equipamento (DJ). */
  estacao: string;
  /** rec_dev_id: quem gravou (driver/relé). */
  dispositivo?: string | null;
}

/** Só ASCII imprimível, sem vírgula (separador do .cfg), até `max` caracteres. */
export function textoComtrade(v: unknown, max = 64, padrao = ''): string {
  const s = String(v ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
  return s || padrao;
}

/** Número real sem notação científica (alguns leitores não aceitam `1e-7`). */
export function realComtrade(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (Number.isInteger(n)) return String(n);
  let s = n.toPrecision(10);
  if (/e/i.test(s)) s = n.toFixed(20);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s;
}

/** `dd/mm/yyyy,hh:mm:ss.ssssss` (hora de Brasília) a partir de epoch em µs. */
export function dataHoraComtrade(epochUs: number): string {
  const us = Math.round(epochUs) + FUSO_BRASILIA_MS * 1000;
  const seg = Math.floor(us / 1e6);
  const frac = us - seg * 1e6;
  const d = new Date(seg * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return (
    `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()},` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(frac, 6)}`
  );
}

/** Escala de um canal: `a` (como vai no .cfg) e os inteiros do .dat. */
export function escalaCanal(amostras: readonly number[]): { a: number; aTexto: string; inteiros: number[] } {
  let max = 0;
  for (const x of amostras) if (Number.isFinite(x) && Math.abs(x) > max) max = Math.abs(x);
  let aTexto = max > 0 ? realComtrade(max / COMTRADE_MAX) : '1';
  let a = Number(aTexto);
  if (!(a > 0)) {
    aTexto = '1';
    a = 1;
  }
  const inteiros = amostras.map((x) => {
    if (x === null || x === undefined || !Number.isFinite(x)) return COMTRADE_FALTANDO;
    const v = Math.round(x / a);
    return Math.max(-COMTRADE_MAX, Math.min(COMTRADE_MAX, v));
  });
  return { a, aTexto, inteiros };
}

/** Nome dos arquivos: `<equipamento>_<aaaammdd>_<hhmmss>` (hora de Brasília). */
export function nomeBaseComtrade(estacao: string, inicioIso: string): string {
  const nome = textoComtrade(estacao, 40, 'oscilografia').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'oscilografia';
  const ms = Date.parse(inicioIso);
  if (Number.isNaN(ms)) return nome;
  const d = new Date(ms + FUSO_BRASILIA_MS);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${nome}_${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}_${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export function gerarComtrade(dados: OscilografiaNormalizada, opcoes: OpcoesComtrade): ArquivosComtrade {
  const taxa = Number(dados.taxa_hz);
  if (!Number.isFinite(taxa) || taxa <= 0) throw new Error(`taxa_hz inválida: ${dados.taxa_hz}`);
  const inicioMs = Date.parse(dados.inicio);
  if (Number.isNaN(inicioMs)) throw new Error(`inicio inválido: ${dados.inicio}`);

  const analogicos = dados.analogicos ?? [];
  const digitais = dados.digitais ?? [];
  const n = Math.max(0, ...analogicos.map((c) => c.amostras?.length ?? 0), ...digitais.map((c) => c.amostras?.length ?? 0));
  if (!n) throw new Error('oscilografia sem amostras');

  const validado = dados.validado_em_bancada === true;
  const emContagens = analogicos.map((c) => c.escala === 'manual' && !validado && Array.isArray(c.contagens) && c.contagens.length > 0);
  const escalas = analogicos.map((c, k) => {
    if (emContagens[k]) {
      const inteiros = Array.from({ length: n }, (_, i) => {
        const v = Number(c.contagens![i]);
        return Number.isFinite(v) ? Math.max(-COMTRADE_MAX, Math.min(COMTRADE_MAX, Math.round(v))) : COMTRADE_FALTANDO;
      });
      return { a: 1, aTexto: '1', inteiros };
    }
    const am = Array.from({ length: n }, (_, i) => Number(c.amostras?.[i] ?? NaN));
    return escalaCanal(am);
  });
  const bits = digitais.map((c) => {
    let ultimo = 0;
    return Array.from({ length: n }, (_, i) => {
      const v = c.amostras?.[i];
      if (v !== undefined && v !== null) ultimo = Number(v) ? 1 : 0;
      return ultimo;
    });
  });

  const cfg: string[] = [];
  cfg.push(`${textoComtrade(opcoes.estacao, 64, 'NexON')},${textoComtrade(opcoes.dispositivo, 64, 'NexON')},1999`);
  cfg.push(`${analogicos.length + digitais.length},${analogicos.length}A,${digitais.length}D`);
  analogicos.forEach((c, k) => {
    const fase = textoComtrade(c.fase, 2);
    const id = textoComtrade(c.id, 64, `A${k + 1}`);
    const ccbm = c.calculado && c.id === 'IN' ? 'IA+IB+IC' : c.calculado ? 'calculado' : '';
    const unidade = emContagens[k] ? 'cnt' : textoComtrade(c.unidade, 32);
    cfg.push(`${k + 1},${id},${fase},${ccbm},${unidade},${escalas[k].aTexto},0,0,-${COMTRADE_MAX},${COMTRADE_MAX},1,1,P`);
  });
  digitais.forEach((c, k) => {
    const nome = c.nome ? `${c.id} ${c.nome}` : c.id;
    cfg.push(`${k + 1},${textoComtrade(nome, 64, `D${k + 1}`)},,,${bits[k][0] ?? 0}`);
  });
  cfg.push(realComtrade(Number(dados.freq_nominal) || 60));
  cfg.push('1');
  cfg.push(`${realComtrade(taxa)},${n}`);
  const inicioUs = inicioMs * 1000;
  const faltaMs = Number(dados.inicio_falta_ms);
  cfg.push(dataHoraComtrade(inicioUs));
  cfg.push(dataHoraComtrade(inicioUs + (Number.isFinite(faltaMs) ? Math.round(faltaMs * 1000) : 0)));
  cfg.push('ASCII');
  cfg.push('1');

  const dat: string[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const linha: (string | number)[] = [i + 1, Math.round((i * 1e6) / taxa)];
    for (const e of escalas) linha.push(e.inteiros[i]);
    for (const b of bits) linha.push(b[i]);
    dat[i] = linha.join(',');
  }

  return { cfg: cfg.join(CRLF) + CRLF, dat: dat.join(CRLF) + CRLF };
}
