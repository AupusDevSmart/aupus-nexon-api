import { somarPeriodos } from './energia-periodo';

describe('somarPeriodos (NEXON-184: totais Hoje/Mês/Ano do Início)', () => {
  const papel = new Map<string, { plantaId: string; tipo: 'geracao' | 'consumo' }>([
    ['INV1', { plantaId: 'P1', tipo: 'geracao' }],
    ['INV2', { plantaId: 'P2', tipo: 'geracao' }],
    ['PM1', { plantaId: 'P1', tipo: 'consumo' }],
  ]);

  it('separa geração (inversores) e consumo (Power Meters) por hoje, mês e ano, no total e por planta', () => {
    const { total, porPlanta } = somarPeriodos(
      [
        { dia: '2026-01-15', equipamento_id: 'INV1', energia_total: 100 },
        { dia: '2026-12-01', equipamento_id: 'INV1', energia_total: 50 },
        { dia: '2026-12-09', equipamento_id: 'INV1 ', energia_total: 10 }, // char(26) com espaço
        { dia: '2026-12-09', equipamento_id: 'INV2', energia_total: 5 },
        { dia: '2026-11-30', equipamento_id: 'PM1', energia_total: 30 },
        { dia: '2026-12-09', equipamento_id: 'PM1', energia_total: 3 },
      ],
      papel,
      '2026-12-09',
    );
    expect(total.hoje).toEqual({ geracaoKwh: 15, consumoKwh: 3 });
    expect(total.mes).toEqual({ geracaoKwh: 65, consumoKwh: 3 });
    expect(total.ano).toEqual({ geracaoKwh: 165, consumoKwh: 33 });
    expect(porPlanta.get('P1')!.ano).toEqual({ geracaoKwh: 160, consumoKwh: 33 });
    expect(porPlanta.get('P2')!.hoje).toEqual({ geracaoKwh: 5, consumoKwh: 0 });
  });

  it('dia negativo (energia líquida/exportada) vale 0; ano anterior, dia futuro e equipamento sem papel ficam de fora', () => {
    const { total } = somarPeriodos(
      [
        { dia: '2026-12-09', equipamento_id: 'PM1', energia_total: -12 },
        { dia: '2025-12-31', equipamento_id: 'INV1', energia_total: 999 },
        { dia: '2026-12-10', equipamento_id: 'INV1', energia_total: 999 },
        { dia: '2026-12-09', equipamento_id: 'SSU', energia_total: 999 },
        { dia: '2026-12-09', equipamento_id: 'INV1', energia_total: null },
      ],
      papel,
      '2026-12-09',
    );
    expect(total.hoje).toEqual({ geracaoKwh: 0, consumoKwh: 0 });
    expect(total.ano).toEqual({ geracaoKwh: 0, consumoKwh: 0 });
  });
});
