/**
 * Detecção de falta de energia por unidade (Aupus II, 21/12/2026). Funções puras, testadas em
 * falta-energia-deteccao.regras.spec.ts.
 *
 * Junta o contato do relé 27 (BI da TON, 1 = tensão OK) com as tensões de linha dos inversores:
 *   - BI = 0                                   → falta de energia (ou falta de fase, se as tensões mostrarem)
 *   - BI = 0 ou 1, uma tensão ≥ 90% e outra < 60% → falta de fase
 *   - BI = 1, inversor acordado (CC) e sem tensão CA, das 6h às 18h → DJ caído
 * À noite o inversor dorme (CA e CC = 0): só a BI vale, e DJ caído não é avisado.
 */

export type TipoDeteccao = 'FALTA_ENERGIA' | 'FALTA_FASE' | 'DJ_CAIDO';

export const ROTULO_DETECCAO: Record<TipoDeteccao, string> = {
  FALTA_ENERGIA: 'Falta de energia na rede',
  FALTA_FASE: 'Falta de fase na rede',
  DJ_CAIDO: 'Disjuntor caiu (rede OK, usina sem tensão)',
};

export interface CfgDeteccao {
  bi_ok_valor: number;
  tensao_nominal_v: number;
  fase_ok_pct: number;
  fase_baixa_pct: number;
  sem_tensao_pct: number;
  dia_inicio_h: number;
  dia_fim_h: number;
}

export interface LeituraInversor {
  nome: string;
  /** Tensões de linha (AB, BC, CA) em V; null = campo ausente. */
  linha: Array<number | null>;
  /** Maior tensão CC (MPPT) em V. */
  vdc: number | null;
}

export interface EntradaDeteccao {
  /** Valor atual da BI (0/1); null = desconhecido. */
  bi: number | null;
  tonViva: boolean;
  /** Só leituras recentes. */
  inversores: LeituraInversor[];
  /** Hora local de Brasília (0–23). */
  horaBrasilia: number;
}

export interface ResultadoDeteccao {
  tipo: TipoDeteccao | null;
  /** Por que não dá para decidir (TON fora, BI desconhecida). */
  indeterminado?: string;
  detalhes: Record<string, unknown>;
}

/** CC mínima para considerar o inversor acordado (sol nos painéis). */
export const VDC_ACORDADO = 100;

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** Extrai as tensões do payload do inversor (formato `voltage.phase_a-b` e variações). */
export function lerInversor(nome: string, dados: any): LeituraInversor {
  const v = dados?.voltage ?? {};
  const linha = [
    num(v['phase_a-b'] ?? v.ab ?? v.uab ?? dados?.uab),
    num(v['phase_b-c'] ?? v.bc ?? v.ubc ?? dados?.ubc),
    num(v['phase_c-a'] ?? v.ca ?? v.uca ?? dados?.uca),
  ];
  const dc = dados?.dc ?? {};
  const mppts = Object.entries(dc)
    .filter(([k]) => /mppt\d*_voltage|pv\d*_voltage|voltage/i.test(k))
    .map(([, x]) => num(x))
    .filter((x): x is number => x !== null);
  return { nome, linha, vdc: mppts.length ? Math.max(...mppts) : null };
}

export function avaliar(e: EntradaDeteccao, c: CfgDeteccao): ResultadoDeteccao {
  if (!e.tonViva) return { tipo: null, indeterminado: 'TON sem comunicação', detalhes: {} };
  if (e.bi === null) return { tipo: null, indeterminado: 'estado da BI desconhecido', detalhes: {} };

  const biOk = e.bi === c.bi_ok_valor;
  const nominal = c.tensao_nominal_v;
  const ok = (c.fase_ok_pct / 100) * nominal;
  const baixa = (c.fase_baixa_pct / 100) * nominal;
  const zero = (c.sem_tensao_pct / 100) * nominal;

  const comLinha = e.inversores.filter((i) => i.linha.every((x) => x !== null));
  const faseFaltando = comLinha.filter((i) => {
    const vs = i.linha as number[];
    return Math.max(...vs) >= ok && Math.min(...vs) < baixa;
  });
  const acordados = comLinha.filter((i) => (i.vdc ?? 0) >= VDC_ACORDADO);
  const semTensao = acordados.length > 0 && acordados.every((i) => (i.linha as number[]).every((x) => x < zero));
  const dia = e.horaBrasilia >= c.dia_inicio_h && e.horaBrasilia < c.dia_fim_h;

  const detalhes: Record<string, unknown> = {
    bi: e.bi,
    hora_brasilia: e.horaBrasilia,
    inversores: e.inversores.map((i) => ({ nome: i.nome, linha: i.linha, vdc: i.vdc })),
    ...(faseFaltando.length ? { fase_faltando_em: faseFaltando.map((i) => i.nome) } : {}),
  };

  if (faseFaltando.length) return { tipo: 'FALTA_FASE', detalhes };
  if (!biOk) return { tipo: 'FALTA_ENERGIA', detalhes };
  if (semTensao && dia) return { tipo: 'DJ_CAIDO', detalhes };
  return { tipo: null, detalhes };
}

/** Hora (0–23) em Brasília, UTC−3 sem horário de verão. */
export function horaBrasilia(agora: Date): number {
  return (agora.getUTCHours() + 21) % 24;
}

/**
 * Confirmação: o mesmo tipo tem que durar `confirmarS` segundos antes de virar detecção.
 * Devolve o novo estado pendente e se confirmou agora.
 */
export function confirmar(
  pendente: { tipo: TipoDeteccao; desde: number } | null,
  tipo: TipoDeteccao | null,
  agoraMs: number,
  confirmarS: number,
): { pendente: { tipo: TipoDeteccao; desde: number } | null; confirmado: TipoDeteccao | null; desde: number | null } {
  if (!tipo) return { pendente: null, confirmado: null, desde: null };
  const p = pendente && pendente.tipo === tipo ? pendente : { tipo, desde: agoraMs };
  const ok = agoraMs - p.desde >= confirmarS * 1000;
  return { pendente: p, confirmado: ok ? tipo : null, desde: p.desde };
}

/** Evento de Configurações › Notificações que cada detecção dispara. */
export const EVENTO_DA_DETECCAO: Record<TipoDeteccao, 'falta_energia' | 'dj_caido'> = {
  FALTA_ENERGIA: 'falta_energia',
  FALTA_FASE: 'falta_energia', // mesma notificação (pedido do usuário 21/12); o texto diz 'falta de fase'
  DJ_CAIDO: 'dj_caido',
};

const horaBR = (d: Date) => {
  const h = (d.getUTCHours() + 21) % 24;
  return `${String(h).padStart(2, '0')}h${String(d.getUTCMinutes()).padStart(2, '0')}`;
};
const duracaoTexto = (ms: number) => {
  const min = Math.max(0, Math.round(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
};

/** Texto do WhatsApp/e-mail/push. Com `fim` = aviso de normalização. */
export function mensagemDeteccao(o: { tipo: TipoDeteccao; instalacao: string; inicio: Date; fim?: Date; modo: 'registrar' | 'ativo' }): string {
  if (o.fim) {
    const oque = o.tipo === 'DJ_CAIDO' ? 'Tensão da usina voltou' : 'Energia normalizada';
    return `✅ ${o.instalacao} · ${oque}\n${horaBR(o.fim)}, depois de ${duracaoTexto(o.fim.getTime() - o.inicio.getTime())}.`;
  }
  const linhas = [`⚠️ ${o.instalacao} · ${ROTULO_DETECCAO[o.tipo]}`, `Desde ${horaBR(o.inicio)}.`];
  if (o.tipo === 'DJ_CAIDO') linhas.push('A rede está normal, mas a usina está sem tensão: confira o disjuntor.');
  else linhas.push(o.modo === 'ativo' ? 'A reclamação na concessionária está sendo aberta.' : 'Teste: a reclamação na concessionária NÃO foi aberta.');
  return linhas.join('\n');
}
