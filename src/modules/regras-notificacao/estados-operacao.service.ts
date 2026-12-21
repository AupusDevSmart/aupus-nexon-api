import { Injectable } from '@nestjs/common';
import { PrismaService } from '@/core';
import { codigoDoPonto } from '../equipamento-pontos/catalogo-pontos';
import { lerLeituras, lerPontosOperacao } from '../equipamento-pontos/pontos-alarme.repo';
import { estadoDoStatus } from '../carregador-eletrico/carregador-ocpp.regras';
import { SsuMedidorService } from '../equipamentos-dados/services/ssu-medidor.service';
import type { EventoHistorico } from '../historico-eventos/historico-eventos.types';
import type { ItemNotificacao } from './regras-notificacao.constants';
import { estadosDoInversor, Transicoes, type Leitura } from './estados-operacao.regras';

const DO_INVERSOR = ['est_gerando', 'est_parado', 'est_limitado'];
const DO_CARREGADOR: Record<string, string> = {
  est_disponivel: 'disponivel', est_conectado: 'conectado', est_carregando: 'carregando', est_pausada: 'pausado', est_finalizada: 'finalizando', est_indisponivel: 'indisponivel',
};
const POSTO: Record<string, string> = { ponta: 'ponta', fora_ponta: 'fora de ponta', reservado: 'reservado' };
/** Estes saem do Histórico (leitura do relé, sequência do pivô), com quem mandou. */
const DO_HISTORICO = new Set(['est_irrigando', 'est_irrigacao_finalizada', 'est_parado_operador']);
const DO_RELE = new Set(['est_aberto', 'est_fechado', 'est_local', 'est_remoto']);

/**
 * NEXON-250 — mudança de estado que não vira evento no Histórico: entrada ligada na Topologia, estado do
 * inversor, posto tarifário e estado do carregador. Só lê os pontos marcados em alguma notificação.
 * O estado anterior fica em memória: ao reiniciar, a primeira leitura vira a referência e não avisa.
 */
@Injectable()
export class EstadosOperacaoService {
  private readonly transicoes = new Transicoes();

  constructor(
    private readonly prisma: PrismaService,
    private readonly ssu: SsuMedidorService,
  ) {}

  async mudancas(itens: ItemNotificacao[], agora: Date): Promise<EventoHistorico[]> {
    const porEq = new Map<string, Set<string>>();
    for (const i of itens) {
      const estados = i.pontos.filter((c) => c.startsWith('est_') && !DO_HISTORICO.has(c));
      if (estados.length) porEq.set(i.equipamento_id, new Set([...(porEq.get(i.equipamento_id) ?? []), ...estados]));
    }
    this.transicoes.manter(porEq);
    if (!porEq.size) return [];
    const ids = [...porEq.keys()];
    const com = (cods: string[]) => ids.filter((id) => cods.some((c) => porEq.get(id)!.has(c)));

    const leituras: Leitura[] = [];
    await Promise.all([this.entradas(ids, leituras), this.inversores(com(DO_INVERSOR), leituras), this.carregadores(com(Object.keys(DO_CARREGADOR)), leituras), this.postos(com(['est_posto_tarifario']), agora, leituras)]);
    const mudou = this.transicoes.aplicar(leituras.filter((l) => porEq.get(l.equipamento_id)?.has(l.codigo)));
    return mudou.map((l) => ({
      id: `est:${l.equipamento_id}:${l.codigo}:${agora.getTime()}`,
      em: agora.toISOString(), fim_em: null,
      equipamento: { id: l.equipamento_id, nome: '', local: null, tipo: 'outro' },
      categoria: 'painel', titulo: l.frase, etiqueta: null, origem: 'Sistema', confirmacao: null, criticidade: null,
      linha_do_tempo: [], resumo: null, chamado: null, marcador: 'neutro', oscilografia_id: null,
      operacoes: [{ tipo: 'estado', ponto: l.codigo, origem: l.origem, quem: null, frase: l.frase, em: agora.toISOString() }],
    }));
  }

  private async entradas(ids: string[], out: Leitura[]) {
    const [leituras, pontos] = await Promise.all([lerLeituras(this.prisma, ids), lerPontosOperacao(this.prisma, ids)]);
    const tipo = new Map(pontos.map((p) => [p.equipamento_id, p.tipo_eq]));
    const comRele = new Set(pontos.length ? (await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT DISTINCT TRIM(p.equipamento_id) AS id
        FROM iot_vinculos v JOIN equipamento_pontos p ON p.id = v.equipamento_ponto_id AND p.deleted_at IS NULL
       WHERE v.fonte_tipo = 'modbus_bi' AND v.ativo AND v.deleted_at IS NULL AND p.equipamento_id = ANY(${ids}::bpchar[])`).map((r) => r.id) : []);
    for (const [id, lista] of leituras) {
      for (const l of lista) {
        if (l.tipo !== 'status') continue;
        const codigo = codigoDoPonto(tipo.get(id), 'status', l.nome);
        if (comRele.has(id) && DO_RELE.has(codigo)) continue;
        out.push({ equipamento_id: id, codigo, valor: l.valor === null ? null : String(l.valor), avisa: l.valor === 1, frase: l.nome, origem: 'painel' });
      }
    }
  }

  private async inversores(ids: string[], out: Leitura[]) {
    if (!ids.length) return;
    const rows = await this.prisma.$queryRaw<Array<{ id: string; estado: string | null; limite: string | null }>>`
      SELECT i.id, d.dados->'status'->>'work_state_text' AS estado, d.dados->'limits'->>'active_power_pct' AS limite
        FROM unnest(${ids}::text[]) AS i(id)
        JOIN LATERAL (SELECT dados FROM equipamentos_dados x
                       WHERE x.equipamento_id = i.id::bpchar AND x.timestamp_dados > (now() AT TIME ZONE 'UTC') - interval '10 minutes'
                       ORDER BY x.timestamp_dados DESC LIMIT 1) d ON true`;
    for (const r of rows) {
      const e = estadosDoInversor(r.estado, r.limite);
      for (const [codigo, v, frase] of [['est_gerando', e.gerando, 'Inversor gerando'], ['est_parado', e.parado, 'Inversor parado'], ['est_limitado', e.limitado, 'Inversor com potência limitada']] as const) {
        out.push({ equipamento_id: r.id, codigo, valor: v === null ? null : String(v), avisa: v === true, frase, origem: 'sistema' });
      }
    }
  }

  private async carregadores(ids: string[], out: Leitura[]) {
    if (!ids.length) return;
    const rows = await this.prisma.$queryRaw<Array<{ id: string; status: string | null }>>`
      SELECT TRIM(equipamento_id) AS id, status FROM ocpp_charge_points WHERE TRIM(equipamento_id) = ANY(${ids}::text[]) AND conectado`;
    const FRASE: Record<string, string> = {
      est_disponivel: 'Carregador disponível', est_conectado: 'Veículo conectado', est_carregando: 'Carregando', est_pausada: 'Recarga pausada',
      est_finalizada: 'Recarga finalizada', est_indisponivel: 'Carregador indisponível',
    };
    for (const r of rows) {
      if (!r.status) continue;
      const agora = estadoDoStatus(r.status);
      for (const [codigo, estado] of Object.entries(DO_CARREGADOR)) {
        out.push({ equipamento_id: r.id, codigo, valor: String(agora === estado), avisa: agora === estado, frase: FRASE[codigo], origem: 'sistema' });
      }
    }
  }

  private async postos(ids: string[], agora: Date, out: Leitura[]) {
    for (const id of ids) {
      const posto = await this.ssu.postoEm(id, agora).catch(() => null);
      out.push({ equipamento_id: id, codigo: 'est_posto_tarifario', valor: posto, avisa: !!posto, frase: `Posto tarifário: ${POSTO[posto ?? ''] ?? posto}`, origem: 'sistema' });
    }
  }
}
