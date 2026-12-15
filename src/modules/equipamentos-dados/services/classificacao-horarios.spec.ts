import { ClassificacaoHorariosService } from './classificacao-horarios.service';
import { FeriadosNacionaisService } from './feriados-nacionais.service';
import { TipoHorario } from '../interfaces/calculo-custos.interface';

// Ponta 18–21 só em dia útil (CUSD 11.3, NEXON-227). Timestamps em BRT gravados como UTC.
describe('ClassificacaoHorariosService — ponta só em dia útil', () => {
  const svc = new ClassificacaoHorariosService(new FeriadosNacionaisService());
  const unidade = { id: 'u', nome: 'U', grupo: 'A', subgrupo: 'A4', irrigante: false, concessionaria_id: 'c' };
  const tipo = (iso: string) => svc.classificar(new Date(`${iso}Z`), unidade, {}).tipo;

  it('dia útil 19h é ponta', () => {
    expect(tipo('2026-12-15T19:00:00')).toBe(TipoHorario.PONTA); // terça
  });

  it.each([
    ['sábado', '2026-12-19T19:00:00'],
    ['domingo', '2026-12-20T19:00:00'],
    ['Natal', '2026-12-25T19:00:00'],
    ['Carnaval (terça)', '2026-02-17T19:00:00'],
    ['Sexta-feira Santa', '2026-04-03T19:00:00'],
    ['Corpus Christi', '2026-06-04T19:00:00'],
    ['Tiradentes', '2026-04-21T19:00:00'],
  ])('%s 19h é fora ponta', (_n, iso) => {
    expect(tipo(iso)).toBe(TipoHorario.FORA_PONTA);
  });

  it('fim de semana à noite continua reservado', () => {
    expect(tipo('2026-12-19T23:00:00')).toBe(TipoHorario.RESERVADO);
  });
});
