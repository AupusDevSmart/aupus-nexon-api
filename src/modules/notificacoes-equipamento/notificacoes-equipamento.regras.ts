/**
 * NEXON-213 — regras puras da aba Relatórios › Notificações (sem banco, testadas em
 * notificacoes-equipamento.regras.spec.ts).
 */

export const CANAIS = ['whatsapp', 'email', 'push'] as const;
export type Canal = (typeof CANAIS)[number];

export const EVENTOS = [
  'abertura_protecao',
  'abertura_comando',
  'fechamento_comando',
  'falta_energia',
  'sem_comunicacao',
  'falha',
] as const;
export type Evento = (typeof EVENTOS)[number];

export const ROTULO_EVENTO: Record<Evento, string> = {
  abertura_protecao: 'Abertura por proteção',
  abertura_comando: 'Abertura por comando',
  fechamento_comando: 'Fechamento por comando',
  falta_energia: 'Falta de energia',
  sem_comunicacao: 'Sem comunicação',
  falha: 'Falha',
};

/** Explicação curta que a tela mostra debaixo de cada evento. */
export const DESCRICAO_EVENTO: Record<Evento, string> = {
  abertura_protecao: 'O relé abriu o disjuntor; a mensagem diz a função que atuou (27, 59, 50/51…).',
  abertura_comando: 'Alguém mandou abrir pelo NexON; a mensagem diz quem.',
  fechamento_comando: 'Alguém mandou fechar pelo NexON; a mensagem diz quem.',
  falta_energia: 'A TON (com nobreak) sentiu a rede cair. Vai uma mensagem só, com o protocolo da distribuidora, e outra quando a energia volta.',
  sem_comunicacao: 'O equipamento ficou mais de 30 min sem mandar dados.',
  falha: 'Alarme de severidade alta ou crítica.',
};

/** Eventos com começo e fim: só eles têm lembrete (o comando é instantâneo). */
export const EVENTO_COM_FIM: Record<Evento, boolean> = {
  abertura_protecao: true,
  abertura_comando: false,
  fechamento_comando: false,
  falta_energia: false, // o fim dela é o aviso de retorno, que sempre sai
  sem_comunicacao: true,
  falha: true,
};

/** Spec app v1, 4.7: push que já existia vem marcado por padrão para quem tem acesso. */
export const PUSH_PADRAO: ReadonlySet<Evento> = new Set<Evento>(['falha', 'sem_comunicacao', 'abertura_protecao']);

export const LEMBRETE_MIN_PADRAO = 60;
export const SEM_COMUNICACAO_MIN = 30;
/** Tempo máximo esperando o protocolo antes de mandar a falta sem o número. */
export const PROTOCOLO_ESPERA_MIN = 5;

export type Familia = 'disjuntor' | 'rele' | 'ton' | 'outro';

/** Família pelo tipo cadastrado (código do tipo, nome do tipo, texto livre e categoria). */
export function familiaDoEquipamento(tipo: { codigo?: string | null; nome?: string | null; texto?: string | null; categoria?: string | null }): Familia {
  const codigo = (tipo.codigo ?? '').trim().toUpperCase();
  const texto = [tipo.codigo, tipo.nome, tipo.texto, tipo.categoria].filter(Boolean).join(' ');
  if (/^TON/.test(codigo) || /^TON/i.test((tipo.texto ?? '').trim())) return 'ton';
  if (codigo.startsWith('DISJUNTOR') || /DISJUNTOR/i.test(texto)) return 'disjuntor';
  if (/REL[EÉ]/i.test(texto)) return 'rele';
  return 'outro';
}

/** Eventos que o equipamento oferece, na ordem da tela. */
export function eventosDoTipo(familia: Familia, temNobreak: boolean): Evento[] {
  switch (familia) {
    case 'disjuntor':
      return ['abertura_protecao', 'abertura_comando', 'fechamento_comando', 'sem_comunicacao', 'falha'];
    case 'rele':
      return ['abertura_protecao', 'sem_comunicacao', 'falha'];
    case 'ton':
      return [...(temNobreak ? (['falta_energia'] as Evento[]) : []), 'sem_comunicacao', 'falha'];
    default:
      return ['sem_comunicacao', 'falha'];
  }
}

export interface ConfigEvento {
  evento: Evento;
  ativo: boolean;
  canais: Canal[];
  usuario_ids: string[];
  lembrete: boolean;
  lembrete_min: number;
  /** true = nunca foi salvo: é o padrão do app. */
  padrao: boolean;
}

/** Configuração de quem nunca salvou: push para todos com acesso nos eventos da spec. */
export function configPadrao(evento: Evento, comAcesso: string[]): ConfigEvento {
  const push = PUSH_PADRAO.has(evento);
  return {
    evento,
    ativo: push,
    canais: push ? ['push'] : [],
    usuario_ids: push ? [...comAcesso] : [],
    lembrete: false,
    lembrete_min: LEMBRETE_MIN_PADRAO,
    padrao: true,
  };
}

/** Lembrete vence quando passou o intervalo desde o último envio. */
export function lembreteVencido(ultimoEnvio: Date | null, intervaloMin: number, agora: Date): boolean {
  if (!ultimoEnvio) return false;
  return agora.getTime() - ultimoEnvio.getTime() >= intervaloMin * 60_000;
}

// ---------------------------------------------------------------------------
// Classificação do que caiu em logs_mqtt
// ---------------------------------------------------------------------------

export interface LinhaLog {
  tipo: string;
  severidade: string | null;
  status: string | null;
  comando_semantico: string | null;
  snapshot: Record<string, any> | null;
}

export function classificarLog(l: LinhaLog): Evento | null {
  const s = l.snapshot ?? {};
  if (l.tipo === 'comando') {
    if (String(l.status ?? '').toLowerCase() !== 'ok') return null;
    return sentidoDoComando(l.comando_semantico);
  }
  if (l.tipo !== 'alerta') return null;
  if (s.origem === 'comunicacao') return 'sem_comunicacao';
  if (s.kind === 'protecao_rele') return s.codigo === '86_painel' ? null : 'abertura_protecao';
  const sev = String(l.severidade ?? '').toUpperCase();
  return sev === 'CRITICA' || sev === 'ALTA' ? 'falha' : null;
}

/** "DJ 1 · Abrir" → abertura; "DJ 1 · Fechar" → fechamento. Outros pontos não contam. */
export function sentidoDoComando(semantico: string | null | undefined): Evento | null {
  const ponto = String(semantico ?? '').split('·').pop()?.trim() ?? '';
  if (/\b(abrir|abertura|desligar|trip|off)\b/i.test(ponto)) return 'abertura_comando';
  if (/\b(fechar|fechamento|ligar|on)\b/i.test(ponto)) return 'fechamento_comando';
  return null;
}

const ANSI: Record<string, string> = {
  '27': 'subtensão',
  '59': 'sobretensão',
  '50': 'sobrecorrente instantânea',
  '51': 'sobrecorrente temporizada',
  '67': 'direcional de sobrecorrente',
  '32': 'potência reversa',
  '46': 'desequilíbrio de corrente',
  '47': 'sequência de fase',
  '78': 'perda de sincronismo',
  '81': 'frequência',
  '86': 'bloqueio',
};

/** "59" → "59 (sobretensão)"; "50N" → "50N (sobrecorrente instantânea)". */
export function funcaoAnsi(codigo: string | null | undefined): string {
  const c = String(codigo ?? '').trim();
  if (!c) return '';
  const base = c.match(/^\d+/)?.[0];
  const nome = base ? ANSI[base] : undefined;
  return nome ? `${c.replace(/_/g, ' ')} (${nome})` : c.replace(/_/g, ' ');
}

// ---------------------------------------------------------------------------
// Texto da mensagem — formato fixo: equipamento · evento · causa · horário · status
// ---------------------------------------------------------------------------

const TZ = 'America/Sao_Paulo';

/** 14h32 no horário de Brasília. */
export function hora(d: Date): string {
  const p = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
  const h = p.find((x) => x.type === 'hour')?.value ?? '00';
  const m = p.find((x) => x.type === 'minute')?.value ?? '00';
  return `${h}h${m}`;
}

/** "2 h 08", "45 min". */
export function duracao(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
}

export interface DadosMensagem {
  evento: Evento;
  equipamento: string;
  instalacao?: string | null;
  em: Date;
  /** Função ANSI (proteção), quem comandou (comando) ou texto do alarme (falha). */
  causa?: string | null;
}

export function montarMensagem(d: DadosMensagem): string {
  const nome = d.instalacao ? `${d.equipamento} – ${d.instalacao}` : d.equipamento;
  const h = hora(d.em);
  switch (d.evento) {
    case 'abertura_protecao':
      return `${nome} · Abriu por proteção${d.causa ? ` ${d.causa}` : ''} · ${h} · Status: aberto`;
    case 'abertura_comando':
      return `${nome} · Abriu por comando${d.causa ? ` de ${d.causa}` : ''} · ${h} · Status: aberto`;
    case 'fechamento_comando':
      return `${nome} · Fechou por comando${d.causa ? ` de ${d.causa}` : ''} · ${h} · Status: fechado`;
    case 'sem_comunicacao':
      return `${nome} · Sem comunicação · desde ${h} · Status: sem comunicação`;
    case 'falha':
      return `${nome} · Falha${d.causa ? `: ${d.causa}` : ''} · ${h} · Status: em falha`;
    case 'falta_energia':
      return `${nome} · Falta de energia · ${h} · Status: sem energia`;
  }
}

export function montarLembrete(mensagem: string, inicio: Date, agora: Date): string {
  return `Lembrete (há ${duracao(agora.getTime() - inicio.getTime())}): ${mensagem}`;
}

export interface DadosFalta {
  instalacao: string;
  inicio: Date;
  distribuidora?: string | null;
  protocolo?: string | null;
  /** Situação da instalação no momento (DJ aberto, equipamentos sem comunicação...). */
  situacao?: string[];
}

/** Mensagem única da falta: com protocolo, ou o fallback sem o número. */
export function mensagemFalta(d: DadosFalta): string {
  const sit = d.situacao?.length ? `\nSituação: ${d.situacao.join('; ')}.` : '';
  if (d.protocolo) {
    const dist = d.distribuidora?.trim() || 'distribuidora';
    return `A energia da ${d.instalacao} acabou às ${hora(d.inicio)}. Não se preocupe, já abrimos o protocolo junto à ${dist}: nº ${d.protocolo}.${sit}`;
  }
  return `A energia da ${d.instalacao} acabou às ${hora(d.inicio)}. Não foi possível abrir o protocolo automaticamente.${sit}`;
}

export function mensagemRetorno(d: { instalacao: string; inicio: Date; fim: Date; protocolo?: string | null }): string {
  const prot = d.protocolo ? ` · Protocolo nº ${d.protocolo}` : '';
  return `${d.instalacao}: energia restabelecida às ${hora(d.fim)} · ${duracao(d.fim.getTime() - d.inicio.getTime())} sem energia${prot}`;
}

/**
 * Hora de mandar a mensagem da falta? Com protocolo, já. Sem ele, quando a abertura deu erro
 * (FALHOU/SEM_DADOS) ou passaram 5 min desde que a falta foi confirmada.
 */
export function faltaProntaParaEnviar(ev: { status: string; protocolo: string | null }, confirmadaEm: Date, agora: Date): boolean {
  if (ev.status === 'AGUARDANDO' || ev.status === 'CANCELADO') return false;
  if (ev.protocolo) return true;
  if (ev.status === 'FALHOU' || ev.status === 'SEM_DADOS') return true;
  return agora.getTime() - confirmadaEm.getTime() >= PROTOCOLO_ESPERA_MIN * 60_000;
}
