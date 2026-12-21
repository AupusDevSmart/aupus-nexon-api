/**
 * NEXON-248 — decide se cada ponto de alarme está atuado. Funções puras (pontos-alarme.regras.spec.ts).
 * true = atuado · false = normal · null = sem leitura que decida (não abre nem fecha nada).
 */
import { COMPLEMENTO, normalizar, type EventoCadastravel } from './catalogo-pontos';

export interface LeituraPonto {
  nome: string;
  tipo: 'status' | 'alarme';
  codigo: string | null;
  /** Já com a inversão NF aplicada; null = nunca leu ou leitura velha. */
  valor: 0 | 1 | null;
}

export interface UltimaSequenciaPivo {
  acao: string;
  origem: string;
  erro: string | null;
  /** Há quanto tempo terminou (ou começou, se não terminou). */
  idadeMs: number;
}

export interface AoVivoMedidor {
  online: boolean;
  projecaoKw: number | null;
  passaDaTolerancia: (kw: number) => boolean;
  fp: { valor: number; natureza: 'ind' | 'cap' } | null;
}

export interface Contexto {
  leituras: LeituraPonto[];
  temRele: boolean;
  sequencia?: UltimaSequenciaPivo | null;
  medidor?: AoVivoMedidor | null;
  /** codigo → passou do limite da regra de alarme. */
  limites?: Record<string, boolean | null>;
}

export const FP_MINIMO = 0.92;
const HORA = 3_600_000;

/** Motivo da parada que a TON informa na sequência do pivô. */
const ERRO_PIVO: Record<string, RegExp> = {
  falha_seguranca: /seguran[çc]a atuou/i,
  pressao_baixa: /queda de press|press[ãa]o n[ãa]o subiu|sem press[ãa]o/i,
};

/** Tempo que a condição precisa durar antes de virar alarme (a mola recarrega sozinha em segundos). */
export const CONFIRMAR_MS: Record<string, number> = {
  mola_descarregada: 60_000,
  falta_energia_painel: 60_000,
  projecao_consumo: 60_000,
  projecao_geracao: 60_000,
};

export function atuado(codigo: string, x: Contexto): boolean | null {
  const ehTripDoRele = codigo === 'trip' || (/^trip_\d/.test(codigo));
  // Com relé, o trip já vira ocorrência na linha do relé (kind 'protecao_rele'): não duplica.
  if (ehTripDoRele && x.temRele) return null;
  // Posição do disjuntor: quem avalia é o disparo das notificações, com aberturaSemComando().
  if (codigo === 'abertura_sem_comando') return null;

  const propria = x.leituras.find((l) => l.tipo === 'alarme' && l.codigo === codigo);
  if (propria) return propria.valor === null ? null : propria.valor === 1;

  const erro = ERRO_PIVO[codigo];
  if (erro) return x.sequencia === undefined ? null : !!x.sequencia?.erro && erro.test(x.sequencia.erro);
  if (codigo === 'bloqueio_ponta') {
    if (x.sequencia === undefined) return null;
    return x.sequencia?.acao === 'desligar' && x.sequencia.origem === 'ponta' && x.sequencia.idadeMs < 6 * HORA;
  }

  const re = COMPLEMENTO[codigo];
  if (re) {
    const st = x.leituras.find((l) => l.tipo === 'status' && re.test(normalizar(l.nome)));
    return st?.valor == null ? null : st.valor === 0;
  }

  if (codigo in (x.limites ?? {})) return x.limites![codigo];

  const m = x.medidor;
  if (codigo === 'projecao_consumo' || codigo === 'projecao_geracao') {
    if (!m?.online) return null;
    const kw = m.projecaoKw;
    if (kw == null) return false;
    return (codigo === 'projecao_consumo' ? kw > 0 : kw < 0) && m.passaDaTolerancia(kw);
  }
  if (codigo === 'fp_indutivo' || codigo === 'fp_capacitivo') {
    if (!m?.online) return null;
    return !!m.fp && m.fp.natureza === (codigo === 'fp_indutivo' ? 'ind' : 'cap') && m.fp.valor < FP_MINIMO;
  }
  return null;
}

/** A sequência do pivô é um fato passado: ponto recém-marcado não abre alarme de parada antiga. */
export function recente(codigo: string, x: Contexto): boolean {
  if (!(codigo in ERRO_PIVO) && codigo !== 'bloqueio_ponta') return true;
  if (x.leituras.some((l) => l.tipo === 'alarme' && l.codigo === codigo)) return true;
  return (x.sequencia?.idadeMs ?? Infinity) < HORA / 2;
}

export const severidadeDoEvento = (e: EventoCadastravel) => (e === 'alerta' ? 'MEDIA' : 'ALTA');
