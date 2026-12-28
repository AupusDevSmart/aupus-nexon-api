import { dentroDaJanela, JanelaComAtivo, MomentoLocal, parseHHMM, pontaVigente } from '../../shared/util/janela-horario';

/**
 * Automação do pivô — lógica PURA, testada em pivo-automacao.util.spec.ts.
 *
 * O que vem da ficha web/app ("Irrigação avançada" e "Programação de horários") e o
 * servidor executa sozinho: início agendado, parada por voltas/tempo/percurso,
 * programação semanal e pausa/retomada no horário de ponta.
 */

export type Direcao = 'Avanço' | 'Reverso';
export interface FaixaCanhao { id?: string; liga: number; desliga: number }

/** Faixas em que o canhão fica LIGADO (graus calibrados) — vindas da tela/API. Não-array = []. */
export function normalizarFaixasCanhao(v: unknown): FaixaCanhao[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, 8).map((f: any) => ({ liga: norm360(Number(f?.liga) || 0), desliga: norm360(Number(f?.desliga) || 0) }));
}
/**
 * percentual = percentímetro (0–100 %, 1 casa): fração de cada ciclo em que o motor de
 * movimento fica ligado (0 = parado irrigando). lamina (mm) = o que o operador pediu;
 * quando vem, o servidor recalcula o percentual (percentualDaLamina) — docs/IOT-PIVO-PERCENTIMETRO-LAMINA.md.
 */
export interface ConfigIrrigacao {
  direcao: Direcao; percentual: number; lamina?: number | null; semAgua: boolean; canhao: boolean; faixasCanhao?: FaixaCanhao[];
  /**
   * "Parado" (0 %, com água) em pivô SEM o ponto Percentímetro (NEXON-98): o servidor liga só a
   * bomba e NÃO manda girar. Quem marca é o servidor, no acionar — o que vem do cliente é ignorado.
   * Com o ponto, 0 % segue pelo caminho normal (gira com o percentímetro em 0).
   */
  semGiro?: boolean;
}
export type Parada = { tipo: 'semParar' } | { tipo: 'porAngulo'; angulo: number } | { tipo: 'porGraus'; graus: number } | { tipo: 'porVoltas'; voltas: number } | { tipo: 'porTempo'; minutos: number };
export interface Irrigacao {
  modo: 'simples' | 'angulo' | 'segmentos' | 'programacao';
  config: ConfigIrrigacao;
  parada: Parada;
  /** ISO; futuro = início agendado. */
  inicio?: string | null;
  anguloFinal?: number | null;
  segmento?: number | null;
  /** Programação que originou (origem 'programacao'). */
  programacao?: { id: string; nome: string } | null;
}

export type OrigemSequencia = 'manual' | 'agendada' | 'programacao' | 'ponta' | 'ponta_retomada' | 'parada';

const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n));
const umaCasa = (n: number) => Math.round(n * 10) / 10;

/** Percentual 0–100 com 1 casa; ausente/inválido = 100 (0 é válido: parado irrigando). */
export function normalizarPercentual(v: unknown): number {
  const n = v === null || v === undefined || v === '' ? NaN : Number(v);
  return Number.isFinite(n) ? clamp(umaCasa(n), 0, 100) : 100;
}

/**
 * Lâmina (mm) → percentímetro: % = lâmina_100 ÷ lâmina (validado com a tabela iCrop do
 * Pivô 11: erro ≤ 0,09 p.p.). Lâmina menor que a de 100 % é impossível → null.
 */
export function percentualDaLamina(lamina: number, lamina100: number): number | null {
  if (!(lamina > 0) || !(lamina100 > 0)) return null;
  if (lamina < lamina100 - 1e-9) return null;
  return clamp(umaCasa((lamina100 / lamina) * 100), 0, 100);
}

/** "59,7" (vírgula, sem casa quando inteiro) — texto da trilha. */
export const fmtPercentual = (p: number) => (Number.isInteger(p) ? String(p) : p.toFixed(1).replace('.', ','));
const norm360 = (g: number) => ((g % 360) + 360) % 360;

/** Valida e normaliza o que veio do front. Inválido → null (vale "Ligar" simples). */
export function normalizarIrrigacao(raw: unknown): Irrigacao | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, any>;
  const c = (r.config ?? {}) as Record<string, any>;
  const config: ConfigIrrigacao = {
    direcao: c.direcao === 'Avanço' ? 'Avanço' : 'Reverso',
    percentual: normalizarPercentual(c.percentual),
    lamina: Number(c.lamina) > 0 ? Math.round(Number(c.lamina) * 100) / 100 : null,
    semAgua: c.semAgua === true,
    canhao: c.canhao === true && c.semAgua !== true,
    faixasCanhao: normalizarFaixasCanhao(c.faixasCanhao),
  };
  const p = (r.parada ?? {}) as Record<string, any>;
  let parada: Parada = { tipo: 'semParar' };
  if (p.tipo === 'porVoltas' && Number(p.voltas) > 0) parada = { tipo: 'porVoltas', voltas: clamp(Number(p.voltas), 0.1, 50) };
  else if (p.tipo === 'porAngulo' && Number.isFinite(Number(p.angulo))) parada = { tipo: 'porAngulo', angulo: norm360(Number(p.angulo)) };
  // Andar X graus a partir de onde está (decisão 12/11: o valor digitado é o quanto andar, não o destino)
  else if (p.tipo === 'porGraus' && Number(p.graus) > 0) parada = { tipo: 'porGraus', graus: clamp(Math.round(Number(p.graus)), 1, 3600) };
  else if (p.tipo === 'porTempo' && Number(p.minutos) > 0) parada = { tipo: 'porTempo', minutos: clamp(Math.round(Number(p.minutos)), 1, 7 * 1440) };
  const modo = ['simples', 'angulo', 'segmentos', 'programacao'].includes(r.modo) ? r.modo : 'simples';
  if (modo === 'angulo' && Number.isFinite(Number(r.anguloFinal)) && parada.tipo === 'semParar') {
    parada = { tipo: 'porAngulo', angulo: norm360(Number(r.anguloFinal)) };
  }
  const ini = r.inicio ? new Date(r.inicio) : null;
  return {
    modo,
    config,
    parada,
    inicio: ini && !Number.isNaN(ini.getTime()) ? ini.toISOString() : null,
    anguloFinal: Number.isFinite(Number(r.anguloFinal)) ? norm360(Number(r.anguloFinal)) : null,
    segmento: Number.isFinite(Number(r.segmento)) ? Number(r.segmento) : null,
    programacao: r.programacao?.id ? { id: String(r.programacao.id), nome: String(r.programacao.nome ?? '') } : null,
  };
}

/** Valor gravado (Avanço/Reverso = girar_direita/girar_esquerda) → texto mostrado. */
export const DIRECAO_LABEL: Record<Direcao, string> = { 'Avanço': 'Direita', 'Reverso': 'Esquerda' };

/** "Esquerda · 60% · Molhado · canhão" (texto da trilha e dos registros). */
export function resumoIrrigacao(i: Irrigacao | null | undefined): string {
  if (!i) return 'última configuração';
  const c = i.config;
  // 0 % com água = parado, irrigando no lugar: a direção não diz nada.
  const partes = !c.semAgua && !(c.percentual > 0) ? ['Parado · Molhado']
    : [DIRECAO_LABEL[c.direcao] ?? c.direcao, c.semAgua ? 'Seco' : `${fmtPercentual(c.percentual)}%${c.lamina ? ` (${c.lamina.toFixed(2).replace('.', ',')} mm)` : ''} · Molhado`];
  if (c.canhao) partes.push('canhão');
  const p = i.parada;
  partes.push(
    p.tipo === 'porVoltas' ? `${p.voltas} volta${p.voltas === 1 ? '' : 's'}`
      : p.tipo === 'porAngulo' ? `para em ${p.angulo}°`
      : p.tipo === 'porGraus' ? `anda ${p.graus}°`
        : p.tipo === 'porTempo' ? `${p.minutos} min`
          : 'sem parada',
  );
  return partes.join(' · ');
}

/**
 * Quando parar (ms a partir do giro confirmado). Voltas e tempo saem do tempo de
 * volta a 100% (parâmetro do pivô) corrigido pelo percentímetro; por ângulo só com
 * o ângulo atual lido (sem leitura → null: a parada fica por conta do ângulo lido
 * no tick ou do operador).
 */
export function duracaoParadaMs(i: Irrigacao, tempoVolta100h: number, anguloAtual: number | null): number | null {
  const p = i.parada;
  if (p.tipo === 'porTempo') return p.minutos * 60000;
  // 0 % = parado irrigando: voltas/ângulo nunca chegam (a parada fica por tempo ou manual).
  if (!i.config.semAgua && !(i.config.percentual > 0)) return null;
  const fator = i.config.semAgua ? 1 : 100 / i.config.percentual;
  const horasPorVolta = Math.max(0.1, tempoVolta100h) * fator;
  if (p.tipo === 'porVoltas') return Math.round(p.voltas * horasPorVolta * 3600000);
  if (p.tipo === 'porGraus') return Math.round((p.graus / 360) * horasPorVolta * 3600000);
  if (p.tipo === 'porAngulo' && anguloAtual != null) {
    let delta = i.config.direcao === 'Reverso' ? norm360(anguloAtual - p.angulo) : norm360(p.angulo - anguloAtual);
    if (delta <= 0) delta = 360;
    return Math.round((delta / 360) * horasPorVolta * 3600000);
  }
  return null;
}

/** Ângulo já chegou ao destino? (tolerância de 2°, olhando o sentido do giro). */
export function chegouNoAngulo(direcao: Direcao, alvo: number, anterior: number, atual: number, tol = 2): boolean {
  const d = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
  if (d(atual, alvo) <= tol) return true;
  // passou do alvo entre duas leituras
  const andou = direcao === 'Avanço' ? norm360(atual - anterior) : norm360(anterior - atual);
  const ate = direcao === 'Avanço' ? norm360(alvo - anterior) : norm360(anterior - alvo);
  return andou > 0 && andou < 180 && ate <= andou;
}

export interface ProgramacaoExec {
  id: string; nome: string; ativo: boolean; hora_inicio: string; dias: number[];
  modo: 'percurso' | 'tempo'; angulo_inicial: number | null; angulo_final: number | null; duracao_min: number | null;
  sentido: 'horario' | 'anti_horario'; velocidade: number | null; com_agua: boolean;
  /** Liga o canhão final junto (NEXON-98). Ausente em linha antiga = desligado. */
  canhao?: boolean | null;
  ultima_execucao_em: Date | null;
  /** Agenda por data (NEXON-98): a linha vale só neste dia — quem filtra o dia é a consulta do tick. */
  data?: string | null;
}

/**
 * A programação dispara agora? Dispara no minuto de hora_inicio (ou até `folgaMin`
 * depois, para tolerar servidor reiniciando), nos dias marcados, uma vez por dia.
 */
export function programacaoDisparaAgora(p: ProgramacaoExec, agora: MomentoLocal, agoraMs: number, folgaMin = 5): boolean {
  if (!p.ativo) return false;
  const ini = parseHHMM(p.hora_inicio);
  if (ini === null) return false;
  // Linha com data: o dia já foi conferido na consulta (data = hoje); os dias da semana não valem.
  if (!p.data && !(p.dias ?? []).map(Number).includes(agora.diaSemana)) return false;
  const passou = agora.minutos - ini;
  if (passou < 0 || passou > folgaMin) return false;
  // linha por data dispara UMA vez, e pronto (na virada do dia as 20 h abaixo já teriam passado)
  if (p.data && p.ultima_execucao_em) return false;
  // já rodou hoje (últimas 20 h)?
  if (p.ultima_execucao_em && agoraMs - new Date(p.ultima_execucao_em).getTime() < 20 * 3600000) return false;
  return true;
}

/** Programação → irrigação que o servidor envia. */
export function irrigacaoDaProgramacao(p: ProgramacaoExec): Irrigacao {
  const config: ConfigIrrigacao = {
    direcao: p.sentido === 'horario' ? 'Avanço' : 'Reverso',
    percentual: Number(p.velocidade) > 0 ? normalizarPercentual(p.velocidade) : 100,   // vazio/0 sempre foi 100 %
    semAgua: p.com_agua === false,
    canhao: p.canhao === true && p.com_agua !== false,   // sem água o canhão não liga
    faixasCanhao: [],
  };
  let parada: Parada = { tipo: 'semParar' };
  if (p.modo === 'tempo' && p.duracao_min) parada = { tipo: 'porTempo', minutos: p.duracao_min };
  else if (p.modo === 'percurso' && p.angulo_final != null) parada = { tipo: 'porAngulo', angulo: Number(p.angulo_final) };
  return { modo: 'programacao', config, parada, inicio: null, programacao: { id: p.id, nome: p.nome } };
}

/** Bloqueio de ponta vale agora? Só em dia útil, fora de feriado (NEXON-215, `pontaVigente`). */
export function dentroDaPonta(j: JanelaComAtivo | null | undefined, agora: MomentoLocal): boolean {
  return pontaVigente(j, agora);
}

/** Data que vale para um conjunto de leituras: a mais antiga. Vazio ou alguma sem data = null (não dá para garantir frescor). */
export function leituraMaisAntiga(datas: Array<Date | null>): Date | null {
  if (!datas.length || datas.some((d) => !d)) return null;
  return new Date(Math.min(...datas.map((d) => d!.getTime())));
}

/** "campo: antes → depois" do que mudou entre duas configurações, para a trilha. Sem valor = "—". */
export function mudancasConfig(antes: Record<string, unknown>, depois: Record<string, unknown>): string[] {
  const texto = (v: unknown) => (v === null || v === undefined ? '—' : String(v));
  return [...new Set([...Object.keys(antes), ...Object.keys(depois)])]
    .filter((k) => texto(antes[k]) !== texto(depois[k]))
    .map((k) => `${k}: ${texto(antes[k])} → ${texto(depois[k])}`);
}


/**
 * Horas com o pivô LIGADO a partir do histórico de sequências (ordem de criação): abre no ligar
 * confirmado (girar_* concluída: finished_at = pivô girando/irrigando) e fecha na próxima sequência
 * registrada (desligar, parada da TON, novo ligar). Ligado até agora conta até `agora`.
 */
type LinhaSeq = { acao: string; status: string; created_at: Date | string; finished_at: Date | string | null };

/** Trechos com o pivô ligado (ms). `aberto` = ainda ligado (só quando o NexON tem a irrigação ativa). */
export function intervalosLigado(rows: LinhaSeq[], agora: Date, ligadoAgora = true): Array<{ ini: number; fim: number; aberto: boolean }> {
  const out: Array<{ ini: number; fim: number; aberto: boolean }> = [];
  let desde: number | null = null;
  for (const r of rows) {
    const criado = new Date(r.created_at).getTime();
    if (desde != null && criado > desde) { out.push({ ini: desde, fim: criado, aberto: false }); desde = null; }
    if (/^girar_/.test(r.acao) && r.status === 'concluida' && r.finished_at) desde = new Date(r.finished_at).getTime();
  }
  // Trecho em aberto só conta se o NexON ainda tem a irrigação ativa (parada perdida no rádio não infla o horímetro)
  if (desde != null && ligadoAgora && agora.getTime() > desde) out.push({ ini: desde, fim: agora.getTime(), aberto: true });
  return out;
}

// Precisão de minuto (a tela mostra em min abaixo de 1 h)
const h1 = (ms: number) => Math.round((Math.round(ms / 60000) / 60) * 10000) / 10000;

export function horasLigado(rows: LinhaSeq[], agora: Date, ligadoAgora = true): number {
  return h1(intervalosLigado(rows, agora, ligadoAgora).reduce((a, i) => a + (i.fim - i.ini), 0));
}

/** Horas ligado dentro de [desde, agora] (corta os trechos na borda). */
export function horasLigadoDesde(rows: LinhaSeq[], desde: Date, agora: Date, ligadoAgora = true): number {
  const d = desde.getTime();
  return h1(intervalosLigado(rows, agora, ligadoAgora).reduce((a, i) => a + Math.max(0, i.fim - Math.max(i.ini, d)), 0));
}

/** Última irrigação (em curso ou a última que terminou): horas, se está em curso e a janela (custos, NEXON-257). */
export function ultimaIrrigacao(rows: LinhaSeq[], agora: Date, ligadoAgora = true): { horas: number; em_curso: boolean; inicio: string; fim: string } | null {
  const v = intervalosLigado(rows, agora, ligadoAgora);
  const u = v[v.length - 1];
  return u ? { horas: h1(u.fim - u.ini), em_curso: u.aberto, inicio: new Date(u.ini).toISOString(), fim: new Date(u.fim).toISOString() } : null;
}

/** 1º dia do mês corrente, 00:00 em São Paulo. */
export function inicioDoMesSP(agora: Date): Date {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).formatToParts(agora);
  const y = p.find((x) => x.type === 'year')!.value, m = p.find((x) => x.type === 'month')!.value;
  return new Date(`${y}-${m}-01T00:00:00-03:00`);
}
