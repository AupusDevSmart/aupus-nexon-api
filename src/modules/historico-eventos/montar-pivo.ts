/**
 * Pivô → eventos do histórico (NEXON-203). Um evento por irrigação: o comando de partida
 * (pivo_sequencias girar_*) junta reenvio, confirmação, bomba/pressão, giro, ajustes no meio
 * e o fim (Desligar de alguém, parada automática da TON ou parada programada).
 * Funções puras — o serviço busca os dados e enriquece o resumo (ângulo, energia, custo).
 */
import { DIRECAO_LABEL, fmtPercentual, normalizarIrrigacao, type Irrigacao } from '../pivos/pivo-automacao.util';
import type { Ator, Confirmacao, EventoHistorico, OperacaoEvento, OrigemOperacao, PassoEvento, TomEvento } from './historico-eventos.types';
import {
  ajustePivo,
  motivoPivo,
  motivoPivoNormal,
  nomeDoAtor,
  numeroBR,
  passoConfirmouDepois,
  passoPivo,
  semRespostaPivo,
  textoDuracao,
} from './traducao';

export interface SeqPivo {
  id: string;
  acao: string;
  status: string;
  origem: string | null;
  usuario: Ator | null;
  erro: string | null;
  created_at: Date;
  finished_at: Date | null;
  irrigacao: unknown;
  passos: Array<{ t?: string; msg?: string; ok?: boolean | null; etapa?: string }> | null;
}

export interface LogPivo {
  id: string;
  created_at: Date;
  status: string | null;
  semantico: string | null;
  mensagem: string | null;
  usuario: Ator | null;
}

export interface CtxPivo {
  equipamento: EventoHistorico['equipamento'];
  viewerAupus: boolean;
  /** pivo_config.parametros: lâmina a 100% (mm) e tempo de volta a 100% (h). */
  lamina100: number | null;
  tempoVolta100h: number | null;
  /** Estado lido agora (true girando, false parado, null não se sabe). */
  girandoAgora: boolean | null;
}

/** Evento montado + janela do giro (para o serviço buscar ângulo final, energia e custo). */
export interface EventoPivoMontado {
  evento: EventoHistorico;
  giro: { ini: Date; fim: Date } | null;
}

const iso = (d: Date | string) => new Date(d).toISOString();
const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : NaN);

function textoModo(i: Irrigacao | null): string | null {
  if (!i) return null;
  if (i.modo === 'programacao' && i.programacao?.nome) return i.programacao.nome;
  const p = i.parada;
  if (p.tipo === 'porVoltas') return `${String(p.voltas).replace('.', ',')} volta${p.voltas === 1 ? '' : 's'}`;
  if (p.tipo === 'porAngulo') return `Até ${Math.round(p.angulo)}°`;
  if (p.tipo === 'porGraus') return `Anda ${p.graus}°`;
  if (p.tipo === 'porTempo') return textoDuracao(p.minutos * 60000);
  return 'Contínua';
}

/** Lâmina (mm) da irrigação: a gravada na config ou a derivada da lâmina a 100% do pivô. */
function laminaDaIrrigacao(irr: Irrigacao, lamina100?: number | null): number | null {
  const perc = irr.config.percentual;
  return irr.config.lamina ?? (lamina100 && lamina100 > 0 && perc > 0 ? (lamina100 * 100) / perc : null);
}

export function tituloIrrigacao(acao: string, irr: Irrigacao | null, lamina100?: number | null): string {
  const seco = irr?.config.semAgua === true;
  const sentido = irr ? DIRECAO_LABEL[irr.config.direcao] : acao === 'girar_esquerda' ? 'Esquerda' : 'Direita';
  const parado = irr && !seco && !(irr.config.percentual > 0);
  const partes = [seco ? 'Movendo a seco' : 'Irrigação'];
  if (parado) partes.push('Parado no lugar');
  else partes.push(sentido);
  const modo = textoModo(irr);
  if (modo) partes.push(modo);
  if (irr && !seco && !parado) {
    const lamina = laminaDaIrrigacao(irr, lamina100);
    partes.push(lamina ? `${numeroBR(lamina, 1)} mm` : `${fmtPercentual(irr.config.percentual)}%`);
  }
  return partes.join(' · ');
}

function origemSeq(seq: SeqPivo, viewerAupus: boolean): string {
  const nome = nomeDoAtor(seq.usuario, viewerAupus);
  switch (seq.origem) {
    case 'agendada':
    case 'programacao':
      return nome ? `Agendamento de ${nome}` : 'Agendamento';
    case 'ponta':
    case 'ponta_retomada':
      return 'Sistema';
    case 'parada':
      return /fora do nexon|painel/i.test(`${seq.erro ?? ''} ${(seq.passos ?? []).map((p) => p.msg).join(' ')}`) ? 'Painel local' : 'Sistema';
    default:
      return nome ?? 'Sistema';
  }
}

const ORIGEM_OPERACAO: Record<string, OrigemOperacao> = {
  agendada: 'agendamento', programacao: 'agendamento', ponta: 'sistema', ponta_retomada: 'sistema', parada: 'sistema',
};

/** Ligar ou desligar comandado, para o aviso de Operação (NEXON-250). */
function comandoDaSeq(seq: SeqPivo, frase: string, nome: string, resposta: { em: Date | null; recusado: string | null }): OperacaoEvento {
  return {
    tipo: 'comando',
    ponto: nome === 'Ligar' ? 'cmd_ligar' : 'cmd_desligar',
    origem: ORIGEM_OPERACAO[seq.origem ?? ''] ?? (seq.usuario?.id ? 'pessoas' : 'sistema'),
    quem: seq.usuario,
    frase,
    nome,
    em: iso(seq.created_at),
    confirmado_em: resposta.em ? iso(resposta.em) : null,
    recusado: resposta.recusado,
  };
}

/** Quando o pivô respondeu ao comando: o primeiro passo que deu certo, senão o fim da sequência. */
function respostaDaSeq(seq: SeqPivo): Date | null {
  const p = (seq.passos ?? []).find((x) => x.ok === true && x.t);
  return p?.t ? new Date(p.t) : seq.status === 'executando' ? null : seq.finished_at;
}

const estadoPivo = (ponto: string, frase: string, em: Date, origem: OrigemOperacao, quem: Ator | null = null): OperacaoEvento => ({ tipo: 'estado', ponto, frase, em: iso(em), origem, quem });
const finalizada = (em: Date, origem: OrigemOperacao = 'sistema') => estadoPivo('est_irrigacao_finalizada', 'Irrigação finalizada', em, origem);
const paradoPeloOperador = (em: Date, origem: OrigemOperacao, quem: Ator | null = null) =>
  estadoPivo('est_parado_operador', origem === 'painel' ? 'Pivô desligado no painel' : 'Pivô parado pelo operador', em, origem, quem);

/** Passos da sequência traduzidos, sem repetir a mesma linha seguida. */
function passosTraduzidos(seq: SeqPivo): PassoEvento[] {
  const out: PassoEvento[] = [];
  for (const p of seq.passos ?? []) {
    const texto = passoPivo(p.msg);
    if (!texto) continue;
    const em = p.t ? iso(p.t) : iso(seq.created_at);
    if (out.length && out[out.length - 1].texto === texto) continue;
    out.push({ em, texto, tom: p.ok === false ? 'erro' : null });
  }
  return out;
}

function reenviosDa(seq: SeqPivo, logs: LogPivo[]): PassoEvento[] {
  const ini = ms(seq.created_at);
  const fim = (ms(seq.finished_at) || ini) + 5000;
  const r = logs.find((l) => /repetindo|reenvi/i.test(l.mensagem ?? '') && ms(l.created_at) >= ini && ms(l.created_at) <= fim);
  return r ? [{ em: iso(r.created_at), texto: 'Sem resposta na 1ª tentativa · comando reenviado', tom: 'alerta' }] : [];
}

/** Hora em que o giro foi confirmado (ou o fim da sequência de partida). */
function inicioDoGiro(seq: SeqPivo): Date | null {
  const p = (seq.passos ?? []).find((x) => /giro confirmado|irrigando|girando|est[áa] partindo/i.test(x.msg ?? '') && x.ok !== false && x.t);
  return p?.t ? new Date(p.t) : null;
}

function resumoBase(irr: Irrigacao | null, iniGiro: Date | null, fim: Date, ctx: CtxPivo): EventoHistorico['resumo'] {
  // sem giro confirmado não há o que resumir (a bomba ligou e o pivô não andou)
  if (!iniGiro) return null;
  const durMs = fim.getTime() - iniGiro.getTime();
  if (!(durMs > 0)) return null;
  const itens: NonNullable<EventoHistorico['resumo']> = [{ rotulo: 'Duração', valor: textoDuracao(durMs) }];
  const seco = irr?.config.semAgua === true;
  const perc = irr ? (seco ? 100 : irr.config.percentual) : null;
  if (perc && perc > 0 && ctx.tempoVolta100h && ctx.tempoVolta100h > 0) {
    const horasVolta = ctx.tempoVolta100h * (100 / perc);
    const graus = Math.round(((durMs / 3600000) / horasVolta) * 360);
    if (graus > 0) itens.push({ rotulo: 'Graus percorridos', valor: `≈ ${graus}°` });
  }
  if (irr && !seco && perc && perc > 0) {
    const lamina = irr.config.lamina ?? (ctx.lamina100 && ctx.lamina100 > 0 ? (ctx.lamina100 * 100) / perc : null);
    if (lamina) itens.push({ rotulo: 'Lâmina', valor: `${numeroBR(lamina, 1)} mm` });
  }
  return itens;
}

function etiqueta(texto: string, tom: TomEvento) {
  return { texto, tom };
}

/** Sequência de parada que mostra o pivô rodando depois de um "sem resposta" → confirmou atrasado. */
function confirmouDepois(seq: SeqPivo, seguintes: SeqPivo[]): boolean {
  const ini = ms(seq.created_at);
  const prox = seguintes.find((s) => ms(s.created_at) > ini);
  if (!prox || ms(prox.created_at) - ini > 30 * 60000) return false;
  if (prox.acao.startsWith('girar')) return false;
  const txt = `${prox.erro ?? ''} ${(prox.passos ?? []).map((p) => p.msg).join(' ')}`;
  if (/j[áa] estava parado/i.test(txt)) return false;
  return prox.origem === 'parada' || /parada executada|piv[ôo] parado/i.test(txt);
}

export function montarEventosPivo(seqsDesc: SeqPivo[], logs: LogPivo[], ctx: CtxPivo): EventoPivoMontado[] {
  const seqs = [...seqsDesc].sort((a, b) => ms(a.created_at) - ms(b.created_at));
  const out: EventoPivoMontado[] = [];
  let aberto: { m: EventoPivoMontado; seq: SeqPivo; irr: Irrigacao | null; iniGiro: Date | null } | null = null;

  // `quemParou`: quem deu o comando que encerrou a irrigação — vira o nome do cabeçalho (NEXON-206)
  const fechar = (fim: Date, et: { texto: string; tom: TomEvento }, passos: PassoEvento[], categoria?: EventoHistorico['categoria'], quemParou?: string | null, operacoes: OperacaoEvento[] = []) => {
    if (!aberto) return;
    const ev = aberto.m.evento;
    ev.operacoes = [...(ev.operacoes ?? []), ...operacoes];
    if (quemParou) ev.origem = quemParou;
    // ajustes feitos por alguém no meio da irrigação (canhão, velocidade)
    const iniAj = (ms(aberto.seq.finished_at) || ms(aberto.seq.created_at)) + 5000;
    for (const l of logs) {
      const t = ms(l.created_at);
      if (t <= iniAj || t >= fim.getTime() || l.status === 'gravado' || (l.status && l.status !== 'ok')) continue;
      const txt = ajustePivo(l.semantico, l.mensagem);
      if (txt) ev.linha_do_tempo.push({ em: iso(l.created_at), texto: txt, quem: nomeDoAtor(l.usuario, ctx.viewerAupus) ?? 'Sistema' });
    }
    ev.linha_do_tempo.push(...passos);
    ev.linha_do_tempo.sort((a, b) => ms(a.em) - ms(b.em));
    ev.fim_em = iso(fim);
    ev.etiqueta = et;
    if (categoria) ev.categoria = categoria;
    ev.resumo = resumoBase(aberto.irr, aberto.iniGiro, fim, ctx);
    aberto.m.giro = aberto.iniGiro ? { ini: aberto.iniGiro, fim } : null;
    aberto = null;
  };

  seqs.forEach((seq, idx) => {
    const seguintes = seqs.slice(idx + 1);
    const quem = nomeDoAtor(seq.usuario, ctx.viewerAupus);
    const origem = origemSeq(seq, ctx.viewerAupus);

    if (seq.acao.startsWith('girar')) {
      const irr = normalizarIrrigacao(seq.irrigacao);
      const linha: PassoEvento[] = [
        { em: iso(seq.created_at), texto: 'Comando ligar', quem: seq.origem === 'manual' ? quem : origem },
        ...reenviosDa(seq, logs),
        ...passosTraduzidos(seq),
      ];
      const ev: EventoHistorico = {
        id: `pivo:${seq.id}`,
        em: iso(seq.created_at),
        fim_em: null,
        equipamento: ctx.equipamento,
        categoria: 'comando',
        titulo: tituloIrrigacao(seq.acao, irr, ctx.lamina100),
        etiqueta: null,
        origem,
        confirmacao: null,
        criticidade: null,
        linha_do_tempo: linha,
        resumo: null,
        chamado: null,
        marcador: 'neutro',
        oscilografia_id: null,
      };
      const m: EventoPivoMontado = { evento: ev, giro: null };
      const ligar = (r: Parameters<typeof comandoDaSeq>[3]) => (ev.operacoes = [comandoDaSeq(seq, `ligar: ${ev.titulo}`, 'Ligar', r)]);
      out.push(m);

      if (seq.status === 'cancelada') {
        ev.etiqueta = etiqueta('Cancelada', 'neutro');
        ev.fim_em = iso(seq.finished_at ?? seq.created_at);
        return;
      }
      if (seq.status === 'agendada') {
        ev.etiqueta = etiqueta('Agendada', 'neutro');
        return;
      }
      if (seq.status === 'falhou') {
        const semResposta = semRespostaPivo(seq.erro);
        if (semResposta && confirmouDepois(seq, seguintes)) {
          ev.confirmacao = 'confirmado_atrasado';
          ligar({ em: seq.finished_at ?? seq.created_at, recusado: null });
          linha.push({ em: iso(seq.finished_at ?? seq.created_at), texto: 'O pivô confirmou depois · girando', tom: 'ok' });
        } else {
          ev.confirmacao = semResposta ? 'sem_confirmacao' : 'confirmado';
          const motivo = motivoPivo(seq.erro);
          ligar({ em: null, recusado: semResposta ? null : motivo });
          linha.push({ em: iso(seq.finished_at ?? seq.created_at), texto: motivo, tom: 'erro' });
          ev.etiqueta = etiqueta('Não iniciada', 'erro');
          ev.fim_em = iso(seq.finished_at ?? seq.created_at);
          // não partiu: a irrigação que estava aberta (se havia) segue aberta
          return;
        }
      } else {
        ev.confirmacao = (seq.passos ?? []).some((p) => p.ok === true) || seq.status !== 'executando' ? 'confirmado' : null;
        ligar({ em: respostaDaSeq(seq), recusado: null });
      }
      if ((seq.passos ?? []).some((p) => passoConfirmouDepois(p.msg))) ev.confirmacao = 'confirmado_atrasado';
      // partida aceita: fecha a que estava aberta (novo comando por cima)
      if (aberto) {
        fechar(new Date(seq.created_at), etiqueta('Parado pelo operador', 'neutro'), [
          { em: iso(seq.created_at), texto: 'Novo comando de irrigação', quem: seq.origem === 'manual' ? quem : origem },
        ], undefined, seq.origem === 'manual' ? quem : null);
      }
      ev.etiqueta = etiqueta('Em andamento', 'andamento');
      aberto = { m, seq, irr, iniGiro: inicioDoGiro(seq) };
      if (aberto.iniGiro) {
        const o = ev.operacoes?.[0];
        ev.operacoes = [...(ev.operacoes ?? []), estadoPivo('est_irrigando', irr?.config.semAgua ? 'Pivô em movimento, sem água' : 'Pivô irrigando', aberto.iniGiro, o?.origem ?? 'sistema', seq.usuario)];
      }
      return;
    }

    // ── desligar / parada ──
    const fimSeq = seq.finished_at ?? seq.created_at;
    const textoTodo = `${seq.erro ?? ''} ${(seq.passos ?? []).map((p) => p.msg).join(' ')}`;
    const jaParado = /j[áa] estava parado/i.test(textoTodo);
    if (seq.origem === 'parada') {
      const motivo = motivoPivo(seq.erro ?? (seq.passos ?? [])[0]?.msg);
      const normal = motivoPivoNormal(seq.erro);
      const painel = origem === 'Painel local';
      const fimDaParada = normal ? [finalizada(fimSeq)] : painel ? [paradoPeloOperador(fimSeq, 'painel')] : [];
      if (aberto) {
        fechar(
          new Date(fimSeq),
          normal ? etiqueta('Finalizada', 'ok') : painel ? etiqueta('Desligado no painel', 'neutro') : etiqueta('Parada automática', 'erro'),
          [{ em: iso(fimSeq), texto: normal ? 'Parada programada atingida' : painel ? 'Desligado no painel' : `Parada automática: ${motivo}`, tom: normal ? 'ok' : painel ? null : 'erro' }],
          normal || painel ? undefined : 'parada_automatica',
          null,
          fimDaParada,
        );
        return;
      }
      out.push({
        evento: {
          id: `pivo:${seq.id}`,
          em: iso(seq.created_at),
          fim_em: iso(fimSeq),
          equipamento: ctx.equipamento,
          categoria: painel ? 'painel' : normal ? 'comando' : 'parada_automatica',
          operacoes: fimDaParada,
          titulo: painel ? 'Pivô desligado no painel' : 'Pivô parou',
          etiqueta: normal ? etiqueta('Finalizada', 'ok') : painel ? null : etiqueta('Parada automática', 'erro'),
          origem,
          confirmacao: null,
          criticidade: normal || painel ? null : 'alta',
          linha_do_tempo: [{ em: iso(fimSeq), texto: normal ? 'Parada programada atingida' : painel ? 'Desligado no painel' : `Parada automática: ${motivo}`, tom: normal ? 'ok' : painel ? null : 'erro' }],
          resumo: null,
          chamado: null,
          marcador: 'neutro',
          oscilografia_id: null,
        },
        giro: null,
      });
      return;
    }

    // Desligar comandado (pessoa, agendamento, horário de ponta)
    const falhou = seq.status === 'falhou';
    const semResposta = falhou && semRespostaPivo(seq.erro);
    const desligar = comandoDaSeq(seq, seq.origem === 'ponta' ? 'desligar: horário de ponta' : 'desligar', 'Desligar', {
      em: falhou ? null : respostaDaSeq(seq), recusado: falhou && !semResposta ? motivoPivo(seq.erro) : null,
    });
    const parou = seq.status === 'executando' || falhou || jaParado || desligar.origem === 'sistema' ? []
      : desligar.origem === 'agendamento' ? [finalizada(fimSeq, 'agendamento')] : [paradoPeloOperador(fimSeq, 'pessoas', seq.usuario)];
    const passos: PassoEvento[] = [
      { em: iso(seq.created_at), texto: 'Comando desligar', quem: seq.origem === 'manual' ? quem : origem },
      ...reenviosDa(seq, logs),
      ...passosTraduzidos(seq),
    ];
    if (aberto && !falhou && !jaParado) {
      const porPonta = seq.origem === 'ponta';
      const porAgenda = seq.origem === 'agendada' || seq.origem === 'programacao';
      fechar(
        new Date(fimSeq),
        porPonta ? etiqueta('Parada automática · Horário de ponta', 'alerta') : porAgenda ? etiqueta('Finalizada', 'ok') : etiqueta('Parado pelo operador', 'neutro'),
        passos,
        porPonta ? 'parada_automatica' : undefined,
        porPonta || porAgenda ? null : seq.origem === 'manual' ? quem : origem,
        [desligar, ...parou],
      );
      return;
    }
    if (aberto && jaParado) {
      // o pivô já tinha parado sem o NexON saber o motivo: fecha a irrigação aqui
      fechar(new Date(fimSeq), etiqueta('Finalizada', 'ok'), [{ em: iso(fimSeq), texto: 'O pivô já estava parado', tom: null }], undefined, null, [desligar]);
      return;
    }
    const conf: Confirmacao | null = semResposta ? 'sem_confirmacao'
      : (seq.passos ?? []).some((p) => passoConfirmouDepois(p.msg)) ? 'confirmado_atrasado' : 'confirmado';
    if (falhou) passos.push({ em: iso(fimSeq), texto: motivoPivo(seq.erro), tom: 'erro' });
    out.push({
      evento: {
        id: `pivo:${seq.id}`,
        em: iso(seq.created_at),
        fim_em: iso(fimSeq),
        equipamento: ctx.equipamento,
        categoria: 'comando',
        operacoes: [desligar, ...parou],
        titulo: 'Desligar pivô',
        etiqueta: falhou
          ? etiqueta('Não executado', 'erro')
          : jaParado
            ? etiqueta('O pivô já estava parado', 'neutro')
            : etiqueta('Parado pelo operador', 'neutro'),
        origem,
        confirmacao: conf,
        criticidade: null,
        linha_do_tempo: passos,
        resumo: null,
        chamado: null,
        marcador: 'neutro',
        oscilografia_id: null,
      },
      giro: null,
    });
  });

  // Irrigação ainda aberta: em andamento, a não ser que o estado lido diga que parou.
  if (aberto) {
    const a = aberto as { m: EventoPivoMontado };
    if (ctx.girandoAgora === false) a.m.evento.etiqueta = etiqueta('Finalizada', 'ok');
  }
  for (const m of out) m.evento.linha_do_tempo.sort((a, b) => ms(a.em) - ms(b.em));
  return out.sort((a, b) => ms(b.evento.em) - ms(a.evento.em));
}
