/**
 * NEXON-247 — regras puras do envio de avisos (sem banco, testadas em avisos.regras.spec.ts).
 */
import type { EventoHistorico } from '../historico-eventos/historico-eventos.types';
import type { EventoNotificacao, ItemNotificacao } from './regras-notificacao.constants';

const MIN = 60_000;

/** Ocorrência mais velha que isso não vira aviso (a leitura pode chegar atrasada). */
export const JANELA_MS = 60 * MIN;
/** Sem comunicação só avisa depois disso (oscilação curta não é aviso). */
export const SEM_COMUNICACAO_MS = 30 * MIN;
export const JANELA_SEM_COMUNICACAO_MS = 2 * 24 * 60 * MIN;
/** Mesmo ponto do mesmo equipamento: um aviso por notificação a cada 10 min. */
export const REPETICAO_MS = 10 * MIN;
/**
 * O disjuntor muda de posição antes de o relé contar o motivo (até 60 s depois): espera para não
 * avisar "abriu sem comando" no que é trip ou comando.
 */
export const ESPERA_CAUSA_MS = 90_000;
/**
 * NEXON-254: a falta só avisa depois do chamado aberto (180 s de falta contínua). Se o chamado não
 * abrir em 10 min, avisa assim mesmo: ninguém fica sem saber por erro nosso.
 */
export const ESPERA_CHAMADO_MS = 10 * MIN;
/** Detecção (falta de energia ou de fase) espera a falta com chamado, que avisa primeiro e vale por ela. */
export const ESPERA_DETECCAO_MS = 5 * MIN;

export interface EquipDaNotificacao {
  id: string;
  nome: string;
  unidade_id: string | null;
  unidade: string | null;
}

export interface PontoDoEquipamento {
  codigo: string;
  rotulo: string;
  evento: EventoNotificacao;
}

export interface Casamento {
  /** Equipamentos marcados que a ocorrência atinge (mais de um só na falta de energia). */
  equipamentos: EquipDaNotificacao[];
  pontos: PontoDoEquipamento[];
}

const PESO: Record<EventoNotificacao, number> = { falha: 0, falta_energia: 1, alerta: 2, sem_comunicacao: 3, comando: 4, estado: 5 };

/**
 * Pontos marcados que o evento representa. Evento de equipamento casa pelo código; falta de energia
 * vale para a instalação e casa com qualquer ponto de falta de energia marcado nela.
 */
export function casar(
  ev: EventoHistorico,
  unidadeDoEvento: string | null,
  itens: ItemNotificacao[],
  equipamentos: Map<string, EquipDaNotificacao>,
  catalogo: Map<string, PontoDoEquipamento[]>,
): Casamento | null {
  const codigos = new Set(ev.pontos ?? []);
  if (!codigos.size) return null;
  const out: Casamento = { equipamentos: [], pontos: [] };
  const daUnidadePorCodigo = codigos.has('disjuntor_aberto') || codigos.has('abertura_sem_comando');
  for (const item of itens) {
    const eq = equipamentos.get(item.equipamento_id);
    if (!eq) continue;
    if (ev.da_unidade ? !eq.unidade_id || eq.unidade_id !== unidadeDoEvento : eq.id !== ev.equipamento.id) continue;
    const marcados = (catalogo.get(eq.id) ?? []).filter((p) => item.pontos.includes(p.codigo));
    const batem = marcados.filter((p) => {
      if (!ev.da_unidade || daUnidadePorCodigo) return codigos.has(p.codigo);
      if (p.evento !== 'falta_energia') return false;
      // Medidor separa falta de tensão e falta de fase; os outros têm um ponto só para as duas.
      if (p.codigo === 'falta_fase') return codigos.has('falta_fase');
      if (p.codigo === 'falta_tensao') return codigos.has('falta_energia');
      return true;
    });
    if (!batem.length) continue;
    out.equipamentos.push(eq);
    for (const p of batem) if (!out.pontos.some((x) => x.codigo === p.codigo)) out.pontos.push(p);
  }
  // Trip abre o disjuntor: a mesma ocorrência é Falha e Alerta, e avisa pela mais grave.
  out.pontos.sort((a, b) => PESO[a.evento] - PESO[b.evento]);
  return out.equipamentos.length ? out : null;
}

/** Hora de avisar? `null` = agora; senão o motivo de não avisar (tentar de novo no próximo ciclo ou nunca). */
export function motivoParaNaoAvisar(ev: EventoHistorico, valeDesde: Date, agora: Date): 'antigo' | 'normalizou' | 'cedo' | null {
  const em = new Date(ev.em).getTime();
  const idade = agora.getTime() - em;
  if (em < valeDesde.getTime()) return 'antigo';
  if (ev.pontos?.includes('sem_comunicacao')) {
    if (ev.fim_em) return 'normalizou';
    if (idade > JANELA_SEM_COMUNICACAO_MS) return 'antigo';
    return idade < SEM_COMUNICACAO_MS ? 'cedo' : null;
  }
  if (idade > JANELA_MS) return 'antigo';
  if (ev.id.startsWith('falta:') && !ev.chamado) {
    if (ev.fim_em) return 'normalizou'; // piscada: voltou antes de abrir o chamado
    if (idade < ESPERA_CHAMADO_MS) return 'cedo';
  }
  if (ev.id.startsWith('deteccao:') && ev.pontos?.some((p) => p === 'falta_energia' || p === 'falta_fase')) {
    if (ev.fim_em) return 'normalizou';
    if (idade < ESPERA_DETECCAO_MS) return 'cedo';
  }
  // Abriu sem que se saiba por quê (ou só "trip", sem a função): pode vir a causa.
  const semCausa = ev.pontos?.includes('abertura_sem_comando') || (ev.pontos?.includes('trip') && !ev.pontos.some((p) => p.startsWith('trip_')));
  if (!ev.da_unidade && semCausa && idade < ESPERA_CAUSA_MS) return 'cedo';
  // Mudou de posição sem comando: a proteção pode chegar depois e trocar a origem de Painel para Sistema.
  const posicao = ev.aviso?.origem === 'painel' && ev.pontos?.some((p) => p === 'est_aberto' || p === 'est_fechado');
  if (posicao && idade < ESPERA_CAUSA_MS) return 'cedo';
  return null;
}

/** Identidade da ocorrência entre leituras. O id do alarme de comunicação muda com a janela; o início não. */
export function chaveDaOcorrencia(ev: EventoHistorico): string {
  if (ev.aviso) return ev.aviso.chave;
  if (ev.pontos?.includes('sem_comunicacao')) return `com:${ev.equipamento.id}:${ev.em}`;
  return ev.id;
}

const TZ = 'America/Sao_Paulo';

/** "14:32" em Brasília; com a data quando não é de hoje. */
export function hora(iso: string | Date, agora: Date): string {
  const d = new Date(iso);
  const f = (o: Intl.DateTimeFormatOptions, x: Date) => new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, hour12: false, ...o }).format(x);
  const dia = (x: Date) => f({ day: '2-digit', month: '2-digit' }, x);
  const h = f({ hour: '2-digit', minute: '2-digit' }, d);
  return dia(d) === dia(agora) ? h : `${dia(d)} ${h}`;
}

/** Título em português de operador: "TRIP · Sobretensão (59)" → "Trip por sobretensão (59)". */
export function tituloDoAviso(ev: EventoHistorico, pontos: PontoDoEquipamento[], aupus = false): string {
  if (ev.aviso) return aupus ? ev.aviso.titulo_aupus : ev.aviso.titulo;
  const trip = /^TRIP(?: · (.+))?$/.exec(ev.titulo);
  if (trip) return trip[1] ? `Trip por ${trip[1].charAt(0).toLowerCase()}${trip[1].slice(1)}` : 'Trip do relé';
  if (ev.id.startsWith('pos:') && pontos[0]?.rotulo) return pontos[0].rotulo;
  if (ev.id.startsWith('alerta:') && !ev.pontos?.includes('sem_comunicacao') && pontos[0]?.rotulo) return pontos[0].rotulo;
  return ev.titulo;
}

const juntar = (partes: Array<string | null | undefined>) => {
  const limpas = partes.map((p) => p?.trim()).filter((p): p is string => !!p);
  return limpas.filter((p, i) => limpas.indexOf(p) === i).join(' · ');
};

/** "UFV Aupus II · DJ-Geral · Trip por sobrecorrente temporizada (51) · 14:32". */
export function mensagemDoAviso(ev: EventoHistorico, c: Casamento, agora: Date, aupus = false): string {
  const eq = c.equipamentos[0];
  const titulo = tituloDoAviso(ev, c.pontos, aupus);
  const quando = ev.pontos?.includes('sem_comunicacao') ? `desde ${hora(ev.em, agora)}` : hora(ev.em, agora);
  const base = juntar([eq.unidade, ev.da_unidade ? null : eq.nome, titulo, quando]);
  const numero = ev.id.startsWith('falta:') ? ev.chamado?.numero : null;
  const protocolo = ev.chamado?.protocolo?.trim();
  return [base, numero ? `Chamado nº ${numero} aberto` : null, protocolo ? `Protocolo na concessionária: ${protocolo}` : null].filter(Boolean).join('\n');
}

/** Vários equipamentos calados na mesma instalação = uma mensagem. */
export function mensagemSemComunicacao(unidade: string | null, linhas: Array<{ nome: string; em: string }>, agora: Date): string {
  const nomes = linhas.slice(0, 8).map((l) => `${l.nome} (desde ${hora(l.em, agora)})`);
  if (linhas.length > 8) nomes.push(`e mais ${linhas.length - 8}`);
  return `${juntar([unidade, `${linhas.length} equipamentos sem comunicação`])}\n${nomes.join(', ')}`;
}

/** Energia voltou: vai para quem recebeu o aviso da falta. */
export function mensagemDoRetorno(unidade: string | null, inicio: Date, fim: Date, agora: Date, protocolo?: string | null): string {
  const min = Math.max(0, Math.round((fim.getTime() - inicio.getTime()) / MIN));
  const dur = min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
  const base = juntar([unidade, 'Energia normalizada', hora(fim, agora), `${dur} sem energia`]);
  return protocolo?.trim() ? `${base}\nProtocolo na concessionária: ${protocolo.trim()}` : base;
}
