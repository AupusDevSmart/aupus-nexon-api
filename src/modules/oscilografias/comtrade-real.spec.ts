import { readFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { gerarComtrade } from './comtrade';
import { mesclarConfig, regsDoBruto } from './drivers';
import { pextronUrp6000 } from './drivers/pextron-urp6000';

/**
 * Regressão com a gravação REAL do URP6000 do DJ-MED (12/12/2026 16:09:48.634, `rele_oscilografias`
 * idx 2, bruto de produção sem nada além dos registradores do relé). O arquivo que o escritor antigo
 * (rele-oscilografia/comtrade.ts) gerou para ela tinha: tempo em degraus de 1000 µs (carimbo do relé
 * truncado no ms) a 960 Hz, correntes em contagens sem dizer, bits «Bit 6/13/91».
 */
const bruto = gunzipSync(readFileSync(join(__dirname, '__fixtures__', 'urp6000-dj-med-2026-12-12T16-09-48-634.bin.gz')));
// Do catálogo de produção (`iot_device_modelos.mapeamento.oscilografia`) só o que o driver usa.
const CATALOGO = { bytes_invertidos: true, regs_por_amostra: 16, amostras_por_ciclo: 16 };
// Leitura do relé às 16:09:10 (antes de 14/12 a telemetria vinha no SECUNDÁRIO, sem `_rel`).
const LEITURA = { va: 126.5687, vb: 127.2089, vc: 127.1161, ia: 0.032812, ib: 0.022917, ic: 0.03099 };

function decodificar(extra = { rtc: 80, rtp: 120 }, telemetria: Record<string, number> = LEITURA) {
  return pextronUrp6000.decodificar(regsDoBruto(bruto), mesclarConfig(pextronUrp6000, CATALOGO, extra), {
    telemetria,
    telemetria_primaria: false,
  });
}

function ler(cfg: string, dat: string) {
  const l = cfg.split('\r\n');
  const [, nA, nD] = l[1].split(',');
  const na = parseInt(nA, 10);
  const nd = parseInt(nD, 10);
  const analog = l.slice(2, 2 + na).map((s) => s.split(','));
  const digit = l.slice(2 + na, 2 + na + nd).map((s) => s.split(','));
  const i = 2 + na + nd;
  const rows = dat.trim().split('\r\n').map((s) => s.split(',').map(Number));
  return { l, analog, digit, taxa: l[i + 2], inicio: l[i + 3], disparo: l[i + 4], rows };
}

describe('COMTRADE da gravação real do DJ-MED (URP6000, 12/12/2026)', () => {
  const o = decodificar();
  const { cfg, dat } = gerarComtrade(o, { estacao: 'DJ-MED', dispositivo: 'pextron-urp6000' });
  const c = ler(cfg, dat);

  it('mesmas contagens do relé que o arquivo antigo (1ª e 2ª amostra)', () => {
    const cont = (id: string) => o.analogicos.find((a) => a.id === id)!.contagens!;
    expect([0, 1].map((i) => ['IA', 'IB', 'IC', 'VA', 'VB', 'VC'].map((id) => cont(id)[i]))).toEqual([
      [-2, 0, -2, 21, -456, 405],
      [-3, -1, -2, 212, -533, 292],
    ]);
  });

  it('tempo = round(i × 10⁶ / 960) µs, 768 amostras em 798,958 ms; datas em Brasília', () => {
    expect(c.taxa).toBe('960,768');
    expect(c.rows).toHaveLength(768);
    c.rows.forEach((r, i) => {
      expect(r[0]).toBe(i + 1);
      expect(r[1]).toBe(Math.round((i * 1e6) / 960));
    });
    expect(c.rows[1][1]).toBe(1042);
    expect(c.rows[767][1]).toBe(798958);
    expect(c.inicio).toBe('12/12/2026,16:09:48.634000');
    // 2ª data da C37.111 = disparo: partida do 32 na amostra 366 → 381,25 ms
    expect(o.inicio_falta_ms).toBe(381.25);
    expect(c.disparo).toBe('12/12/2026,16:09:49.015250');
    expect(c.l[0]).toBe('DJ-MED,pextron-urp6000,1999');
  });

  it('canais VA VB VC IA IB IC IN com fase; tensão no primário pela leitura do relé × RTP', () => {
    expect(c.analog.map((a) => `${a[1]}/${a[2]}`)).toEqual(['VA/A', 'VB/B', 'VC/C', 'IA/A', 'IB/B', 'IC/C', 'IN/N']);
    expect(c.analog.slice(0, 3).every((a) => a[4] === 'kV')).toBe(true);
    // 126,57 V secundários × RTP 120 = 15,19 kV RMS fase-neutro (o relé lê 15,2 kV hoje, já no primário)
    const rms = (k: number) => {
      const a = Number(c.analog[k][5]);
      return Math.sqrt(c.rows.reduce((s, r) => s + (a * r[2 + k]) ** 2, 0) / c.rows.length);
    };
    expect(rms(0)).toBeGreaterThan(15.1);
    expect(rms(0)).toBeLessThan(15.3);
  });

  it('corrente sem escala conferida vai em contagens (cnt, a = 1), sem número inventado', () => {
    // ~2 contagens de ruído: carga ~0 A, não dá para estimar pela leitura; 1/128 × RTC não é validado
    for (const k of [3, 4, 5, 6]) {
      expect(c.analog[k][4]).toBe('cnt');
      expect(c.analog[k][5]).toBe('1');
    }
    expect(c.analog[6][3]).toBe('IA+IB+IC');
    expect(c.rows[0].slice(5, 9)).toEqual([-2, 0, -2, -4]);
  });

  it('digitais com nome do driver: 52 fechado o tempo todo e a partida do 32 em dois pulsos', () => {
    expect(c.digit.map((d) => `${d[1]}|${d[4]}`)).toEqual(['52 Disjuntor fechado|1', 'P32 Partida 32|0']);
    const col = (k: number) => c.rows.map((r) => r[2 + c.analog.length + k]);
    expect(col(0).every((v) => v === 1)).toBe(true);
    expect(o.abertura_ms).toBeNull();
    const p32 = col(1);
    const subidas = p32.flatMap((v, i) => (i > 0 && v !== p32[i - 1] ? [`${i}:${v}`] : []));
    expect(subidas).toEqual(['366:1', '374:0', '559:1', '567:0']);
  });

  it('sem leitura do relé e sem catálogo: tensão também vai em contagens', () => {
    const sem = decodificar({ rtc: 80, rtp: 120 }, {});
    const g = gerarComtrade(sem, { estacao: 'DJ-MED' });
    const l = ler(g.cfg, g.dat);
    expect(l.analog.every((a) => a[4] === 'cnt')).toBe(true);
    expect(l.rows[0].slice(2, 5)).toEqual([21, -456, 405]);
  });
});
