/**
 * Pextron URP6000/URP6001 — oscilografia normalizada (NEXON-219) a partir dos registradores BRUTOS
 * que a TON baixa com `osc ler` (rele-oscilografia, AupusNexOn/docs/IOT-RELE-OSCILOGRAFIA.md).
 *
 * Confirmado no manual (URP600X v9.68 r01, docs em AupusNexOn/docs/URP 6000_Manuais/):
 *  - cap. 20, tab. 20.33: janela em 35.000 … 47.287 = 768 amostras × 16 registradores.
 *    Por amostra: REG 0–2 = time DNP3 (D0…D47); REG 3–6 = IA IB IC ID (sensor de terra) em D0–D11;
 *    REG 7–10 = VA VB VC VAS em D0–D11; D12–D15 dos REG 3–10 = parâmetros 80…111;
 *    REG 11–15 = parâmetros 0…79.
 *  - cap. 21.2: 48 ciclos com 16 amostras por ciclo (960 Hz em 60 Hz, 800 ms).
 *  - cap. 20, tab. 20.58/20.59 (DNP3 objeto 31): os «parâmetros» são os pontos do objeto 01
 *    (tab. 20.38–20.40); ponto 6 = «Estado do disjuntor 52» (1 = fechado). Escala das amostras no
 *    DNP3: × 1/128 × RTC (A) e × 1/128 × RTP (V).
 *
 * Ordem de decisão (o que não está no manual vem do decodificador do relé, osc-decoder.ts):
 *  - formato dos 12 bits: `formato_amostra` → `escala.formato` do catálogo → o que deixa a onda contínua;
 *  - escala por canal: `escala.fatores` do catálogo → estimada pela leitura do relé no mesmo minuto
 *    (levada ao primário com RTC/RTP se a leitura era secundária) → 1/128 × RTC/RTP (`escala: manual`,
 *    não confere com a gravação real de 12/12/2026 — ver o comentário em `fator`);
 *  - relógio: carimbos plausíveis e crescentes (hora de parede do relé, Brasília; `relogio_utc: true`
 *    se o relé estiver em UTC); senão `inicio` = disparo − início da falta;
 *  - nome dos bits: `bits` do catálogo → tabela do objeto 01 abaixo;
 *  - `bytes_invertidos: true` (catálogo do URP6000, 1ª gravação da GYN): cada registrador vem com os
 *    bytes trocados — desinvertido antes de decodificar (mesma regra do decodificador do relé).
 * `validado_em_bancada: false` até a 1ª gravação real ser conferida contra o app da Pextron.
 */
import { carimboDe, detectarFormato, relogioConfiavel, troca16 } from '../../rele-oscilografia/osc-decoder';
import { CanalAnalogico, CanalDigital, OscilografiaNormalizada } from '../oscilografia.types';
import { ConfigOscilografia, DriverOscilografia, FormatoAmostra12, MetaDecodificacao, registrarDriver } from './driver';

type TipoBit = 'trip' | 'partida' | 'estado';

/** Pontos do objeto 01 (manual tab. 20.38–20.40) que entram na oscilografia (0…111). */
export const PONTOS_URP6000: Record<number, { id: string; nome: string; tipo: TipoBit }> = {
  0: { id: 'B67N2', nome: 'Bloqueio 67N_2', tipo: 'estado' },
  1: { id: 'BGS', nome: 'Bloqueio GS', tipo: 'estado' },
  2: { id: 'B67N', nome: 'Bloqueio 67N', tipo: 'estado' },
  3: { id: 'B59N', nome: 'Bloqueio 59N', tipo: 'estado' },
  4: { id: 'B50', nome: 'Bloqueio 50', tipo: 'estado' },
  5: { id: 'B51', nome: 'Bloqueio 51', tipo: 'estado' },
  6: { id: '52', nome: 'Disjuntor fechado', tipo: 'estado' },
  8: { id: 'B32', nome: 'Bloqueio 32', tipo: 'estado' },
  9: { id: 'B67', nome: 'Bloqueio 67', tipo: 'estado' },
  10: { id: 'B27', nome: 'Bloqueio 27', tipo: 'estado' },
  11: { id: 'B59', nome: 'Bloqueio 59', tipo: 'estado' },
  12: { id: 'B81', nome: 'Bloqueio 81', tipo: 'estado' },
  13: { id: '81R', nome: 'Recuperação de frequência', tipo: 'estado' },
  15: { id: 'HLT', nome: 'Hot line tag', tipo: 'estado' },
  17: { id: '62BF', nome: 'Trip falha do disjuntor (50BF/51BF)', tipo: 'trip' },
  18: { id: '51A', nome: 'Trip 51 fase A (tempo dependente)', tipo: 'trip' },
  19: { id: '51B', nome: 'Trip 51 fase B (tempo dependente)', tipo: 'trip' },
  20: { id: '51C', nome: 'Trip 51 fase C (tempo dependente)', tipo: 'trip' },
  21: { id: '51N', nome: 'Trip 51 neutro (tempo dependente)', tipo: 'trip' },
  22: { id: '50A', nome: 'Trip 50 fase A (tempo definido)', tipo: 'trip' },
  23: { id: '50B', nome: 'Trip 50 fase B (tempo definido)', tipo: 'trip' },
  24: { id: '50C', nome: 'Trip 50 fase C (tempo definido)', tipo: 'trip' },
  25: { id: '50N', nome: 'Trip 50 neutro (tempo definido)', tipo: 'trip' },
  30: { id: '81U1', nome: 'Trip subfrequência 1º estágio', tipo: 'trip' },
  31: { id: '81U2', nome: 'Trip subfrequência 2º estágio', tipo: 'trip' },
  32: { id: '81O', nome: 'Trip sobrefrequência', tipo: 'trip' },
  33: { id: '59A', nome: 'Trip 59 fase A (tempo definido)', tipo: 'trip' },
  34: { id: '59B', nome: 'Trip 59 fase B (tempo definido)', tipo: 'trip' },
  35: { id: '59C', nome: 'Trip 59 fase C (tempo definido)', tipo: 'trip' },
  36: { id: '59IA', nome: 'Trip 59 fase A (instantâneo)', tipo: 'trip' },
  37: { id: '59IB', nome: 'Trip 59 fase B (instantâneo)', tipo: 'trip' },
  38: { id: '59IC', nome: 'Trip 59 fase C (instantâneo)', tipo: 'trip' },
  39: { id: '59N', nome: 'Trip 59N/64G', tipo: 'trip' },
  41: { id: '27A', nome: 'Trip 27 fase A (tempo definido)', tipo: 'trip' },
  42: { id: '27B', nome: 'Trip 27 fase B (tempo definido)', tipo: 'trip' },
  43: { id: '27C', nome: 'Trip 27 fase C (tempo definido)', tipo: 'trip' },
  44: { id: '27IA', nome: 'Trip 27 fase A (instantâneo)', tipo: 'trip' },
  45: { id: '27IB', nome: 'Trip 27 fase B (instantâneo)', tipo: 'trip' },
  46: { id: '27IC', nome: 'Trip 27 fase C (instantâneo)', tipo: 'trip' },
  47: { id: '67N', nome: 'Trip 67N (tempo dependente)', tipo: 'trip' },
  48: { id: '67ND', nome: 'Trip 67N (tempo definido)', tipo: 'trip' },
  49: { id: '47', nome: 'Trip sequência de fase (47)', tipo: 'trip' },
  50: { id: '32A', nome: 'Trip 32 fase A', tipo: 'trip' },
  51: { id: '32B', nome: 'Trip 32 fase B', tipo: 'trip' },
  52: { id: '32C', nome: 'Trip 32 fase C', tipo: 'trip' },
  53: { id: '67A', nome: 'Trip 67 fase A (tempo dependente)', tipo: 'trip' },
  54: { id: '67B', nome: 'Trip 67 fase B (tempo dependente)', tipo: 'trip' },
  55: { id: '67C', nome: 'Trip 67 fase C (tempo dependente)', tipo: 'trip' },
  56: { id: '67IA', nome: 'Trip 67 fase A (instantâneo)', tipo: 'trip' },
  57: { id: '67IB', nome: 'Trip 67 fase B (instantâneo)', tipo: 'trip' },
  58: { id: '67IC', nome: 'Trip 67 fase C (instantâneo)', tipo: 'trip' },
  59: { id: '50GS', nome: 'Trip sensor de terra (50GS/51GS)', tipo: 'trip' },
  60: { id: '46', nome: 'Trip sequência negativa (51Q/46)', tipo: 'trip' },
  61: { id: '46I', nome: 'Trip sequência negativa (50Q/46)', tipo: 'trip' },
  65: { id: '78', nome: 'Trip salto vetorial (78)', tipo: 'trip' },
  66: { id: 'CLOSE', nome: 'Pulso de fechamento', tipo: 'estado' },
  70: { id: 'P51A', nome: 'Partida 51 fase A', tipo: 'partida' },
  71: { id: 'P51B', nome: 'Partida 51 fase B', tipo: 'partida' },
  72: { id: 'P51C', nome: 'Partida 51 fase C', tipo: 'partida' },
  73: { id: 'P51N', nome: 'Partida 51 neutro', tipo: 'partida' },
  74: { id: 'P50A', nome: 'Partida 50 fase A', tipo: 'partida' },
  75: { id: 'P50B', nome: 'Partida 50 fase B', tipo: 'partida' },
  76: { id: 'P50C', nome: 'Partida 50 fase C', tipo: 'partida' },
  77: { id: 'P50N', nome: 'Partida 50 neutro', tipo: 'partida' },
  78: { id: 'P27A', nome: 'Partida 27 fase A', tipo: 'partida' },
  79: { id: 'P27B', nome: 'Partida 27 fase B', tipo: 'partida' },
  80: { id: 'P27C', nome: 'Partida 27 fase C', tipo: 'partida' },
  81: { id: 'P59A', nome: 'Partida 59 fase A', tipo: 'partida' },
  82: { id: 'P59B', nome: 'Partida 59 fase B', tipo: 'partida' },
  83: { id: 'P59C', nome: 'Partida 59 fase C', tipo: 'partida' },
  84: { id: 'P59N', nome: 'Partida 59N/64G', tipo: 'partida' },
  85: { id: 'P27IA', nome: 'Partida 27 inst. fase A', tipo: 'partida' },
  86: { id: 'P27IB', nome: 'Partida 27 inst. fase B', tipo: 'partida' },
  87: { id: 'P27IC', nome: 'Partida 27 inst. fase C', tipo: 'partida' },
  88: { id: 'P59IA', nome: 'Partida 59 inst. fase A', tipo: 'partida' },
  89: { id: 'P59IB', nome: 'Partida 59 inst. fase B', tipo: 'partida' },
  90: { id: 'P59IC', nome: 'Partida 59 inst. fase C', tipo: 'partida' },
  91: { id: 'P32', nome: 'Partida 32', tipo: 'partida' },
  92: { id: '25', nome: 'Sincronizado (25)', tipo: 'estado' },
  93: { id: '2H', nome: 'Bloqueio 2ª harmônica', tipo: 'estado' },
  98: { id: 'P67N', nome: 'Partida 67N (tempo dependente)', tipo: 'partida' },
  99: { id: 'P67ND', nome: 'Partida 67N (tempo definido)', tipo: 'partida' },
  100: { id: 'P50GS', nome: 'Partida sensor de terra', tipo: 'partida' },
  101: { id: 'P67A', nome: 'Partida 67 fase A', tipo: 'partida' },
  102: { id: 'P67B', nome: 'Partida 67 fase B', tipo: 'partida' },
  103: { id: 'P67C', nome: 'Partida 67 fase C', tipo: 'partida' },
  105: { id: 'P67IA', nome: 'Partida 67 inst. fase A', tipo: 'partida' },
  106: { id: 'P67IB', nome: 'Partida 67 inst. fase B', tipo: 'partida' },
  107: { id: 'P67IC', nome: 'Partida 67 inst. fase C', tipo: 'partida' },
  109: { id: 'P81U', nome: 'Partida subfrequência', tipo: 'partida' },
  110: { id: 'P81O', nome: 'Partida sobrefrequência', tipo: 'partida' },
  111: { id: 'P46', nome: 'Partida sequência negativa', tipo: 'partida' },
};

/** Posição de cada canal dentro dos 16 registradores da amostra (tab. 20.33). */
export interface LayoutUrp6000 {
  tempo: number;
  IA: number; IB: number; IC: number; ID: number;
  VA: number; VB: number; VC: number; VAS: number;
  /** Primeiro dos 5 registradores com os parâmetros 0…79 (16 por registrador). */
  bits: number;
  /** Primeiro dos 8 registradores cujo D12–D15 traz os parâmetros 80…111 (4 por registrador). */
  bits_nibble: number;
}

const LAYOUT_PADRAO: LayoutUrp6000 = { tempo: 0, IA: 3, IB: 4, IC: 5, ID: 6, VA: 7, VB: 8, VC: 9, VAS: 10, bits: 11, bits_nibble: 3 };

export const DEFAULTS_URP6000: ConfigOscilografia = {
  regs_por_amostra: 16,
  amostras: 768,
  amostras_por_ciclo: 16,
  freq_nominal: 60,
  escala_corrente: 1 / 128,
  escala_tensao: 1 / 128,
  rtc: 1,
  rtc_terra: 1,
  rtp: 1,
  relacoes_conhecidas: false,
  formato_amostra: 'auto',
  canal_terra: false,
  canal_vs: false,
  validado_em_bancada: false,
  relogio_utc: false,
  bit_52: 6,
  layout: LAYOUT_PADRAO,
};

function amostra12(v: number, formato: Exclude<FormatoAmostra12, 'auto'>): number {
  const raw = v & 0x0fff;
  if (formato === 'sem_sinal_12') return raw;
  if (formato === 'offset_12') return raw - 2048;
  return raw >= 2048 ? raw - 4096 : raw;
}

const arred = (x: number) => Math.round(x * 1e4) / 1e4;

/** Bit `p` (0…111) da amostra cujo primeiro registrador está em `base`. */
function bitDaAmostra(regs: Uint16Array, base: number, p: number, lay: LayoutUrp6000): number {
  if (p < 80) return (regs[base + lay.bits + (p >> 4)] >> (p & 15)) & 1;
  const q = p - 80;
  return (regs[base + lay.bits_nibble + (q >> 2)] >> (12 + (q & 3))) & 1;
}

function rms(xs: number[]): number {
  if (!xs.length) return 0;
  return Math.sqrt(xs.reduce((s, x) => s + x * x, 0) / xs.length);
}

/** Formato efetivo dos 12 bits (ver cabeçalho). */
function formatoEfetivo(cfg: ConfigOscilografia, brutos: number[][]): Exclude<FormatoAmostra12, 'auto'> {
  if (cfg.formato_amostra && cfg.formato_amostra !== 'auto') return cfg.formato_amostra;
  const f = cfg.escala?.formato ?? detectarFormato(brutos);
  return f === 'deslocamento' ? 'offset_12' : 'c2_12';
}

export const pextronUrp6000: DriverOscilografia = {
  id: 'pextron-urp6000',
  defaults: DEFAULTS_URP6000,

  decodificar(bruto: Uint16Array, cfg: ConfigOscilografia, meta?: MetaDecodificacao): OscilografiaNormalizada {
    // `bytes_invertidos` (catálogo): desinverte cada registrador antes de tudo (hora, amostras e bits).
    const regs = cfg.bytes_invertidos ? bruto.map(troca16) : bruto;
    const lay: LayoutUrp6000 = { ...LAYOUT_PADRAO, ...((cfg.layout as Partial<LayoutUrp6000>) ?? {}) };
    const rpa = cfg.regs_por_amostra;
    const apc = cfg.amostras_por_ciclo;
    const n = Math.min(cfg.amostras, Math.floor(regs.length / rpa));
    if (n < apc) throw new Error(`oscilografia curta: ${n} amostras`);
    const taxa = apc * cfg.freq_nominal;
    const msPor = 1000 / taxa;

    const offs = { IA: lay.IA, IB: lay.IB, IC: lay.IC, ID: lay.ID, VA: lay.VA, VB: lay.VB, VC: lay.VC };
    const brutos = Object.values(offs).map((off) => Array.from({ length: n }, (_, i) => regs[i * rpa + off] & 0x0fff));
    const fmt = formatoEfetivo(cfg, brutos);
    const contagens = (off: number) => Array.from({ length: n }, (_, i) => amostra12(regs[i * rpa + off], fmt));

    // Escala por canal: catálogo → leitura do relé no mesmo minuto → 1/128 × RTC/RTP (manual DNP3).
    // A leitura vem antes do 1/128: na 1ª gravação real (DJ-MED, 12/12/2026) VA tinha 355 contagens
    // RMS com o relé lendo 126,6 V secundários (0,357 V/contagem), e 1/128 daria 2,8 V. O 1/128 fica
    // como último recurso, marcado `manual` (o COMTRADE leva contagens nesses canais).
    const tel = meta?.telemetria ?? {};
    const telSecundaria = meta?.telemetria_primaria === false;
    const fator = (id: string, cont: number[], manual: number, relacao: number): { k: number; escala: 'catalogo' | 'telemetria' | 'manual' } => {
      const cat = Number(cfg.escala?.fatores?.[id]);
      if (Number.isFinite(cat) && cat > 0) return { k: cat, escala: 'catalogo' };
      const t = Number(tel[id]);
      const r = rms(cont.slice(0, apc));
      // Leitura referida ao secundário (sem `_rel`): × RTC/RTP para chegar ao primário.
      if (Number.isFinite(t) && t > 0 && r >= 20) return { k: (t * (telSecundaria ? relacao : 1)) / r, escala: 'telemetria' };
      return { k: manual, escala: 'manual' };
    };
    const canal = (id: string, nome: string, fase: string, unidade: string, off: number, manual: number, relacao: number, div = 1): CanalAnalogico => {
      const cont = contagens(off);
      const { k, escala } = fator(id, cont, manual, relacao);
      const kk = k / div;
      return { id: nome, fase, unidade, amostras: cont.map((x) => arred(x * kk)), escala, fator: kk, contagens: cont };
    };
    const kI = cfg.escala_corrente * cfg.rtc;
    const kIg = cfg.escala_corrente * cfg.rtc_terra;
    const kV = cfg.escala_tensao * cfg.rtp;
    const va = canal('va', 'VA', 'A', 'kV', lay.VA, kV, cfg.rtp, 1000);
    const vb = canal('vb', 'VB', 'B', 'kV', lay.VB, kV, cfg.rtp, 1000);
    const vc = canal('vc', 'VC', 'C', 'kV', lay.VC, kV, cfg.rtp, 1000);
    const ia = canal('ia', 'IA', 'A', 'A', lay.IA, kI, cfg.rtc);
    const ib = canal('ib', 'IB', 'B', 'A', lay.IB, kI, cfg.rtc);
    const ic = canal('ic', 'IC', 'C', 'A', lay.IC, kI, cfg.rtc);
    const fases = [ia, ib, ic];
    // IN = IA + IB + IC. Contagens somadas só fazem sentido com o mesmo fator nas três fases.
    const mesmoFator = fases.every((c) => c.fator === ia.fator);
    const iN: CanalAnalogico = {
      id: 'IN', fase: 'N', unidade: 'A', calculado: true,
      amostras: ia.amostras.map((x, i) => arred(x + ib.amostras[i] + ic.amostras[i])),
      escala: fases.some((c) => c.escala === 'manual') ? 'manual' : fases.some((c) => c.escala === 'telemetria') ? 'telemetria' : 'catalogo',
      ...(mesmoFator ? { fator: ia.fator, contagens: ia.contagens!.map((x, i) => x + ib.contagens![i] + ic.contagens![i]) } : {}),
    };
    const analogicos: CanalAnalogico[] = [va, vb, vc, ia, ib, ic, iN];
    if (cfg.canal_terra) analogicos.push(canal('id', 'IG', 'N', 'A', lay.ID, kIg, cfg.rtc_terra));
    // VS (tensão de sincronismo, REG VAS): só quando há sinal (RMS ≥ 20 contagens) ou o catálogo pede.
    const vsCont = contagens(lay.VAS);
    if (cfg.canal_vs === true || rms(vsCont) >= 20) analogicos.push(canal('vs', 'VS', '', 'kV', lay.VAS, kV, cfg.rtp, 1000));

    // Digitais: 52 sempre; trip/partida que acenderam; demais (inclusive pontos fora da tabela) só se
    // mudaram no registro. Nome do catálogo (`bits`) ganha da tabela.
    const bit52 = Number(cfg.bit_52 ?? 6);
    const nomesCat = cfg.bits && typeof cfg.bits === 'object' ? cfg.bits : {};
    const digitais: CanalDigital[] = [];
    let inicioFalta: number | null = null;
    let primeiraMudanca: number | null = null;
    for (let p = 0; p < 112; p++) {
      const def = PONTOS_URP6000[p];
      const am = new Array<number>(n);
      let algum = false;
      let mudou = -1;
      for (let i = 0; i < n; i++) {
        am[i] = bitDaAmostra(regs, i * rpa, p, lay);
        if (am[i]) algum = true;
        if (mudou < 0 && i > 0 && am[i] !== am[i - 1]) mudou = i;
      }
      const atuacao = def && (def.tipo === 'trip' || def.tipo === 'partida');
      if (atuacao && algum) {
        const primeiro = am.indexOf(1);
        if (inicioFalta === null || primeiro < inicioFalta) inicioFalta = primeiro;
      }
      if (mudou > 0 && p !== bit52 && (primeiraMudanca === null || mudou < primeiraMudanca)) primeiraMudanca = mudou;
      if (p === bit52 || (atuacao && algum) || mudou > 0) {
        const nome = String(nomesCat[String(p)] ?? '').trim() || def?.nome || `Parâmetro ${p}`;
        digitais.push({ id: def?.id ?? `bit${p}`, nome, amostras: am });
      }
    }

    // Sem bit de partida/trip: 1ª amostra (após o 1º ciclo) com |I| > 2 × RMS do 1º ciclo; sem isso,
    // a 1ª mudança de bit (regra do decodificador do relé).
    if (inicioFalta === null) {
      let melhor: number | null = null;
      for (const { amostras: fase } of fases) {
        const ref = rms(fase.slice(0, apc));
        const maxAbs = fase.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
        const lim = ref > 1e-9 ? 2 * ref : 0.1 * maxAbs;
        if (!(lim > 0)) continue;
        const i = fase.findIndex((x, k) => k >= apc && Math.abs(x) > lim);
        if (i >= 0 && (melhor === null || i < melhor)) melhor = i;
      }
      inicioFalta = melhor ?? primeiraMudanca;
    }

    let abertura: number | null = null;
    const d52 = digitais.find((d) => d.id === (PONTOS_URP6000[bit52]?.id ?? '52'));
    if (d52) {
      for (let i = 1; i < n; i++) if (d52.amostras[i - 1] === 1 && d52.amostras[i] === 0) { abertura = i; break; }
    }

    // Relógio do relé (time DNP3, 48 bits em ms): vale se plausível e crescente; hora de parede de
    // Brasília (UTC−3) salvo `relogio_utc: true`. Sem relógio: disparo − início da falta.
    const carimbos = Array.from({ length: n }, (_, i) => carimboDe(regs[i * rpa + lay.tempo], regs[i * rpa + lay.tempo + 1], regs[i * rpa + lay.tempo + 2]));
    const tRele = carimbos[0] + (cfg.relogio_utc === true ? 0 : 3 * 3600_000);
    const relogioOk = relogioConfiavel(carimbos) && tRele < Date.now() + 86_400_000;
    const disparo = meta?.disparoEm ? new Date(meta.disparoEm).getTime() : Date.now();
    const inicioMs = relogioOk ? tRele : disparo - (inicioFalta ?? 0) * msPor;

    return {
      taxa_hz: taxa,
      freq_nominal: cfg.freq_nominal,
      inicio: new Date(Math.round(inicioMs)).toISOString(),
      inicio_falta_ms: inicioFalta === null ? null : arred(inicioFalta * msPor),
      abertura_ms: abertura === null ? null : arred(abertura * msPor),
      duracao_ms: arred(n * msPor),
      analogicos,
      digitais,
      validado_em_bancada: cfg.validado_em_bancada === true,
    };
  },
};

registrarDriver(pextronUrp6000);
