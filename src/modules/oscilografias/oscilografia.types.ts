/**
 * Oscilografias (NEXON-219) — tipos compartilhados entre a aquisição (drivers), o storage, as rotas e
 * o COMTRADE. Contrato em docs/OSCILOGRAFIAS.md.
 */

export type OrigemOscilografia = 'bandeirola' | 'abertura_sem_comando' | 'manual';

export type StatusOscilografia = 'baixando' | 'nova' | 'pendente' | 'analisada' | 'erro';

export const ORIGENS_OSCILOGRAFIA: readonly OrigemOscilografia[] = ['bandeirola', 'abertura_sem_comando', 'manual'];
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
 * Formato normalizado (o JSON gravado em OSCILOGRAFIAS_STORAGE_DIR e devolvido em
 * GET /oscilografias/:id/dados). Amostra `i` fica em `i * 1000 / taxa_hz` ms a partir de `inicio`.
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
}

/** Parâmetros de `OscilografiasService.criarBaixando` (usado pela aquisição). */
export interface NovaOscilografia {
  equipamentoId: string;
  releId: string | null;
  logMqttId: string | null;
  origem: OrigemOscilografia;
  disparoEm: Date;
  protecaoCodigo?: string | null;
  protecaoFases?: string | null;
  driver: string;
  indiceRele?: number | null;
}
