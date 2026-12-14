import { rotuloProtecao, traduzirCodigoRele, type DicionarioRele } from '../historico-eventos/traducao';
import type { OrigemOscilografia, StatusOscilografia } from './oscilografia.types';

/**
 * Regras puras das oscilografias (NEXON-219), testadas em oscilografias-regras.spec.ts.
 * Ciclo de revisão: baixando → nova (baixada, nunca aberta) → pendente (aberta) → analisada; erro = falhou.
 * O download é o de `rele_oscilografias` (pendente | baixando | completa | erro); a revisão sai dele
 * mais `vista_em` / `analisada_em` (statusRevisao).
 */

export const ROTULO_SEM_PROTECAO = 'Abertura sem comando';
export const ROTULO_MANUAL = 'Baixada do relé';
export const ROTULO_REGISTRO = 'Registro do relé';

/** `pendente`/`baixando` do relé sem download vivo (API reiniciou, TON sem suporte, busca desligada…). */
export const ERRO_NAO_BAIXOU = 'Não baixou. Baixe de novo do relé.';

/**
 * Status de revisão (o da tela) a partir do status de download e das datas da linha. `baixando` só
 * com download vivo (`ativo`: baixando agora ou na fila do relé); parada fora da fila = `erro`.
 */
export function statusRevisao(r: { status: string; vista_em?: unknown; analisada_em?: unknown }, ativo = false): StatusOscilografia {
  if (r.status === 'pendente' || r.status === 'baixando') return ativo ? 'baixando' : 'erro';
  if (r.status === 'erro') return 'erro';
  if (r.analisada_em) return 'analisada';
  return r.vista_em ? 'pendente' : 'nova';
}

/** Mensagem de erro da linha para a tela (o `erro` gravado, ou a de download parado). */
export function erroRevisao(r: { status: string; erro?: string | null }, status: StatusOscilografia): string | null {
  if (status !== 'erro') return null;
  return r.status === 'erro' ? r.erro || 'Falha ao baixar do relé.' : ERRO_NAO_BAIXOU;
}

/**
 * «Sobretensão (59)»; sem proteção identificada: «Abertura sem comando» (manual: «Baixada do relé»;
 * achada pela varredura: o motivo do relé, sem o «TRIP · », ou «Registro do relé»).
 */
export function rotuloOscilografia(
  protecaoCodigo: string | null | undefined,
  origem?: OrigemOscilografia | string | null,
  dic?: DicionarioRele | null,
  motivo?: string | null,
): string {
  const c = String(protecaoCodigo ?? '').trim();
  if (!c) {
    if (origem === 'manual') return ROTULO_MANUAL;
    if (origem === 'varredura') {
      const m = String(motivo ?? '').replace(/^TRIP\s*·\s*/i, '').trim();
      return m || ROTULO_REGISTRO;
    }
    return ROTULO_SEM_PROTECAO;
  }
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

/** Progresso 0–100 inteiro. */
export function progressoValido(pct: number): number {
  const n = Math.round(Number(pct));
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}
