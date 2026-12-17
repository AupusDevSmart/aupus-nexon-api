/**
 * Oscilografias (NEXON-219) — tipos compartilhados entre o driver, as rotas e o COMTRADE.
 * Guardadas em `rele_oscilografias` (bruto do relé); contrato em docs/OSCILOGRAFIAS.md.
 */

/** `varredura` = achada pela busca de 15 min (ou pela rota do relé), sem trip detectado pela API. */
export type OrigemOscilografia = 'bandeirola' | 'abertura_sem_comando' | 'manual' | 'varredura';

export type StatusOscilografia = 'baixando' | 'nova' | 'pendente' | 'analisada' | 'erro';

export const ORIGENS_OSCILOGRAFIA: readonly OrigemOscilografia[] = ['bandeirola', 'abertura_sem_comando', 'manual', 'varredura'];
export const STATUS_OSCILOGRAFIA: readonly StatusOscilografia[] = ['baixando', 'nova', 'pendente', 'analisada', 'erro'];

/** Canal analógico: valores primários instantâneos (kV ou A), um por amostra. */
export interface CanalAnalogico {
  /** VA VB VC IA IB IC IN (nessa ordem). */
  id: string;
  fase: 'A' | 'B' | 'C' | 'N' | string;
  unidade: 'kV' | 'A' | string;
  amostras: number[];
  /** true = calculado pela API (ex.: IN = IA + IB + IC), não medido pelo relé. */
  calculado?: boolean;
  /**
   * De onde veio a escala contagem → unidade: `catalogo` (fatores do catálogo), `telemetria` (RMS do
   * 1º ciclo × leitura do relé no mesmo minuto) ou `manual` (1/128 × RTC/RTP do DNP3, ainda não
   * conferido contra a oscilografia). Sem o campo = escala confiável (canal montado à mão/teste).
   */
  escala?: 'catalogo' | 'telemetria' | 'manual';
  /** Unidade do canal por contagem do relé (`amostras[i] ≈ contagens[i] × fator`). */
  fator?: number;
  /** Contagens do relé (inteiros com sinal). Uso interno (COMTRADE); fora da resposta de /dados. */
  contagens?: number[];
}

/** Canal digital: 0/1 por amostra. */
export interface CanalDigital {
  /** Código curto (52, 86, 50P, 59...). */
  id: string;
  /** Nome legível («Disjuntor fechado»). */
  nome?: string | null;
  amostras: number[];
}

/**
 * Formato normalizado devolvido em GET /oscilografias/:id/dados (decodificado do bruto na hora). Amostra `i` fica em `i * 1000 / taxa_hz` ms a partir de `inicio`.
 */
export interface OscilografiaNormalizada {
  taxa_hz: number;
  freq_nominal: number;
  /** ISO 8601 do primeiro ponto do registro. */
  inicio: string;
  /** Início da falta, em ms a partir de `inicio`. */
  inicio_falta_ms: number | null;
  /** 52 abriu (canal digital), em ms a partir de `inicio`. */
  abertura_ms: number | null;
  duracao_ms: number;
  analogicos: CanalAnalogico[];
  digitais: CanalDigital[];
  /** false enquanto os parâmetros do driver não forem conferidos em bancada (a tela avisa). */
  validado_em_bancada: boolean;
  /** RTP/RTC que o relé (ou o diagrama) informou e que escalaram esta gravação; null = não informada. */
  relacoes?: { rtp: number | null; rtc: number | null };
}
