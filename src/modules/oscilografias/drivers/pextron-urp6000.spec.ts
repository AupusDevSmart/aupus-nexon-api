import { driverPorCatalogo, escritaPermitida, hexParaRegs, listaBrancaEfetiva, mesclarConfig } from './index';
import { DEFAULTS_URP6000, pextronUrp6000 } from './pextron-urp6000';

/**
 * Registradores sintéticos no formato assumido (manual URP600X tab. 20.33): 16 por amostra,
 * time DNP3 nos 3 primeiros, IA IB IC ID VA VB VC VAS em 12 bits (complemento de 2) e bits.
 */
function sintetico(opts: {
  n?: number;
  ampI?: (i: number) => number;
  ampV?: number;
  bits?: (i: number) => number[]; // pontos do objeto 01 ligados na amostra i
  t0?: number;
}) {
  const n = opts.n ?? 768;
  const regs = new Uint16Array(n * 16);
  const enc = (x: number) => (Math.round(x) & 0x0fff);
  const t0 = opts.t0 ?? Date.UTC(2026, 11, 14, 13, 2, 11, 120);
  for (let i = 0; i < n; i++) {
    const b = i * 16;
    const ms = t0 + Math.round((i * 1000) / 960);
    regs[b] = ms % 0x10000;
    regs[b + 1] = Math.floor(ms / 0x10000) % 0x10000;
    regs[b + 2] = Math.floor(ms / 0x100000000) % 0x10000;
    const w = (2 * Math.PI * i) / 16;
    const aI = opts.ampI ? opts.ampI(i) : 100;
    const aV = opts.ampV ?? 1000;
    regs[b + 3] = enc(aI * Math.sin(w));
    regs[b + 4] = enc(aI * Math.sin(w - (2 * Math.PI) / 3));
    regs[b + 5] = enc(aI * 1.1 * Math.sin(w + (2 * Math.PI) / 3)); // desequilíbrio → IN ≠ 0
    regs[b + 6] = enc(7);
    regs[b + 7] = enc(aV * Math.sin(w));
    regs[b + 8] = enc(aV * Math.sin(w - (2 * Math.PI) / 3));
    regs[b + 9] = enc(aV * Math.sin(w + (2 * Math.PI) / 3));
    for (const p of opts.bits ? opts.bits(i) : [6]) {
      if (p < 80) regs[b + 11 + (p >> 4)] |= 1 << (p & 15);
      else regs[b + 3 + ((p - 80) >> 2)] |= 1 << (12 + ((p - 80) & 3));
    }
  }
  return regs;
}

describe('driver Pextron URP6000', () => {
  it('registra pelo catalog_id e planeja 35000–47287', () => {
    expect(driverPorCatalogo('pextron-urp6000')).toBe(pextronUrp6000);
    expect(driverPorCatalogo('PEXTRON-URP6000')).toBe(pextronUrp6000);
    expect(driverPorCatalogo('siemens-7sr10')).toBeNull();
    const p = pextronUrp6000.planejar(DEFAULTS_URP6000);
    expect(p).toEqual({ regIndice: 785, regSelecao: 796, blocos: [{ start: 35000, count: 12288 }] });
    expect(35000 + 12288 - 1).toBe(47287);
  });

  it('mais nova = quantidade − 1; quantidade 0 = nada gravado', () => {
    expect(pextronUrp6000.indiceMaisNova(3, DEFAULTS_URP6000)).toBe(2);
    expect(pextronUrp6000.indiceMaisNova(0, DEFAULTS_URP6000)).toBeNull();
    expect(pextronUrp6000.indiceMaisNova(5, { ...DEFAULTS_URP6000, indice_mais_nova: 'valor' })).toBe(5);
  });

  it('escala, ordem dos canais e IN residual', () => {
    const cfg = mesclarConfig(pextronUrp6000, { rtc: 40, rtp: 120 });
    const d = pextronUrp6000.decodificar(sintetico({}), cfg);
    expect(d.analogicos.map((c) => c.id)).toEqual(['VA', 'VB', 'VC', 'IA', 'IB', 'IC', 'IN']);
    expect(d.taxa_hz).toBe(960);
    expect(d.duracao_ms).toBe(800);
    expect(d.validado_em_bancada).toBe(false);
    // amostra 4 = pico (sin 90°): IA = 100 × 40 / 128 A ; VA = 1000 × 120 / 128 / 1000 kV
    const ia = d.analogicos[3].amostras;
    expect(ia[4]).toBeCloseTo((100 * 40) / 128, 3);
    expect(d.analogicos[0].amostras[4]).toBeCloseTo((1000 * 120) / 128 / 1000, 3);
    // valor negativo (complemento de 2 em 12 bits)
    expect(ia[12]).toBeCloseTo((-100 * 40) / 128, 3);
    const IN = d.analogicos[6];
    expect(IN.calculado).toBe(true);
    for (const i of [0, 5, 100, 700]) {
      expect(IN.amostras[i]).toBeCloseTo(ia[i] + d.analogicos[4].amostras[i] + d.analogicos[5].amostras[i], 3);
    }
    expect(Math.max(...IN.amostras.map(Math.abs))).toBeGreaterThan(1); // desequilíbrio aparece
    expect(d.inicio).toBe('2026-12-14T13:02:11.120Z');
  });

  it('início da falta pelo bit de partida/trip e abertura pelo 52 (1→0)', () => {
    const regs = sintetico({
      ampI: (i) => (i >= 200 ? 800 : 100),
      bits: (i) => {
        const on: number[] = [];
        if (i < 280) on.push(6); // 52 fechado até a amostra 280
        if (i >= 210) on.push(81); // partida 59A (parâmetro 81, nibble do REG 3)
        if (i >= 250) on.push(33); // trip 59A
        return on;
      },
    });
    const d = pextronUrp6000.decodificar(regs, DEFAULTS_URP6000);
    expect(d.inicio_falta_ms).toBeCloseTo((210 * 1000) / 960, 3);
    expect(d.abertura_ms).toBeCloseTo((280 * 1000) / 960, 3);
    const ids = d.digitais.map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining(['52', 'P59A', '59A']));
    expect(d.digitais.find((x) => x.id === '59A')!.amostras.indexOf(1)).toBe(250);
    expect(ids).not.toContain('B27'); // nunca mudou nem é atuação
  });

  it('sem bits de atuação: início da falta quando |I| passa de 2× o RMS pré-falta', () => {
    const regs = sintetico({ ampI: (i) => (i >= 300 ? 900 : 100), bits: () => [6] });
    const d = pextronUrp6000.decodificar(regs, DEFAULTS_URP6000);
    expect(d.inicio_falta_ms).not.toBeNull();
    const amostra = (d.inicio_falta_ms! * 960) / 1000;
    expect(amostra).toBeGreaterThanOrEqual(300);
    expect(amostra).toBeLessThan(300 + 16); // dentro do 1º ciclo da falta
    expect(d.abertura_ms).toBeNull();
  });

  it('relógio implausível usa o disparo; canal de terra opcional', () => {
    const regs = sintetico({ t0: 5 });
    const disparoEm = new Date('2026-12-14T10:00:00.000Z');
    const d = pextronUrp6000.decodificar(regs, mesclarConfig(pextronUrp6000, { canal_terra: true }), { disparoEm });
    expect(new Date(d.inicio).getTime()).toBeLessThanOrEqual(disparoEm.getTime());
    expect(d.analogicos.map((c) => c.id)).toContain('IG');
    expect(d.analogicos.find((c) => c.id === 'IG')!.amostras[0]).toBeCloseTo(7 / 128, 4);
  });

  it('override do mapeamento não aceita escala inválida', () => {
    const cfg = mesclarConfig(pextronUrp6000, { rtc: 0, escala_corrente: 'x', validado_em_bancada: true });
    expect(cfg.rtc).toBe(1);
    expect(cfg.escala_corrente).toBe(1 / 128);
    expect(cfg.validado_em_bancada).toBe(true);
  });

  it('hex da TON → registradores', () => {
    expect(Array.from(hexParaRegs('0A1BFFFF0000'))).toEqual([0x0a1b, 0xffff, 0]);
    expect(() => hexParaRegs('0A1')).toThrow();
  });
});

describe('mesclarConfig e lista branca de escrita', () => {
  it('TC/TP do relé ganham do catálogo', () => {
    const cfg = mesclarConfig(pextronUrp6000, { rtc: 10, rtp: 20, por_msg: 128 }, { rtc: 40, rtp: 120 });
    expect(cfg.rtc).toBe(40);
    expect(cfg.rtp).toBe(120);
    expect(cfg.por_msg).toBe(128);
    expect(mesclarConfig(pextronUrp6000, { rtc: 10 }).rtc).toBe(10); // sem TC no relé, vale o catálogo
  });

  it('catálogo só estreita a lista fixa do driver', () => {
    expect(mesclarConfig(pextronUrp6000, { regs_escrita: [796, 797, 0] }).regs_escrita).toEqual([{ reg: 796, min: 0, max: 15 }]);
    expect(mesclarConfig(pextronUrp6000, { regs_escrita: [{ reg: 796, min: 2, max: 99 }] }).regs_escrita).toEqual([{ reg: 796, min: 2, max: 15 }]);
    expect(mesclarConfig(pextronUrp6000, { regs_escrita: [797] }).regs_escrita).toEqual([]);
    expect(listaBrancaEfetiva(null, [1, 2, 3, 4, 5])).toHaveLength(4);
    const lista = mesclarConfig(pextronUrp6000).regs_escrita;
    expect(escritaPermitida(lista, 796, 15)).toBe(true);
    expect(escritaPermitida(lista, 796, 16)).toBe(false);
    expect(escritaPermitida(lista, 797, 1)).toBe(false);
  });
});
