import { Injectable } from '@nestjs/common';
import { PrismaService } from '@/core';
import { catalogoDoTipo, CODIGO_SEM_COMUNICACAO, SUCESSOR } from '../equipamento-pontos/catalogo-pontos';
import { PontosAlarmeService, type PontoAlarme } from '../equipamento-pontos/pontos-alarme.service';
import type { ItemNotificacao } from './regras-notificacao.constants';

export interface PontoNotificacao extends Omit<PontoAlarme, 'motivo'> {
  /** 'sem_cadastro' = veio do formato antigo e ninguém configurou os alarmes do equipamento ainda. */
  motivo: PontoAlarme['motivo'] | 'sem_cadastro';
}

/** Troca código antigo pelo que cobre o mesmo fato, quando o equipamento já tem os alarmes cadastrados. */
export function atualizarCodigos(itens: ItemNotificacao[], catalogo: Map<string, Array<{ codigo: string }>>): ItemNotificacao[] {
  return itens.map((i) => {
    const tem = new Set((catalogo.get(i.equipamento_id) ?? []).map((p) => p.codigo));
    const pontos = i.pontos.flatMap((c) => (tem.has(c) || !SUCESSOR[c] ? [c] : SUCESSOR[c].filter((n) => tem.has(n))));
    return { ...i, pontos: [...new Set(pontos)] };
  });
}

/**
 * Pontos de alarme para as Notificações: os marcados no cadastro (NEXON-248) e, só para o que já está
 * gravado em alguma notificação, os do catálogo enquanto ninguém configurou os alarmes daquele
 * equipamento. Sem isso as notificações do formato antigo parariam de avisar. Marcou (ou desmarcou)
 * o primeiro alarme no cadastro, passa a valer só o cadastro.
 */
@Injectable()
export class PontosNotificacaoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pontos: PontosAlarmeService,
  ) {}

  async porEquipamento(ids: string[], gravados: ItemNotificacao[]): Promise<Map<string, PontoNotificacao[]>> {
    const out: Map<string, PontoNotificacao[]> = new Map(ids.length ? await this.pontos.pontosDeAlarme(ids) : []);
    const codigos = new Map<string, Set<string>>();
    for (const i of gravados) {
      if (!ids.includes(i.equipamento_id)) continue;
      const faltam = i.pontos.filter((c) => c !== CODIGO_SEM_COMUNICACAO && !out.get(i.equipamento_id)?.some((p) => p.codigo === c));
      if (faltam.length) codigos.set(i.equipamento_id, new Set([...(codigos.get(i.equipamento_id) ?? []), ...faltam]));
    }
    if (!codigos.size) return out;
    const semCadastro = await this.prisma.$queryRaw<Array<{ id: string; tipo: string | null }>>`
      SELECT TRIM(e.id) AS id, t.codigo AS tipo
        FROM equipamentos e LEFT JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id
       WHERE e.id = ANY(${[...codigos.keys()]}::bpchar[]) AND e.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM equipamento_pontos p WHERE p.equipamento_id = e.id AND p.tipo = 'alarme')`;
    for (const e of semCadastro) {
      const cat = catalogoDoTipo(e.tipo);
      const doCatalogo = [...cat.alarmes, ...cat.legado].filter((p) => codigos.get(e.id)!.has(p.codigo));
      out.set(e.id, [
        ...doCatalogo.map((p) => ({ codigo: p.codigo, rotulo: p.rotulo, evento: p.evento, disponivel: false, motivo: 'sem_cadastro' as const })),
        ...(out.get(e.id) ?? []),
      ]);
    }
    return out;
  }
}
