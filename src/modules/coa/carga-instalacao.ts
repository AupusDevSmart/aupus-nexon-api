/** Potências de agora de uma instalação (kW): inversores, líquido dos medidores e se algum medidor lê. */
export interface CargaInstalacao {
  geracao: number;
  /** Líquido dos medidores (import +, export −). */
  consumo: number;
  /** Algum medidor da instalação tem leitura de potência de agora (< 30 min). */
  medido: boolean;
}

/**
 * NEXON-185: Carga da planta = Σ (geração + líquido do medidor) só das instalações com medidor
 * lendo agora. A geração de instalação sem medidor fica fora: somar a geração da planta inteira
 * ao medidor de outra instalação fazia a Carga repetir a Geração (Fazenda Chimarrão: inversores
 * na UBS e no SECADOR, medidores só nos pivôs). null = nenhuma instalação com medidor ativo.
 */
export function cargaPorInstalacao(unidades: CargaInstalacao[]): number | null {
  const medidas = unidades.filter((u) => u.medido);
  if (!medidas.length) return null;
  const soma = medidas.reduce((t, u) => t + u.geracao + u.consumo, 0);
  return Math.round(Math.max(soma, 0) * 100) / 100;
}
