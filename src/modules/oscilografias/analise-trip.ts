/**
 * Análise do trip (NEXON-230): zero do gráfico, linha do tempo, abertura real pela corrente, salto
 * vetorial (78) e avisos de qualidade do dado. Função pura sobre o formato normalizado + o mapa de
 * canais do IED; o resultado é guardado como metadado da oscilografia (o bruto do relé não muda).
 *
 * Tempos em ms a partir da 1ª amostra (mesma referência de `inicio_falta_ms`/`abertura_ms`); a tela
 * subtrai o zero escolhido. Amostra `i` = `i * 1000 / taxa_hz` ms.
 */
import type { CanalMapeado, CorCanal, TipoCanal } from './mapa-canais';
import type { CanalAnalogico, OscilografiaNormalizada } from './oscilografia.types';

/** Sobe quando o algoritmo muda (refaz o metadado guardado). */
export const VERSAO_ANALISE = 1;

export type TipoEvento = 'disturbio' | 'partida' | 'trip' | 'comando_abrir' | 'abertura_real' | 'dj_aberto' | 'fim_trip' | 'disparo';

export interface EventoTrip {
  /** Único na análise (ex.: `trip:78`, `partida:P59B`). */
  chave: string;
  tipo: TipoEvento;
  rotulo: string;
  amostra: number;
  ms: number;
  canal: string | null;
}

export interface FaseSalto {
  fase: string;
  canal: string;
  /** Com sinal: negativo = atraso. */
  graus: number;
  /** Período do ciclo alterado (ms). */
  ciclo_ms: number | null;
}

export interface SaltoVetorial {
  fases: FaseSalto[];
  /** Médias das fases. */
  graus: number;
  ciclo_ms: number | null;
  ciclo_nominal_ms: number;
  delta_ms: number | null;
  /** Frequência ciclo a ciclo depois do ciclo alterado (média das fases). */
  freq_pos: Array<{ ms: number; hz: number }>;
  ajuste_graus: number | null;
}

export interface AvisoAnalise {
  codigo: 'salto_amostragem' | 'tensao_fora' | 'corrente_grosseira' | 'canal_sem_mapa' | 'disjuntor_lento' | 'corrente_baixa' | 'relacao_diferente';
  texto: string;
}

export interface CanalExibicao {
  canal: string;
  nome_curto: string;
  tipo: TipoCanal;
  funcao: string | null;
  fase: string | null;
  cor: CorCanal;
  mapeado: boolean;
}

export interface AnaliseTrip {
  versao: number;
  zero: { tipo: 'trip' | 'partida' | 'disparo'; rotulo: string; amostra: number; ms: number; funcao: string | null; canal: string | null };
  eventos: EventoTrip[];
  tempos: {
    disturbio_trip_ms: number | null;
    trip_abertura_ms: number | null;
    abertura_52_ms: number | null;
    disjuntor_lento: boolean;
  };
  salto: SaltoVetorial | null;
  /** false = trip que não é por falta (78, 81, 27, 59…): as faixas viram «Antes do evento / Evento». */
  trip_por_falta: boolean;
  canais: CanalExibicao[];
  avisos: AvisoAnalise[];
}

export interface ContextoAnalise {
  /** Mapa efetivo do IED (template + cadastro). */
  mapa: Map<string, CanalMapeado>;
  /** Tensão nominal fase-fase cadastrada (kV). */
  tensao_nominal_kv?: number | null;
  /** Ajuste do 78 no relé (graus). */
  ajuste_78_graus?: number | null;
}

/** Funções que só atuam com falta (curto): nelas as faixas se chamam «Pré-falta / Falta». */
const FUNCOES_FALTA = new Set(['50', '51', '67', '21', '87', '46', '50BF', '50GS', '51GS', '64']);
/** Corrente zerou: RMS do ciclo abaixo desta fração do RMS antes do evento. */
const FRACAO_ABERTURA = 0.1;
/** Tempo de abertura acima disto = disjuntor lento. */
const DJ_LENTO_MS = 100;

const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;
const fmt = (v: number, casas = 1) => v.toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas }).replace('-', '−');

/** Primeira amostra em que o canal vai de `de` para o outro valor (a partir de `desde`); -1 se não vai. */
export function borda(x: ArrayLike<number>, de: 0 | 1, desde = 1): number {
  for (let i = Math.max(1, desde); i < x.length; i++) if ((x[i - 1] ? 1 : 0) === de && (x[i] ? 1 : 0) !== de) return i;
  return -1;
}

function rms(x: ArrayLike<number>, ini: number, n: number): number {
  const a = Math.max(0, ini);
  const b = Math.min(x.length, ini + n);
  if (b <= a) return 0;
  let s = 0;
  for (let i = a; i < b; i++) s += (x[i] ?? 0) ** 2;
  return Math.sqrt(s / (b - a));
}

/** Ângulo (graus) da fundamental na janela de 1 ciclo que TERMINA em `fim`, referido a 60 Hz desde a amostra 0. */
function anguloJanela(x: ArrayLike<number>, fim: number, n: number, taxa: number, f: number): number | null {
  const ini = fim - n + 1;
  if (ini < 0 || fim >= x.length) return null;
  let re = 0;
  let im = 0;
  for (let k = 0; k < n; k++) {
    const w = (2 * Math.PI * k) / n;
    re += (x[ini + k] ?? 0) * Math.cos(w);
    im -= (x[ini + k] ?? 0) * Math.sin(w);
  }
  if (Math.hypot(re, im) < 1e-12) return null;
  return (Math.atan2(im, re) * 180) / Math.PI - (360 * f * ini) / taxa;
}

const dif = (a: number, b: number) => {
  let d = (a - b) % 360;
  if (d <= -180) d += 360;
  if (d > 180) d -= 360;
  return d;
};

/**
 * Cruzamentos por zero ascendentes (em amostras fracionárias, interpolação linear), com histerese de
 * 30% do pico: só conta de novo depois de a onda descer além de −30%. Ruído perto do zero e a quina
 * de um salto de fase (a onda pula de −10% para +25%) não viram ciclo.
 */
function cruzamentos(x: ArrayLike<number>): number[] {
  let pico = 0;
  for (let i = 0; i < x.length; i++) pico = Math.max(pico, Math.abs(x[i] ?? 0));
  const h = 0.3 * pico;
  const out: number[] = [];
  let armado = false;
  for (let i = 1; i < x.length; i++) {
    const a = x[i - 1] ?? 0;
    const b = x[i] ?? 0;
    if (a < -h) armado = true;
    if (armado && a < 0 && b >= 0) {
      out.push(i - 1 + a / (a - b));
      armado = false;
    }
  }
  return out;
}

/** Fases de medição (VA VB VC ou IA IB IC), sem canal calculado. */
function fasesDe(analogicos: CanalAnalogico[], tensao: boolean): CanalAnalogico[] {
  return analogicos.filter((c) => !c.calculado && ['A', 'B', 'C'].includes(String(c.fase)) && (String(c.unidade).toLowerCase() === 'kv') === tensao);
}

/**
 * Início do distúrbio: a senoide de 60 Hz do pré-evento repete o ciclo anterior (16 amostras atrás a
 * 960 Hz); a primeira amostra cujo resíduo contra ela passa de 10% do pico (em 2 amostras seguidas)
 * marca o distúrbio. Comparar com o ciclo anterior (e não com uma senoide ajustada lá no começo) não
 * acumula erro de frequência. Corrente só entra com resolução fina (degrau ≤ 5% do pico): com TC
 * grande para a carga, o ruído de quantização passaria de 10% do pico sozinho.
 */
export function detectarDisturbio(analogicos: CanalAnalogico[], n: number): number | null {
  const fina = (c: CanalAnalogico, pico: number) => !(Number(c.fator) > 0) || Number(c.fator) <= 0.05 * pico;
  let melhor: number | null = null;
  for (const c of [...fasesDe(analogicos, true), ...fasesDe(analogicos, false)]) {
    const x = c.amostras;
    if (x.length < 3 * n) continue;
    let pico = 0;
    for (let i = 0; i < 2 * n; i++) pico = Math.max(pico, Math.abs(x[i] ?? 0));
    if (!(pico > 0) || (String(c.unidade).toLowerCase() !== 'kv' && !fina(c, pico))) continue;
    const limiar = 0.1 * pico;
    const fora = (i: number) => Math.abs((x[i] ?? 0) - (x[i - n] ?? 0)) > limiar;
    for (let i = n; i + 1 < x.length; i++) {
      if (fora(i) && fora(i + 1)) {
        if (melhor == null || i < melhor) melhor = i;
        break;
      }
    }
  }
  return melhor;
}

/**
 * Abertura real: primeira amostra a partir da qual o RMS de um ciclo das 3 correntes fica abaixo de
 * 10% do RMS antes do evento (corrente zerou), com piso no ruído de quantização do relé. null se não há corrente antes do evento para comparar.
 */
export function detectarAbertura(analogicos: CanalAnalogico[], n: number, antes: number, desde: number): { amostra: number | null; rmsAntes: number; degrau: number } {
  const fases = fasesDe(analogicos, false);
  if (!fases.length) return { amostra: null, rmsAntes: 0, degrau: 0 };
  const iniRef = Math.max(0, antes - n);
  const rmsAntes = fases.reduce((s, c) => s + rms(c.amostras, iniRef, n), 0) / fases.length;
  const degrau = Math.max(0, ...fases.map((c) => (Number(c.fator) > 0 ? Number(c.fator) : 0)));
  // Corrente pré-evento de 2 degraus ou menos: não dá para dizer quando zerou.
  if (!(rmsAntes > 0) || (degrau > 0 && rmsAntes < 2 * degrau)) return { amostra: null, rmsAntes, degrau };
  // Piso de 1,2 degrau: depois de abrir, a leitura fica oscilando ±1 contagem (não chega a zero).
  const limiar = Math.max(FRACAO_ABERTURA * rmsAntes, 1.2 * degrau);
  const total = Math.min(...fases.map((c) => c.amostras.length));
  for (let k = Math.max(0, desde); k + n <= total; k++) {
    if (fases.every((c) => rms(c.amostras, k, n) < limiar)) return { amostra: k, rmsAntes, degrau };
  }
  return { amostra: null, rmsAntes, degrau };
}

/** Salto vetorial por fase de tensão em torno do distúrbio `d`. */
export function analisarSalto(analogicos: CanalAnalogico[], d: number, n: number, taxa: number, freqNominal: number, ajuste: number | null): SaltoVetorial | null {
  const fases = fasesDe(analogicos, true);
  if (!fases.length) return null;
  const tNom = 1000 / freqNominal;
  const msPorAmostra = 1000 / taxa;
  const porFase: FaseSalto[] = [];
  const freqs: Array<Array<{ ms: number; hz: number }>> = [];
  for (const c of fases) {
    const x = c.amostras;
    const pre = anguloJanela(x, d - 1, n, taxa, freqNominal);
    // 1º ciclo inteiro depois do distúrbio.
    const pos = anguloJanela(x, d + n - 1, n, taxa, freqNominal);
    if (pre == null || pos == null) continue;
    const zc = cruzamentos(x);
    // Ciclo alterado: o de maior desvio entre os que terminam até 2 ciclos depois do distúrbio.
    let alterado: number | null = null;
    let kAlt = -1;
    for (let k = 1; k < zc.length; k++) {
      if (zc[k] < d || zc[k] > d + 2 * n) continue;
      const T = (zc[k] - zc[k - 1]) * msPorAmostra;
      if (alterado == null || Math.abs(T - tNom) > Math.abs(alterado - tNom)) {
        alterado = T;
        kAlt = k;
      }
    }
    porFase.push({ fase: String(c.fase), canal: c.id, graus: r1(dif(pos, pre)), ciclo_ms: alterado == null ? null : r2(alterado) });
    const f: Array<{ ms: number; hz: number }> = [];
    if (kAlt > 0) for (let k = kAlt + 1; k < zc.length; k++) f.push({ ms: zc[k] * msPorAmostra, hz: 1000 / ((zc[k] - zc[k - 1]) * msPorAmostra) });
    freqs.push(f);
  }
  if (!porFase.length) return null;
  const media = (v: number[]) => v.reduce((s, a) => s + a, 0) / v.length;
  const ciclos = porFase.map((p) => p.ciclo_ms).filter((v): v is number => v != null);
  const ciclo = ciclos.length ? media(ciclos) : null;
  const qtd = Math.min(...freqs.map((f) => f.length));
  const freq_pos: Array<{ ms: number; hz: number }> = [];
  for (let k = 0; k < qtd; k++) freq_pos.push({ ms: r1(media(freqs.map((f) => f[k].ms))), hz: r2(media(freqs.map((f) => f[k].hz))) });
  return {
    fases: porFase,
    graus: r1(media(porFase.map((p) => p.graus))),
    ciclo_ms: ciclo == null ? null : r2(ciclo),
    ciclo_nominal_ms: r2(tNom),
    delta_ms: ciclo == null ? null : r2(ciclo - tNom),
    freq_pos,
    ajuste_graus: ajuste ?? null,
  };
}

export function analisarTrip(entrada: OscilografiaNormalizada, ctx: ContextoAnalise): AnaliseTrip {
  const dados = { ...entrada, analogicos: entrada.analogicos ?? [], digitais: entrada.digitais ?? [] };
  const taxa = dados.taxa_hz > 0 ? dados.taxa_hz : 960;
  const fNom = dados.freq_nominal > 0 ? dados.freq_nominal : 60;
  const n = Math.max(4, Math.round(taxa / fNom));
  const ms = (i: number) => (i * 1000) / taxa;
  const amostraDoMs = (t: number) => Math.round((t * taxa) / 1000);
  const avisos: AvisoAnalise[] = [];
  const eventos: EventoTrip[] = [];

  // ---- canais digitais pelo mapa
  const canais: CanalExibicao[] = dados.digitais.map((c) => {
    const m = ctx.mapa.get(c.id);
    if (!m) {
      avisos.push({ codigo: 'canal_sem_mapa', texto: `Canal digital «${c.id}${c.nome ? ` ${c.nome}` : ''}» sem mapeamento no cadastro do relé.` });
      return { canal: c.id, nome_curto: (c.nome || c.id).slice(0, 24), tipo: 'OUTRO', funcao: null, fase: null, cor: 'cinza', mapeado: false };
    }
    return { canal: c.id, nome_curto: m.nome_curto, tipo: m.tipo, funcao: m.funcao, fase: m.fase, cor: m.cor, mapeado: true };
  });
  const digPorTipo = (tipo: TipoCanal) => dados.digitais.filter((c) => ctx.mapa.get(c.id)?.tipo === tipo);
  const rot = (id: string) => ctx.mapa.get(id)?.nome_curto ?? id;

  let primeiroTrip: { i: number; canal: string; funcao: string | null } | null = null;
  for (const c of digPorTipo('TRIP')) {
    const i = borda(c.amostras, 0);
    if (i < 0) continue;
    eventos.push({ chave: `trip:${c.id}`, tipo: 'trip', rotulo: rot(c.id), amostra: i, ms: ms(i), canal: c.id });
    if (!primeiroTrip || i < primeiroTrip.i) primeiroTrip = { i, canal: c.id, funcao: ctx.mapa.get(c.id)?.funcao ?? null };
    const fim = borda(c.amostras, 1, i + 1);
    if (fim > 0) eventos.push({ chave: `fim_trip:${c.id}`, tipo: 'fim_trip', rotulo: `Fim do ${rot(c.id)}`, amostra: fim, ms: ms(fim), canal: c.id });
  }
  let primeiraPartida: { i: number; canal: string; funcao: string | null } | null = null;
  for (const c of digPorTipo('PARTIDA')) {
    const i = borda(c.amostras, 0);
    if (i < 0) continue;
    eventos.push({ chave: `partida:${c.id}`, tipo: 'partida', rotulo: rot(c.id), amostra: i, ms: ms(i), canal: c.id });
    if (!primeiraPartida || i < primeiraPartida.i) primeiraPartida = { i, canal: c.id, funcao: ctx.mapa.get(c.id)?.funcao ?? null };
  }
  for (const c of digPorTipo('COMANDO_ABRIR')) {
    const i = borda(c.amostras, 0);
    if (i >= 0) eventos.push({ chave: `comando_abrir:${c.id}`, tipo: 'comando_abrir', rotulo: 'Comando de abertura', amostra: i, ms: ms(i), canal: c.id });
  }
  let djAberto: number | null = null;
  for (const c of digPorTipo('ESTADO_DJ')) {
    const i = borda(c.amostras, ctx.mapa.get(c.id)?.contato === 'b' ? 0 : 1);
    if (i < 0) continue;
    eventos.push({ chave: `dj_aberto:${c.id}`, tipo: 'dj_aberto', rotulo: '52 indica aberto', amostra: i, ms: ms(i), canal: c.id });
    if (djAberto == null || i < djAberto) djAberto = i;
  }
  const disparoMs = dados.inicio_falta_ms != null && Number.isFinite(dados.inicio_falta_ms) ? dados.inicio_falta_ms : 0;
  eventos.push({ chave: 'disparo', tipo: 'disparo', rotulo: 'Disparo da oscilografia', amostra: amostraDoMs(disparoMs), ms: disparoMs, canal: null });

  // ---- zero: TRIP → partida → disparo
  const zero: AnaliseTrip['zero'] = primeiroTrip
    ? { tipo: 'trip', rotulo: rot(primeiroTrip.canal), amostra: primeiroTrip.i, ms: ms(primeiroTrip.i), funcao: primeiroTrip.funcao, canal: primeiroTrip.canal }
    : primeiraPartida
      ? { tipo: 'partida', rotulo: rot(primeiraPartida.canal), amostra: primeiraPartida.i, ms: ms(primeiraPartida.i), funcao: primeiraPartida.funcao, canal: primeiraPartida.canal }
      : { tipo: 'disparo', rotulo: 'disparo', amostra: amostraDoMs(disparoMs), ms: disparoMs, funcao: null, canal: null };

  // ---- distúrbio, abertura real, salto
  const d = detectarDisturbio(dados.analogicos, n);
  // Distúrbio só conta antes do zero (ou até 1 ciclo depois): depois disso é a própria abertura.
  const disturbio = d != null && (zero.tipo === 'disparo' || d <= zero.amostra + n) ? d : null;
  if (disturbio != null) eventos.push({ chave: 'disturbio', tipo: 'disturbio', rotulo: 'Distúrbio', amostra: disturbio, ms: ms(disturbio), canal: null });

  const refAntes = disturbio ?? (zero.tipo !== 'disparo' ? zero.amostra : amostraDoMs(disparoMs));
  const ab = detectarAbertura(dados.analogicos, n, refAntes, zero.tipo === 'disparo' ? refAntes : zero.amostra);
  if (ab.amostra != null) eventos.push({ chave: 'abertura_real', tipo: 'abertura_real', rotulo: 'Abertura real (corrente zerou)', amostra: ab.amostra, ms: ms(ab.amostra), canal: null });
  else if (fasesDe(dados.analogicos, false).length && ab.rmsAntes > 0 && ab.degrau > 0 && ab.rmsAntes < 2 * ab.degrau) {
    avisos.push({ codigo: 'corrente_baixa', texto: 'Corrente antes do evento baixa demais para achar a abertura real pela corrente.' });
  }

  const salto = disturbio != null ? analisarSalto(dados.analogicos, disturbio, n, taxa, fNom, ctx.ajuste_78_graus ?? null) : null;

  // ---- tempos
  const zeroTrip = zero.tipo === 'trip' ? zero.ms : null;
  const tAb = ab.amostra != null ? ms(ab.amostra) : null;
  const tempos = {
    disturbio_trip_ms: zeroTrip != null && disturbio != null ? r1(zeroTrip - ms(disturbio)) : null,
    trip_abertura_ms: zeroTrip != null && tAb != null ? r1(tAb - zeroTrip) : null,
    abertura_52_ms: tAb != null && djAberto != null ? r1(ms(djAberto) - tAb) : null,
    disjuntor_lento: false,
  };
  tempos.disjuntor_lento = tempos.trip_abertura_ms != null && tempos.trip_abertura_ms > DJ_LENTO_MS;
  if (tempos.disjuntor_lento) {
    avisos.push({ codigo: 'disjuntor_lento', texto: `Disjuntor levou ${fmt(tempos.trip_abertura_ms!)} ms do TRIP até a corrente zerar (esperado até ${DJ_LENTO_MS} ms).` });
  }

  // ---- qualidade do dado
  if (salto) {
    const passo = 360 / n;
    const multiplo = salto.fases.every((f) => Math.abs(f.graus) >= passo / 2 && Math.abs(f.graus - Math.round(f.graus / passo) * passo) < 0.5);
    const k = Math.round(Math.abs(salto.graus) / passo);
    // «Sem transitório»: meio ciclo depois do distúrbio a onda é a de antes deslocada de k amostras
    // (o ciclo anterior deslocado: atraso x[i] ≈ x[i−n−k]; avanço x[i] ≈ x[i−n+k]), sem oscilação além de 10% do pico.
    const limpo = k > 0 && fasesDe(dados.analogicos, true).every((c) => {
      const x = c.amostras;
      let pico = 0;
      for (let i = Math.max(0, disturbio! - 2 * n); i < disturbio!; i++) pico = Math.max(pico, Math.abs(x[i] ?? 0));
      for (let i = disturbio!; i < Math.min(x.length, disturbio! + n / 2); i++) {
        const ref = x[i - n + (salto.graus < 0 ? -k : k)];
        if (ref == null || Math.abs((x[i] ?? 0) - ref) > 0.1 * pico) return false;
      }
      return true;
    });
    if (multiplo && limpo) {
      avisos.push({
        codigo: 'salto_amostragem',
        texto: `Salto de ${fmt(salto.graus)}° é exatamente ${k} amostra${k > 1 ? 's' : ''} (${fmt(passo)}° cada), sem transitório: verificar a amostragem do relé.`,
      });
    }
  }
  const vn = Number(ctx.tensao_nominal_kv);
  const fasesV = fasesDe(dados.analogicos, true);
  if (vn > 0 && fasesV.length) {
    const iniRef = Math.max(0, refAntes - n);
    const v = fasesV.reduce((s, c) => s + rms(c.amostras, iniRef, n), 0) / fasesV.length;
    // Canais podem ser fase-neutro (Vn/√3) ou fase-fase (Vn): vale estar perto de qualquer um.
    const perto = (ref: number) => Math.abs(v - ref) <= 0.3 * ref;
    if (v > 0 && !perto(vn / Math.sqrt(3)) && !perto(vn)) {
      avisos.push({ codigo: 'tensao_fora', texto: `Tensão medida antes do evento (${fmt(v, 2)} kV) fora de ±30% da nominal cadastrada (${fmt(vn, 2)} kV): verificar a RTP.` });
    }
  }
  if (ab.rmsAntes > 0 && ab.degrau > 0.1 * ab.rmsAntes) {
    avisos.push({
      codigo: 'corrente_grosseira',
      texto: `Degrau da corrente (${fmt(ab.degrau, 2)} A) passa de 10% da corrente de carga (${fmt(ab.rmsAntes, 2)} A eficazes): TC sobredimensionado para a carga.`,
    });
  }

  eventos.sort((a, b) => a.amostra - b.amostra || a.chave.localeCompare(b.chave));
  const funcaoZero = zero.funcao ? zero.funcao.replace(/[ABCN]$/, '') : null;
  return {
    versao: VERSAO_ANALISE,
    zero: { ...zero, ms: r2(zero.ms) },
    eventos: eventos.map((e) => ({ ...e, ms: r2(e.ms) })),
    tempos,
    salto,
    trip_por_falta: zero.tipo === 'trip' && !!funcaoZero && FUNCOES_FALTA.has(funcaoZero),
    canais,
    avisos,
  };
}
