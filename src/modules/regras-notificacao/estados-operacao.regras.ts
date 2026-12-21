/** NEXON-250 — mudança de estado para os avisos de Operação. Regras puras (estados-operacao.regras.spec.ts). */
import type { OrigemOperacao } from '../historico-eventos/historico-eventos.types';

export interface Leitura {
  equipamento_id: string;
  codigo: string;
  /** null = sem leitura agora: não muda nada. */
  valor: string | null;
  /** O valor novo é a entrada no estado (saída não avisa). */
  avisa: boolean;
  frase: string;
  origem: OrigemOperacao;
}

/** Compara com a leitura anterior. Só vale a mudança que se repete em duas leituras seguidas. */
export class Transicoes {
  private readonly atual = new Map<string, string>();
  private readonly pendente = new Map<string, string>();

  aplicar(leituras: Leitura[]): Leitura[] {
    const out: Leitura[] = [];
    for (const l of leituras) {
      if (l.valor === null) continue;
      const k = `${l.equipamento_id}|${l.codigo}`;
      const antes = this.atual.get(k);
      if (antes === undefined || antes === l.valor) {
        this.atual.set(k, l.valor);
        this.pendente.delete(k);
      } else if (this.pendente.get(k) !== l.valor) this.pendente.set(k, l.valor);
      else {
        this.atual.set(k, l.valor);
        this.pendente.delete(k);
        if (l.avisa) out.push(l);
      }
    }
    return out;
  }

  /** Esquece o que ninguém mais acompanha: remarcar depois não compara com leitura velha. */
  manter(pontos: Map<string, Set<string>>) {
    for (const m of [this.atual, this.pendente]) {
      for (const k of m.keys()) {
        const [eq, codigo] = k.split('|');
        if (!pontos.get(eq)?.has(codigo)) m.delete(k);
      }
    }
  }
}

type Tri = boolean | null;

/** Texto (Sungrow) ou código numérico (Huawei) do estado do inversor. Desconhecido = null, não decide. */
export function estadosDoInversor(estado: string | null, limitePct: string | null): { gerando: Tri; parado: Tri; limitado: Tri } {
  const s = (estado ?? '').trim().toLowerCase();
  const cod = /^\d+$/.test(s) ? Number(s) : null;
  const gerando = cod !== null ? cod >= 512 && cod <= 514 : /\brun\b|gerando|on-?grid/.test(s);
  const parado = cod !== null ? cod <= 3 || cod === 256 || (cod >= 768 && cod < 1024) || cod === 40960 : /stand ?by|stop|shut|deslig|parado/.test(s);
  if (!gerando && !parado) return { gerando: null, parado: null, limitado: null };
  const pct = limitePct === null || limitePct === '' ? null : Number(limitePct);
  const limitado = cod === 513 || cod === 514 || (pct !== null && Number.isFinite(pct) && pct >= 0 && pct < 100);
  return { gerando, parado, limitado: gerando ? limitado : false };
}
