import { CalculoCustosService } from './calculo-custos.service';
import { ClassificacaoHorariosService } from './classificacao-horarios.service';
import { FeriadosNacionaisService } from './feriados-nacionais.service';
import { intervaloDoCusto, mesesDoIntervalo, montarMeiasHoras } from './custos-horario';

describe('custos por horário (NEXON-256)', () => {
  it('período: dia, mês e ano até hoje; mês e ano passados inteiros', () => {
    expect(intervaloDoCusto('dia', '2026-12-23', '2026-12-24')).toEqual({ inicio: '2026-12-23', fim: '2026-12-24' });
    expect(intervaloDoCusto('mes', '2026-12-24', '2026-12-24')).toEqual({ inicio: '2026-12-01', fim: '2026-12-25' });
    expect(intervaloDoCusto('mes', '2026-11-10', '2026-12-24')).toEqual({ inicio: '2026-11-01', fim: '2026-12-01' });
    expect(intervaloDoCusto('ano', '2026-12-24', '2026-12-24')).toEqual({ inicio: '2026-01-01', fim: '2026-12-25' });
    expect(intervaloDoCusto('ano', '2025-05-01', '2026-12-24')).toEqual({ inicio: '2025-01-01', fim: '2026-01-01' });
  });

  it('divide o intervalo por mês', () => {
    expect(mesesDoIntervalo('2026-11-20', '2027-01-03')).toEqual([
      { inicio: '2026-11-20', fim: '2026-12-01' },
      { inicio: '2026-12-01', fim: '2027-01-01' },
      { inicio: '2027-01-01', fim: '2027-01-03' },
    ]);
  });

  describe('custo por posto', () => {
    const concessionaria = {
      id: 'c', a4_verde_tusd_p: 1, a4_verde_te_p: 1, a4_verde_tusd_fp: 0.2, a4_verde_te_fp: 0.3, b_tusd_valor: 0.4, b_te_valor: 0.4,
      hora_inicio_ponta: 18, hora_fim_ponta: 21, hora_inicio_reservado: 21.5, hora_fim_reservado: 6,
    };
    const servico = (unidade: Record<string, unknown>, conc: Record<string, unknown> = concessionaria) =>
      new CalculoCustosService(
        { equipamentos: { findUnique: jest.fn().mockResolvedValue({ unidade: { id: 'u', nome: 'U', concessionaria: conc, ...unidade } }) } } as any,
        new ClassificacaoHorariosService(new FeriadosNacionaisService()),
        { buscarOuDefault: jest.fn().mockResolvedValue({ icms: 0, pis: 0, cofins: 0, perdas: 0, usa_tarifa_personalizada: false }) } as any,
      );
    const A4 = { grupo: 'A', subgrupo: 'A4 Verde', irrigante: false };
    // 23/12/2026 é quarta: 10:00 fora de ponta, 18:00 ponta, 22:00 reservado (hora de Brasília).
    const dias = montarMeiasHoras(['2026-12-23'], [
      { dia: '2026-12-23', slot: 20, kwh: 10 },
      { dia: '2026-12-23', slot: 36, kwh: 5 },
      { dia: '2026-12-23', slot: 44, kwh: 4 },
    ]);

    it('grupo A: hora de Brasília decide o posto e o total fecha', async () => {
      const r = await servico(A4).custosPorHorario('e', dias);
      expect(r.linhas.map((l) => [l.posto, l.kwh, l.custo])).toEqual([['ponta', 5, 10], ['fora_ponta', 10, 5], ['reservado', 4, 2]]);
      expect(r.energia_kwh).toBe(19);
      expect(r.custo_total).toBeCloseTo(17, 6);
    });

    it('irrigante entra em Reservado, com o desconto', async () => {
      const r = await servico({ ...A4, irrigante: true }).custosPorHorario('e', dias);
      expect(r.linhas[2]).toMatchObject({ posto: 'reservado', kwh: 4 });
      expect(r.linhas[2].tarifa).toBeCloseTo(0.2 + 0.3 * 0.2, 6);
    });

    it('posto sem consumo mostra a tarifa; grupo B tem uma linha só', async () => {
      const semConsumo = await servico(A4).custosPorHorario('e', []);
      expect(semConsumo.linhas[0]).toEqual({ posto: 'ponta', kwh: 0, tarifa: 2, custo: 0 });
      const b = await servico({ grupo: 'B', subgrupo: 'B3', irrigante: false }).custosPorHorario('e', dias);
      expect(b.linhas).toHaveLength(1);
      expect(b.linhas[0]).toMatchObject({ posto: 'unico', kwh: 19 });
    });

    it('sem tarifa cadastrada: custo null, nunca zero', async () => {
      const r = await servico(A4, { id: 'c' }).custosPorHorario('e', dias);
      expect(r.custo_total).toBeNull();
      expect(r.linhas.every((l) => l.custo === null && l.tarifa === null)).toBe(true);
      expect(r.aviso).toMatch(/sem tarifa/);
    });
  });
});
