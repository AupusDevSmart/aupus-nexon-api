import { aplicarRelacoesRele } from './rele-relacoes';

describe('aplicarRelacoesRele', () => {
  it('leva corrente, tensão e potência para o primário', () => {
    const d = aplicarRelacoesRele({ ia: 0.23, ib: 0.22, ic: 0.22, in: 0, va: 127, vb: 127, vc: 127, pa_total: -87.5, pr_total: 12, freq: 60, cosfi_a: -0.99, rtc_fn: 40, rtp: 120 });
    expect(d.ia).toBeCloseTo(9.2);
    expect(d.va).toBeCloseTo(15240);
    expect(d.pa_total).toBeCloseTo(-87.5 * 4800);
    expect(d.pr_total).toBeCloseTo(12 * 4800);
    expect(d.freq).toBe(60);
    expect(d.cosfi_a).toBe(-0.99);
    expect(d._rel).toEqual({ rtc: 40, rtp: 120 });
  });

  it('não multiplica duas vezes (replay)', () => {
    const d = aplicarRelacoesRele(aplicarRelacoesRele({ ia: 1, va: 1, rtc_fn: 10, rtp: 10 }));
    expect(d.ia).toBe(10);
    expect(d.va).toBe(10);
  });

  it('sem relações válidas não mexe', () => {
    expect(aplicarRelacoesRele({ ia: 1, va: 2 })).toEqual({ ia: 1, va: 2 });
    expect(aplicarRelacoesRele({ ia: 1, rtc_fn: 0, rtp: 1 }).ia).toBe(1);
    expect(aplicarRelacoesRele({ ia: 1, rtc_fn: 5, rtp: null }).ia).toBe(1);
  });

  it('RTC/RTP = 1 só marca', () => {
    const d = aplicarRelacoesRele({ ia: 0.5, va: 127, rtc_fn: 1, rtp: 1 });
    expect(d.ia).toBe(0.5);
    expect(d._rel).toEqual({ rtc: 1, rtp: 1 });
  });
});
