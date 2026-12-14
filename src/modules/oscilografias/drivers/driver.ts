/**
 * Driver de oscilografia por fabricante (NEXON-219). A aquisição é a do relé
 * (`rele-oscilografia`, comandos `osc lista|ler` da TON): a gravação chega como registradores BRUTOS
 * em `rele_oscilografias.dados` e o driver transforma no formato normalizado (docs/OSCILOGRAFIAS.md)
 * na hora da consulta.
 *
 * Parâmetros trocáveis sem código em `iot_device_modelos.mapeamento.oscilografia` (mesclados sobre
 * `defaults`), inclusive as chaves do decodificador do relé (`escala.formato`, `escala.fatores`, `bits`).
 */
import { OscilografiaNormalizada } from '../oscilografia.types';

export type FormatoAmostra12 = 'auto' | 'c2_12' | 'offset_12' | 'sem_sinal_12';

export interface ConfigOscilografia {
  regs_por_amostra: number;
  amostras: number;
  amostras_por_ciclo: number;
  freq_nominal: number;
  /** Primário por contagem: corrente (A) = valor × escala_corrente × rtc. */
  escala_corrente: number;
  /** Tensão (V) = valor × escala_tensao × rtp; o normalizado sai em kV. */
  escala_tensao: number;
  rtc: number;
  rtc_terra: number;
  rtp: number;
  /** RTC/RTP vieram do relé, do diagrama ou do catálogo (senão a escala cai para a telemetria). */
  relacoes_conhecidas?: boolean;
  /** 12 bits da amostra: `auto` = o que deixa a onda contínua (mesma regra do decodificador do relé). */
  formato_amostra: FormatoAmostra12;
  /** Inclui o canal medido do sensor de terra (corrente D) como `IG`. */
  canal_terra: boolean;
  /** Inclui a tensão de sincronismo (VAS) como `VS` mesmo sem sinal (com sinal ela entra sozinha). */
  canal_vs?: boolean;
  validado_em_bancada: boolean;
  /** Relé grava cada registrador da janela com os bytes trocados (URP6000, conferido em campo). */
  bytes_invertidos?: boolean;
  /** Chaves do decodificador do relé (`rele-oscilografia/osc-decoder.ts`), no mesmo catálogo. */
  escala?: { formato?: 'deslocamento' | 'complemento2'; fatores?: Record<string, number> };
  bits?: Record<string, string>;
  /** Livre por driver (layout, bit do 52, relógio…). */
  [extra: string]: unknown;
}

export interface MetaDecodificacao {
  /** Instante do trip (usado se o relé não trouxer relógio válido). */
  disparoEm?: Date | null;
  /** Leitura do relé perto da gravação ({ia, va, …} no primário): estimativa de escala sem RTC/RTP. */
  telemetria?: Record<string, number | null | undefined>;
  /**
   * false = a leitura está no SECUNDÁRIO (sem o marcador `_rel` de aplicarRelacoesRele: firmware sem
   * RTC/RTP ou leitura anterior a 14/12/2026); o driver multiplica por RTC/RTP. Omitido = primário.
   */
  telemetria_primaria?: boolean;
}

export interface DriverOscilografia {
  id: string;
  defaults: ConfigOscilografia;
  /** `regs` = a janela da gravação (regs[0] = 1º registrador da 1ª amostra). */
  decodificar(regs: Uint16Array, cfg: ConfigOscilografia, meta?: MetaDecodificacao): OscilografiaNormalizada;
}

const registro = new Map<string, DriverOscilografia>();

export function registrarDriver(d: DriverOscilografia): void {
  registro.set(d.id.toLowerCase(), d);
}

/** Driver pelo `catalog_id` do modelo do relé (ex.: `pextron-urp6000`). */
export function driverPorCatalogo(catalogId: string | null | undefined): DriverOscilografia | null {
  if (!catalogId) return null;
  return registro.get(String(catalogId).trim().toLowerCase()) ?? null;
}

/**
 * Defaults do driver + `mapeamento.oscilografia` do modelo + razões TP/TC da instalação (`extra`,
 * ganham do catálogo: o catálogo é do modelo, o TC/TP é do relé).
 */
export function mesclarConfig(
  driver: DriverOscilografia,
  override?: Record<string, unknown> | null,
  extra?: Partial<ConfigOscilografia> | null,
): ConfigOscilografia {
  const o = override && typeof override === 'object' && !Array.isArray(override) ? override : {};
  const cfg = { ...driver.defaults, ...o, ...(extra ?? {}) } as ConfigOscilografia;
  const valida = (v: unknown) => Number.isFinite(Number(v)) && Number(v) > 0;
  for (const k of ['rtc', 'rtc_terra', 'rtp', 'escala_corrente', 'escala_tensao'] as const) {
    (cfg as any)[k] = valida(cfg[k]) ? Number(cfg[k]) : driver.defaults[k];
  }
  // A frequência do catálogo do relé se chama freq_hz.
  if (!valida((o as any).freq_nominal) && valida((o as any).freq_hz)) cfg.freq_nominal = Number((o as any).freq_hz);
  cfg.relacoes_conhecidas =
    extra?.relacoes_conhecidas ?? (valida((o as any).rtc) || valida((o as any).rtp) || valida(extra?.rtc) || valida(extra?.rtp));
  return cfg;
}

/** Bruto de `rele_oscilografias.dados` (palavras big-endian) → registradores. */
export function regsDoBruto(buf: Buffer | Uint8Array): Uint16Array {
  const b = Buffer.from(buf);
  const out = new Uint16Array(b.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = b.readUInt16BE(i * 2);
  return out;
}
