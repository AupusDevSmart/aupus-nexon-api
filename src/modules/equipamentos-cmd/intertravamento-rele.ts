/**
 * Intertravamento de segurança dos comandos de disjuntor / relé de proteção (NEXON-217).
 *
 * Ocorrido em 13/12/2026 (DJ-MED, relé Pextron URP6000): com a 59 atuada, o Reset não fechou nada,
 * mas o Fechar (coil 42 "fechar direto no RL3", que não passa pelo intertravamento do próprio relé)
 * foi aceito e fechou o disjuntor com a proteção atuada. Regras daqui em diante, na API (vale para
 * web, apps já instalados e qualquer cliente):
 *
 *  - Reset remoto do relé: LIBERADO (14/12/2026, pedido do usuário — o reset só limpa bandeirola; o que
 *    fechou o DJ em 13/12 foi o Fechar, que segue travado abaixo). Bloqueio por equipamento (DJ ou relé),
 *    se precisar, em RELE_RESET_REMOTO_BLOQUEADO (ids separados por vírgula).
 *  - Ponto cujo nome e mapeamento discordam (nome "Reset" num coil de fechar, ou o mesmo coil do
 *    Fechar) é recusado: o reset nunca pode virar fechamento.
 *  - Fechar: só com leitura do relé com menos de 5 min, nenhuma proteção atuada, 86 liberado e
 *    seletora em Remoto. Abrir nunca é travado aqui (abrir é o lado seguro).
 *
 * Lógica PURA, testada em intertravamento-rele.spec.ts. O service só carrega os dados.
 */

export type CodigoIntertravamento =
  | 'RESET_REMOTO_BLOQUEADO'
  | 'RELE_MAPEAMENTO_SUSPEITO'
  | 'FECHAR_SEM_LEITURA_RELE'
  | 'FECHAR_PROTECAO_ATUADA'
  | 'FECHAR_86_BLOQUEADO'
  | 'FECHAR_SELETORA_LOCAL'
  | 'FECHAR_SELETORA_DESLIGADO';

export interface BloqueioIntertravamento {
  code: CodigoIntertravamento;
  message: string;
}

/** Leitura sem atualização há 5 min ou mais = sem comunicação (mesma régua da web e dos apps). */
export const LEITURA_RELE_MAX_MS = 5 * 60 * 1000;

const sem = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Ponto de reset do relé (nome ou id do coil no catálogo: "reset", "rearme", "Resetar LEDs"). */
export function ehReset(txt: unknown): boolean {
  return /reset|rearm/.test(sem(txt));
}

/** Ponto que fecha o disjuntor ("Fechar", "close", "fechar_rl3_direto", "Ligar DJ" — "Desligar" não). */
export function ehFechar(txt: unknown): boolean {
  return /fechar|close|\bligar/.test(sem(txt));
}

/** Bandeirolas de proteção que o relé publica (URP6000: f27a, f51n, f86, fba…). Igual à web e ao alarme. */
const PROTECOES: Array<[RegExp, string]> = [
  [/^f27([abcn])?$/, '27'], [/^f59([abcn])?$/, '59'], [/^f50([abcn])?$/, '50'], [/^f51([abcn])?$/, '51'],
  [/^f67([abcn])?$/, '67'], [/^f32([abcn])?$/, '32'], [/^f46$/, '46'], [/^f47$/, '47'], [/^f78$/, '78'],
  [/^f81$/, '81'], [/^f86$/, '86'], [/^fba$/, 'falha da bobina de abertura'],
];

/** Funções de proteção atuadas numa leitura do relé (sem repetição, na ordem da tabela). */
export function protecoesAtuadas(d: Record<string, unknown> | null | undefined): string[] {
  if (!d) return [];
  const on = new Set<string>();
  for (const [k, v] of Object.entries(d)) {
    if (!Number(v)) continue;
    const p = PROTECOES.find(([re]) => re.test(k));
    if (p) on.add(p[1]);
  }
  return PROTECOES.map(([, n]) => n).filter((n) => on.has(n));
}

/** Lista de ids de env ("id1, id2") → Set. Usada por RELE_RESET_REMOTO_BLOQUEADO. */
export function idsLiberados(env: string | undefined): Set<string> {
  return new Set(String(env ?? '').split(/[,\s;]+/).map((s) => s.trim()).filter(Boolean));
}

/**
 * Reset remoto do relé: liberado, salvo o DJ ou relé listado em RELE_RESET_REMOTO_BLOQUEADO (14/12/2026).
 * O reset nunca vira fechamento: isso continua garantido por RELE_MAPEAMENTO_SUSPEITO.
 */
export function resetRemotoLiberado(djId: string, releIds: Array<string | null | undefined> = []): boolean {
  const bloqueados = idsLiberados(process.env.RELE_RESET_REMOTO_BLOQUEADO);
  return ![djId, ...releIds].some((x) => !!x && bloqueados.has(String(x).trim()));
}

/**
 * DJs com a trava de PROTEÇÃO ATUADA desligada para teste (o resto continua: leitura recente, 86,
 * seletora Local/Desligado). 18/12/2026, pedido do usuário: GYN COMERCIO DJ-MED, para testar o Fechar
 * com a 59 da fase C atuada. REMOVER o id depois do teste. Env RELE_FECHAR_PROTECAO_LIBERADO soma ids.
 */
const FECHAR_PROTECAO_LIBERADO_TESTE = ['cmx67pmse31jjjqrzqmu1wlbg'];

export function fecharComProtecaoLiberado(djId: string): boolean {
  const ids = idsLiberados(process.env.RELE_FECHAR_PROTECAO_LIBERADO);
  FECHAR_PROTECAO_LIBERADO_TESTE.forEach((x) => ids.add(x));
  return ids.has(String(djId ?? '').trim());
}

export interface ContextoIntertravamento {
  /** Nome do ponto acionado. */
  nomePonto: string;
  /** Id do comando no mapeamento do relé (params.bo_id do vínculo modbus_bo: "reset", "fechar_rl3_direto"). */
  boId?: string | null;
  /** Coil do ponto acionado e coils dos OUTROS pontos de fechar do mesmo equipamento (coil compartilhado). */
  coil?: number | string | null;
  coilsFechar?: Array<number | string>;
  /** Disjuntor (tipo DISJUNTOR) ou ponto mapeado num relé: só aí o intertravamento vale. */
  ehDisjuntorOuRele: boolean;
  /** Reset remoto liberado para este DJ/relé (após validação). */
  resetLiberado: boolean;
  /** Trava de proteção atuada desligada para este DJ (teste, ver FECHAR_PROTECAO_LIBERADO_TESTE). */
  protecaoLiberada?: boolean;
  /** Última leitura do relé ligado ao DJ (null = nenhuma). `undefined` = DJ sem relé ligado. */
  leitura?: { dados: Record<string, unknown>; em: Date } | null;
  agora: Date;
}

export function avaliarIntertravamento(ctx: ContextoIntertravamento): BloqueioIntertravamento | null {
  if (!ctx.ehDisjuntorOuRele) return null;
  const nomeReset = ehReset(ctx.nomePonto);
  const nomeFechar = ehFechar(ctx.nomePonto);
  const boReset = ehReset(ctx.boId);
  const boFechar = ehFechar(ctx.boId);
  const coilDeFechar = ctx.coil != null && (ctx.coilsFechar ?? []).includes(ctx.coil);

  // Reset/Abrir nunca podem virar fechamento: nome e mapeamento têm de concordar.
  if ((nomeReset && nomeFechar) || ((boFechar || coilDeFechar) && !nomeFechar)) {
    return {
      code: 'RELE_MAPEAMENTO_SUSPEITO',
      message: `"${ctx.nomePonto}" está ligado a uma saída de fechamento do disjuntor. Comando recusado: confira o mapeamento em Configurar I/O do relé.`,
    };
  }
  if (nomeReset || boReset) {
    if (!ctx.resetLiberado) {
      return {
        code: 'RESET_REMOTO_BLOQUEADO',
        message: 'Reset remoto do relé bloqueado por segurança até a validação em bancada e em campo. Faça o reset no painel do relé.',
      };
    }
    return null;
  }
  if (!(nomeFechar || boFechar)) return null;

  // Fechar: só com o relé dizendo que é seguro. DJ sem relé ligado (undefined) segue as travas de antes.
  if (ctx.leitura === undefined) return null;
  if (!ctx.leitura || ctx.agora.getTime() - ctx.leitura.em.getTime() >= LEITURA_RELE_MAX_MS) {
    return {
      code: 'FECHAR_SEM_LEITURA_RELE',
      message: 'Sem leitura recente do relé: não dá para confirmar que é seguro fechar. Fechamento bloqueado até a comunicação voltar.',
    };
  }
  const d = ctx.leitura.dados;
  const prot = protecoesAtuadas(d);
  if (prot.length && !ctx.protecaoLiberada) {
    return {
      code: 'FECHAR_PROTECAO_ATUADA',
      message: `Proteção atuada no relé (${prot.join(', ')}): fechamento bloqueado. Normalize a condição e faça o reset no painel antes de fechar.`,
    };
  }
  if (d.lib_86 != null && !Number(d.lib_86)) {
    return { code: 'FECHAR_86_BLOQUEADO', message: '86 bloqueado: fechamento bloqueado até o reset do relé no painel.' };
  }
  const bit = (k: string) => (d[k] == null ? null : Number(d[k]) ? 1 : 0);
  const local = bit('local') ?? bit('sel_local');
  const remoto = bit('remoto') ?? bit('sel_remoto');
  if (local === 1) {
    return { code: 'FECHAR_SELETORA_LOCAL', message: 'Disjuntor em modo local: comando remoto bloqueado.' };
  }
  if (d.sel_local != null && local === 0 && remoto === 0) {
    return { code: 'FECHAR_SELETORA_DESLIGADO', message: 'Seletora em Desligado: o fechamento está bloqueado no painel.' };
  }
  return null;
}
