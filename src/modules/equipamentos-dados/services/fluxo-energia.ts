/**
 * Gráfico de fluxo do disjuntor (NEXON-219): potência/energia consumida × injetada.
 * Funções puras (testadas em fluxo-energia.spec.ts). Dia local em America/Sao_Paulo (UTC−3).
 * Potência positiva = consumida, negativa = injetada (devolvida como valor positivo).
 */
import { Prisma } from '@prisma/client';
import { diaLocal, diasEntre, inicioDoDiaUtcSql, somarDias } from './agregado-diario';

export type PeriodoFluxo = 'dia' | 'semana' | 'mes';

export const PASSO_FLUXO_S = 300; // pontos do dia a cada 5 min
/** Lacuna entre leituras conta no máximo isto (gateway fora do ar não vira energia), igual ao energia-dia. */
export const LACUNA_MAX_S = 300;

/** Balde de 5 min vindo do banco: `b` = início do balde em segundos epoch (UTC). */
export interface BaldeFluxo {
  b: number;
  consumida_kw: number | null;
  injetada_kw: number | null;
  consumida_kwh: number | null;
  injetada_kwh: number | null;
}

export interface TotaisFluxo {
  consumida_kwh: number | null;
  injetada_kwh: number | null;
}

export interface FluxoDia {
  periodo: 'dia';
  inicio: string;
  fim: string;
  pontos: Array<{ em: string; consumida_kw: number | null; injetada_kw: number | null }>;
  totais: TotaisFluxo;
}

export interface FluxoDias {
  periodo: 'semana' | 'mes';
  inicio: string;
  fim: string;
  dias: Array<{ dia: string; consumida_kwh: number | null; injetada_kwh: number | null }>;
  totais: TotaisFluxo;
}

/**
 * Fluxo de um dia local (do resumo `equipamentos_dados_dia` ou calculado na hora).
 * `leituras` = leituras com potência no dia; `null` = linha guardada antes da migração
 * 2026-12-14d (fluxo ainda não calculado); 0 = dia sem leitura de potência.
 */
export interface FluxoDiaMedido {
  dia: string;
  leituras: number | null;
  consumida_kwh: number | null;
  injetada_kwh: number | null;
}

/**
 * Potência do fluxo em kW: `potencia_ativa_kw`, senão `dados.Pt` (W, medidor) ou `dados.pa_total`
 * (W, relé de proteção) / 1000. Mesma expressão no dia e no resumo diário.
 * Medidor SSU (`NSU`) grava `potencia_ativa_kw` com o sinal da geração (+ = injeção): inverte.
 */
export const KW_FLUXO_SQL = Prisma.sql`COALESCE(CASE WHEN dados ? 'NSU' THEN -potencia_ativa_kw ELSE potencia_ativa_kw END,
  CASE WHEN dados->>'Pt' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (dados->>'Pt')::numeric / 1000.0 END,
  CASE WHEN dados->>'pa_total' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (dados->>'pa_total')::numeric / 1000.0 END)`;

/**
 * kWh de um bloco da SSU (pulsos × Ke), mesma regra de `keDoBloco` e do glitch da ingestão. O bloco já é
 * energia medida: integrar a potência com o teto de 5 min perderia dois terços do bloco de 15 min.
 */
export const kwhSsuSql = (campo: 'phf' | 'phr') => Prisma.sql`(CASE WHEN ${campo} = 'phf' AND dados ? '_aupus_glitch_phf' THEN 0
  ELSE COALESCE((dados->'data'->>${campo})::numeric, (dados->>${campo})::numeric, 0) END
  * COALESCE(NULLIF((dados->>'ke')::numeric, 0), NULLIF((dados->'data'->>'ke')::numeric, 0),
      CASE WHEN dados ? 'fmt' OR dados ? 'seg' THEN 0.0003 ELSE 0.048 END))`;

/**
 * Quando o bloco da SSU foi medido (UTC). Gateway que volta de uma queda descarrega o que guardou e a
 * ingestão carimba `timestamp_dados` com a chegada; a hora da medição vem em `time` (epoch).
 * Relógio adiantado mais de 10 min ou sem data: vale a chegada.
 */
export const MEDIDO_EM_SSU_SQL = Prisma.sql`(CASE
  WHEN dados->>'time' ~ '^[0-9]{10}$' THEN (CASE
    WHEN (dados->>'time')::bigint BETWEEN 1735689600 AND EXTRACT(EPOCH FROM timestamp_dados) + 600
    THEN to_timestamp((dados->>'time')::bigint) AT TIME ZONE 'UTC'
    ELSE timestamp_dados END)
  ELSE timestamp_dados END)`;
/** Até quando esperar bloco atrasado de um período já encerrado (o maior atraso visto foi de 37 dias). */
export const ATRASO_MAX_SSU_DIAS = 45;

/** Dias locais do período (fim incluso): dia = o próprio; semana = segunda a domingo; mês = dia 1 ao último. */
export function diasDoPeriodo(periodo: PeriodoFluxo, data: string): { inicio: string; fim: string } {
  if (periodo === 'dia') return { inicio: data, fim: data };
  const [a, m, d] = data.split('-').map(Number);
  if (periodo === 'semana') {
    const dow = new Date(Date.UTC(a, m - 1, d)).getUTCDay(); // 0 = domingo
    const inicio = somarDias(data, -((dow + 6) % 7));
    return { inicio, fim: somarDias(inicio, 6) };
  }
  const ultimo = new Date(Date.UTC(a, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { inicio: `${a}-${mm}-01`, fim: `${a}-${mm}-${String(ultimo).padStart(2, '0')}` };
}

/** Instante UTC da meia-noite local do dia. */
export function inicioDoDiaUtc(dia: string): Date {
  return new Date(`${inicioDoDiaUtcSql(dia).replace(' ', 'T')}Z`);
}

/**
 * Energia (kWh) por integração da potência: cada leitura vale até a próxima, no máximo `capS`.
 * Positivo soma em consumida, negativo em injetada (positivo). Usada também como referência da
 * mesma conta feita no SQL do serviço.
 */
export function integrarPotencia(leituras: Array<{ ts: Date; kw: number | null }>, capS = LACUNA_MAX_S): { consumida_kwh: number; injetada_kwh: number } {
  const asc = [...leituras].sort((x, y) => x.ts.getTime() - y.ts.getTime());
  let c = 0;
  let i = 0;
  for (let k = 0; k + 1 < asc.length; k++) {
    const kw = asc[k].kw;
    if (kw == null || !Number.isFinite(kw)) continue;
    const dtH = Math.min((asc[k + 1].ts.getTime() - asc[k].ts.getTime()) / 1000, capS) / 3600;
    if (kw > 0) c += kw * dtH;
    else i += -kw * dtH;
  }
  return { consumida_kwh: c, injetada_kwh: i };
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

function totais(valores: Array<{ c: number | null; i: number | null }>): TotaisFluxo {
  const comDado = valores.filter((v) => v.c != null || v.i != null);
  if (!comDado.length) return { consumida_kwh: null, injetada_kwh: null };
  return {
    consumida_kwh: r2(comDado.reduce((s, v) => s + (v.c ?? 0), 0)),
    injetada_kwh: r2(comDado.reduce((s, v) => s + (v.i ?? 0), 0)),
  };
}

/** Monta a resposta: dia → 288 pontos de 5 min; semana/mês → um item por dia. Futuro e sem leitura = null. */
export function montarFluxo(periodo: PeriodoFluxo, data: string, baldes: BaldeFluxo[], agora = new Date()): FluxoDia | FluxoDias {
  const { inicio, fim } = diasDoPeriodo(periodo, data);
  const porB = new Map<number, BaldeFluxo>();
  for (const b of baldes) porB.set(Number(b.b), b);
  const num = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Math.max(Number(v), 0));

  if (periodo === 'dia') {
    const ini = inicioDoDiaUtc(data).getTime() / 1000;
    const pontos: FluxoDia['pontos'] = [];
    const energia: Array<{ c: number | null; i: number | null }> = [];
    for (let s = ini; s < ini + 86_400; s += PASSO_FLUXO_S) {
      const b = s * 1000 <= agora.getTime() ? porB.get(s) : undefined;
      const c = num(b?.consumida_kw);
      const i = num(b?.injetada_kw);
      pontos.push({ em: new Date(s * 1000).toISOString(), consumida_kw: c == null ? null : r3(c), injetada_kw: i == null ? null : r3(i) });
      if (b) energia.push({ c: num(b.consumida_kwh), i: num(b.injetada_kwh) });
    }
    return { periodo, inicio, fim, pontos, totais: totais(energia) };
  }

  return montarFluxoDias(periodo, data, somarBaldesPorDia(baldes), agora);
}

/** Baldes de 5 min somados por dia local. */
export function somarBaldesPorDia(baldes: BaldeFluxo[]): FluxoDiaMedido[] {
  const porDia = new Map<string, { dia: string; leituras: number; consumida_kwh: number; injetada_kwh: number }>();
  for (const b of baldes) {
    const dia = diaLocal(new Date(Number(b.b) * 1000));
    const acc = porDia.get(dia) ?? { dia, leituras: 0, consumida_kwh: 0, injetada_kwh: 0 };
    acc.leituras += 1;
    acc.consumida_kwh += Math.max(Number(b.consumida_kwh) || 0, 0);
    acc.injetada_kwh += Math.max(Number(b.injetada_kwh) || 0, 0);
    porDia.set(dia, acc);
  }
  return [...porDia.values()];
}

/** Semana/mês: um item por dia do período. Futuro, dia sem leitura de potência ou não calculado = null. */
export function montarFluxoDias(periodo: 'semana' | 'mes', data: string, medidos: FluxoDiaMedido[], agora = new Date()): FluxoDias {
  const { inicio, fim } = diasDoPeriodo(periodo, data);
  const porDia = new Map(medidos.filter((m) => Number(m.leituras) > 0).map((m) => [m.dia, m]));
  const kwh = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? 0 : r2(Math.max(Number(v), 0)));
  const hoje = diaLocal(agora);
  const dias: FluxoDias['dias'] = diasEntre(inicio, somarDias(fim, 1)).map((dia) => {
    const v = dia > hoje ? undefined : porDia.get(dia);
    return { dia, consumida_kwh: v ? kwh(v.consumida_kwh) : null, injetada_kwh: v ? kwh(v.injetada_kwh) : null };
  });
  return { periodo, inicio, fim, dias, totais: totais(dias.map((d) => ({ c: d.consumida_kwh, i: d.injetada_kwh }))) };
}

/**
 * Dias fechados do resumo diário: prontos (fluxo guardado), sem linha (dia inteiro a calcular e inserir) e
 * sem fluxo (linha de antes da migração 2026-12-14d: só o fluxo a calcular), mais o menor intervalo que
 * cobre os que faltam (uma consulta só).
 */
export function fluxoFaltante(dias: string[], guardadas: FluxoDiaMedido[]) {
  const porDia = new Map(guardadas.map((g) => [g.dia, g]));
  const prontos: FluxoDiaMedido[] = [];
  const semLinha: string[] = [];
  const semFluxo: string[] = [];
  for (const dia of dias) {
    const g = porDia.get(dia);
    if (!g) semLinha.push(dia);
    else if (g.leituras == null) semFluxo.push(dia);
    else prontos.push(g);
  }
  const todos = [...semLinha, ...semFluxo].sort();
  return {
    prontos,
    semLinha,
    semFluxo,
    intervalo: todos.length ? { inicio: todos[0], fim: somarDias(todos[todos.length - 1], 1) } : null,
  };
}

/** Um item por dia pedido; dia sem leitura de potência vira 0 leituras (guardado para não recalcular). */
export function completarDias(dias: string[], calculados: FluxoDiaMedido[]): FluxoDiaMedido[] {
  const porDia = new Map(calculados.map((c) => [c.dia, c]));
  return dias.map((dia) => porDia.get(dia) ?? { dia, leituras: 0, consumida_kwh: null, injetada_kwh: null });
}

/** Janela UTC [de, ate) a consultar para o período (sem passar de agora). */
export function janelaUtc(periodo: PeriodoFluxo, data: string): { de: string; ate: string } {
  const { inicio, fim } = diasDoPeriodo(periodo, data);
  return { de: inicioDoDiaUtcSql(inicio), ate: inicioDoDiaUtcSql(somarDias(fim, 1)) };
}
