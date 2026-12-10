import { janelaValida, JanelaComAtivo } from '../../shared/util/janela-horario';

/**
 * Configuração de pivô — lógica PURA, testada em pivo-config.util.spec.ts.
 */

/** Ponta padrão (a maioria das distribuidoras): 18:00–21:00, segunda a sexta. */
export const PONTA_PADRAO: JanelaComAtivo = { ativo: false, inicio: '18:00', fim: '21:00', dias: [1, 2, 3, 4, 5] };
/** Horário reservado (irrigante, REN ANEEL 1000): 21:30–06:00, todos os dias. */
export const RESERVADO_PADRAO: JanelaComAtivo = { ativo: false, inicio: '21:30', fim: '06:00', dias: [1, 2, 3, 4, 5, 6, 7] };

/**
 * JSON gravado → janela completa. Ausente/malformado → padrão (desligado).
 * O bloqueio só vale depois que alguém LIGA e salva: pivô sem config nunca é
 * barrado (comportamento de antes do deploy).
 */
export function janelaOuPadrao(gravado: unknown, padrao: JanelaComAtivo): JanelaComAtivo {
  if (!janelaValida(gravado)) return { ...padrao, dias: [...padrao.dias] };
  const g = gravado as JanelaComAtivo;
  return {
    ativo: g.ativo === true,
    inicio: g.inicio,
    fim: g.fim,
    dias: [...new Set(g.dias.map(Number))].sort((a, b) => a - b),
  };
}

export interface LinhaConjugado {
  pivo_id: string;
  pivo_nome: string;
  motobomba_id: string;
  motobomba_nome: string;
}

export interface GrupoConjugado {
  motobomba: { equipamento_id: string; nome: string };
  pivos: Array<{ equipamento_id: string; nome: string }>;
}

/**
 * Agrupa pivôs pela motobomba. Só vira "sistema conjugado" a motobomba com 2+
 * pivôs (motobomba de um pivô só não é compartilhada). Ordem: nome natural.
 */
export function agruparConjugados(linhas: LinhaConjugado[]): GrupoConjugado[] {
  const grupos = new Map<string, GrupoConjugado>();
  for (const l of linhas) {
    const mid = l.motobomba_id.trim();
    if (!grupos.has(mid)) grupos.set(mid, { motobomba: { equipamento_id: mid, nome: l.motobomba_nome }, pivos: [] });
    const g = grupos.get(mid)!;
    const pid = l.pivo_id.trim();
    if (!g.pivos.some((p) => p.equipamento_id === pid)) g.pivos.push({ equipamento_id: pid, nome: l.pivo_nome });
  }
  const cmp = (a: string, b: string) => a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' });
  return [...grupos.values()]
    .filter((g) => g.pivos.length >= 2)
    .map((g) => ({ ...g, pivos: g.pivos.sort((a, b) => cmp(a.nome, b.nome)) }))
    .sort((a, b) => cmp(a.motobomba.nome, b.motobomba.nome));
}

// ============================================================================
// Classe dos campos da configuração (NEXON-20, PER-33a)
// ============================================================================

/**
 * Parâmetros TÉCNICOS do pivô (só Admin e analistas alteram; proprietário e
 * operador só leem): tempo de volta, pressão mínima, ângulo zero, encoder e o
 * direcionamento da água (válvula). Lâmina, bloqueio de ponta e horário
 * reservado são OPERACIONAIS (quem tem acesso ao pivô altera).
 */
export const PARAMETROS_TECNICOS_PIVO = [
  'pressao_minima',
  'tempo_volta_100',
  'percentimetro_ciclo_s',
  'correcao_angulo_zero',
  'encoder_equipamento_id',
  'encoder_resolucao',
  'encoder_invertido',
  'travado_min',
  'painel_modelo',
  'direcionamento',
  'valvula_ton_id',
  'valvula_bo',
] as const;

/** Vínculo com a motobomba (sistema conjugado) também é técnico. */
export const CAMPO_MOTOBOMBA = 'motobomba_equipamento_id';

export interface ConfigPivoAtual {
  parametros: Record<string, unknown>;
  motobomba_equipamento_id: string | null;
}

export interface DtoConfigPivo {
  parametros?: object | null;
  motobomba_equipamento_id?: string | null;
}

const igual = (a: unknown, b: unknown): boolean => {
  const n = (v: unknown) => (v === undefined || v === '' ? null : typeof v === 'string' ? v.trim() : v);
  const x = n(a);
  const y = n(b);
  if (x === null || y === null) return x === y;
  if (typeof x === 'number' || typeof y === 'number') return Number(x) === Number(y);
  return x === y;
};

/**
 * NEXON-103 — PUT de config num pivô COM calibração ativa: zero e sentido do encoder vêm da
 * calibração (e estão gravados na TON).
 *  - 'desativar': trocaram o encoder ou a resolução → a calibração deixa de valer;
 *  - 'recusar': mudança de verdade no zero (mais de 0,5°) ou no sentido → só recalibrando;
 *  - 'descartar': a tela devolveu o bloco inteiro com o zero arredondado (a calibração grava
 *    com duas casas) → não é alteração; os dois campos saem do pedido;
 *  - null: o pedido não toca no encoder.
 */
export function pedidoComCalibracaoAtiva(dto: DtoConfigPivo, atual: ConfigPivoAtual): 'desativar' | 'recusar' | 'descartar' | null {
  const p = (dto.parametros ?? {}) as Record<string, unknown>;
  if (!['correcao_angulo_zero', 'encoder_invertido', 'encoder_equipamento_id', 'encoder_resolucao'].some((k) => p[k] !== undefined)) return null;
  const mexeu = camposTecnicosAlterados(dto, atual);
  if (mexeu.includes('encoder_equipamento_id') || mexeu.includes('encoder_resolucao')) return 'desativar';
  const zero = p.correcao_angulo_zero;
  const mudouZero = zero !== undefined && (zero === null || !(Math.abs(Number(zero) - Number(atual.parametros?.correcao_angulo_zero ?? 0)) <= 0.5));
  const mudouSentido = p.encoder_invertido !== undefined && (p.encoder_invertido === true) !== (atual.parametros?.encoder_invertido === true);
  return mudouZero || mudouSentido ? 'recusar' : 'descartar';
}

/**
 * Campos técnicos que o PUT de config MUDA de fato. O app manda o bloco
 * `parametros` inteiro ao salvar a lâmina: valor técnico igual ao gravado não
 * conta (o proprietário salva a lâmina sem esbarrar na pressão que nem mexeu).
 */
export function camposTecnicosAlterados(dto: DtoConfigPivo, atual: ConfigPivoAtual): string[] {
  const out: string[] = [];
  const p = (dto.parametros ?? {}) as Record<string, unknown>;
  for (const k of PARAMETROS_TECNICOS_PIVO) {
    if (p[k] !== undefined && !igual(p[k], atual.parametros?.[k])) out.push(k);
  }
  if (dto.motobomba_equipamento_id !== undefined && !igual(dto.motobomba_equipamento_id, atual.motobomba_equipamento_id)) {
    out.push(CAMPO_MOTOBOMBA);
  }
  return out;
}
