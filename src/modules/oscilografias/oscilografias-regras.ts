import { rotuloProtecao, traduzirCodigoRele, type DicionarioRele } from '../historico-eventos/traducao';
import type { OrigemOscilografia, OscilografiaNormalizada, StatusOscilografia } from './oscilografia.types';

/**
 * Regras puras das oscilografias (NEXON-219), testadas em oscilografias-regras.spec.ts.
 * Ciclo: baixando → nova (baixada, nunca aberta) → pendente (aberta) → analisada; erro = falhou.
 */

export const ROTULO_SEM_PROTECAO = 'Abertura sem comando';
export const ROTULO_MANUAL = 'Baixada do relé';

/** «Sobretensão (59)»; sem proteção identificada: «Abertura sem comando» (manual: «Baixada do relé»). */
export function rotuloOscilografia(
  protecaoCodigo: string | null | undefined,
  origem?: OrigemOscilografia | string | null,
  dic?: DicionarioRele | null,
): string {
  const c = String(protecaoCodigo ?? '').trim();
  if (!c) return origem === 'manual' ? ROTULO_MANUAL : ROTULO_SEM_PROTECAO;
  const t = traduzirCodigoRele(c, dic ?? null);
  if (!t) return /^\d+$/.test(c) ? `Proteção (${c})` : `Proteção ${c}`;
  return rotuloProtecao(c, t);
}

/** Trip não analisado (ponto vermelho no modal do DJ). */
export function naoAnalisada(status: string): boolean {
  return status === 'nova' || status === 'pendente';
}

/** Primeira abertura da análise: `nova` → `pendente`; o resto fica como está. */
export function statusAoAbrir(status: StatusOscilografia): StatusOscilografia {
  return status === 'nova' ? 'pendente' : status;
}

export class TransicaoInvalida extends Error {}

/**
 * Marcar/desmarcar como analisada. Só vale para oscilografia baixada (nova/pendente/analisada);
 * desmarcar volta para `pendente`. Devolve o status novo (igual ao atual = nada muda).
 */
export function statusAoMarcar(status: StatusOscilografia, analisada: boolean): StatusOscilografia {
  if (status === 'baixando') throw new TransicaoInvalida('A oscilografia ainda está sendo baixada do relé');
  if (status === 'erro') throw new TransicaoInvalida('A oscilografia falhou ao baixar; não há o que analisar');
  if (analisada) return 'analisada';
  return status === 'analisada' ? 'pendente' : status;
}

/** Campos de resumo gravados na tabela ao concluir. Lança se o JSON não tem o mínimo. */
export function resumoNormalizada(d: OscilografiaNormalizada): {
  taxa_hz: number;
  freq_nominal: number;
  amostras: number;
  inicio_falta_ms: number | null;
  abertura_ms: number | null;
} {
  if (!d || typeof d !== 'object') throw new Error('oscilografia vazia');
  const taxa = Number(d.taxa_hz);
  if (!Number.isFinite(taxa) || taxa <= 0) throw new Error(`taxa_hz inválida: ${d.taxa_hz}`);
  if (!Array.isArray(d.analogicos) || !d.analogicos.length) throw new Error('oscilografia sem canais analógicos');
  if (!Array.isArray(d.digitais)) throw new Error('oscilografia sem a lista de canais digitais');
  if (!d.inicio || Number.isNaN(Date.parse(d.inicio))) throw new Error(`inicio inválido: ${d.inicio}`);
  const amostras = Math.max(...d.analogicos.map((c) => (Array.isArray(c.amostras) ? c.amostras.length : 0)));
  if (!amostras) throw new Error('oscilografia sem amostras');
  const num = (v: unknown) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    taxa_hz: taxa,
    freq_nominal: num(d.freq_nominal) ?? 60,
    amostras,
    inicio_falta_ms: num(d.inicio_falta_ms),
    abertura_ms: num(d.abertura_ms),
  };
}

/** Progresso 0–100 inteiro. */
export function progressoValido(pct: number): number {
  const n = Math.round(Number(pct));
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}
