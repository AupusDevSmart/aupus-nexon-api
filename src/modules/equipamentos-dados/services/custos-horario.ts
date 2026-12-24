/**
 * «Custos por horário» do disjuntor só com medição (NEXON-256). Funções puras.
 * A base é o consumo por meia hora integrado da potência, a mesma do gráfico do DJ: o registrador `phf`
 * de parte dos medidores volta a zero a cada 65,5 kWh e não serve para o custo.
 */
import { somarDias } from './agregado-diario';

export type PeriodoCusto = 'dia' | 'mes' | 'ano';
export const MEIAS_HORAS = 48;

export interface ConsumoMeiaHoraDia {
  dia: string;
  /** kWh de cada meia hora local, 00:00 → 23:30. */
  slots: number[];
}

/** Dias locais [inicio, fim) do período, sem passar de hoje. */
export function intervaloDoCusto(periodo: PeriodoCusto, data: string, hoje: string): { inicio: string; fim: string } {
  if (periodo === 'dia') return { inicio: data, fim: somarDias(data, 1) };
  const [a, m] = data.split('-').map(Number);
  const inicio = periodo === 'ano' ? `${a}-01-01` : `${data.slice(0, 7)}-01`;
  const proximo = periodo === 'ano' ? `${a + 1}-01-01` : m === 12 ? `${a + 1}-01-01` : `${a}-${String(m + 1).padStart(2, '0')}-01`;
  const amanha = somarDias(hoje, 1);
  return { inicio, fim: proximo < amanha ? proximo : amanha };
}

/** Divide [inicio, fim) por mês: cada consulta lê no máximo um mês de leituras. */
export function mesesDoIntervalo(inicio: string, fim: string): Array<{ inicio: string; fim: string }> {
  const out: Array<{ inicio: string; fim: string }> = [];
  for (let de = inicio; de < fim; ) {
    const [a, m] = de.split('-').map(Number);
    const virada = m === 12 ? `${a + 1}-01-01` : `${a}-${String(m + 1).padStart(2, '0')}-01`;
    const ate = virada < fim ? virada : fim;
    out.push({ inicio: de, fim: ate });
    de = ate;
  }
  return out;
}

/** Linhas do banco (dia, meia hora, kWh) → um vetor de 48 posições por dia pedido. */
export function montarMeiasHoras(dias: string[], linhas: Array<{ dia: string; slot: number; kwh: number }>): ConsumoMeiaHoraDia[] {
  const porDia = new Map(dias.map((dia) => [dia, new Array<number>(MEIAS_HORAS).fill(0)]));
  for (const l of linhas) {
    const slots = porDia.get(l.dia);
    const i = Number(l.slot);
    if (slots && i >= 0 && i < MEIAS_HORAS) slots[i] += Math.max(Number(l.kwh) || 0, 0);
  }
  return dias.map((dia) => ({ dia, slots: porDia.get(dia)! }));
}

/**
 * Instante da meia hora no formato que `ClassificacaoHorariosService.classificar` lê: os componentes UTC
 * são a hora de Brasília.
 */
export function instanteDoSlot(dia: string, slot: number): Date {
  const [a, m, d] = dia.split('-').map(Number);
  return new Date(Date.UTC(a, m - 1, d, 0, slot * 30));
}
