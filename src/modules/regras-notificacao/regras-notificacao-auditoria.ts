import {
  GRUPOS_NOTIFICACAO,
  lerItens,
  ROTULO_CANAL,
  ROTULO_EVENTO,
  ROTULO_ORIGEM,
  type CanalNotificacao,
  type EventoNotificacao,
} from './regras-notificacao.constants';

/** Campos da notificação que entram na trilha (auditoria_acessos, acao 'regra_notificacao'). */
export const CAMPOS_AUDITADOS = ['nome', 'itens', 'origens', 'canais', 'papeis', 'usuario_ids', 'ativo'] as const;

export interface AlteracaoCampo {
  campo: string;
  antes: unknown;
  depois: unknown;
}

/** Valor comparável: listas sem ordem; itens como { equipamento: pontos }. */
function normalizar(campo: string, v: unknown): unknown {
  if (campo === 'itens') {
    return lerItens(v)
      .map((i) => ({ equipamento_id: i.equipamento_id, pontos: [...i.pontos].sort() }))
      .sort((a, b) => a.equipamento_id.localeCompare(b.equipamento_id));
  }
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).sort();
  return v === undefined ? null : v;
}

/** Só o que mudou, campo a campo. */
export function diffRegra(antes: Record<string, unknown>, depois: Record<string, unknown>): AlteracaoCampo[] {
  const out: AlteracaoCampo[] = [];
  for (const campo of CAMPOS_AUDITADOS) {
    if (!(campo in depois)) continue;
    const a = normalizar(campo, antes[campo]);
    const d = normalizar(campo, depois[campo]);
    if (JSON.stringify(a) !== JSON.stringify(d)) out.push({ campo, antes: a, depois: d });
  }
  return out;
}

export const rotuloEvento = (evento: string): string => ROTULO_EVENTO[evento as EventoNotificacao] ?? evento;

export const rotuloOrigens = (origens: string[]): string => origens.map((o) => ROTULO_ORIGEM[o as keyof typeof ROTULO_ORIGEM] ?? o).join(', ');

export const rotuloCanais = (canais: string[]): string =>
  canais.map((c) => ROTULO_CANAL[c as CanalNotificacao] ?? c).join(', ') || 'sem canal';

/** Papéis gravados → grupos da tela ("Todos" quando são todos). */
export function rotuloGrupos(papeis: string[]): string[] {
  const tem = new Set(papeis);
  const grupos = GRUPOS_NOTIFICACAO.filter((g) => g.papeis.some((p) => tem.has(p)));
  return grupos.length === GRUPOS_NOTIFICACAO.length ? ['Todos'] : grupos.map((g) => g.rotulo);
}

/** Frase curta para a mensagem da trilha (busca por texto em Logs). */
export function resumirAlteracoes(alteracoes: AlteracaoCampo[]): string {
  if (!alteracoes.length) return 'sem mudança';
  return alteracoes
    .map((a) => {
      if (a.campo === 'ativo') return a.depois ? 'ativada' : 'desativada';
      if (a.campo === 'canais') return `canais: ${rotuloCanais((a.depois as string[]) ?? [])}`;
      if (a.campo === 'origens') return `origem: ${rotuloOrigens((a.depois as string[]) ?? [])}`;
      if (a.campo === 'nome') return `nome: ${String(a.depois)}`;
      if (a.campo === 'papeis') return `grupos: ${rotuloGrupos((a.depois as string[]) ?? []).join(', ') || 'nenhum'}`;
      if (a.campo === 'usuario_ids') return 'pessoas';
      return 'equipamentos e pontos';
    })
    .join('; ');
}
