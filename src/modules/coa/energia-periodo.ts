/**
 * Totais de energia Hoje / Mês / Ano do Início dos apps (NEXON-184). Regra pura.
 *
 * - Geração = Σ energia do dia de cada inversor (um por tópico MQTT).
 * - Consumo = Σ energia do dia de cada Power Meter. Dia negativo (energia líquida/exportada
 *   num medidor mal classificado) vale 0: o consumo nunca desconta exportação.
 *
 * Os dias vêm do resumo diário (`AgregadoDiarioService.porDia`, ADR 0003): dia fechado é
 * o gravado em `equipamentos_dados_dia`, ontem e hoje são calculados na hora.
 */

export interface LinhaEnergiaDia {
  dia: string; // YYYY-MM-DD local
  equipamento_id: string;
  energia_total: number | null;
}

export interface TotaisEnergia {
  geracaoKwh: number;
  consumoKwh: number;
}

export interface TotaisPeriodo {
  hoje: TotaisEnergia;
  mes: TotaisEnergia;
  ano: TotaisEnergia;
}

const zero = (): TotaisPeriodo => ({
  hoje: { geracaoKwh: 0, consumoKwh: 0 },
  mes: { geracaoKwh: 0, consumoKwh: 0 },
  ano: { geracaoKwh: 0, consumoKwh: 0 },
});

const arred = (v: number) => Math.round(v * 10) / 10;

/**
 * Soma as linhas por planta e no total. `papel` diz se o equipamento é inversor (geração)
 * ou medidor (consumo) e a planta dele; equipamento fora do mapa é ignorado.
 */
export function somarPeriodos(
  linhas: LinhaEnergiaDia[],
  papel: Map<string, { plantaId: string; tipo: 'geracao' | 'consumo' }>,
  hoje: string,
): { total: TotaisPeriodo; porPlanta: Map<string, TotaisPeriodo> } {
  const total = zero();
  const porPlanta = new Map<string, TotaisPeriodo>();
  const ano = hoje.slice(0, 4);
  const mes = hoje.slice(0, 7);
  for (const l of linhas) {
    const p = papel.get(String(l.equipamento_id).trim());
    if (!p || !l.dia.startsWith(ano) || l.dia > hoje) continue;
    const kwh = Math.max(0, Number(l.energia_total ?? 0) || 0);
    if (!kwh) continue;
    const campo = p.tipo === 'geracao' ? 'geracaoKwh' : 'consumoKwh';
    const pt = porPlanta.get(p.plantaId) ?? zero();
    porPlanta.set(p.plantaId, pt);
    for (const alvo of [total, pt]) {
      alvo.ano[campo] += kwh;
      if (l.dia.startsWith(mes)) alvo.mes[campo] += kwh;
      if (l.dia === hoje) alvo.hoje[campo] += kwh;
    }
  }
  const arredondar = (t: TotaisPeriodo) => {
    for (const k of ['hoje', 'mes', 'ano'] as const) {
      t[k].geracaoKwh = arred(t[k].geracaoKwh);
      t[k].consumoKwh = arred(t[k].consumoKwh);
    }
  };
  arredondar(total);
  porPlanta.forEach(arredondar);
  return { total, porPlanta };
}
