import { Injectable } from '@nestjs/common';
import { PrismaService } from '@/core';
import {
  catalogoDoTipo, codigoDoPonto, CODIGO_SEM_COMUNICACAO, ehSinalDoPivo, ROTULO_SEM_COMUNICACAO, temOrigem, type EventoAlarme,
} from './catalogo-pontos';
import { lerFatos, lerPontosMarcados, lerPontosOperacao, type PontoOperacaoMarcado } from './pontos-alarme.repo';

/** Eventos de alarme mais a Operação: comandos e estados também notificam (NEXON-250). */
export type EventoPonto = EventoAlarme | 'comando' | 'estado';

export interface PontoAlarme {
  codigo: string;
  rotulo: string;
  evento: EventoPonto;
  /** false = marcado no cadastro, mas sem origem na Topologia: não pode ser escolhido para notificar. */
  disponivel: boolean;
  motivo: 'sem_origem' | null;
}

/**
 * NEXON-248/250 — pontos de cada equipamento, para as Notificações (NEXON-247). Só os marcados no
 * cadastro, mais "Sem comunicação", automático em todo equipamento com SCS. Medição não notifica.
 * Não aplica escopo: quem chama confere o acesso aos ids.
 */
@Injectable()
export class PontosAlarmeService {
  constructor(private readonly prisma: PrismaService) {}

  async pontosDeAlarme(equipamentoIds: string[]): Promise<Map<string, PontoAlarme[]>> {
    const [marcados, operacao, fatos] = await Promise.all([
      lerPontosMarcados(this.prisma, equipamentoIds), lerPontosOperacao(this.prisma, equipamentoIds), lerFatos(this.prisma, equipamentoIds),
    ]);
    const out = new Map<string, PontoAlarme[]>();
    for (const [id, x] of fatos) {
      const lista: PontoAlarme[] = pontosDeOperacao(operacao.filter((p) => p.equipamento_id === id), x.temRele);
      for (const p of marcados) {
        if (p.equipamento_id !== id) continue;
        const disponivel = temOrigem(p.codigo, p.ligado, x, p.evento);
        lista.push({ codigo: p.codigo, rotulo: p.rotulo, evento: p.evento, disponivel, motivo: disponivel ? null : 'sem_origem' });
      }
      if (x.scs) lista.push({ codigo: CODIGO_SEM_COMUNICACAO, rotulo: ROTULO_SEM_COMUNICACAO, evento: 'sem_comunicacao', disponivel: true, motivo: null });
      out.set(id, lista);
    }
    return out;
  }

  /** Prazo do retorno do comando de cada equipamento, em segundos. */
  async prazosDeRetorno(equipamentoIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const p of await lerPontosOperacao(this.prisma, equipamentoIds)) {
      if (p.grupo === 'comando') out.set(p.equipamento_id, Math.max(out.get(p.equipamento_id) ?? 0, prazoDoPonto(p)));
    }
    return out;
  }
}

export const prazoDoPonto = (p: Pick<PontoOperacaoMarcado, 'parametro' | 'tipo_eq'>) => p.parametro ?? catalogoDoTipo(p.tipo_eq).prazoRetornoS;

/** Tipos em que o NexON lê o estado do próprio equipamento, sem entrada na Topologia. */
const ESTADO_CALCULADO = new Set([
  'est_gerando', 'est_parado', 'est_limitado', 'est_posto_tarifario',
  'est_disponivel', 'est_conectado', 'est_carregando', 'est_pausada', 'est_finalizada', 'est_indisponivel',
]);
const DO_RELE = new Set(['est_aberto', 'est_fechado', 'est_local', 'est_remoto']);

export function pontosDeOperacao(pontos: PontoOperacaoMarcado[], temRele: boolean): PontoAlarme[] {
  const out = new Map<string, PontoAlarme>();
  for (const p of pontos) {
    if (!p.automatico && ehSinalDoPivo(p.tipo_eq, p.nome)) continue;
    const codigo = codigoDoPonto(p.tipo_eq, p.grupo, p.nome);
    if (out.has(codigo)) continue;
    const disponivel = p.grupo === 'comando' || p.automatico || p.ligado || ESTADO_CALCULADO.has(codigo) || (temRele && DO_RELE.has(codigo));
    out.set(codigo, { codigo, rotulo: p.nome, evento: p.grupo === 'comando' ? 'comando' : 'estado', disponivel, motivo: disponivel ? null : 'sem_origem' });
  }
  return [...out.values()];
}
