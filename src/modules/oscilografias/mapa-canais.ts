/**
 * Mapa de canais digitais da oscilografia por IED (relé) — NEXON-230.
 *
 * A lógica da análise (zero no TRIP, partida, abertura, 52) usa só o TIPO do canal, nunca o texto do
 * nome: cada fabricante escreve diferente. O nome só serve para SUGERIR o tipo quando aparece um canal
 * que nem o mapa salvo nem o template do modelo conhecem (o cadastro mostra a sugestão; a análise
 * trata como OUTRO e avisa «canal sem mapeamento»).
 *
 * Template por modelo: Pextron URP-6000 sai da tabela de pontos do driver (tipo trip/partida/estado).
 */
import { PONTOS_URP6000 } from './drivers/pextron-urp6000';

export const TIPOS_CANAL = ['TRIP', 'PARTIDA', 'ESTADO_DJ', 'COMANDO_ABRIR', 'COMANDO_FECHAR', 'BLOQUEIO_86', 'OUTRO'] as const;
export type TipoCanal = (typeof TIPOS_CANAL)[number];
export const FASES_CANAL = ['A', 'B', 'C', 'N'] as const;
export type FaseCanalDigital = (typeof FASES_CANAL)[number];

/** Cores (token da tela): TRIP vermelho, partida âmbar, DJ fechado verde, comando azul. */
export const CORES_CANAL = ['vermelho', 'ambar', 'verde', 'azul', 'cinza', 'roxo'] as const;
export type CorCanal = (typeof CORES_CANAL)[number];

export interface CanalMapeado {
  /** Código do canal na oscilografia (id do digital: «78», «52», «P59B»). Chave do mapa. */
  canal: string;
  /** Ponto do relé (nº do parâmetro na tabela do fabricante), quando conhecido. */
  ponto?: number | null;
  /** Descrição original do relé («Trip salto vetorial (78)»). */
  descricao: string;
  tipo: TipoCanal;
  /** Função ANSI («78», «59», «51», «50BF»). */
  funcao: string | null;
  fase: FaseCanalDigital | null;
  /** ESTADO_DJ: «a» = 1 com o DJ fechado (52a); «b» = 1 com o DJ aberto (52b). */
  contato?: 'a' | 'b' | null;
  /** Nome curto exibido no gráfico («TRIP 78»). */
  nome_curto: string;
  cor: CorCanal;
}

export const COR_PADRAO: Record<TipoCanal, CorCanal> = {
  TRIP: 'vermelho',
  PARTIDA: 'ambar',
  ESTADO_DJ: 'verde',
  COMANDO_ABRIR: 'azul',
  COMANDO_FECHAR: 'azul',
  BLOQUEIO_86: 'roxo',
  OUTRO: 'cinza',
};

/** Função ANSI e fase pelo código do canal («51A» → 51/A, «P59B» → 59/B, «59IA» → 59/A, «62BF» → 50BF). */
export function funcaoEFase(codigo: string): { funcao: string | null; fase: FaseCanalDigital | null } {
  const c = String(codigo ?? '').trim().toUpperCase();
  if (c === '62BF') return { funcao: '50BF', fase: null };
  const m = /^[PB]?(\d{2})(BF|GS|ND|Q)?(I)?([ABCN])?(\d)?$/.exec(c) ?? /^[PB]?(\d{2})()()([ABCN])?/.exec(c);
  if (!m) return { funcao: null, fase: null };
  const funcao = m[1] + (m[2] === 'BF' || m[2] === 'GS' ? m[2] : '');
  return { funcao, fase: (m[4] as FaseCanalDigital) || null };
}

function nomeCurto(tipo: TipoCanal, canal: string, funcao: string | null, fase: FaseCanalDigital | null, descricao: string): string {
  const f = funcao ? `${funcao}${fase ?? ''}` : canal;
  if (tipo === 'TRIP') return `TRIP ${f}`;
  if (tipo === 'PARTIDA') return `Partida ${f}`;
  if (tipo === 'ESTADO_DJ') return '52 fechado';
  if (tipo === 'COMANDO_ABRIR') return 'Abrir DJ';
  if (tipo === 'COMANDO_FECHAR') return 'Fechar DJ';
  if (tipo === 'BLOQUEIO_86') return '86';
  return (descricao || canal).slice(0, 24);
}

function montar(canal: string, descricao: string, tipo: TipoCanal, ponto: number | null, contato: 'a' | 'b' | null = null): CanalMapeado {
  const { funcao, fase } = tipo === 'TRIP' || tipo === 'PARTIDA' ? funcaoEFase(canal) : { funcao: tipo === 'BLOQUEIO_86' ? '86' : tipo === 'ESTADO_DJ' ? '52' : null, fase: null };
  return {
    canal,
    ponto,
    descricao,
    tipo,
    funcao,
    fase,
    contato: tipo === 'ESTADO_DJ' ? (contato ?? 'a') : null,
    nome_curto: tipo === 'ESTADO_DJ' && contato === 'b' ? '52 aberto' : nomeCurto(tipo, canal, funcao, fase, descricao),
    cor: COR_PADRAO[tipo],
  };
}

/** Template do Pextron URP-6000 (todos os pontos que o driver conhece). */
export function templateUrp6000(): CanalMapeado[] {
  return Object.entries(PONTOS_URP6000).map(([p, def]) => {
    const ponto = Number(p);
    let tipo: TipoCanal = 'OUTRO';
    if (def.id === '52') tipo = 'ESTADO_DJ';
    else if (def.id === 'CLOSE') tipo = 'COMANDO_FECHAR';
    else if (def.tipo === 'trip') tipo = 'TRIP';
    else if (def.tipo === 'partida') tipo = 'PARTIDA';
    return montar(def.id, def.nome, tipo, ponto);
  });
}

const TEMPLATES: Record<string, () => CanalMapeado[]> = {
  'pextron-urp6000': templateUrp6000,
};

/** Template do modelo pelo catalog_id (null = modelo sem template ainda). */
export function templateDoModelo(catalogId: string | null | undefined): CanalMapeado[] | null {
  const f = TEMPLATES[String(catalogId ?? '').trim().toLowerCase()];
  return f ? f() : null;
}

/** Sugestão de tipo pelo código e pelo texto do canal (só para pré-preencher o cadastro). */
export function sugerirCanal(canal: string, descricao: string): CanalMapeado {
  const txt = `${canal} ${descricao}`.toLowerCase();
  let tipo: TipoCanal = 'OUTRO';
  let contato: 'a' | 'b' | null = null;
  if (/\btrip\b|disparo de prote/.test(txt)) tipo = 'TRIP';
  else if (/partida|pickup|pick-up|\bstart/.test(txt) || /^p\d{2}/i.test(canal)) tipo = 'PARTIDA';
  else if (/\b52b\b|disjuntor aberto/.test(txt)) { tipo = 'ESTADO_DJ'; contato = 'b'; }
  else if (/^52a?$/i.test(canal.trim()) || /\b52a\b|disjuntor fechado/.test(txt)) { tipo = 'ESTADO_DJ'; contato = 'a'; }
  else if (/\b86\b|lockout|bloqueio 86/.test(txt)) tipo = 'BLOQUEIO_86';
  else if (/fechamento|fechar|\bclose/.test(txt)) tipo = 'COMANDO_FECHAR';
  else if (/abrir|abertura|\bopen|bobina/.test(txt)) tipo = 'COMANDO_ABRIR';
  const m = montar(canal, descricao, tipo, null, contato);
  // Função entre parênteses no texto («Trip salto vetorial (78)») ganha do código.
  const ansi = /\((\d{2}[A-Z]{0,2})\)/.exec(descricao ?? '');
  if ((tipo === 'TRIP' || tipo === 'PARTIDA') && !m.funcao && ansi) {
    m.funcao = ansi[1];
    m.nome_curto = nomeCurto(tipo, canal, m.funcao, m.fase, descricao);
  }
  return m;
}

const lim = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);

/** Valida/normaliza um mapa vindo da tela. Canais repetidos: vale o último. */
export function normalizarMapa(entrada: unknown): CanalMapeado[] {
  if (!Array.isArray(entrada)) return [];
  const por = new Map<string, CanalMapeado>();
  for (const e of entrada.slice(0, 200)) {
    if (!e || typeof e !== 'object') continue;
    const o = e as Record<string, unknown>;
    const canal = lim(o.canal, 20);
    if (!canal) continue;
    const tipo = (TIPOS_CANAL as readonly string[]).includes(String(o.tipo)) ? (o.tipo as TipoCanal) : 'OUTRO';
    const fase = (FASES_CANAL as readonly string[]).includes(String(o.fase)) ? (o.fase as FaseCanalDigital) : null;
    const cor = (CORES_CANAL as readonly string[]).includes(String(o.cor)) ? (o.cor as CorCanal) : COR_PADRAO[tipo];
    const ponto = Number.isInteger(Number(o.ponto)) && o.ponto !== null && o.ponto !== '' ? Number(o.ponto) : null;
    const funcao = lim(o.funcao, 8).toUpperCase() || null;
    const descricao = lim(o.descricao, 80);
    por.set(canal, {
      canal,
      ponto,
      descricao,
      tipo,
      funcao,
      fase,
      contato: tipo === 'ESTADO_DJ' ? (o.contato === 'b' ? 'b' : 'a') : null,
      nome_curto: lim(o.nome_curto, 24) || nomeCurto(tipo, canal, funcao, fase, descricao),
      cor,
    });
  }
  return [...por.values()];
}

/**
 * Mapa efetivo de um relé: template do modelo + o que o cadastro do IED salvou (o salvo ganha, canal a
 * canal). Canal que não está em nenhum dos dois fica de fora (a análise trata como OUTRO e avisa).
 */
export function resolverMapa(
  salvo: CanalMapeado[] | null | undefined,
  catalogId: string | null | undefined,
): Map<string, CanalMapeado> {
  const mapa = new Map((templateDoModelo(catalogId) ?? []).map((c) => [c.canal, c]));
  for (const c of salvo ?? []) mapa.set(c.canal, c);
  return mapa;
}
