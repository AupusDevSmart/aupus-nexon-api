import {
  agruparUltrapassagens, avaliarDemanda, fatorPotencia, fimDaJanela, fpPorHora, intervaloAtual, janelas15, janelaTxt,
  kwComSinal, maximosDoMes, medidaDosPulsos, projetar, ultrapassou, type Medida,
} from './ssu-medidor.util';
import { montarEventosMedidor } from '../../historico-eventos/montar-medidor';

const T = (s: string) => new Date(`2026-12-21T${s}Z`).getTime();
const bloco = (fim: string, kw: number, kvar = 0, h = 0.25): Medida => ({ fim: T(fim), h, c: Math.max(0, kw) * h, i: Math.max(0, -kw) * h, q: kvar * h });
const contr = { carga: 230, geracao: 295 };

describe('SSU: sinais', () => {
  const p = { phf: 0, phr: 0, qhfi: 0, qhfc: 0, qhri: 0, qhrc: 0 };
  it('reativo: Q1 e Q2 vêm da rede (+), Q3 e Q4 saem para a rede (−)', () => {
    expect(medidaDosPulsos({ ...p, qhfi: 10 }, 0.1, 0.25, 0).q).toBeCloseTo(1);
    expect(medidaDosPulsos({ ...p, qhfc: 10 }, 0.1, 0.25, 0).q).toBeCloseTo(1);
    expect(medidaDosPulsos({ ...p, qhri: 10 }, 0.1, 0.25, 0).q).toBeCloseTo(-1);
    expect(medidaDosPulsos({ ...p, qhrc: 10 }, 0.1, 0.25, 0).q).toBeCloseTo(-1);
  });
  it('FP: mesmo sentido = indutivo, sentidos opostos = capacitivo; sem fluxo não tem FP', () => {
    expect(fatorPotencia(80, 60)).toEqual({ fp: 0.8, natureza: 'ind' });
    expect(fatorPotencia(-80, -60)).toEqual({ fp: 0.8, natureza: 'ind' });
    expect(fatorPotencia(-80, 60)).toEqual({ fp: 0.8, natureza: 'cap' });
    expect(fatorPotencia(80, -60)).toEqual({ fp: 0.8, natureza: 'cap' });
    expect(fatorPotencia(0, 0)).toBeNull();
  });
  it('usa o sinal de menos tipográfico e não põe sinal em zero', () => {
    expect(kwComSinal(-301)).toBe('−301,0');
    expect(kwComSinal(206.24)).toBe('+206,2');
    expect(kwComSinal(-0.01)).toBe('0,0');
  });
});

describe('SSU: janelas de 15 min', () => {
  it('soma os três blocos de 5 min e respeita o relógio do medidor adiantado ou atrasado', () => {
    const js = janelas15([bloco('17:51:07', 100, 0, 1 / 12), bloco('17:56:07', 200, 0, 1 / 12), bloco('18:01:07', 300, 0, 1 / 12)]);
    expect(js).toHaveLength(1);
    expect(js[0].fim).toBe(T('18:00:00'));
    expect(js[0].kw).toBeCloseTo(200);
    expect(fimDaJanela(T('17:59:44'), 0.25)).toBe(T('18:00:00'));
    expect(fimDaJanela(T('18:13:40'), 0.25)).toBe(T('18:15:00'));
  });
  it('dois blocos de 15 min na mesma janela não somam demanda', () => {
    const js = janelas15([bloco('17:53:00', -280), bloco('18:06:00', -290)]);
    expect(js.map((j) => Math.round(j.kw))).toEqual([-290]);
  });
});

describe('SSU: intervalo em andamento', () => {
  it('fecha pela contagem regressiva do medidor, inclusive com medidor de 5 min', () => {
    expect(intervaloAtual(T('18:15:03'), 900_000, T('18:14:20'))).toEqual({ ini: T('18:00:00'), fim: T('18:15:00'), fecha: T('18:15:03') });
    // bloco de 5 min fecha 18:06:07 (relógio 67 s atrasado) → janela 18:00–18:15 fecha 18:16:07
    expect(intervaloAtual(T('18:06:07'), 300_000, T('18:04:00'))).toEqual({ ini: T('18:00:00'), fim: T('18:15:00'), fecha: T('18:16:07') });
  });
  it('bloco atrasado avança para o próximo intervalo', () => {
    expect(intervaloAtual(T('18:00:00'), 900_000, T('18:02:00')).fim).toBe(T('18:15:00'));
  });
  it('projeção = (energia acumulada + último minuto × tempo restante) ÷ 15 min, com sinal', () => {
    const min = Array.from({ length: 5 }, (_, k) => ({ fim: T('18:00:00') + (k + 1) * 60_000, h: 1 / 60, c: 0, i: (k === 4 ? 300 : 150) / 60, q: 0 }));
    const x = projetar(min, T('18:15:00'));
    expect(x.media).toBeCloseTo(-180);
    expect(x.projecao).toBeCloseTo(-(180 * 5 + 300 * 10) / 15);
  });
  it('minuto do intervalo anterior não entra; sem minuto não há projeção', () => {
    expect(projetar([{ fim: T('18:00:03'), h: 1 / 60, c: 5, i: 0, q: 0 }], T('18:15:03'))).toEqual({ media: null, projecao: null });
    expect(projetar([], T('18:15:00'))).toEqual({ media: null, projecao: null });
  });
});

describe('SSU: demanda contratada', () => {
  const av = (projecao: number | null, ultimo: number | null = null, c: { carga: number | null; geracao: number | null } = contr) => avaliarDemanda({ potencia: projecao, media: projecao, projecao, ultimo }, c);
  it('sentido escolhe a contratada e a tolerância (5% carga, 1% geração)', () => {
    expect(av(200)).toMatchObject({ sentido: 'carga', contratada_kw: 230, tolerancia_pct: 5, situacao: 'normal' });
    expect(av(-200)).toMatchObject({ sentido: 'geracao', contratada_kw: 295, tolerancia_pct: 1, situacao: 'normal' });
  });
  it('acima da contratada = atenção; acima da tolerância = alerta; intervalo fechado acima = alarme', () => {
    expect(av(235).situacao).toBe('atencao');
    expect(av(242).situacao).toBe('alerta');
    expect(av(-297).situacao).toBe('atencao');
    expect(av(-298).situacao).toBe('alerta');
    expect(av(100, 242).situacao).toBe('alarme');
    expect(ultrapassou(241.5, contr)).toBe(false);
  });
  it('gateway sem parcial usa o último intervalo como referência', () => {
    expect(avaliarDemanda({ potencia: -296, media: null, projecao: null, ultimo: -296 }, contr)).toMatchObject({ sentido: 'geracao', situacao: 'atencao', pct_projecao: null });
  });
  it('contratada não cadastrada: nada de %, tolerância ou aviso', () => {
    expect(av(900, 900, { carga: null, geracao: 295 })).toMatchObject({ contratada_kw: null, tolerancia_kw: null, pct: null, pct_projecao: null, situacao: 'normal' });
  });
});

describe('SSU: mês e histórico', () => {
  it('máximos separados por sentido, FP pela hora cheia', () => {
    const m = maximosDoMes([bloco('17:15:00', 80, 60), bloco('17:30:00', 80, 60), bloco('17:45:00', 80, 60), bloco('18:00:00', 100, 60), bloco('18:15:00', -200, 20), bloco('18:30:00', -250, -30)], T('18:31:00'));
    expect(m.demanda_pos).toEqual({ valor: 100, em: T('17:45:00') });
    expect(m.demanda_neg).toEqual({ valor: -250, em: T('18:15:00') });
    expect(m.reativo_pos?.valor).toBeCloseTo(60);
    expect(m.reativo_neg?.valor).toBeCloseTo(-30);
    expect(m.fp_ind?.em).toBe(T('17:00:00'));
    expect(m.fp_ind?.valor).toBeCloseTo(85 / Math.hypot(85, 60));
    expect(m.fp_cap).toBeNull();
  });
  it('hora parada não vira FP', () => {
    expect(fpPorHora([bloco('17:15:00', 0.1, 3), bloco('17:30:00', 0.1, 3), bloco('17:45:00', 0.1, 3)], T('19:00:00'))).toEqual([]);
  });
  it('intervalos seguidos acima viram um evento, sem código técnico', () => {
    const grupos = agruparUltrapassagens(janelas15([bloco('17:15:00', -299), bloco('17:30:00', -301), bloco('17:45:00', -200), bloco('18:00:00', -300)]), contr);
    expect(grupos.map((g) => g.length)).toEqual([2, 1]);
    const [ev] = montarEventosMedidor('x', grupos, contr, { id: 'm', nome: 'SSU', local: null, tipo: 'medidor' }, T('19:00:00'));
    expect(ev.titulo).toBe('Ultrapassagem da demanda de geração · −301,0 kW');
    expect(ev.linha_do_tempo[1].texto).toBe(`Intervalo ${janelaTxt(T('17:15:00'), T('17:30:00'))} · média −301,0 kW`);
    expect(ev.linha_do_tempo[1].texto).toContain('14:15 – 14:30');
    expect(ev.fim_em).toBe('2026-12-21T17:30:00.000Z');
    expect(agruparUltrapassagens(janelas15([bloco('17:15:00', 900)]), { carga: null, geracao: 295 })).toEqual([]);
  });
});
