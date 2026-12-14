/**
 * Feriados sem horário de ponta (NEXON-215) — lógica PURA.
 *
 * Posto tarifário de ponta (REN ANEEL 1000): só em dias úteis. Ficam fora sábados,
 * domingos e os feriados nacionais da lista da ANEEL — 8 fixos + Carnaval (terça),
 * Sexta-feira Santa e Corpus Christi (móveis, pela Páscoa). Feriado estadual ou
 * municipal NÃO tira a ponta.
 *
 * Extras: feriados ativos do tipo NACIONAL na tabela `feriados` (ex.: um feriado
 * novo por lei). O PivoFeriadosService recarrega do banco e chama `definirFeriadosExtras`;
 * as checagens são síncronas e valem em todo o processo (comando, agenda, automação).
 */

export interface FeriadoPonta {
  /** 'YYYY-MM-DD' */
  data: string;
  nome: string;
}

const FIXOS: Array<[number, number, string]> = [
  [1, 1, 'Confraternização Universal'],
  [4, 21, 'Tiradentes'],
  [5, 1, 'Dia do Trabalho'],
  [9, 7, 'Independência do Brasil'],
  [10, 12, 'Nossa Senhora Aparecida'],
  [11, 2, 'Finados'],
  [11, 15, 'Proclamação da República'],
  [12, 25, 'Natal'],
];

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/** Domingo de Páscoa (algoritmo de Meeus/Jones/Butcher), em UTC. */
export function pascoa(ano: number): Date {
  const a = ano % 19;
  const b = Math.floor(ano / 100);
  const c = ano % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31);
  const dia = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(ano, mes - 1, dia));
}

/** Lista da ANEEL de um ano (fixos + móveis), em ordem de data. */
export function feriadosAneel(ano: number): FeriadoPonta[] {
  const p = pascoa(ano).getTime();
  const mais = (dias: number) => iso(new Date(p + dias * 86_400_000));
  return [
    ...FIXOS.map(([m, d, nome]) => ({ data: `${ano}-${pad(m)}-${pad(d)}`, nome })),
    { data: mais(-47), nome: 'Carnaval' },
    { data: mais(-2), nome: 'Sexta-feira Santa' },
    { data: mais(60), nome: 'Corpus Christi' },
  ].sort((x, y) => x.data.localeCompare(y.data));
}

/** Extras do banco: 'YYYY-MM-DD' (só naquele ano) ou 'MM-DD' (todo ano). */
let extras = new Set<string>();

export function definirFeriadosExtras(datas: Iterable<string>): void {
  extras = new Set(datas);
}

const cacheAneel = new Map<number, Set<string>>();

/** 'YYYY-MM-DD' é feriado sem ponta? */
export function ehFeriadoSemPonta(data: string): boolean {
  const ano = Number(data.slice(0, 4));
  if (!Number.isInteger(ano)) return false;
  let doAno = cacheAneel.get(ano);
  if (!doAno) {
    doAno = new Set(feriadosAneel(ano).map((f) => f.data));
    cacheAneel.set(ano, doAno);
  }
  return doAno.has(data) || extras.has(data) || extras.has(data.slice(5));
}

/** Dia ISO da semana (1 = segunda … 7 = domingo) de 'YYYY-MM-DD'. */
export function diaSemanaDe(data: string): number {
  return ((new Date(`${data}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
}

/** Dia anterior de 'YYYY-MM-DD'. */
export function diaAnterior(data: string): string {
  return iso(new Date(new Date(`${data}T00:00:00Z`).getTime() - 86_400_000));
}

/** Tem ponta neste dia? Segunda a sexta, fora dos feriados. */
export function diaComPonta(data: string): boolean {
  return diaSemanaDe(data) <= 5 && !ehFeriadoSemPonta(data);
}

/** Feriados sem ponta de `hoje` até um ano depois ('YYYY-MM-DD'), para as telas avisarem. */
export function proximosFeriadosSemPonta(hoje: string, dias = 400): string[] {
  const t0 = new Date(`${hoje}T00:00:00Z`).getTime();
  const out: string[] = [];
  for (let i = 0; i < dias; i++) {
    const d = iso(new Date(t0 + i * 86_400_000));
    if (ehFeriadoSemPonta(d)) out.push(d);
  }
  return out;
}
