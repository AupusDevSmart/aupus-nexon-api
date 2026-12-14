/**
 * Decodificação da oscilografia do URP6000 (cap. 20 Tab. 20.33 / cap. 21), a partir dos registradores
 * BRUTOS que a TON baixou. Tudo que o manual não documenta fica aqui, curável sem regravar a TON:
 *
 *  - layout por amostra (16 regs): 0-2 = carimbo DNP3 (48 bit, ms, relógio do relé, palavra baixa
 *    primeiro); 3-10 = canais analógicos (D0-D11 amostra, D12-D15 = 4 bits de estado); 11-15 = 80 bits
 *    de estado (parâmetros 0-79). Os bits D12-D15 dos regs 3-10 são os parâmetros 80-111.
 *  - formato da amostra de 12 bits: com deslocamento (−2048) ou complemento de 2 — o manual não diz;
 *    sem `escala.formato` no catálogo, escolhe o que dá onda contínua (a outra leitura "quebra" a
 *    senoide em ±2048).
 *  - escala (contagem → V/A): `escala.fatores` do catálogo; sem isso, estimada pela telemetria do relé
 *    (RMS da pré-falta × leitura do relé no mesmo minuto). Sem nenhuma das duas, vai em contagens.
 *  - nome de cada bit: `bits` do catálogo ({"12": "TRIP 59"}); sem nome, "Bit 12".
 */

export interface CanalCfg { id: string; nome: string; tipo: 'I' | 'V'; reg: number }
export interface OscCfg {
  regs_por_amostra?: number;
  amostras_por_ciclo?: number;
  freq_hz?: number;
  canais?: CanalCfg[];
  escala?: { formato?: 'deslocamento' | 'complemento2'; fatores?: Record<string, number> };
  bits?: Record<string, string>;
  /** Relé guarda cada registrador da memória de oscilografia com os bytes trocados (URP6000). */
  bytes_invertidos?: boolean;
}

export const CANAIS_PADRAO: CanalCfg[] = [
  { id: 'ia', nome: 'IA', tipo: 'I', reg: 3 },
  { id: 'ib', nome: 'IB', tipo: 'I', reg: 4 },
  { id: 'ic', nome: 'IC', tipo: 'I', reg: 5 },
  { id: 'id', nome: 'ID', tipo: 'I', reg: 6 },
  { id: 'va', nome: 'VA', tipo: 'V', reg: 7 },
  { id: 'vb', nome: 'VB', tipo: 'V', reg: 8 },
  { id: 'vc', nome: 'VC', tipo: 'V', reg: 9 },
  { id: 'vs', nome: 'VAS', tipo: 'V', reg: 10 },
];

export interface Fasor { canal: string; modulo: number; angulo: number }
export interface CanalDecodificado {
  id: string; nome: string; tipo: 'I' | 'V';
  unidade: string;                 // "V" | "A" | "contagens"
  fator: number | null;            // unidade por contagem
  escala_fonte: 'catalogo' | 'telemetria' | 'nenhuma';
  contagens: number[];             // com sinal
  valores: number[];               // contagens × fator (ou as contagens, sem fator)
  rms_pre: number;                 // em `unidade`
  rms_falta: number;
}
export interface BitDecodificado { n: number; nome: string; nomeado: boolean; transicoes: Array<[number, 0 | 1]> }
export interface OscDecodificada {
  amostras: number;
  amostras_por_ciclo: number;
  freq_hz: number;
  carimbo: number;                 // ms (relógio do relé) da 1ª amostra
  hora_relogio_ok: boolean;        // carimbos plausíveis e crescentes
  t_ms: number[];                  // ms relativos ao gatilho (0 = início da falta)
  gatilho_idx: number;
  formato: 'deslocamento' | 'complemento2';
  canais: CanalDecodificado[];
  bits: BitDecodificado[];         // só os que mudam ou ficam em 1 em algum momento
  fasores: { pre: Fasor[]; falta: Fasor[] };
}

/** Telemetria do relé perto do início da gravação: {va: 127.3, ia: 0.2, ...} (unidades do dado gravado). */
export type Telemetria = Record<string, number | null | undefined>;

export function palavras(buf: Buffer): number[] {
  const out = new Array<number>(buf.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = buf.readUInt16BE(i * 2);
  return out;
}

export function carimboDe(w0: number, w1: number, w2: number): number {
  return w0 + w1 * 0x10000 + w2 * 0x100000000;
}

/** Carimbo plausível (relógio do relé entre 2015 e 2100). */
export const troca16 = (x: number) => ((x & 0xff) << 8) | ((x >> 8) & 0xff);

/**
 * Hora (ms) de um carimbo BRUTO (identidade da gravação, como veio dos 3 registradores). Com
 * `bytes_invertidos`, desinverte cada palavra antes de montar o DNP3 de 48 bits.
 */
export function msDoCarimbo(carimbo: number, invertido?: boolean): number {
  if (!invertido) return carimbo;
  const w0 = carimbo % 0x10000, w1 = Math.floor(carimbo / 0x10000) % 0x10000, w2 = Math.floor(carimbo / 0x100000000) % 0x10000;
  return carimboDe(troca16(w0), troca16(w1), troca16(w2));
}

export function carimboPlausivel(ms: number): boolean {
  return ms > Date.UTC(2015, 0, 1) && ms < Date.UTC(2100, 0, 1);
}

export type FormatoAmostra = 'deslocamento' | 'complemento2';

/** Amostra de 12 bits (D0–D11) → número com sinal. */
export const sinal = (u: number, formato: FormatoAmostra) =>
  formato === 'deslocamento' ? u - 2048 : u >= 2048 ? u - 4096 : u;

/** Média do salto entre amostras vizinhas: onda contínua dá salto pequeno. */
function aspereza(xs: number[]): number {
  let s = 0;
  for (let i = 1; i < xs.length; i++) s += Math.abs(xs[i] - xs[i - 1]);
  return xs.length > 1 ? s / (xs.length - 1) : 0;
}

/**
 * Formato dos 12 bits que o manual não diz: o que deixa a onda contínua (a outra leitura "quebra"
 * a senoide em ±2048). `brutos` = contagens sem sinal (0…4095), um array por canal.
 * Usado pelos dois decodificadores (este e o normalizado de oscilografias/drivers).
 */
export function detectarFormato(brutos: number[][]): FormatoAmostra {
  let a = 0, b = 0;
  for (const xs of brutos) { a += aspereza(xs.map((u) => sinal(u, 'deslocamento'))); b += aspereza(xs.map((u) => sinal(u, 'complemento2'))); }
  return b < a ? 'complemento2' : 'deslocamento';
}

/** Relógio do relé confiável: 1º carimbo plausível e os seguintes crescentes, com passo ≤ 1 s. */
export function relogioConfiavel(carimbos: number[]): boolean {
  if (!carimbos.length || !carimboPlausivel(carimbos[0])) return false;
  for (let i = 1; i < carimbos.length; i++) if (carimbos[i] < carimbos[i - 1] || carimbos[i] - carimbos[i - 1] > 1000) return false;
  return true;
}

function rms(xs: number[], ini: number, n: number): number {
  let s = 0, k = 0;
  for (let i = ini; i < ini + n && i < xs.length; i++) { s += xs[i] * xs[i]; k++; }
  return k ? Math.sqrt(s / k) : 0;
}

/** Fasor (DFT de 1 ciclo): módulo RMS e ângulo em graus. */
function dft(xs: number[], ini: number, n: number): { modulo: number; angulo: number } {
  let re = 0, im = 0;
  for (let k = 0; k < n && ini + k < xs.length; k++) {
    const a = (2 * Math.PI * k) / n;
    re += xs[ini + k] * Math.cos(a);
    im -= xs[ini + k] * Math.sin(a);
  }
  const amp = (2 / n) * Math.hypot(re, im);
  return { modulo: amp / Math.SQRT2, angulo: (Math.atan2(im, re) * 180) / Math.PI };
}

const arred = (v: number, casas = 4) => { const f = 10 ** casas; return Math.round(v * f) / f; };
const normAng = (a: number) => { let x = ((a + 180) % 360 + 360) % 360 - 180; if (x === -180) x = 180; return arred(x, 1); };

export function decodificar(dados: Buffer, cfg: OscCfg = {}, telemetria: Telemetria = {}): OscDecodificada {
  const rpa = cfg.regs_por_amostra ?? 16;
  const apc = cfg.amostras_por_ciclo ?? 16;
  const freq = cfg.freq_hz ?? 60;
  const canaisCfg = cfg.canais?.length ? cfg.canais : CANAIS_PADRAO;
  const w = cfg.bytes_invertidos ? palavras(dados).map(troca16) : palavras(dados);
  const n = Math.floor(w.length / rpa);
  if (n < apc * 2) throw new Error(`oscilografia curta demais (${n} amostras)`);
  const reg = (i: number, r: number) => w[i * rpa + r];

  // Carimbos: crescentes e plausíveis → valem; senão o eixo é sintético (1/(f·apc)).
  const carimbos = Array.from({ length: n }, (_, i) => carimboDe(reg(i, 0), reg(i, 1), reg(i, 2)));
  const relogioOk = relogioConfiavel(carimbos);
  const passo = 1000 / (freq * apc);

  // Bits de estado: 80 (regs 11-15) + 32 (D12-D15 dos regs 3-10) = 112 por amostra.
  const bitsDe = (i: number): Uint8Array => {
    const b = new Uint8Array(112);
    for (let r = 0; r < 5; r++) { const v = reg(i, 11 + r); for (let k = 0; k < 16; k++) b[r * 16 + k] = (v >> k) & 1; }
    for (let r = 0; r < 8; r++) { const v = reg(i, 3 + r); for (let k = 0; k < 4; k++) b[80 + r * 4 + k] = (v >> (12 + k)) & 1; }
    return b;
  };
  const todosBits = Array.from({ length: n }, (_, i) => bitsDe(i));

  // Gatilho: 1ª amostra em que algum bit muda em relação à 1ª; sem mudança, fim do 2º ciclo.
  let gat = -1;
  for (let i = 1; i < n && gat < 0; i++) for (let k = 0; k < 112; k++) if (todosBits[i][k] !== todosBits[0][k]) { gat = i; break; }
  if (gat < 0) gat = Math.min(2 * apc, n - 1);

  const t0 = relogioOk ? carimbos[gat] : gat * passo;
  const t_ms = carimbos.map((c, i) => arred((relogioOk ? c : i * passo) - t0, 3));

  // Formato do sinal (12 bit).
  const brutos = canaisCfg.map((c) => Array.from({ length: n }, (_, i) => reg(i, c.reg) & 0x0fff));
  const formato = cfg.escala?.formato ?? detectarFormato(brutos);

  const preIni = Math.max(0, gat - apc);   // último ciclo antes do gatilho
  const falIni = Math.min(n - apc, gat + apc); // 1 ciclo depois do gatilho (passa o transitório)
  const canais: CanalDecodificado[] = canaisCfg.map((c, ci) => {
    const cont = brutos[ci].map((u) => sinal(u, formato));
    const rmsPreCont = rms(cont, preIni, apc);
    let fator: number | null = Number(cfg.escala?.fatores?.[c.id]) || null;
    let fonte: CanalDecodificado['escala_fonte'] = fator ? 'catalogo' : 'nenhuma';
    const tel = Number(telemetria[c.id]);
    if (!fator && Number.isFinite(tel) && tel > 0 && rmsPreCont >= 20) { fator = tel / rmsPreCont; fonte = 'telemetria'; }
    const valores = fator ? cont.map((x) => arred(x * fator!)) : cont.slice();
    return {
      id: c.id, nome: c.nome, tipo: c.tipo,
      unidade: fator ? (c.tipo === 'V' ? 'V' : 'A') : 'contagens',
      fator: fator ? arred(fator, 8) : null, escala_fonte: fonte,
      contagens: cont, valores,
      rms_pre: arred(rms(valores, preIni, apc), 3), rms_falta: arred(rms(valores, falIni, apc), 3),
    };
  });

  // Fasores: ângulo relativo a VA (ou ao 1º canal com sinal).
  const fasoresEm = (ini: number): Fasor[] => {
    const f = canais.map((c) => ({ c, ...dft(c.valores, ini, apc) }));
    const ref = f.find((x) => x.c.id === 'va' && x.modulo > 0) ?? f.find((x) => x.modulo > 0);
    const a0 = ref?.angulo ?? 0;
    return f.map((x) => ({ canal: x.c.id, modulo: arred(x.modulo, 3), angulo: x.modulo > 0 ? normAng(x.angulo - a0) : 0 }));
  };

  const bits: BitDecodificado[] = [];
  for (let k = 0; k < 112; k++) {
    const trans: Array<[number, 0 | 1]> = [[0, todosBits[0][k] as 0 | 1]];
    let algum = todosBits[0][k] === 1;
    for (let i = 1; i < n; i++) {
      if (todosBits[i][k] !== todosBits[i - 1][k]) trans.push([i, todosBits[i][k] as 0 | 1]);
      if (todosBits[i][k]) algum = true;
    }
    if (!algum) continue;
    const nome = cfg.bits?.[String(k)];
    bits.push({ n: k, nome: nome || `Bit ${k}`, nomeado: !!nome, transicoes: trans });
  }

  return {
    amostras: n, amostras_por_ciclo: apc, freq_hz: freq,
    carimbo: carimbos[0], hora_relogio_ok: relogioOk,
    t_ms, gatilho_idx: gat, formato, canais, bits,
    fasores: { pre: fasoresEm(preIni), falta: fasoresEm(falIni) },
  };
}
