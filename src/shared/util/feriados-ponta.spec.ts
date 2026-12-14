import { definirFeriadosExtras, ehFeriadoSemPonta, feriadosAneel, proximosFeriadosSemPonta } from './feriados-ponta';
import { momentoEmSaoPaulo, pontaVigente, type MomentoLocal } from './janela-horario';
import { avaliarRestricoes } from '../../modules/equipamentos-cmd/restricoes-comando';
import { dentroDaPonta } from '../../modules/pivos/pivo-automacao.util';

const PONTA = { ativo: true, inicio: '18:00', fim: '21:00', dias: [1, 2, 3, 4, 5] };
const em = (data: string, hhmm: string): MomentoLocal => {
  const [h, m] = hhmm.split(':').map(Number);
  return { data, minutos: h * 60 + m, diaSemana: ((new Date(`${data}T00:00:00Z`).getUTCDay() + 6) % 7) + 1 };
};

describe('feriados sem ponta (NEXON-215)', () => {
  afterEach(() => definirFeriadosExtras([]));

  it('lista da ANEEL de 2027: fixos + Carnaval, Sexta-feira Santa e Corpus Christi', () => {
    const datas = feriadosAneel(2027).map((f) => f.data);
    expect(datas).toHaveLength(11);
    // Páscoa 2027 = 28/03
    expect(datas).toEqual(expect.arrayContaining(['2027-02-09', '2027-03-26', '2027-05-27', '2027-12-25', '2027-01-01']));
  });

  it('feriado estadual/consciência negra não entra por padrão; extra do cadastro entra', () => {
    expect(ehFeriadoSemPonta('2026-11-20')).toBe(false);
    definirFeriadosExtras(['11-20']);
    expect(ehFeriadoSemPonta('2026-11-20')).toBe(true);
    expect(ehFeriadoSemPonta('2027-11-20')).toBe(true);
    definirFeriadosExtras(['2026-12-24']);
    expect(ehFeriadoSemPonta('2026-12-24')).toBe(true);
    expect(ehFeriadoSemPonta('2027-12-24')).toBe(false);
  });

  it('próximos feriados a partir de hoje', () => {
    const l = proximosFeriadosSemPonta('2026-12-14');
    expect(l[0]).toBe('2026-12-25');
    expect(l).toContain('2027-02-09');
  });
});

describe('pontaVigente: só dia útil', () => {
  afterEach(() => definirFeriadosExtras([]));

  it('segunda 19:00 bloqueia; sábado e domingo 19:00 não', () => {
    expect(pontaVigente(PONTA, em('2026-12-14', '19:00'))).toBe(true);
    expect(pontaVigente(PONTA, em('2026-12-19', '19:00'))).toBe(false);
    expect(pontaVigente(PONTA, em('2026-12-20', '19:00'))).toBe(false);
  });

  it('feriado em dia útil não bloqueia (Natal sexta 2026, Carnaval terça 2027)', () => {
    expect(pontaVigente(PONTA, em('2026-12-25', '19:00'))).toBe(false);
    expect(pontaVigente(PONTA, em('2027-02-09', '19:00'))).toBe(false);
  });

  it('config antiga com sábado/domingo marcado não bloqueia no fim de semana', () => {
    const todos = { ...PONTA, dias: [1, 2, 3, 4, 5, 6, 7] };
    expect(pontaVigente(todos, em('2026-12-19', '19:00'))).toBe(false);
    expect(pontaVigente(todos, em('2026-12-18', '19:00'))).toBe(true);
  });

  it('janela que vira a meia-noite pertence ao dia em que começou', () => {
    const noite = { ...PONTA, inicio: '22:00', fim: '02:00' };
    expect(pontaVigente(noite, em('2026-12-19', '01:00'))).toBe(true);   // madrugada de sábado = sexta
    expect(pontaVigente(noite, em('2026-12-21', '01:00'))).toBe(false);  // madrugada de segunda = domingo
    expect(pontaVigente(noite, em('2026-12-26', '01:00'))).toBe(false);  // madrugada após o Natal
  });

  it('desligado ou fora do horário não bloqueia', () => {
    expect(pontaVigente({ ...PONTA, ativo: false }, em('2026-12-14', '19:00'))).toBe(false);
    expect(pontaVigente(PONTA, em('2026-12-14', '21:00'))).toBe(false);
  });

  it('momentoEmSaoPaulo traz a data local', () => {
    // 2026-12-14 01:30 UTC = 2026-12-13 22:30 em São Paulo
    expect(momentoEmSaoPaulo(new Date('2026-12-14T01:30:00Z')).data).toBe('2026-12-13');
  });

  it('automação e comando seguem a mesma regra', () => {
    expect(dentroDaPonta(PONTA, em('2026-12-19', '19:00'))).toBe(false);
    expect(dentroDaPonta(PONTA, em('2026-12-14', '19:00'))).toBe(true);
    const ctx = { comandarNaUnidade: true, janelaOperador: null, bloqueioPonta: PONTA, nomePonto: 'Ligar pivô' };
    expect(avaliarRestricoes({ ...ctx, agora: em('2026-12-19', '19:00') })).toBeNull();
    expect(avaliarRestricoes({ ...ctx, agora: em('2026-12-14', '19:00') })?.code).toBe('COMANDO_BLOQUEADO_PONTA');
  });
});
