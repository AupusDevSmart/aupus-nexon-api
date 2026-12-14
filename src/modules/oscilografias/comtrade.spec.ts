import {
  COMTRADE_FALTANDO,
  COMTRADE_MAX,
  dataHoraComtrade,
  escalaCanal,
  gerarComtrade,
  nomeBaseComtrade,
  realComtrade,
  textoComtrade,
} from './comtrade';
import type { OscilografiaNormalizada } from './oscilografia.types';

/** Leitor mínimo de COMTRADE 1999 ASCII (só o que o escritor produz), para o round-trip. */
function lerComtrade(cfg: string, dat: string) {
  const l = cfg.split('\r\n');
  expect(l[l.length - 1]).toBe('');
  const [estacao, dispositivo, ano] = l[0].split(',');
  const [total, nA, nD] = l[1].split(',');
  const na = parseInt(nA, 10);
  const nd = parseInt(nD, 10);
  const analog = l.slice(2, 2 + na).map((s) => {
    const c = s.split(',');
    return { n: +c[0], id: c[1], ph: c[2], ccbm: c[3], uu: c[4], a: +c[5], b: +c[6], min: +c[8], max: +c[9], ps: c[12], campos: c.length };
  });
  const digit = l.slice(2 + na, 2 + na + nd).map((s) => {
    const c = s.split(',');
    return { n: +c[0], id: c[1], y: +c[4], campos: c.length };
  });
  let i = 2 + na + nd;
  const lf = +l[i++];
  const nrates = +l[i++];
  const [samp, endsamp] = l[i++].split(',').map(Number);
  const inicio = l[i++];
  const disparo = l[i++];
  const ft = l[i++];
  const timemult = +l[i++];
  const linhas = dat.split('\r\n');
  expect(linhas[linhas.length - 1]).toBe('');
  const rows = linhas.slice(0, -1).map((s) => s.split(',').map(Number));
  return { estacao, dispositivo, ano, total: +total, na, nd, analog, digit, lf, nrates, samp, endsamp, inicio, disparo, ft, timemult, rows, totalLinhasCfg: i };
}

function oscilografia(n = 768): OscilografiaNormalizada {
  const taxa = 960;
  const seno = (amp: number, fase: number) =>
    Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * 60 * i) / taxa + fase));
  const ia = seno(250, 0);
  const ib = seno(250, (-2 * Math.PI) / 3);
  const ic = seno(1800, (2 * Math.PI) / 3); // falta na fase C
  return {
    taxa_hz: taxa,
    freq_nominal: 60,
    inicio: '2026-12-14T13:02:11.120Z',
    inicio_falta_ms: 100.5,
    abertura_ms: 183.3,
    duracao_ms: (n * 1000) / taxa,
    analogicos: [
      { id: 'VA', fase: 'A', unidade: 'kV', amostras: seno(11.27, 0) },
      { id: 'VB', fase: 'B', unidade: 'kV', amostras: seno(11.27, (-2 * Math.PI) / 3) },
      { id: 'VC', fase: 'C', unidade: 'kV', amostras: seno(11.27, (2 * Math.PI) / 3) },
      { id: 'IA', fase: 'A', unidade: 'A', amostras: ia },
      { id: 'IB', fase: 'B', unidade: 'A', amostras: ib },
      { id: 'IC', fase: 'C', unidade: 'A', amostras: ic },
      { id: 'IN', fase: 'N', unidade: 'A', amostras: ia.map((v, i) => v + ib[i] + ic[i]), calculado: true },
    ],
    digitais: [
      { id: '52', nome: 'Disjuntor fechado', amostras: Array.from({ length: n }, (_, i) => (i < 176 ? 1 : 0)) },
      { id: '50', nome: 'Trip sobrecorrente, instantânea', amostras: Array.from({ length: n }, (_, i) => (i >= 120 && i < 200 ? 1 : 0)) },
    ],
    validado_em_bancada: false,
  };
}

describe('COMTRADE C37.111-1999 ASCII', () => {
  it('cfg: cabeçalho, contagem de canais, taxa, datas, ASCII e timemult', () => {
    const { cfg, dat } = gerarComtrade(oscilografia(), { estacao: 'DJ Geral — Subestação, Cabine 1', dispositivo: 'pextron-urp6000' });
    const c = lerComtrade(cfg, dat);
    expect(c.estacao).toBe('DJ Geral  Subestacao Cabine 1'.replace(/\s+/g, ' '));
    expect(c.dispositivo).toBe('pextron-urp6000');
    expect(c.ano).toBe('1999');
    expect(c.total).toBe(9);
    expect(c.na).toBe(7);
    expect(c.nd).toBe(2);
    expect(c.analog.map((a) => a.id)).toEqual(['VA', 'VB', 'VC', 'IA', 'IB', 'IC', 'IN']);
    expect(c.analog.map((a) => a.ph)).toEqual(['A', 'B', 'C', 'A', 'B', 'C', 'N']);
    expect(c.analog[6].ccbm).toBe('IA+IB+IC');
    expect(c.analog.map((a) => a.uu)).toEqual(['kV', 'kV', 'kV', 'A', 'A', 'A', 'A']);
    expect(c.analog.every((a) => a.campos === 13 && a.b === 0 && a.ps === 'P' && a.min === -COMTRADE_MAX && a.max === COMTRADE_MAX)).toBe(true);
    expect(c.digit).toEqual([
      { n: 1, id: '52 Disjuntor fechado', y: 1, campos: 5 },
      { n: 2, id: '50 Trip sobrecorrente instantanea', y: 0, campos: 5 },
    ]);
    expect(c.lf).toBe(60);
    expect(c.nrates).toBe(1);
    expect(c.samp).toBe(960);
    expect(c.endsamp).toBe(768);
    // 13:02:11.120Z = 10:02:11.120 em Brasília; disparo 100,5 ms depois
    expect(c.inicio).toBe('14/12/2026,10:02:11.120000');
    expect(c.disparo).toBe('14/12/2026,10:02:11.220500');
    expect(c.ft).toBe('ASCII');
    expect(c.timemult).toBe(1);
    expect(cfg.split('\r\n').length - 1).toBe(c.totalLinhasCfg);
    expect(/^[\x20-\x7E\r\n]*$/.test(cfg)).toBe(true);
    expect(cfg.replace(/\r\n/g, '').includes('\n')).toBe(false);
  });

  it('dat: uma linha por amostra, n sequencial, tempo em µs, inteiros na faixa', () => {
    const o = oscilografia();
    const { cfg, dat } = gerarComtrade(o, { estacao: 'DJ' });
    const c = lerComtrade(cfg, dat);
    expect(c.rows).toHaveLength(768);
    expect(c.rows.every((r) => r.length === 2 + 7 + 2)).toBe(true);
    expect(c.rows.map((r) => r[0])).toEqual(Array.from({ length: 768 }, (_, i) => i + 1));
    expect(c.rows[1][1]).toBe(1042); // 1e6/960 = 1041,67 µs
    expect(c.rows[767][1]).toBe(Math.round((767 * 1e6) / 960));
    for (const r of c.rows) {
      for (const v of r.slice(2, 9)) {
        expect(Number.isInteger(v)).toBe(true);
        expect(Math.abs(v)).toBeLessThanOrEqual(COMTRADE_MAX);
      }
      for (const v of r.slice(9)) expect([0, 1]).toContain(v);
    }
    expect(/^[0-9,\r\n-]*$/.test(dat)).toBe(true);
  });

  it('round-trip: a * inteiro reconstrói o valor primário dentro de meio passo', () => {
    const o = oscilografia();
    const { cfg, dat } = gerarComtrade(o, { estacao: 'DJ' });
    const c = lerComtrade(cfg, dat);
    o.analogicos.forEach((canal, k) => {
      const a = c.analog[k].a;
      const max = Math.max(...canal.amostras.map(Math.abs));
      expect(a).toBeGreaterThan(0);
      expect(max / a).toBeLessThanOrEqual(COMTRADE_MAX + 0.5);
      canal.amostras.forEach((x, i) => {
        const y = a * c.rows[i][2 + k] + c.analog[k].b;
        expect(Math.abs(y - x)).toBeLessThanOrEqual(a / 2 + 1e-9);
      });
    });
    o.digitais.forEach((canal, k) => {
      expect(c.rows.map((r) => r[9 + k])).toEqual(canal.amostras);
    });
  });

  it('amostra faltando vira 99999 e canal zerado não divide por zero', () => {
    const e = escalaCanal([0, 0, 0]);
    expect(e.aTexto).toBe('1');
    expect(e.inteiros).toEqual([0, 0, 0]);
    const f = escalaCanal([1, NaN, -2]);
    expect(f.inteiros[1]).toBe(COMTRADE_FALTANDO);
    expect(f.inteiros[2]).toBe(-COMTRADE_MAX);
  });

  it('canais de tamanhos diferentes: completa até o maior (digital repete o último estado)', () => {
    const o = oscilografia(10);
    o.digitais[0].amostras = [1, 1, 0];
    const { cfg, dat } = gerarComtrade(o, { estacao: 'DJ' });
    const c = lerComtrade(cfg, dat);
    expect(c.endsamp).toBe(10);
    expect(c.rows.map((r) => r[9])).toEqual([1, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('recusa taxa inválida e registro vazio', () => {
    expect(() => gerarComtrade({ ...oscilografia(4), taxa_hz: 0 }, { estacao: 'x' })).toThrow(/taxa_hz/);
    expect(() => gerarComtrade({ ...oscilografia(4), analogicos: [], digitais: [] }, { estacao: 'x' })).toThrow(/sem amostras/);
  });

  it('helpers: texto, real sem notação científica, data e nome do arquivo', () => {
    expect(textoComtrade('Proteção, fase A\n', 64)).toBe('Protecao fase A');
    expect(textoComtrade('', 64, 'NexON')).toBe('NexON');
    expect(realComtrade(1e-7)).toBe('0.0000001');
    expect(realComtrade(0.1127011270)).toBe('0.112701127');
    expect(realComtrade(960)).toBe('960');
    expect(dataHoraComtrade(Date.parse('2026-01-01T02:00:00.000Z') * 1000 + 7)).toBe('31/12/2025,23:00:00.000007');
    expect(nomeBaseComtrade('DJ Geral / Cabine', '2026-12-14T13:02:11.120Z')).toBe('DJ_Geral_Cabine_20261214_100211');
  });
});
