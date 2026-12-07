import { ehTelemetriaDeRele, protecoesAtivas } from './protecao-rele-alarme.service';

describe('protecoesAtivas', () => {
  it('agrupa fases da mesma função', () => {
    const m = protecoesAtivas({ f27a: 1, f27b: 1, f27c: 1, f51n: 0, va: 127 });
    expect([...m.keys()]).toEqual(['27']);
    expect(m.get('27')!.fases).toEqual(['A', 'B', 'C']);
  });
  it('lib_86 = 0 vira 86 do painel bloqueado; = 1 não', () => {
    expect(protecoesAtivas({ lib_86: 0 }).has('86_painel')).toBe(true);
    expect(protecoesAtivas({ lib_86: 1 }).size).toBe(0);
  });
  it('funções sem fase e campos alheios', () => {
    const m = protecoesAtivas({ f86: 1, fba: 1, freq: 60, ia: 1 });
    expect([...m.keys()].sort()).toEqual(['86', 'fba']);
    expect(m.get('fba')!.severidade).toBe('ALTA');
  });
  it('reconhece telemetria de relé', () => {
    expect(ehTelemetriaDeRele({ f27a: 0 })).toBe(true);
    expect(ehTelemetriaDeRele({ Pt: 1, Va: 220 })).toBe(false);
  });
});
