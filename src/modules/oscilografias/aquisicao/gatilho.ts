/**
 * Gatilho automático da oscilografia (NEXON-219): olha a telemetria do relé e acusa
 *  - DJ passando de fechado para aberto (o service confere depois se houve comando) — este dispara;
 *  - bandeirola de proteção (f27…f86, fba) passando de 0 para 1 — só para o service saber que a
 *    abertura foi por proteção e deixar com a busca pós-evento do relé (não lista de novo).
 * Só memória: a primeira leitura de cada relé vira referência (reinício da API não dispara nada).
 */

const PROTECOES: Array<[RegExp, string]> = [
  [/^f27([abcn])?$/, '27'], [/^f59([abcn])?$/, '59'], [/^f50([abcn])?$/, '50'], [/^f51([abcn])?$/, '51'],
  [/^f67([abcn])?$/, '67'], [/^f32([abcn])?$/, '32'], [/^f46()$/, '46'], [/^f47()$/, '47'], [/^f78()$/, '78'],
  [/^f81()$/, '81'], [/^f86()$/, '86'], [/^fba()$/, 'fba'],
];

export type EventoGatilho =
  | { tipo: 'bandeirola'; codigo: string; fases: string | null }
  | { tipo: 'abertura' };

export interface CamposDj {
  aberto?: string | null;
  fechado?: string | null;
}

interface EstadoRele {
  flags: Map<string, number>;
  fechado: boolean | null;
}

const ligado = (v: unknown) => (Number(v) ? 1 : 0);

/** Telemetria tem algum campo de bandeirola? (barato: evita olhar medidor, inversor…) */
export function temBandeirola(dados: Record<string, unknown> | null | undefined): boolean {
  if (!dados) return false;
  for (const k of Object.keys(dados)) if (k.charCodeAt(0) === 102 /* f */ && PROTECOES.some(([re]) => re.test(k))) return true;
  return false;
}

/** DJ fechado pela telemetria (null = a mensagem não traz o estado). */
export function djFechado(dados: Record<string, unknown>, campos: CamposDj | null | undefined): boolean | null {
  if (!campos) return null;
  if (campos.fechado && dados[campos.fechado] !== undefined && dados[campos.fechado] !== null) return ligado(dados[campos.fechado]) === 1;
  if (campos.aberto && dados[campos.aberto] !== undefined && dados[campos.aberto] !== null) return ligado(dados[campos.aberto]) === 0;
  return null;
}

export class DetectorTrip {
  private readonly estado = new Map<string, EstadoRele>();

  avaliar(releId: string, dados: Record<string, unknown>, campos?: CamposDj | null): EventoGatilho[] {
    let st = this.estado.get(releId);
    const novo = !st;
    if (!st) {
      st = { flags: new Map(), fechado: null };
      this.estado.set(releId, st);
    }
    const subiram: Array<[string, string]> = []; // [codigo, fase]
    for (const [k, v] of Object.entries(dados)) {
      const p = PROTECOES.find(([re]) => re.test(k));
      if (!p) continue;
      const atual = ligado(v);
      const antes = st.flags.get(k);
      st.flags.set(k, atual);
      if (!novo && antes === 0 && atual === 1) subiram.push([p[1], (p[0].exec(k)?.[1] ?? '').toUpperCase()]);
    }
    const eventos: EventoGatilho[] = [];
    if (subiram.length) {
      // Função de proteção na frente do 86/fba (o 86 sela qualquer trip).
      const principal = subiram.find(([c]) => c !== '86' && c !== 'fba')?.[0] ?? subiram[0][0];
      const fases = [...new Set(subiram.filter(([c]) => c === principal).map(([, f]) => f).filter(Boolean))].sort().join('');
      eventos.push({ tipo: 'bandeirola', codigo: principal, fases: fases || null });
    }
    const f = djFechado(dados, campos);
    if (f !== null) {
      if (st.fechado === true && f === false) eventos.push({ tipo: 'abertura' });
      st.fechado = f;
    }
    return eventos;
  }
}
