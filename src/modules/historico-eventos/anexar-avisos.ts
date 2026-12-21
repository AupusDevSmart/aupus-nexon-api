/**
 * Avisos enviados (notificacoes_envios) dentro do Histórico de eventos (NEXON-247). Função pura.
 */
import type { EventoHistorico } from './historico-eventos.types';

export interface EnvioParaHistorico {
  id: string;
  evento_id: string;
  equipamento_id: string;
  /** Equipamentos marcados na notificação que o aviso cobre. */
  equipamento_ids: string[] | null;
  unidade_id: string | null;
  da_unidade: boolean;
  evento: string;
  titulo: string;
  entregues: Record<string, number> | null;
  ocorrido_em: Date;
  enviado_em: Date;
  retorno_enviado_em: Date | null;
}

const ROTULO: Record<string, string> = { push: 'push no app', email: 'e-mail', whatsapp: 'WhatsApp' };
const iso = (d: Date) => new Date(d).toISOString();

/** "Aviso enviado por WhatsApp (3 pessoas) e e-mail (1 pessoa)", só com o que foi entregue. */
export function textoDoAviso(entregues: Record<string, number> | null): string {
  const c = Object.entries(entregues ?? {})
    .filter(([, n]) => Number(n) > 0)
    .map(([canal, n]) => `${ROTULO[canal] ?? canal} (${n} ${Number(n) === 1 ? 'pessoa' : 'pessoas'})`);
  if (!c.length) return 'Aviso disparado, mas não entregue a ninguém';
  return `Aviso enviado por ${c.length > 1 ? `${c.slice(0, -1).join(', ')} e ${c[c.length - 1]}` : c[0]}`;
}

export function anexarAvisos(
  eventos: EventoHistorico[],
  envios: EnvioParaHistorico[],
  refEquip: (e: EnvioParaHistorico) => EventoHistorico['equipamento'] | null,
): void {
  const porId = new Map(eventos.map((e) => [e.id, e]));
  for (const env of envios) {
    let ev = porId.get(env.evento_id);
    // o id do alarme repetido todo dia muda com a janela; equipamento + início não
    ev ??= eventos.find((x) => x.equipamento.id === env.equipamento_id && x.id.startsWith('alerta:') && env.evento_id.startsWith('alerta:')
      && Math.abs(new Date(x.em).getTime() - new Date(env.ocorrido_em).getTime()) < 1000);
    if (!ev) {
      const equipamento = refEquip(env);
      if (!equipamento) continue;
      ev = {
        id: `aviso:${env.evento_id}`,
        em: iso(env.ocorrido_em),
        fim_em: null,
        equipamento,
        categoria: env.evento === 'falta_energia' ? 'energia' : env.evento === 'sem_comunicacao' ? 'comunicacao' : 'alarme',
        titulo: env.titulo,
        etiqueta: null,
        origem: 'Sistema',
        confirmacao: null,
        criticidade: null,
        linha_do_tempo: [],
        resumo: null,
        chamado: null,
        marcador: env.evento === 'falha' ? 'erro' : env.evento === 'falta_energia' ? 'alerta' : 'neutro',
        oscilografia_id: null,
      };
      eventos.push(ev);
      porId.set(env.evento_id, ev);
    }
    const passos = [{ em: iso(env.enviado_em), texto: textoDoAviso(env.entregues) }];
    if (env.retorno_enviado_em) passos.push({ em: iso(env.retorno_enviado_em), texto: 'Aviso de normalização enviado' });
    ev.linha_do_tempo = [...ev.linha_do_tempo, ...passos].sort((a, b) => +new Date(a.em) - +new Date(b.em));
  }
}
