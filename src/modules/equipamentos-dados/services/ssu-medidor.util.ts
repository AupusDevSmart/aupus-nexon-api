/**
 * Modal do Medidor da Concessionária (SSU), NEXON-246 — contas puras, testadas em
 * ssu-medidor.util.spec.ts. Contrato e regras em docs/MEDIDOR-SSU.md.
 *
 * Convenção de sinal (igual na web e nos apps):
 *  - ativa:   + rede → instalação (consumo), − instalação → rede (injeção);
 *  - reativa: + vindo da rede (Q1, Q2), − saindo para a rede (Q3, Q4).
 * Campos de pulso por quadrante: qhfi = Q1, qhfc = Q2, qhri = Q3, qhrc = Q4
 * (docs/IOT-SSU-QUADRANTES-FP-CALCULOS.md do front; conferido com ssu_minutos.q em produção).
 */

export const JANELA_MS = 15 * 60_000;
const HORA_MS = 3_600_000;
/** Tolerância sobre a contratada antes de contar ultrapassagem. */
export const TOLERANCIA = { carga: 0.05, geracao: 0.01 } as const;
/** Abaixo disto (kW médios na hora) o FP é ruído de medidor parado. */
const KW_MIN_FP = 0.5;

export type Sentido = 'carga' | 'geracao';
export type Natureza = 'ind' | 'cap';

/** Energia medida entre `fim - h` e `fim`: consumida, injetada (kWh, ≥ 0) e reativa com sinal (kvarh). */
export interface Medida {
  fim: number;
  h: number;
  c: number;
  i: number;
  q: number;
}

/** Janela de 15 min do relógio, já somada (kW médio de cada sentido, kvar com sinal). */
export interface Janela {
  ini: number;
  fim: number;
  /** Líquido com sinal. */
  kw: number;
  consumo: number;
  injecao: number;
  kvar: number;
}

/** Medida a partir dos pulsos dos quatro quadrantes. */
export function medidaDosPulsos(p: { phf: number; phr: number; qhfi: number; qhfc: number; qhri: number; qhrc: number }, ke: number, h: number, fim: number): Medida {
  const n = (v: number) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return { fim, h, c: n(p.phf) * ke, i: n(p.phr) * ke, q: (n(p.qhfi) + n(p.qhfc) - n(p.qhri) - n(p.qhrc)) * ke };
}

/**
 * Fim da janela de 15 min que o bloco fecha, pelo relógio do medidor: o carimbo (hora de Brasília da TON ou
 * do gateway) pode estar até meio bloco fora do quarto de hora.
 */
export function fimDaJanela(ts: number, h: number): number {
  const bloco = Math.round(h * HORA_MS);
  return Math.ceil((Math.round(ts / bloco) * bloco) / JANELA_MS) * JANELA_MS;
}

/** Soma os blocos do medidor (1, 5 ou 15 min) em janelas fixas de 15 min, como a concessionária fatura. */
export function janelas15(blocos: Medida[]): Janela[] {
  const m = new Map<number, { c: number; i: number; q: number; h: number }>();
  for (const b of blocos) {
    const f = fimDaJanela(b.fim, b.h);
    const a = m.get(f);
    if (!a) { m.set(f, { c: b.c, i: b.i, q: b.q, h: b.h }); continue; }
    if (a.h + b.h > 0.251) {
      // Relógio do gateway reiniciou e dois blocos caíram na mesma janela: somar inventaria demanda.
      if (b.c + b.i > a.c + a.i) m.set(f, { c: b.c, i: b.i, q: b.q, h: b.h });
      continue;
    }
    a.c += b.c; a.i += b.i; a.q += b.q; a.h += b.h;
  }
  return [...m.entries()].sort((x, y) => x[0] - y[0]).map(([fim, a]) => ({
    ini: fim - JANELA_MS, fim, kw: (a.c - a.i) * 4, consumo: a.c * 4, injecao: a.i * 4, kvar: a.q * 4,
  }));
}

/** FP e natureza de um período. Q1/Q3 (ativa e reativa no mesmo sentido) = indutivo; Q2/Q4 = capacitivo. */
export function fatorPotencia(p: number, q: number): { fp: number; natureza: Natureza } | null {
  const s = Math.hypot(p, q);
  if (!(s > 0)) return null;
  return { fp: Math.abs(p) / s, natureza: p * q < 0 ? 'cap' : 'ind' };
}

/** FP de cada hora cheia (`t` = início da hora). Exige meia hora medida; hora sem carga fica de fora. */
export function fpPorHora(medidas: Medida[], ate: number): Array<{ t: number; fp: number; natureza: Natureza }> {
  const m = new Map<number, { p: number; q: number; h: number }>();
  for (const b of medidas) {
    // meio do período: o carimbo do bloco que fecha a hora cai alguns segundos depois dela
    const t = Math.floor((b.fim - (b.h * HORA_MS) / 2) / HORA_MS) * HORA_MS;
    const a = m.get(t) ?? { p: 0, q: 0, h: 0 };
    a.p += b.c - b.i; a.q += b.q; a.h += b.h;
    m.set(t, a);
  }
  const out: Array<{ t: number; fp: number; natureza: Natureza }> = [];
  for (const [t, a] of [...m.entries()].sort((x, y) => x[0] - y[0])) {
    if (t + HORA_MS > ate || a.h < 0.5 || Math.abs(a.p) / a.h < KW_MIN_FP) continue;
    const f = fatorPotencia(a.p, a.q);
    if (f) out.push({ t, ...f });
  }
  return out;
}

/**
 * Intervalo de 15 min em andamento pelo relógio do medidor. `fechaBloco` = quando o bloco do medidor
 * fecha (carimbo + contagem regressiva da SSU). Medidor de 5 min fecha três blocos por janela.
 * `fecha` guarda o desvio do relógio do medidor (é o que o contador usa); `ini`/`fim` são os rótulos.
 */
export function intervaloAtual(fechaBloco: number, blocoMs: number, agora: number): { ini: number; fim: number; fecha: number } {
  let fecha = fechaBloco;
  if (fecha <= agora) fecha += Math.ceil((agora - fecha + 1) / blocoMs) * blocoMs;
  const nominal = Math.round(fecha / blocoMs) * blocoMs;
  const fim = Math.ceil(nominal / JANELA_MS) * JANELA_MS;
  return { ini: fim - JANELA_MS, fim, fecha: fim + (fecha - nominal) };
}

/**
 * Média parcial e projeção do intervalo: (E acumulada + P média do último minuto × tempo restante) ÷ 15 min.
 * Minuto perdido no caminho entra pela média do que foi medido, para o buraco não virar "zero".
 */
export function projetar(minutos: Medida[], fecha: number): { media: number | null; projecao: number | null } {
  const ini = fecha - JANELA_MS;
  const doIntervalo = minutos.filter((m) => m.fim - (m.h * HORA_MS) / 2 >= ini && m.fim - (m.h * HORA_MS) / 2 < fecha);
  const h = doIntervalo.reduce((a, m) => a + m.h, 0);
  if (!(h > 0)) return { media: null, projecao: null };
  const media = doIntervalo.reduce((a, m) => a + m.c - m.i, 0) / h;
  const ult = potenciaUltimoMinuto(minutos);
  const ultimoTs = Math.max(...doIntervalo.map((m) => m.fim));
  const decorridoH = Math.min(0.25, Math.max(h, (ultimoTs - ini) / HORA_MS));
  return { media, projecao: (media * decorridoH + (ult?.kw ?? media) * (0.25 - decorridoH)) / 0.25 };
}

/** Potência e reativo médios dos últimos 60 s medidos (a parcial vem de 30 em 30 s ou de minuto em minuto). */
export function potenciaUltimoMinuto(minutos: Medida[]): { kw: number; kvar: number } | null {
  if (!minutos.length) return null;
  const fim = Math.max(...minutos.map((m) => m.fim));
  const ult = minutos.filter((m) => m.fim > fim - 55_000);
  const h = ult.reduce((a, m) => a + m.h, 0);
  if (!(h > 0)) return null;
  return { kw: ult.reduce((a, m) => a + m.c - m.i, 0) / h, kvar: ult.reduce((a, m) => a + m.q, 0) / h };
}

export interface Contratadas { carga: number | null; geracao: number | null }
export type Situacao = 'normal' | 'atencao' | 'alerta' | 'alarme';

const sentidoDe = (kw: number | null | undefined): Sentido | null => (kw == null || kw === 0 ? null : kw > 0 ? 'carga' : 'geracao');
/** Zero ou vazio = não cadastrada. */
export const contratadaValida = (v: unknown): number | null => (Number(v) > 0 ? Number(v) : null);

/** Potência passou da tolerância da contratada do próprio sentido? Sem contratada, nunca. */
export function ultrapassou(kw: number, contr: Contratadas): boolean {
  const s = sentidoDe(kw);
  const c = s && contr[s];
  // folga de arredondamento: 1,05 × contratada em ponto flutuante não pode virar ultrapassagem
  return !!s && !!c && Math.abs(kw) > c * (1 + TOLERANCIA[s]) + 1e-6;
}

/** Barra da demanda: contratada do sentido atual, %, posição da projeção e situação. */
export function avaliarDemanda(v: { potencia: number | null; media: number | null; projecao: number | null; ultimo: number | null }, contr: Contratadas) {
  const sentido = sentidoDe(v.media) ?? sentidoDe(v.ultimo) ?? sentidoDe(v.potencia) ?? (contr.carga ? 'carga' : contr.geracao ? 'geracao' : 'carga');
  const contratada = contr[sentido];
  const tol = TOLERANCIA[sentido];
  if (!contratada) {
    // Sem contratada no sentido atual não há barra, mas o intervalo já fechado no outro sentido ainda alarma.
    return {
      sentido, contratada_kw: null, tolerancia_pct: tol * 100, tolerancia_kw: null, pct: null, pct_projecao: null,
      situacao: (v.ultimo != null && ultrapassou(v.ultimo, contr) ? 'alarme' : 'normal') as Situacao,
    };
  }
  const sinal = sentido === 'carga' ? 1 : -1;
  // Sem parcial de minuto (gateway que só manda o bloco fechado) a referência é o último intervalo.
  const ref = v.projecao ?? v.ultimo;
  const noSentido = ref == null ? 0 : Math.max(0, ref * sinal);
  let situacao: Situacao = 'normal';
  if (noSentido > contratada) situacao = 'atencao';
  if (v.projecao != null && ultrapassou(v.projecao, contr)) situacao = 'alerta';
  if (v.ultimo != null && ultrapassou(v.ultimo, contr)) situacao = 'alarme';
  return {
    sentido,
    contratada_kw: contratada,
    tolerancia_pct: tol * 100,
    tolerancia_kw: contratada * (1 + tol),
    pct: v.potencia == null ? null : (Math.abs(v.potencia) / contratada) * 100,
    pct_projecao: v.projecao == null ? null : (Math.max(0, v.projecao * sinal) / contratada) * 100,
    situacao,
  };
}

/** Janelas seguidas acima da tolerância, no mesmo sentido, viram uma ultrapassagem só. */
export function agruparUltrapassagens(janelas: Janela[], contr: Contratadas): Janela[][] {
  const grupos: Janela[][] = [];
  for (const j of janelas) {
    if (!ultrapassou(j.kw, contr)) continue;
    const g = grupos[grupos.length - 1];
    const ant = g?.[g.length - 1];
    if (ant && ant.fim === j.ini && Math.sign(ant.kw) === Math.sign(j.kw)) g.push(j);
    else grupos.push([j]);
  }
  return grupos;
}

/** Máximos do mês: médias de 15 min por sentido e menor FP horário. `t` = início do período. */
export function maximosDoMes(blocos: Medida[], agora: number) {
  const js = janelas15(blocos);
  const maior = (f: (j: Janela) => number) => {
    let r: { valor: number; em: number } | null = null;
    for (const j of js) { const v = f(j); if (v > 0 && (!r || v > r.valor)) r = { valor: v, em: j.ini }; }
    return r;
  };
  const neg = (r: { valor: number; em: number } | null) => (r ? { valor: -r.valor, em: r.em } : null);
  const horas = fpPorHora(blocos, agora);
  const menor = (n: Natureza) => horas.filter((x) => x.natureza === n).reduce<{ valor: number; em: number } | null>((a, x) => (!a || x.fp < a.valor ? { valor: x.fp, em: x.t } : a), null);
  return {
    demanda_pos: maior((j) => j.consumo),
    demanda_neg: neg(maior((j) => j.injecao)),
    reativo_pos: maior((j) => j.kvar),
    reativo_neg: neg(maior((j) => -j.kvar)),
    fp_ind: menor('ind'),
    fp_cap: menor('cap'),
  };
}

/** kW com sinal de menos tipográfico: "+206,2", "−301,0". */
export function kwComSinal(v: number, casas = 1): string {
  const t = Math.abs(v).toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas });
  if (!/[1-9]/.test(t)) return t;
  return `${v < 0 ? '−' : '+'}${t}`;
}

/** "14:45 – 15:00" em Brasília. */
export function janelaTxt(ini: number, fim: number): string {
  const f = (t: number) => new Date(t).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  return `${f(ini)} – ${f(fim)}`;
}
