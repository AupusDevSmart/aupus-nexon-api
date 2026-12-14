import {
  completarDias,
  diasDoPeriodo,
  fluxoFaltante,
  inicioDoDiaUtc,
  integrarPotencia,
  montarFluxo,
  montarFluxoDias,
  somarBaldesPorDia,
  type BaldeFluxo,
  type FluxoDia,
  type FluxoDiaMedido,
  type FluxoDias,
} from './fluxo-energia';

const ts = (iso: string) => new Date(iso);
const b = (iso: string, c: number, i: number, ckwh: number, ikwh: number): BaldeFluxo => ({
  b: ts(iso).getTime() / 1000,
  consumida_kw: c,
  injetada_kw: i,
  consumida_kwh: ckwh,
  injetada_kwh: ikwh,
});

describe('fluxo do disjuntor (NEXON-219)', () => {
  it('período: semana de segunda a domingo, mês do dia 1 ao último', () => {
    expect(diasDoPeriodo('dia', '2026-12-14')).toEqual({ inicio: '2026-12-14', fim: '2026-12-14' });
    // 14/12/2026 é segunda; 20/12 domingo
    expect(diasDoPeriodo('semana', '2026-12-14')).toEqual({ inicio: '2026-12-14', fim: '2026-12-20' });
    expect(diasDoPeriodo('semana', '2026-12-20')).toEqual({ inicio: '2026-12-14', fim: '2026-12-20' });
    expect(diasDoPeriodo('semana', '2027-01-01')).toEqual({ inicio: '2026-12-28', fim: '2027-01-03' });
    expect(diasDoPeriodo('mes', '2028-02-10')).toEqual({ inicio: '2028-02-01', fim: '2028-02-29' });
    expect(inicioDoDiaUtc('2026-12-14').toISOString()).toBe('2026-12-14T03:00:00.000Z');
  });

  it('integra a potência: positiva = consumida, negativa = injetada, lacuna limitada a 5 min', () => {
    const r = integrarPotencia([
      { ts: ts('2026-12-14T13:00:00Z'), kw: 60 }, // 1 min a 60 kW = 1 kWh
      { ts: ts('2026-12-14T13:01:00Z'), kw: -30 }, // 2 min a −30 kW = 1 kWh injetado
      { ts: ts('2026-12-14T13:03:00Z'), kw: 12 }, // lacuna de 1 h conta 5 min = 1 kWh
      { ts: ts('2026-12-14T14:03:00Z'), kw: null },
      { ts: ts('2026-12-14T14:04:00Z'), kw: 5 },
    ]);
    expect(r.consumida_kwh).toBeCloseTo(2, 6);
    expect(r.injetada_kwh).toBeCloseTo(1, 6);
  });

  it('dia: 288 pontos de 5 min, sem leitura e futuro = null, totais somam a energia', () => {
    const agora = ts('2026-12-14T13:07:00Z'); // 10:07 em Brasília
    const r = montarFluxo('dia', '2026-12-14', [
      b('2026-12-14T13:00:00Z', 40, 0, 3.2, 0),
      b('2026-12-14T13:05:00Z', 0, 10, 0, 0.8),
      b('2026-12-14T13:10:00Z', 99, 0, 99, 0), // depois de agora: ignorado
    ], agora) as FluxoDia;
    expect(r.periodo).toBe('dia');
    expect(r.pontos).toHaveLength(288);
    expect(r.pontos[0].em).toBe('2026-12-14T03:00:00.000Z');
    const p = (iso: string) => r.pontos.find((x) => x.em === iso)!;
    expect(p('2026-12-14T13:00:00.000Z')).toEqual({ em: '2026-12-14T13:00:00.000Z', consumida_kw: 40, injetada_kw: 0 });
    expect(p('2026-12-14T13:05:00.000Z').injetada_kw).toBe(10);
    expect(p('2026-12-14T12:55:00.000Z').consumida_kw).toBeNull();
    expect(p('2026-12-14T13:10:00.000Z').consumida_kw).toBeNull();
    expect(r.totais).toEqual({ consumida_kwh: 3.2, injetada_kwh: 0.8 });
  });

  it('semana/mês: kWh por dia local, dia futuro = null, sem leitura = null', () => {
    const agora = ts('2026-12-16T15:00:00Z'); // quarta
    const r = montarFluxo('semana', '2026-12-16', [
      b('2026-12-14T03:00:00Z', 1, 0, 10, 0), // segunda 00:00 local
      b('2026-12-15T02:55:00Z', 1, 0, 5, 1), // segunda 23:55 local
      b('2026-12-16T12:00:00Z', 0, 1, 0, 2.5),
    ], agora) as FluxoDias;
    expect(r.inicio).toBe('2026-12-14');
    expect(r.fim).toBe('2026-12-20');
    expect(r.dias).toHaveLength(7);
    expect(r.dias[0]).toEqual({ dia: '2026-12-14', consumida_kwh: 15, injetada_kwh: 1 });
    expect(r.dias[1]).toEqual({ dia: '2026-12-15', consumida_kwh: null, injetada_kwh: null });
    expect(r.dias[2]).toEqual({ dia: '2026-12-16', consumida_kwh: 0, injetada_kwh: 2.5 });
    expect(r.dias[3].consumida_kwh).toBeNull();
    expect(r.totais).toEqual({ consumida_kwh: 15, injetada_kwh: 3.5 });

    const mes = montarFluxo('mes', '2026-12-16', [], agora) as FluxoDias;
    expect(mes.dias).toHaveLength(31);
    expect(mes.totais).toEqual({ consumida_kwh: null, injetada_kwh: null });
  });

  describe('semana/mês pelo resumo diário (ADR 0003)', () => {
    const m = (dia: string, leituras: number | null, c: number | null, i: number | null): FluxoDiaMedido => ({
      dia, leituras, consumida_kwh: c, injetada_kwh: i,
    });

    it('separa dia guardado, dia sem linha e linha antiga sem fluxo; intervalo cobre os que faltam', () => {
      const dias = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'];
      const r = fluxoFaltante(dias, [
        m('2026-12-01', 10, 5, 1),
        m('2026-12-02', null, null, null), // guardada antes da migração 2026-12-14d
        m('2026-12-03', 0, null, null), // calculado, sem leitura de potência: não recalcula
        m('2026-12-05', 3, 0.5, 0),
      ]);
      expect(r.prontos.map((p) => p.dia)).toEqual(['2026-12-01', '2026-12-03', '2026-12-05']);
      expect(r.semFluxo).toEqual(['2026-12-02']);
      expect(r.semLinha).toEqual(['2026-12-04']);
      expect(r.intervalo).toEqual({ inicio: '2026-12-02', fim: '2026-12-05' });
      expect(fluxoFaltante(['2026-12-01'], [m('2026-12-01', 1, 1, 0)]).intervalo).toBeNull();
    });

    it('dia calculado sem leitura de potência vira 0 leituras (guardado, não recalculado)', () => {
      expect(completarDias(['2026-12-01', '2026-12-02'], [m('2026-12-02', 4, 1.5, 0)])).toEqual([
        m('2026-12-01', 0, null, null),
        m('2026-12-02', 4, 1.5, 0),
      ]);
    });

    it('monta os dias: 0 leituras, não calculado e futuro = null; arredonda e soma', () => {
      const agora = ts('2026-12-16T15:00:00Z'); // quarta
      const r = montarFluxoDias('semana', '2026-12-16', [
        m('2026-12-14', 288, 12.345, 0.004),
        m('2026-12-15', 0, null, null),
        m('2026-12-16', 100, 1, 2),
        m('2026-12-17', 5, 9, 9), // futuro
      ], agora);
      expect(r).toMatchObject({ periodo: 'semana', inicio: '2026-12-14', fim: '2026-12-20' });
      expect(r.dias[0]).toEqual({ dia: '2026-12-14', consumida_kwh: 12.35, injetada_kwh: 0 });
      expect(r.dias[1]).toEqual({ dia: '2026-12-15', consumida_kwh: null, injetada_kwh: null });
      expect(r.dias[2]).toEqual({ dia: '2026-12-16', consumida_kwh: 1, injetada_kwh: 2 });
      expect(r.dias[3].consumida_kwh).toBeNull();
      expect(r.totais).toEqual({ consumida_kwh: 13.35, injetada_kwh: 2 });
    });

    it('baldes somados por dia local batem com o mesmo dia montado pelo resumo', () => {
      const baldes = [b('2026-12-14T03:00:00Z', 1, 0, 10, 0), b('2026-12-15T02:55:00Z', 1, 0, 5, 1)];
      expect(somarBaldesPorDia(baldes)).toEqual([m('2026-12-14', 2, 15, 1)]);
    });
  });
});
