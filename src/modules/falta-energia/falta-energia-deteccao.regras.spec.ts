import { avaliar, confirmar, horaBrasilia, lerInversor, mensagemDeteccao, type CfgDeteccao, type LeituraInversor } from './falta-energia-deteccao.regras';

const cfg: CfgDeteccao = {
  bi_ok_valor: 1, tensao_nominal_v: 220, fase_ok_pct: 90, fase_baixa_pct: 60, sem_tensao_pct: 20, dia_inicio_h: 6, dia_fim_h: 18,
};
const inv = (linha: number[], vdc: number): LeituraInversor => ({ nome: 'IV1', linha, vdc });
const DIA = 12;
const NOITE = 22;

describe('avaliar (detecção de falta de energia)', () => {
  it('normal de dia: nada', () => {
    expect(avaliar({ bi: 1, tonViva: true, horaBrasilia: DIA, inversores: [inv([246, 248, 245], 660)] }, cfg).tipo).toBeNull();
  });

  it('BI = 0 sem tensão: falta de energia', () => {
    expect(avaliar({ bi: 0, tonViva: true, horaBrasilia: DIA, inversores: [inv([0, 0, 0], 700)] }, cfg).tipo).toBe('FALTA_ENERGIA');
  });

  it('BI = 0 à noite (inversor dormindo): falta de energia', () => {
    expect(avaliar({ bi: 0, tonViva: true, horaBrasilia: NOITE, inversores: [inv([0, 0, 0], 0)] }, cfg).tipo).toBe('FALTA_ENERGIA');
  });

  it('BI = 0 sem leitura de inversor: falta de energia', () => {
    expect(avaliar({ bi: 0, tonViva: true, horaBrasilia: DIA, inversores: [] }, cfg).tipo).toBe('FALTA_ENERGIA');
  });

  it('falta de fase com BI = 1', () => {
    const r = avaliar({ bi: 1, tonViva: true, horaBrasilia: DIA, inversores: [inv([240, 120, 118], 650)] }, cfg);
    expect(r.tipo).toBe('FALTA_FASE');
    expect(r.detalhes.fase_faltando_em).toEqual(['IV1']);
  });

  it('falta de fase com BI = 0', () => {
    expect(avaliar({ bi: 0, tonViva: true, horaBrasilia: DIA, inversores: [inv([240, 120, 118], 650)] }, cfg).tipo).toBe('FALTA_FASE');
  });

  it('afundamento acima de 60% não é falta de fase', () => {
    expect(avaliar({ bi: 1, tonViva: true, horaBrasilia: DIA, inversores: [inv([240, 140, 138], 650)] }, cfg).tipo).toBeNull();
  });

  it('BI = 1, inversor acordado e sem tensão de dia: DJ caído', () => {
    expect(avaliar({ bi: 1, tonViva: true, horaBrasilia: DIA, inversores: [inv([0, 0, 0], 700)] }, cfg).tipo).toBe('DJ_CAIDO');
  });

  it('DJ caído não é avisado entre 18h e 6h', () => {
    expect(avaliar({ bi: 1, tonViva: true, horaBrasilia: 18, inversores: [inv([0, 0, 0], 700)] }, cfg).tipo).toBeNull();
    expect(avaliar({ bi: 1, tonViva: true, horaBrasilia: 5, inversores: [inv([0, 0, 0], 700)] }, cfg).tipo).toBeNull();
  });

  it('à noite com BI = 1 e inversor dormindo: nada', () => {
    expect(avaliar({ bi: 1, tonViva: true, horaBrasilia: NOITE, inversores: [inv([0, 0, 0], 0)] }, cfg).tipo).toBeNull();
  });

  it('de dia com inversor dormindo (CC baixa) não é DJ caído', () => {
    expect(avaliar({ bi: 1, tonViva: true, horaBrasilia: DIA, inversores: [inv([0, 0, 0], 20)] }, cfg).tipo).toBeNull();
  });

  it('um inversor com tensão e outro sem: não é DJ caído', () => {
    const r = avaliar({ bi: 1, tonViva: true, horaBrasilia: DIA, inversores: [inv([0, 0, 0], 700), inv([246, 247, 245], 660)] }, cfg);
    expect(r.tipo).toBeNull();
  });

  it('TON fora ou BI desconhecida: indeterminado', () => {
    expect(avaliar({ bi: 0, tonViva: false, horaBrasilia: DIA, inversores: [] }, cfg).indeterminado).toBeTruthy();
    expect(avaliar({ bi: null, tonViva: true, horaBrasilia: DIA, inversores: [] }, cfg).indeterminado).toBeTruthy();
  });
});

describe('lerInversor', () => {
  it('lê o payload do Huawei/Sungrow da Aupus II', () => {
    const l = lerInversor('IV1', { voltage: { 'phase_a-b': 246.2, 'phase_b-c': 248.6, 'phase_c-a': 245.4 }, dc: { mppt1_voltage: 659.5, mppt9_voltage: 601.4, total_power: 112356 } });
    expect(l.linha).toEqual([246.2, 248.6, 245.4]);
    expect(l.vdc).toBe(659.5);
  });
});

describe('confirmar', () => {
  it('só confirma depois de 30 s do mesmo tipo', () => {
    let s = confirmar(null, 'FALTA_ENERGIA', 0, 30);
    expect(s.confirmado).toBeNull();
    s = confirmar(s.pendente, 'FALTA_ENERGIA', 29_000, 30);
    expect(s.confirmado).toBeNull();
    s = confirmar(s.pendente, 'FALTA_ENERGIA', 30_000, 30);
    expect(s.confirmado).toBe('FALTA_ENERGIA');
    expect(s.desde).toBe(0);
  });

  it('troca de tipo reinicia a contagem', () => {
    const s = confirmar({ tipo: 'FALTA_FASE', desde: 0 }, 'FALTA_ENERGIA', 60_000, 30);
    expect(s.confirmado).toBeNull();
    expect(s.pendente).toEqual({ tipo: 'FALTA_ENERGIA', desde: 60_000 });
  });
});

describe('horaBrasilia', () => {
  it('UTC−3', () => {
    expect(horaBrasilia(new Date('2026-12-21T14:00:00Z'))).toBe(11);
    expect(horaBrasilia(new Date('2026-12-21T01:00:00Z'))).toBe(22);
  });
});

describe('mensagemDeteccao', () => {
  const ini = new Date('2026-12-21T14:30:00Z');
  it('falta em teste avisa que não reclamou', () => {
    const t = mensagemDeteccao({ tipo: 'FALTA_ENERGIA', instalacao: 'UFV Aupus II', inicio: ini, modo: 'registrar' });
    expect(t).toContain('Falta de energia na rede');
    expect(t).toContain('11h30');
    expect(t).toContain('NÃO foi aberta');
  });
  it('falta em produção', () => {
    expect(mensagemDeteccao({ tipo: 'FALTA_FASE', instalacao: 'X', inicio: ini, modo: 'ativo' })).toContain('está sendo aberta');
  });
  it('normalização com duração', () => {
    const t = mensagemDeteccao({ tipo: 'DJ_CAIDO', instalacao: 'X', inicio: ini, fim: new Date('2026-12-21T15:45:00Z'), modo: 'ativo' });
    expect(t).toContain('Tensão da usina voltou');
    expect(t).toContain('1 h 15');
  });
});
