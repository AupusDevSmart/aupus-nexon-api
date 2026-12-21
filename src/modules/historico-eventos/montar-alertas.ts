/**
 * Alarmes gravados em logs_mqtt (tipo 'alerta') que não são do relé: sem comunicação, ângulo do
 * pivô e regras de alarme. Um fato = uma linha: o alarme diário que repete o mesmo `desde` vira
 * um evento só (NEXON-203). Funções puras.
 */
import type { EventoHistorico } from './historico-eventos.types';
import { semJargao, textoDuracao } from './traducao';
import { pontosDaFalhaCarregador } from './montar-carregador';

export interface AlertaLog {
  id: string;
  created_at: Date;
  severidade: string | null;
  mensagem: string | null;
  snapshot: Record<string, any> | null;
  resolvido_em: Date | null;
  regra_nome: string | null;
}

const iso = (d: Date | string) => new Date(d).toISOString();
const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : NaN);
const data = (v: unknown): Date | null => {
  if (!v) return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};

function criticidade(sev: string | null): 'alta' | 'media' {
  return /CRITICA|ALTA/i.test(sev ?? '') ? 'alta' : 'media';
}

/** Título do alarme, sem o nome do equipamento na frente e sem jargão. */
function tituloAlerta(a: AlertaLog, nomeEq: string): string {
  const s = a.snapshot ?? {};
  if (s.kind === 'pivo_angulo') {
    if (/encoder/i.test(String(s.codigo ?? ''))) return 'Sem leitura do ângulo';
    if (/fora|desvio|travad|parado/i.test(String(s.codigo ?? ''))) return 'Ângulo fora do esperado';
    return 'Alarme do ângulo do pivô';
  }
  if (s.kind === 'carregador_falha' && s.titulo) return String(s.titulo);
  if (a.regra_nome?.trim()) return semJargao(a.regra_nome) ?? 'Alarme';
  let m = String(a.mensagem ?? '');
  if (nomeEq && m.toLowerCase().startsWith(nomeEq.toLowerCase())) m = m.slice(nomeEq.length).replace(/^[\s:·-]+/, '');
  return semJargao(m) ?? 'Alarme';
}

export function montarEventosAlertas(alertas: AlertaLog[], equipamento: EventoHistorico['equipamento'], origemAlarme: string): EventoHistorico[] {
  const porFato = new Map<string, AlertaLog[]>();
  for (const a of alertas) {
    const s = a.snapshot ?? {};
    if (s.kind === 'protecao_rele' || s.kind === 'trip' || s.reinicio === true) continue;
    const desde = data(s.desde);
    const chave = `${s.origem === 'comunicacao' ? 'com' : s.kind === 'ponto_alarme' ? `ponto:${s.codigo}` : s.kind ?? a.regra_nome ?? a.mensagem}|${desde ? desde.toISOString() : a.id}`;
    const lista = porFato.get(chave) ?? [];
    lista.push(a);
    porFato.set(chave, lista);
  }

  const out: EventoHistorico[] = [];
  for (const lista of porFato.values()) {
    lista.sort((x, y) => ms(x.created_at) - ms(y.created_at));
    const primeiro = lista[0];
    const ultimo = lista[lista.length - 1];
    const s = ultimo.snapshot ?? {};
    const comunicacao = s.origem === 'comunicacao';
    const ini = data(s.desde) ?? primeiro.created_at;
    const fim = data(s.volta_em) ?? data(s.normalizado_em) ?? ultimo.resolvido_em ?? null;
    const titulo = comunicacao ? 'Sem comunicação' : tituloAlerta(ultimo, equipamento.nome);
    const ev: EventoHistorico = {
      id: `alerta:${primeiro.id}`,
      em: iso(ini),
      fim_em: fim ? iso(fim) : null,
      equipamento,
      categoria: comunicacao ? 'comunicacao' : 'alarme',
      titulo,
      etiqueta: null,
      origem: comunicacao ? 'Sistema' : origemAlarme,
      confirmacao: null,
      criticidade: comunicacao ? 'media' : criticidade(ultimo.severidade),
      linha_do_tempo: [{ em: iso(ini), texto: comunicacao ? 'Equipamento parou de comunicar' : titulo, tom: 'alerta' }],
      resumo: null,
      chamado: null,
      marcador: 'neutro',
      oscilografia_id: null,
      pontos: comunicacao ? ['sem_comunicacao'] : s.kind === 'ponto_alarme' && s.codigo ? [String(s.codigo)] : s.kind === 'carregador_falha' ? pontosDaFalhaCarregador(s, ultimo.severidade) : [],
    };
    if (fim) {
      const dur = textoDuracao(ms(fim) - ms(ini));
      ev.etiqueta = { texto: comunicacao ? `Comunicação voltou · ${dur}` : `Normalizado · ${dur}`, tom: 'ok' };
      ev.linha_do_tempo.push({ em: iso(fim), texto: comunicacao ? 'Comunicação voltou' : 'Alarme normalizado', tom: 'ok' });
    } else {
      ev.etiqueta = { texto: comunicacao ? 'Sem comunicação' : 'Ativo', tom: 'alerta' };
    }
    out.push(ev);
  }
  return out;
}
