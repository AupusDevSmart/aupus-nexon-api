import { carimboDe, decodificar } from './osc-decoder';
import { gerarComtrade, zipArquivos } from './comtrade';

/** Gera a janela crua de uma oscilografia sintética: 768 amostras × 16 regs (layout do cap. 20). */
function sintetica(o: { formato?: 'deslocamento' | 'complemento2'; t0?: number; bitOn?: number; amp?: number[] } = {}) {
  const n = 768, apc = 16, rpa = 16;
  const t0 = o.t0 ?? Date.UTC(2026, 11, 13, 14, 32, 17, 427);
  const amp = o.amp ?? [100, 100, 100, 0, 1000, 1000, 1000, 0];
  const fase = [0, -120, 120, 0, 0, -120, 120, 0];
  const buf = Buffer.alloc(n * rpa * 2);
  const put = (i: number, r: number, v: number) => buf.writeUInt16BE(v & 0xffff, (i * rpa + r) * 2);
  for (let i = 0; i < n; i++) {
    const t = t0 + Math.round((i * 1000) / (60 * apc));
    put(i, 0, t % 0x10000); put(i, 1, Math.floor(t / 0x10000) % 0x10000); put(i, 2, Math.floor(t / 0x100000000));
    for (let c = 0; c < 8; c++) {
      const x = Math.round(amp[c] * Math.sin((2 * Math.PI * i) / apc + (fase[c] * Math.PI) / 180));
      const u = (o.formato ?? 'deslocamento') === 'deslocamento' ? x + 2048 : (x + 4096) % 4096;
      // bit 90 = parâmetro 80 + (reg 5 − 3)·4 + 2 → reg 5 (IC), D14
      const extra = c === 2 && i >= (o.bitOn ?? 40) + 20 ? 1 << 14 : 0;
      put(i, 3 + c, (u & 0x0fff) | extra);
    }
    // parâmetro 5 (reg 11 bit 5) liga no gatilho
    put(i, 11, i >= (o.bitOn ?? 40) ? 1 << 5 : 0);
  }
  return { buf, t0 };
}

describe('oscilografia URP6000 — decodificação', () => {
  it('formato com deslocamento, gatilho pelo 1º bit, tempo pelo carimbo e fasores', () => {
    const { buf, t0 } = sintetica();
    const o = decodificar(buf, { bits: { '5': 'Partida 59' } });
    expect(o.amostras).toBe(768);
    expect(o.formato).toBe('deslocamento');
    expect(o.carimbo).toBe(t0);
    expect(o.hora_relogio_ok).toBe(true);
    expect(o.gatilho_idx).toBe(40);
    expect(o.t_ms[40]).toBe(0);
    expect(o.t_ms[0]).toBeLessThan(0);
    const fva = o.fasores.pre.find((f) => f.canal === 'va')!;
    const fvb = o.fasores.pre.find((f) => f.canal === 'vb')!;
    const fvc = o.fasores.pre.find((f) => f.canal === 'vc')!;
    expect(fva.angulo).toBe(0);
    expect(Math.abs(fvb.angulo + 120)).toBeLessThan(1);
    expect(Math.abs(fvc.angulo - 120)).toBeLessThan(1);
    expect(Math.abs(fva.modulo - 1000 / Math.SQRT2)).toBeLessThan(2);
    // bits: o 5 (nomeado) e o 90 (D14 do reg 5)
    expect(o.bits.map((b) => b.n)).toEqual([5, 90]);
    expect(o.bits[0]).toMatchObject({ nome: 'Partida 59', nomeado: true, transicoes: [[0, 0], [40, 1]] });
    expect(o.bits[1]).toMatchObject({ nome: 'Bit 90', nomeado: false, transicoes: [[0, 0], [60, 1]] });
    // D12-D15 não entram na amostra
    expect(Math.max(...o.canais[2].contagens)).toBeLessThanOrEqual(100);
  });

  it('complemento de 2: reconhece pela continuidade da onda', () => {
    const { buf } = sintetica({ formato: 'complemento2' });
    const o = decodificar(buf);
    expect(o.formato).toBe('complemento2');
    expect(Math.abs(o.canais[4].rms_pre - 1000 / Math.SQRT2)).toBeLessThan(2);
  });

  it('escala: catálogo vence; sem catálogo, estima pela telemetria do relé', () => {
    const { buf } = sintetica();
    const est = decodificar(buf, {}, { va: 127, ia: 0 });
    const va = est.canais.find((c) => c.id === 'va')!;
    expect(va.escala_fonte).toBe('telemetria');
    expect(va.unidade).toBe('V');
    expect(Math.abs(va.rms_pre - 127)).toBeLessThan(0.5);
    // corrente zerada na telemetria: não dá para estimar → contagens
    expect(est.canais.find((c) => c.id === 'ia')!.escala_fonte).toBe('nenhuma');
    const cat = decodificar(buf, { escala: { fatores: { va: 0.5 } } }, { va: 127 });
    expect(cat.canais.find((c) => c.id === 'va')).toMatchObject({ escala_fonte: 'catalogo', fator: 0.5 });
  });

  it('relógio do relé implausível: eixo sintético a 960 Hz', () => {
    const { buf } = sintetica({ t0: 5000 });
    const o = decodificar(buf);
    expect(o.hora_relogio_ok).toBe(false);
    expect(o.t_ms[41] - o.t_ms[40]).toBeCloseTo(1000 / 960, 3);
  });

  it('carimbo: palavra baixa primeiro', () => {
    expect(carimboDe(0x5678, 0x1234, 0x0001)).toBe(0x0112345678);
  });

  it('COMTRADE 1999: cabeçalho, canais e uma linha por amostra; zip com assinatura', () => {
    const { buf } = sintetica();
    const o = decodificar(buf, {}, { va: 127 });
    const { cfg, dat } = gerarComtrade(o, 'DJ-MED', 'Rele');
    const l = cfg.split('\r\n');
    expect(l[0]).toBe('DJ-MED,Rele,1999');
    expect(l[1]).toBe('10,8A,2D');
    expect(l[2]).toMatch(/^1,IA,A,,cnt,1,0,0,-2048,4095,1,1,P$/);
    expect(l[6]).toMatch(/^5,VA,A,,V,/);
    expect(l).toContain('960,768');
    expect(l).toContain('ASCII');
    expect(l.find((x) => x.startsWith('13/12/2026,14:32:17.42'))).toBeTruthy();
    const linhas = dat.trim().split('\r\n');
    expect(linhas).toHaveLength(768);
    expect(linhas[40].split(',')).toHaveLength(2 + 8 + 2);
    const z = zipArquivos([{ nome: 'a.cfg', conteudo: cfg }, { nome: 'a.dat', conteudo: dat }]);
    expect(z.readUInt32LE(0)).toBe(0x04034b50);
    expect(z.readUInt32LE(z.length - 22)).toBe(0x06054b50);
  });
});

describe('bytes invertidos (URP6000)', () => {
  it('desinverte a hora e as amostras', () => {
    const { msDoCarimbo, troca16 } = require('./osc-decoder');
    // palavras como chegam da TON na gravação real de 14/12 (amostra 0)
    const bruto = 0x7c82 + 0x046b * 0x10000 + 0xa201 * 0x100000000;
    expect(new Date(msDoCarimbo(bruto, true)).toISOString()).toBe('2026-12-12T16:09:47.388Z');
    expect(msDoCarimbo(bruto, false)).toBe(bruto);
    expect(troca16(0xd801)).toBe(0x01d8);
  });
});
