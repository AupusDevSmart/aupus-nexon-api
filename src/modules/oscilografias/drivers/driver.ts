/**
 * Driver de oscilografia por fabricante (NEXON-219). A aquisição (`aquisicao/`) é uma só: lê o
 * índice, escolhe a oscilografia no relé, baixa o bloco pela TON (`mbbloco`) e entrega os
 * registradores ao driver, que devolve o formato normalizado (docs/OSCILOGRAFIAS.md).
 *
 * Os parâmetros do driver podem ser trocados sem código em
 * `iot_device_modelos.mapeamento.oscilografia` (mesclados sobre `defaults`).
 */
import { OscilografiaNormalizada } from '../oscilografia.types';

/** Uma entrada da lista branca de escrita (FC06) — a TON só escreve o que estiver aqui. */
export interface RegEscrita {
  reg: number;
  min?: number;
  max?: number;
}

export interface ConfigOscilografia {
  /** Função Modbus de leitura do bloco (3 = holding, 4 = input). */
  fn: 3 | 4;
  /** Registrador com a quantidade de oscilografias em memória (ou o índice da mais nova). */
  reg_indice: number;
  /** Registrador que seleciona qual oscilografia aparece no bloco de dados. */
  reg_selecao: number;
  /** Como achar a mais nova a partir do valor do `reg_indice`. */
  indice_mais_nova: 'quantidade_menos_1' | 'valor' | 'zero';
  /** Espera depois de escrever a seleção, antes de ler o bloco (ms). */
  espera_selecao_ms: number;
  dados_inicio: number;
  regs_por_amostra: number;
  amostras: number;
  amostras_por_ciclo: number;
  freq_nominal: number;
  /** Registradores por mensagem MQTT da TON (≤ 256). */
  por_msg: number;
  /** Lista branca de escrita levada ao firmware. */
  regs_escrita: Array<number | RegEscrita>;
  /** Primário por unidade de leitura: corrente (A) = valor × escala_corrente × rtc. */
  escala_corrente: number;
  /** Tensão (V) = valor × escala_tensao × rtp; o normalizado sai em kV. */
  escala_tensao: number;
  rtc: number;
  rtc_terra: number;
  rtp: number;
  /** Como os 12 bits da amostra viram número: complemento de 2, deslocado de 2048 ou sem sinal. */
  formato_amostra: 'c2_12' | 'offset_12' | 'sem_sinal_12';
  /** Inclui o canal medido do sensor de terra (corrente D) como `IG`. */
  canal_terra: boolean;
  validado_em_bancada: boolean;
  /** Livre por driver (layout, bits nomeados…). */
  [extra: string]: unknown;
}

export interface BlocoLeitura {
  start: number;
  count: number;
}

export interface PlanoLeitura {
  regIndice: number;
  regSelecao: number;
  blocos: BlocoLeitura[];
}

export interface MetaDecodificacao {
  /** Instante do trip (usado se o relé não trouxer relógio válido). */
  disparoEm?: Date | null;
}

export interface DriverOscilografia {
  id: string;
  defaults: ConfigOscilografia;
  planejar(cfg: ConfigOscilografia): PlanoLeitura;
  /** `regs` alinhado em `cfg.dados_inicio` (regs[0] = registrador dados_inicio). */
  decodificar(regs: Uint16Array, cfg: ConfigOscilografia, meta?: MetaDecodificacao): OscilografiaNormalizada;
  /** Índice a selecionar no relé a partir do valor lido em `reg_indice` (null = relé sem oscilografia). */
  indiceMaisNova(valor: number, cfg: ConfigOscilografia): number | null;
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
 * Defaults do driver + `mapeamento.oscilografia` do modelo + razões TP/TC do próprio relé (estas
 * ganham do catálogo: o catálogo é do modelo, o TC/TP é da instalação). `regs_escrita` sai já como a
 * lista branca efetiva (a mesma regra do gerador de firmware).
 */
export function mesclarConfig(
  driver: DriverOscilografia,
  override?: Record<string, unknown> | null,
  extra?: Partial<ConfigOscilografia> | null,
): ConfigOscilografia {
  const o = override && typeof override === 'object' && !Array.isArray(override) ? override : {};
  const cfg = { ...driver.defaults, ...o, ...(extra ?? {}) } as ConfigOscilografia;
  cfg.regs_escrita = listaBrancaEfetiva(driver.defaults.regs_escrita, (o as { regs_escrita?: unknown }).regs_escrita);
  for (const k of ['rtc', 'rtc_terra', 'rtp', 'escala_corrente', 'escala_tensao'] as const) {
    const v = Number(cfg[k]);
    (cfg as any)[k] = Number.isFinite(v) && v > 0 ? v : driver.defaults[k];
  }
  cfg.por_msg = Math.min(256, Math.max(1, Math.trunc(Number(cfg.por_msg) || 256)));
  return cfg;
}

/** Lista de escrita → `{reg,min,max}` (um por registrador; faixa = da menor min à maior max). */
function normalizarEscrita(lista: unknown[]): Required<RegEscrita>[] {
  const por = new Map<number, Required<RegEscrita>>();
  for (const r of lista) {
    const e = (typeof r === 'object' && r ? r : { reg: r }) as Record<string, unknown>;
    const reg = Number(e.reg);
    if (!Number.isInteger(reg) || reg < 0 || reg > 65535) continue;
    const min = Number.isInteger(Number(e.min)) ? Math.max(0, Number(e.min)) : 0;
    const max = Number.isInteger(Number(e.max)) ? Math.min(65535, Number(e.max)) : 65535;
    if (min > max) continue;
    const a = por.get(reg);
    por.set(reg, a ? { reg, min: Math.min(a.min, min), max: Math.max(a.max, max) } : { reg, min, max });
  }
  return [...por.values()];
}

/**
 * Lista branca de escrita (FC06) efetiva — igual a `_oscCfg` dos geradores de firmware: a lista fixa
 * do driver; a do catálogo só ESTREITA (interseção), nunca alarga. Sem lista fixa (modelo sem
 * driver conhecido) = a do catálogo, no máximo 4 registradores.
 */
export function listaBrancaEfetiva(fixa: unknown, doCatalogo: unknown): Required<RegEscrita>[] {
  const cat = Array.isArray(doCatalogo) ? normalizarEscrita(doCatalogo) : null;
  if (!Array.isArray(fixa) || !fixa.length) return (cat ?? []).slice(0, 4);
  const out: Required<RegEscrita>[] = [];
  for (const b of normalizarEscrita(fixa)) {
    const c = cat ? cat.find((x) => x.reg === b.reg) : b;
    if (!c) continue;
    const min = Math.max(b.min, c.min);
    const max = Math.min(b.max, c.max);
    if (min <= max) out.push({ reg: b.reg, min, max });
  }
  return out;
}

/** A escrita `reg = valor` está na lista branca? */
export function escritaPermitida(lista: Array<number | RegEscrita>, reg: number, valor: number): boolean {
  return normalizarEscrita(lista).some((e) => e.reg === reg && valor >= e.min && valor <= e.max);
}

/** Hex da TON (4 caracteres por registrador) → valores. */
export function hexParaRegs(hex: string): Uint16Array {
  const s = String(hex ?? '');
  if (s.length % 4 !== 0 || /[^0-9a-fA-F]/.test(s)) throw new Error('hex inválido');
  const out = new Uint16Array(s.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 4, i * 4 + 4), 16);
  return out;
}
