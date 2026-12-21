import { Injectable } from '@nestjs/common';
import { PrismaService } from '@/core';
import { CODIGO_SEM_COMUNICACAO, ROTULO_SEM_COMUNICACAO, temOrigem, type EventoAlarme } from './catalogo-pontos';
import { lerFatos, lerPontosMarcados } from './pontos-alarme.repo';

export interface PontoAlarme {
  codigo: string;
  rotulo: string;
  evento: EventoAlarme;
  /** false = marcado no cadastro, mas sem origem na Topologia: não pode ser escolhido para notificar. */
  disponivel: boolean;
  motivo: 'sem_origem' | null;
}

/**
 * NEXON-248 — pontos de alarme de cada equipamento, para as Notificações (NEXON-247). Só os marcados
 * no cadastro, mais "Sem comunicação", automático em todo equipamento com SCS. Não aplica escopo:
 * quem chama confere o acesso aos ids.
 */
@Injectable()
export class PontosAlarmeService {
  constructor(private readonly prisma: PrismaService) {}

  async pontosDeAlarme(equipamentoIds: string[]): Promise<Map<string, PontoAlarme[]>> {
    const [marcados, fatos] = await Promise.all([lerPontosMarcados(this.prisma, equipamentoIds), lerFatos(this.prisma, equipamentoIds)]);
    const out = new Map<string, PontoAlarme[]>();
    for (const [id, x] of fatos) {
      const lista: PontoAlarme[] = marcados
        .filter((p) => p.equipamento_id === id)
        .map((p) => {
          const disponivel = temOrigem(p.codigo, p.ligado, x, p.evento);
          return { codigo: p.codigo, rotulo: p.rotulo, evento: p.evento, disponivel, motivo: disponivel ? null : 'sem_origem' };
        });
      if (x.scs) lista.push({ codigo: CODIGO_SEM_COMUNICACAO, rotulo: ROTULO_SEM_COMUNICACAO, evento: 'sem_comunicacao', disponivel: true, motivo: null });
      out.set(id, lista);
    }
    return out;
  }
}
