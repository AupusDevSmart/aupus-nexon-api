import type { Papel } from '@/core/modules/auth/papeis';
import type { OrigemOperacao } from '../historico-eventos/historico-eventos.types';

/** NEXON-247 — vocabulário das notificações (API e tela usam os mesmos valores). */
export const EVENTOS_NOTIFICACAO = ['falha', 'alerta', 'sem_comunicacao', 'falta_energia', 'comando', 'estado'] as const;
export const CANAIS_NOTIFICACAO = ['push', 'email', 'whatsapp'] as const;

export type EventoNotificacao = (typeof EVENTOS_NOTIFICACAO)[number];
export type CanalNotificacao = (typeof CANAIS_NOTIFICACAO)[number];

export const ROTULO_EVENTO: Record<EventoNotificacao, string> = {
  falha: 'Falha',
  alerta: 'Alerta',
  sem_comunicacao: 'Sem comunicação',
  falta_energia: 'Falta de energia',
  comando: 'Operação · Comandos',
  estado: 'Operação · Estados',
};

/** De onde vem o comando ou estado que avisa. Só vale para Operação. */
export const ROTULO_ORIGEM: Record<OrigemOperacao, string> = { pessoas: 'Pessoas', agendamento: 'Agendamento', sistema: 'Sistema', painel: 'Painel local' };

export const ROTULO_CANAL: Record<CanalNotificacao, string> = {
  push: 'Push no app',
  email: 'E-mail',
  whatsapp: 'WhatsApp',
};

/** Grupos de "Quem recebe" → papéis canônicos (ADR 0002). Gravados em `papeis`. "Todos" = todos eles. */
export const GRUPOS_NOTIFICACAO: ReadonlyArray<{ id: string; rotulo: string; papeis: Papel[] }> = [
  { id: 'administradores', rotulo: 'Administradores', papeis: ['admin', 'admin_conta'] },
  { id: 'operadores', rotulo: 'Operadores', papeis: ['operador'] },
  { id: 'proprietarios', rotulo: 'Proprietários', papeis: ['proprietario'] },
  { id: 'analistas', rotulo: 'Analistas', papeis: ['analista_automacao', 'analista_operacao'] },
];

export const PAPEIS_NOTIFICACAO: readonly Papel[] = GRUPOS_NOTIFICACAO.flatMap((g) => g.papeis);

/** Pontos marcados de um equipamento (códigos do catálogo de pontos de alarme). */
export interface ItemNotificacao {
  equipamento_id: string;
  pontos: string[];
}

/** Lê o jsonb `itens` com tolerância (linha antiga ou editada à mão). */
export function lerItens(v: unknown): ItemNotificacao[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((i) => i && typeof i === 'object' && typeof i.equipamento_id === 'string')
    .map((i) => ({
      equipamento_id: i.equipamento_id.trim(),
      pontos: [...new Set((Array.isArray(i.pontos) ? i.pontos : []).filter((p: unknown): p is string => typeof p === 'string' && !!p))] as string[],
    }));
}
