/**
 * Cabine (disjuntor) → eventos do histórico (NEXON-203).
 * - Comando Fechar/Abrir/Rearme: tentativas do mesmo pedido viram um evento; confirmação = o
 *   disjuntor mudou de posição (retorno de posição do relé), não o ack.
 * - Abertura sem comando: proteção (ou trip do SOE) no mesmo instante → "TRIP · Sobretensão (59)"
 *   (NEXON-219); falta de energia → entra no evento da falta; senão "Disjuntor aberto no painel".
 * - `marcador` (cor da bolinha): trip/proteção = erro, disjuntor fechou = ok, falta de energia = alerta.
 * - Oscilografia do relé ligada ao trip: pelo log do trip, senão a do mesmo DJ a ±2 min.
 * - Registros do relé no mesmo instante = um evento, traduzidos pelo dicionário do driver.
 * Funções puras.
 */
import { codigoDoPonto } from '../equipamento-pontos/catalogo-pontos';
import type { Ator, Confirmacao, EventoHistorico, OperacaoEvento, OrigemOperacao, PassoEvento } from './historico-eventos.types';
import { origemDoAtor } from './operacao';
import {
  RELE_SEM_DESCRICAO,
  TITULO_ACAO_DISJUNTOR,
  acaoDisjuntor,
  nomeDoAtor,
  textoDuracao,
  textoFases,
  traduzirCodigoRele,
  rotuloProtecao,
  type AcaoDisjuntor,
  type DicionarioRele,
} from './traducao';

export interface CmdDisjuntor {
  id: string;
  created_at: Date;
  status: string | null;
  semantico: string | null;
  mensagem: string | null;
  usuario: Ator | null;
}

/** Mudança de posição lida do relé (já sem a primeira leitura da janela). */
export interface TransicaoDisjuntor {
  em: Date;
  fechado: boolean;
}

/** Troca da chave Local/Remoto do painel, lida do relé (sel_local/sel_remoto). */
export type ModoComando = 'Local' | 'Remoto' | 'Desligado';
export interface TransicaoModo {
  em: Date;
  modo: ModoComando;
  anterior: ModoComando;
}

export interface ProtecaoRele {
  id: string;
  em: Date;
  codigo: string;
  fases: string[];
  normalizado_em: Date | null;
}

export interface FaltaEnergia {
  id: string;
  inicio: Date;
  fim: Date | null;
  protocolo: string | null;
  chamado: EventoHistorico['chamado'];
}

/** Alarme de TRIP do SOE do relé (logs_mqtt, dados_snapshot.kind='trip'). */
export interface TripSoe {
  id: string;
  em: Date;
}

/** Oscilografia gravada pelo relé (tabela `rele_oscilografias`, NEXON-219). */
export interface OscilografiaRef {
  id: string;
  log_mqtt_id: string | null;
  disparo_em: Date;
}

export interface CtxDisjuntor {
  equipamento: EventoHistorico['equipamento'];
  viewerAupus: boolean;
  /** Há leitura de posição deste disjuntor? Sem ela, a confirmação cai no retorno do comando. */
  temPosicao: boolean;
  dicionario: DicionarioRele | null;
  tripsSoe?: TripSoe[];
  oscilografias?: OscilografiaRef[];
  /** Trocas da chave Local/Remoto do painel. */
  modos?: TransicaoModo[];
}

const iso = (d: Date | string | number) => new Date(d).toISOString();
const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : NaN);

const FRASE_COMANDO: Record<AcaoDisjuntor, { frase: string; nome: string }> = {
  abrir: { frase: 'abrir', nome: 'Abrir' },
  fechar: { frase: 'fechar', nome: 'Fechar' },
  rearme: { frase: 'resetar a proteção', nome: 'Reset da proteção' },
};

const JANELA_TENTATIVAS_MS = 90_000;
const JANELA_CONFIRMA_MS = 120_000;
const JANELA_ATRASADA_MS = 10 * 60_000;
const JANELA_PROTECAO_MS = 90_000;
const JANELA_FALTA_MS = 5 * 60_000;
const MESMO_INSTANTE_MS = 5_000;
const JANELA_OSCILOGRAFIA_MS = 2 * 60_000;

/** Tentativas seguidas do mesmo pedido (mesma ação, mesma pessoa, < 90 s) → um grupo. */
function agruparComandos(cmds: CmdDisjuntor[]): CmdDisjuntor[][] {
  const asc = [...cmds].sort((a, b) => ms(a.created_at) - ms(b.created_at));
  const grupos: CmdDisjuntor[][] = [];
  for (const c of asc) {
    const g = grupos[grupos.length - 1];
    const ult = g?.[g.length - 1];
    if (
      ult &&
      acaoDisjuntor(ult.semantico) === acaoDisjuntor(c.semantico) &&
      (ult.usuario?.id ?? null) === (c.usuario?.id ?? null) &&
      ms(c.created_at) - ms(ult.created_at) <= JANELA_TENTATIVAS_MS &&
      ult.status !== 'ok' &&
      ult.status !== 'bloqueado' &&
      c.status !== 'bloqueado'
    ) {
      g.push(c);
    } else grupos.push([c]);
  }
  return grupos;
}

/** Proteções no mesmo instante (< 5 s) → um evento. */
function agruparProtecoes(ps: ProtecaoRele[]): ProtecaoRele[][] {
  const asc = [...ps].sort((a, b) => ms(a.em) - ms(b.em));
  const out: ProtecaoRele[][] = [];
  for (const p of asc) {
    const g = out[out.length - 1];
    if (g && ms(p.em) - ms(g[0].em) <= MESMO_INSTANTE_MS) g.push(p);
    else out.push([p]);
  }
  return out;
}

/**
 * Pontos de alarme de um grupo de proteções (NEXON-247): 59 → trip_59; 50/51 → trip_50_51, e no neutro
 * trip_50n_51n (junto do código antigo, que notificação de antes do NEXON-250 ainda usa); falha da bobina → falha_rele. O bloqueio (86_painel) é o ponto
 * trip_86 só junto de uma proteção: sozinho é alguém apertando o botão no painel, não uma falha.
 */
export function pontosDasProtecoes(grupo: ProtecaoRele[]): string[] {
  const out = new Set<string>();
  if (grupo.every((p) => p.codigo.toLowerCase() === '86_painel')) return [];
  for (const p of grupo) {
    const c = p.codigo.toLowerCase();
    if (!c) continue;
    if (c === '86_painel') out.add('trip_86');
    else if (c === 'fba') out.add('falha_rele');
    else if (c === '50' || c === '51') {
      const neutro = p.fases.includes('N');
      if (neutro) out.add(`trip_${c}n`).add('trip_50n_51n');
      if (!neutro || p.fases.some((f) => f !== 'N')) out.add(`trip_${c}`).add('trip_50_51');
    } else out.add(`trip_${c.replace(/[^a-z0-9]+/g, '_')}`);
  }
  // "Trip" genérico marcado = qualquer proteção que atuou
  if (grupo.some((p) => !['86_painel', 'fba', ''].includes(p.codigo.toLowerCase()))) out.add('trip');
  return [...out];
}

/** Motivo legível de um grupo de proteções. `semTraducao` = algum código não está no dicionário. */
export function motivoProtecoes(grupo: ProtecaoRele[], dic: DicionarioRele | null): { texto: string | null; semTraducao: boolean; painel: boolean } {
  const textos: string[] = [];
  let semTraducao = false;
  let painel = false;
  for (const p of grupo) {
    const t = traduzirCodigoRele(p.codigo, dic);
    if (!t) {
      semTraducao = true;
      continue;
    }
    if (!t.mostrar) continue;
    if (p.codigo === '86_painel') painel = true;
    const fases = textoFases(p.fases);
    const rotulo = rotuloProtecao(p.codigo, t);
    const txt = fases ? `${rotulo} ${p.fases.length > 1 ? 'nas' : 'na'} ${fases}` : rotulo;
    if (!textos.includes(txt)) textos.push(txt);
  }
  // o bloqueio do painel junto de uma proteção é consequência dela: o motivo é a proteção
  const painelTxt = traduzirCodigoRele('86_painel', dic)?.texto;
  if (textos.length > 1 && painelTxt) {
    const i = textos.indexOf(painelTxt);
    if (i >= 0) textos.splice(i, 1);
  }
  if (!textos.length && semTraducao) return { texto: RELE_SEM_DESCRICAO, semTraducao, painel };
  return { texto: textos.length ? textos.join(' + ') : null, semTraducao, painel };
}

/**
 * Título do trip: «TRIP · Sobretensão (59)»; mais de uma proteção → a primeira + «+N»;
 * sem proteção traduzida → «TRIP». Sem fases (vão na linha do tempo).
 */
export function tituloTrip(grupo: ProtecaoRele[], dic: DicionarioRele | null): string {
  const rotulos: string[] = [];
  for (const p of grupo) {
    const t = traduzirCodigoRele(p.codigo, dic);
    if (!t || !t.mostrar) continue;
    const r = rotuloProtecao(p.codigo, t);
    if (!rotulos.includes(r)) rotulos.push(r);
  }
  // bloqueio do painel junto de uma proteção é consequência dela
  const painelTxt = traduzirCodigoRele('86_painel', dic);
  if (rotulos.length > 1 && painelTxt) {
    const i = rotulos.indexOf(rotuloProtecao('86_painel', painelTxt));
    if (i >= 0) rotulos.splice(i, 1);
  }
  if (!rotulos.length) return 'TRIP';
  return `TRIP · ${rotulos[0]}${rotulos.length > 1 ? ` +${rotulos.length - 1}` : ''}`;
}

export function montarEventosDisjuntor(
  cmds: CmdDisjuntor[],
  transicoes: TransicaoDisjuntor[],
  protecoes: ProtecaoRele[],
  faltas: FaltaEnergia[],
  ctx: CtxDisjuntor,
): EventoHistorico[] {
  const out: EventoHistorico[] = [];
  const trans = [...transicoes].sort((a, b) => ms(a.em) - ms(b.em));
  const usadas = new Set<number>();
  const posicaoEm = (t: number): boolean | null => {
    let p: boolean | null = null;
    for (const x of trans) {
      if (ms(x.em) > t) break;
      p = x.fechado;
    }
    return p;
  };
  const base = (id: string, em: Date, titulo: string, origem: string, categoria: EventoHistorico['categoria']): EventoHistorico => ({
    id,
    em: iso(em),
    fim_em: null,
    equipamento: ctx.equipamento,
    categoria,
    titulo,
    etiqueta: null,
    origem,
    confirmacao: null,
    criticidade: null,
    linha_do_tempo: [],
    resumo: null,
    chamado: null,
    marcador: 'neutro',
    oscilografia_id: null,
  });
  const mudou = (ev: EventoHistorico, x: TransicaoDisjuntor, origem: OrigemOperacao, quem: Ator | null = null) =>
    (ev.operacoes ??= []).push({ tipo: 'estado', ponto: x.fechado ? 'est_fechado' : 'est_aberto', origem, quem, frase: x.fechado ? 'Disjuntor fechado' : 'Disjuntor aberto', em: iso(x.em) });
  // eventos de trip/abertura sem comando → ids dos logs do relé e instante, para achar a oscilografia
  const paraOscilografia: Array<{ ev: EventoHistorico; logs: string[]; em: number }> = [];
  const trips = [...(ctx.tripsSoe ?? [])].sort((a, b) => ms(a.em) - ms(b.em));
  const tripsUsados = new Set<number>();
  const tripPerto = (t: number): number => trips.findIndex((x, i) => !tripsUsados.has(i) && Math.abs(ms(x.em) - t) <= JANELA_PROTECAO_MS);

  // ── comandos ──
  for (const g of agruparComandos(cmds)) {
    const primeiro = g[0];
    const ultimo = g[g.length - 1];
    const acao = acaoDisjuntor(primeiro.semantico);
    if (!acao) continue;
    const quem = nomeDoAtor(primeiro.usuario, ctx.viewerAupus) ?? 'Sistema';
    const ev = base(`dj:${primeiro.id}`, primeiro.created_at, TITULO_ACAO_DISJUNTOR[acao], quem, 'comando');
    ev.linha_do_tempo.push({ em: iso(primeiro.created_at), texto: 'Comando enviado', quem });
    for (const r of g.slice(1)) ev.linha_do_tempo.push({ em: iso(r.created_at), texto: 'Sem resposta · comando reenviado', tom: 'alerta' });
    const op: OperacaoEvento = {
      tipo: 'comando',
      ponto: codigoDoPonto('DISJUNTOR', 'comando', String(primeiro.semantico ?? '').split('·').pop()!),
      origem: origemDoAtor(primeiro.usuario),
      quem: primeiro.usuario,
      ...FRASE_COMANDO[acao],
      em: iso(primeiro.created_at),
    };
    ev.operacoes = [op];

    if (ultimo.status === 'bloqueado') {
      const motivo = motivoIntertravamento(ultimo.mensagem) ?? (/ponta/i.test(ultimo.mensagem ?? '') ? 'Horário de ponta'
        : /local|remoto/i.test(ultimo.mensagem ?? '') ? 'Painel em modo local'
          : /janela|hor[áa]rio/i.test(ultimo.mensagem ?? '') ? 'Fora do horário permitido'
            : 'Comando bloqueado');
      ev.etiqueta = { texto: `Não executado · ${motivo}`, tom: 'erro' };
      op.recusado = motivo;
      ev.linha_do_tempo.push({ em: iso(ultimo.created_at), texto: `Não executado: ${motivo}`, tom: 'erro' });
      out.push(ev);
      continue;
    }
    const respondeu = ultimo.status === 'ok' || ultimo.status === 'duplicate';
    const t0 = ms(primeiro.created_at);
    let conf: Confirmacao | null = null;

    if (acao === 'rearme') {
      const ativa = protecoes.some((p) => ms(p.em) <= t0 && ms(p.em) >= t0 - 86_400_000 && (!p.normalizado_em || ms(p.normalizado_em) > t0 + JANELA_CONFIRMA_MS));
      const normalizou = protecoes.find((p) => p.normalizado_em && ms(p.normalizado_em) >= t0 - 5000 && ms(p.normalizado_em) <= t0 + JANELA_CONFIRMA_MS);
      if (normalizou) {
        conf = 'confirmado';
        op.confirmado_em = iso(normalizou.normalizado_em!);
        ev.linha_do_tempo.push({ em: iso(normalizou.normalizado_em!), texto: 'Proteção normalizada', tom: 'ok' });
      } else if (respondeu && !ativa) {
        conf = 'confirmado';
        op.confirmado_em = iso(ultimo.created_at);
        ev.linha_do_tempo.push({ em: iso(ultimo.created_at), texto: 'Relé confirmou o rearme', tom: 'ok' });
      } else {
        conf = 'sem_confirmacao';
        ev.linha_do_tempo.push({ em: iso(ultimo.created_at), texto: respondeu ? 'A proteção continua atuada' : 'Sem resposta do relé', tom: 'alerta' });
      }
    } else if (ctx.temPosicao) {
      const quer = acao === 'fechar';
      const idx = trans.findIndex((x, i) => !usadas.has(i) && x.fechado === quer && ms(x.em) >= t0 - 5000 && ms(x.em) <= t0 + JANELA_ATRASADA_MS);
      if (idx >= 0) {
        usadas.add(idx);
        const dt = ms(trans[idx].em) - t0;
        conf = dt <= JANELA_CONFIRMA_MS ? 'confirmado' : 'confirmado_atrasado';
        if (quer) ev.marcador = 'ok';
        // A posição é lida até 1 min depois: com o relé tendo respondido, o tempo do retorno é o da resposta.
        op.confirmado_em = respondeu && conf === 'confirmado' ? iso(Math.min(ms(trans[idx].em), ms(ultimo.created_at))) : iso(trans[idx].em);
        mudou(ev, trans[idx], op.origem, op.quem);
        ev.linha_do_tempo.push({ em: iso(trans[idx].em), texto: quer ? 'Disjuntor fechado (posição confirmada)' : 'Disjuntor aberto (posição confirmada)', tom: 'ok' });
      } else {
        conf = 'sem_confirmacao';
        const antes = posicaoEm(t0);
        const ja = antes === quer;
        if (ja) op.recusado = `o disjuntor já estava ${quer ? 'fechado' : 'aberto'}`;
        ev.etiqueta = { texto: ja ? `O disjuntor já estava ${quer ? 'fechado' : 'aberto'}` : 'Disjuntor não mudou de posição', tom: ja ? 'neutro' : 'alerta' };
        ev.linha_do_tempo.push({ em: iso(ultimo.created_at), texto: respondeu ? 'Disjuntor não mudou de posição' : 'Sem resposta do relé', tom: 'alerta' });
      }
    } else {
      conf = respondeu ? 'confirmado' : 'sem_confirmacao';
      if (respondeu) op.confirmado_em = iso(ultimo.created_at);
      if (respondeu && acao === 'fechar') ev.marcador = 'ok';
      ev.linha_do_tempo.push({ em: iso(ultimo.created_at), texto: respondeu ? 'Relé confirmou o comando' : 'Sem resposta do relé', tom: respondeu ? 'ok' : 'alerta' });
    }
    ev.confirmacao = conf;
    out.push(ev);
  }

  // ── faltas de energia (concessionária) ──
  const faltasUsadas = new Map<string, EventoHistorico>();
  for (const f of faltas) {
    const ev = base(`falta:${f.id}`, f.inicio, 'Sem energia da concessionária', 'Concessionária', 'energia');
    ev.criticidade = 'alta';
    ev.marcador = 'alerta';
    ev.pontos = ['falta_energia'];
    ev.da_unidade = true;
    ev.chamado = f.chamado ? { ...f.chamado, protocolo: f.chamado.protocolo ?? f.protocolo ?? null } : null;
    ev.linha_do_tempo.push({ em: iso(f.inicio), texto: 'Falta de energia detectada', tom: 'erro' });
    if (f.chamado) ev.linha_do_tempo.push({ em: iso(f.inicio), texto: `Chamado aberto${f.chamado.numero ? ` nº ${f.chamado.numero}` : ''}` });
    if (f.protocolo) ev.linha_do_tempo.push({ em: iso(f.inicio), texto: `Protocolo na concessionária: ${f.protocolo}` });
    if (f.fim) {
      const dur = textoDuracao(ms(f.fim) - ms(f.inicio));
      ev.fim_em = iso(f.fim);
      ev.etiqueta = { texto: `Energia voltou · ${dur}`, tom: 'ok' };
      ev.linha_do_tempo.push({ em: iso(f.fim), texto: `Energia voltou · ${dur} sem energia`, tom: 'ok' });
    } else ev.etiqueta = { texto: 'Em andamento', tom: 'andamento' };
    faltasUsadas.set(f.id, ev);
    out.push(ev);
  }

  // ── proteções (agrupadas por instante) ──
  const gruposProt = agruparProtecoes(protecoes);
  const protUsadas = new Set<number>();

  // ── aberturas/fechamentos sem comando ──
  trans.forEach((x, i) => {
    if (usadas.has(i)) return;
    const t = ms(x.em);
    if (!x.fechado) {
      const gi = gruposProt.findIndex((g, k) => !protUsadas.has(k) && Math.abs(ms(g[0].em) - t) <= JANELA_PROTECAO_MS);
      if (gi >= 0) {
        protUsadas.add(gi);
        const g = gruposProt[gi];
        const m = motivoProtecoes(g, ctx.dicionario);
        const motivo = m.texto ?? 'Proteção do relé';
        const ev = base(`prot:${g[0].id}`, new Date(Math.min(t, ms(g[0].em))), tituloTrip(g, ctx.dicionario), 'Proteção do relé', 'parada_automatica');
        ev.criticidade = 'alta';
        ev.marcador = 'erro';
        ev.linha_do_tempo.push({ em: iso(g[0].em), texto: `Proteção atuou: ${motivo}`, tom: 'erro' });
        ev.linha_do_tempo.push({ em: iso(x.em), texto: 'Disjuntor abriu', tom: 'erro' });
        const cods = pontosDasProtecoes(g);
        ev.pontos = [...new Set([...cods, 'trip', 'disjuntor_aberto'])];
        mudou(ev, x, 'sistema');
        fecharProtecao(ev, g, ctx.viewerAupus && m.semTraducao);
        const ti = tripPerto(t);
        const logs = g.map((p) => p.id);
        if (ti >= 0) {
          tripsUsados.add(ti);
          logs.push(trips[ti].id);
        }
        paraOscilografia.push({ ev, logs, em: t });
        out.push(ev);
        return;
      }
      const ti = tripPerto(t);
      if (ti >= 0) {
        tripsUsados.add(ti);
        const tr = trips[ti];
        const ev = base(`trip:${tr.id}`, new Date(Math.min(t, ms(tr.em))), 'TRIP', 'Proteção do relé', 'parada_automatica');
        ev.criticidade = 'alta';
        ev.marcador = 'erro';
        ev.linha_do_tempo.push({ em: iso(tr.em), texto: 'Relé deu trip', tom: 'erro' });
        ev.linha_do_tempo.push({ em: iso(x.em), texto: 'Disjuntor abriu', tom: 'erro' });
        ev.pontos = ['trip', 'disjuntor_aberto'];
        mudou(ev, x, 'sistema');
        paraOscilografia.push({ ev, logs: [tr.id], em: t });
        out.push(ev);
        return;
      }
      const falta = faltas.find((f) => Math.abs(ms(f.inicio) - t) <= JANELA_FALTA_MS || (ms(f.inicio) <= t && (!f.fim || ms(f.fim) >= t)));
      if (falta) {
        const ev = faltasUsadas.get(falta.id)!;
        ev.linha_do_tempo.push({ em: iso(x.em), texto: 'Disjuntor abriu' });
        mudou(ev, x, 'sistema');
        return;
      }
      const ev = base(`pos:${ctx.equipamento.id}:${t}`, x.em, 'Disjuntor aberto no painel', 'Painel local', 'painel');
      ev.linha_do_tempo.push({ em: iso(x.em), texto: 'Disjuntor aberto sem comando do NexON' });
      ev.pontos = ['disjuntor_aberto', 'abertura_sem_comando'];
      mudou(ev, x, 'painel');
      paraOscilografia.push({ ev, logs: [], em: t });
      out.push(ev);
      return;
    }
    const ev = base(`pos:${ctx.equipamento.id}:${t}`, x.em, 'Disjuntor fechado no painel', 'Painel local', 'painel');
    ev.marcador = 'ok';
    ev.linha_do_tempo.push({ em: iso(x.em), texto: 'Disjuntor fechado sem comando do NexON' });
    mudou(ev, x, 'painel');
    out.push(ev);
  });

  // ── proteções sem abertura do disjuntor ──
  gruposProt.forEach((g, k) => {
    if (protUsadas.has(k)) return;
    const m = motivoProtecoes(g, ctx.dicionario);
    if (!m.texto) return; // só códigos internos/ocultos
    const painel = m.painel && g.every((p) => p.codigo === '86_painel' || traduzirCodigoRele(p.codigo, ctx.dicionario)?.mostrar === false);
    // trip do SOE no mesmo instante (sem leitura de posição, ou a abertura não chegou): é trip
    const ti = painel ? -1 : tripPerto(ms(g[0].em));
    if (ti >= 0) tripsUsados.add(ti);
    const trip = ti >= 0;
    const ev = base(
      `prot:${g[0].id}`,
      g[0].em,
      painel ? 'Bloqueio acionado no painel' : trip ? tituloTrip(g, ctx.dicionario) : `Proteção do relé atuou · ${m.texto}`,
      painel ? 'Painel local' : 'Proteção do relé',
      painel ? 'painel' : trip ? 'parada_automatica' : 'alarme',
    );
    ev.criticidade = painel ? 'media' : 'alta';
    if (!painel) ev.marcador = 'erro';
    ev.linha_do_tempo.push({ em: iso(g[0].em), texto: painel ? 'Bloqueio acionado no painel' : `Proteção atuou: ${m.texto}`, tom: painel ? 'alerta' : 'erro' });
    if (trip) ev.linha_do_tempo.push({ em: iso(trips[ti].em), texto: 'Relé deu trip', tom: 'erro' });
    ev.pontos = pontosDasProtecoes(g);
    if (trip && !ev.pontos.includes('trip')) ev.pontos.push('trip');
    fecharProtecao(ev, g, ctx.viewerAupus && m.semTraducao);
    if (!painel) paraOscilografia.push({ ev, logs: [...g.map((p) => p.id), ...(trip ? [trips[ti].id] : [])], em: ms(g[0].em) });
    out.push(ev);
  });

  // ── trip do SOE sem abertura nem proteção no mesmo instante ──
  trips.forEach((tr, i) => {
    if (tripsUsados.has(i)) return;
    const ev = base(`trip:${tr.id}`, tr.em, 'TRIP', 'Proteção do relé', 'parada_automatica');
    ev.criticidade = 'alta';
    ev.marcador = 'erro';
    ev.linha_do_tempo.push({ em: iso(tr.em), texto: 'Relé deu trip', tom: 'erro' });
    ev.pontos = ['trip'];
    paraOscilografia.push({ ev, logs: [tr.id], em: ms(tr.em) });
    out.push(ev);
  });

  ligarOscilografias(paraOscilografia, ctx.oscilografias ?? []);

  // ── chave Local/Remoto do painel ──
  for (const m of ctx.modos ?? []) {
    const titulo = m.modo === 'Desligado' ? 'Chave de comando em Desligado' : `Comando passou para ${m.modo}`;
    const ev = base(`modo:${ctx.equipamento.id}:${ms(m.em)}`, m.em, titulo, 'Painel local', 'painel');
    ev.marcador = m.modo === 'Remoto' ? 'ok' : 'alerta';
    if (m.modo !== 'Desligado') {
      ev.operacoes = [{ tipo: 'estado', ponto: m.modo === 'Local' ? 'est_local' : 'est_remoto', origem: 'painel', quem: null, frase: `Disjuntor em ${m.modo}`, em: iso(m.em) }];
    }
    ev.linha_do_tempo.push({
      em: iso(m.em),
      texto: `Chave do painel: ${m.anterior} → ${m.modo}${m.modo === 'Local' ? ' (comando remoto bloqueado)' : m.modo === 'Desligado' ? ' (fechamento bloqueado)' : ''}`,
      tom: m.modo === 'Remoto' ? 'ok' : 'alerta',
    });
    out.push(ev);
  }

  for (const e of out) e.linha_do_tempo.sort((a, b) => ms(a.em) - ms(b.em));
  return out.sort((a, b) => ms(b.em) - ms(a.em));
}

/** Oscilografia de cada trip: a do log do trip; senão a mais próxima do mesmo DJ a ±2 min. Uma por evento. */
function ligarOscilografias(alvos: Array<{ ev: EventoHistorico; logs: string[]; em: number }>, oscs: OscilografiaRef[]) {
  if (!oscs.length || !alvos.length) return;
  const usadas = new Set<string>();
  // a que aponta para o log de outro evento não é pega pelo horário
  for (const a of alvos) for (const x of oscs) if (x.log_mqtt_id && a.logs.includes(x.log_mqtt_id)) usadas.add(`log:${x.id}`);
  for (const a of alvos) {
    const o = oscs.find((x) => !usadas.has(x.id) && x.log_mqtt_id && a.logs.includes(x.log_mqtt_id));
    if (o) {
      usadas.add(o.id);
      a.ev.oscilografia_id = o.id;
    }
  }
  for (const a of alvos) {
    if (a.ev.oscilografia_id) continue;
    let melhor: OscilografiaRef | null = null;
    for (const x of oscs) {
      if (usadas.has(x.id) || usadas.has(`log:${x.id}`)) continue;
      const d = Math.abs(ms(x.disparo_em) - a.em);
      if (d <= JANELA_OSCILOGRAFIA_MS && (!melhor || d < Math.abs(ms(melhor.disparo_em) - a.em))) melhor = x;
    }
    if (melhor) {
      usadas.add(melhor.id);
      a.ev.oscilografia_id = melhor.id;
    }
  }
}

function fecharProtecao(ev: EventoHistorico, g: ProtecaoRele[], avisarAupus: boolean) {
  const norm = g.map((p) => p.normalizado_em).filter((d): d is Date => !!d);
  if (norm.length === g.length && norm.length) {
    const fim = new Date(Math.max(...norm.map((d) => ms(d))));
    ev.fim_em = iso(fim);
    ev.etiqueta = { texto: `Normalizado · ${textoDuracao(ms(fim) - ms(g[0].em))}`, tom: 'ok' };
    ev.linha_do_tempo.push({ em: iso(fim), texto: 'Proteção normalizada', tom: 'ok' });
  } else ev.etiqueta = { texto: 'Ainda ativa', tom: 'erro' };
  if (avisarAupus) {
    ev.linha_do_tempo.push({ em: ev.em, texto: 'Aviso Aupus: o relé mandou um evento sem tradução no driver. Cadastre a descrição.', tom: 'alerta' } as PassoEvento);
  }
}

/** Motivo curto das travas de segurança do relé (NEXON-217), pela mensagem gravada na trilha. */
export function motivoIntertravamento(mensagem: string | null | undefined): string | null {
  const m = String(mensagem ?? '');
  const prot = /Proteção atuada no relé \(([^)]+)\)/.exec(m);
  if (prot) return `Proteção atuada (${prot[1]})`;
  if (/Reset remoto do relé bloqueado/.test(m)) return 'Reset remoto bloqueado por segurança';
  if (/saída de fechamento/.test(m)) return 'Mapeamento do relé suspeito';
  if (/86 bloqueado/.test(m)) return '86 bloqueado';
  if (/Seletora em Desligado/.test(m)) return 'Seletora em Desligado';
  if (/Sem leitura recente do relé|intertravamento do disjuntor/.test(m)) return 'Sem leitura do relé';
  return null;
}
