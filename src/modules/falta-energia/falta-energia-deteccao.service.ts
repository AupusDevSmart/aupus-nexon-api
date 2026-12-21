import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService } from '@/core';
import { novoId26 } from '@/core/common/cliente-info';
import { FaltaEnergiaService } from './falta-energia.service';
import {
  avaliar,
  confirmar,
  horaBrasilia,
  lerInversor,
  type CfgDeteccao,
  type LeituraInversor,
  type TipoDeteccao,
} from './falta-energia-deteccao.regras';

/** Leitura de inversor mais velha que isso não conta (publicam a cada ~1 min). */
const LEITURA_MAX_S = 180;
/** TON sem mensagem há mais que isso = sem comunicação (não decide nada). */
const TON_MAX_S = 180;

interface Regra extends CfgDeteccao {
  unidade_id: string;
  ton_id: string;
  bi: string;
  confirmar_s: number;
  modo: 'registrar' | 'ativo';
  inversor_ids: string[] | null;
}

/**
 * Detecção de falta de energia / falta de fase / DJ caído por unidade (falta_energia_regra_unidade).
 * Modo 'registrar': só grava em falta_energia_deteccoes (aparece no Histórico para a Aupus).
 * Não abre chamado nem chama o robô da Equatorial.
 */
@Injectable()
export class FaltaEnergiaDeteccaoService {
  private readonly logger = new Logger(FaltaEnergiaDeteccaoService.name);
  private rodando = false;
  private pendentes = new Map<string, { tipo: TipoDeteccao; desde: number } | null>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly falta: FaltaEnergiaService,
  ) {}

  @Interval(15_000)
  async tick() {
    if (this.rodando) return;
    this.rodando = true;
    try {
      const regras = await this.prisma.$queryRaw<any[]>`SELECT * FROM falta_energia_regra_unidade`.catch(() => [] as any[]);
      for (const r of regras) {
        try {
          await this.avaliarUnidade({
            unidade_id: String(r.unidade_id).trim(),
            ton_id: String(r.ton_id).trim(),
            bi: r.bi,
            bi_ok_valor: Number(r.bi_ok_valor),
            tensao_nominal_v: Number(r.tensao_nominal_v),
            fase_ok_pct: Number(r.fase_ok_pct),
            fase_baixa_pct: Number(r.fase_baixa_pct),
            sem_tensao_pct: Number(r.sem_tensao_pct),
            dia_inicio_h: Number(r.dia_inicio_h),
            dia_fim_h: Number(r.dia_fim_h),
            confirmar_s: Number(r.confirmar_s),
            modo: r.modo,
            inversor_ids: Array.isArray(r.inversor_ids) && r.inversor_ids.length ? r.inversor_ids.map((x: string) => x.trim()) : null,
          });
        } catch (e) {
          this.logger.warn(`[deteccao] unidade ${r.unidade_id}: ${(e as Error).message}`);
        }
      }
    } finally {
      this.rodando = false;
    }
  }

  private async avaliarUnidade(r: Regra) {
    const agora = new Date();
    const [ton] = await this.prisma.$queryRaw<Array<{ last_seen: Date | null; bi: string | null }>>`
      SELECT (SELECT MAX(o.last_seen) FROM iot_dispositivos_online o WHERE UPPER(TRIM(o.mac_address)) = UPPER(TRIM(e.mac_address))) AS last_seen,
             (SELECT s.inputs->>${r.bi} FROM equipamento_io_estado s WHERE TRIM(s.equipamento_id) = TRIM(e.id)) AS bi
        FROM equipamentos e WHERE TRIM(e.id) = ${r.ton_id}`;
    // last_seen é gravado em UTC sem fuso: o driver devolve como se fosse UTC.
    const tonViva = !!ton?.last_seen && agora.getTime() - new Date(ton.last_seen).getTime() <= TON_MAX_S * 1000;
    const biBruto = ton?.bi;
    const bi = biBruto === null || biBruto === undefined || biBruto === '' ? null : Number(biBruto) ? 1 : 0;

    const limite = new Date(agora.getTime() - LEITURA_MAX_S * 1000);
    const invs = await this.prisma.$queryRaw<Array<{ nome: string; dados: any }>>`
      SELECT e.nome, d.dados
        FROM equipamentos e
        JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id AND t.codigo = 'INVERSOR'
        JOIN LATERAL (
          SELECT dados FROM equipamentos_dados x
           WHERE x.equipamento_id = e.id AND x.fonte = 'MQTT' AND x.timestamp_dados >= ${limite}
           ORDER BY x.timestamp_dados DESC LIMIT 1
        ) d ON true
       WHERE TRIM(e.unidade_id) = ${r.unidade_id} AND e.deleted_at IS NULL
         AND (${r.inversor_ids}::text[] IS NULL OR TRIM(e.id) = ANY(${r.inversor_ids}::text[]))`;
    const inversores: LeituraInversor[] = invs.map((i) => lerInversor(i.nome, i.dados));

    const res = avaliar({ bi, tonViva, inversores, horaBrasilia: horaBrasilia(agora) }, r);
    if (res.indeterminado) return; // não abre nem fecha nada sem saber

    const c = confirmar(this.pendentes.get(r.unidade_id) ?? null, res.tipo, agora.getTime(), r.confirmar_s);
    this.pendentes.set(r.unidade_id, c.pendente);

    const abertas = await this.prisma.$queryRaw<Array<{ id: string; tipo: TipoDeteccao }>>`
      SELECT TRIM(id) AS id, tipo FROM falta_energia_deteccoes WHERE TRIM(unidade_id) = ${r.unidade_id} AND fim_em IS NULL`;
    // Fecha o que não vale mais (normalizou ou virou outro tipo já confirmado).
    for (const a of abertas) {
      if (res.tipo === a.tipo) continue;
      if (res.tipo && !c.confirmado) continue; // outro tipo ainda confirmando: mantém o atual
      await this.prisma.$executeRaw`
        UPDATE falta_energia_deteccoes SET fim_em = ${agora},
               detalhes = COALESCE(detalhes, '{}'::jsonb) || jsonb_build_object('ao_fechar', ${JSON.stringify(res.detalhes)}::jsonb)
         WHERE TRIM(id) = ${a.id} AND fim_em IS NULL`;
      this.logger.log(`[deteccao] ${r.unidade_id}: ${a.tipo} encerrado`);
      await this.aoEncerrar(r, a.tipo, agora);
    }
    if (c.confirmado && !abertas.some((a) => a.tipo === c.confirmado)) {
      const id = novoId26();
      const inicio = new Date(c.desde!);
      await this.prisma.$executeRaw`
        INSERT INTO falta_energia_deteccoes (id, unidade_id, tipo, modo, inicio_em, detalhes)
        VALUES (${id}, ${r.unidade_id}, ${c.confirmado}, ${r.modo}, ${inicio}, ${JSON.stringify(res.detalhes)}::jsonb)`;
      this.logger.warn(`[deteccao] ${r.unidade_id}: ${c.confirmado} detectado (modo ${r.modo})`);
      await this.aoDetectar(r, c.confirmado, inicio);
    }
  }

  // ---------------------------------------------------------------------------
  // Reclamação na concessionária (só modo 'ativo'). O aviso às pessoas sai de Configurações ›
  // Notificações (AvisosService, NEXON-247), que lê estas detecções pelo Histórico de eventos.
  // ---------------------------------------------------------------------------

  private async aoDetectar(r: Regra, tipo: TipoDeteccao, inicio: Date) {
    // Reclamação na concessionária: o fluxo já existente (falta_energia_eventos → robô da Equatorial).
    if (r.modo === 'ativo' && tipo !== 'DJ_CAIDO') {
      await this.falta.receberDaTon(r.ton_id, { evento: 'falta', ts: Math.floor(inicio.getTime() / 1000), origem: `deteccao:${tipo}` });
    }
  }

  private async aoEncerrar(r: Regra, tipo: TipoDeteccao, fim: Date) {
    if (r.modo === 'ativo' && tipo !== 'DJ_CAIDO') {
      await this.falta.receberDaTon(r.ton_id, { evento: 'retorno', ts: Math.floor(fim.getTime() / 1000), origem: `deteccao:${tipo}` });
    }
  }

  // ---------------------------------------------------------------------------
  // Configuração pela tela (pontos que disparam)
  // ---------------------------------------------------------------------------

  /** Unidades das plantas com TONs (entradas), inversores e a configuração atual. */
  async opcoes(plantaIds: string[]) {
    const unidades = await this.prisma.$queryRaw<Array<{ id: string; nome: string; planta: string }>>`
      SELECT TRIM(u.id) AS id, TRIM(u.nome) AS nome, TRIM(p.nome) AS planta
        FROM unidades u JOIN plantas p ON p.id = u.planta_id
       WHERE TRIM(u.planta_id) = ANY(${plantaIds}::text[]) AND u.deleted_at IS NULL
       ORDER BY p.nome, u.nome`;
    if (!unidades.length) return [];
    const ids = unidades.map((u) => u.id);
    const [eqs, regras] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string; nome: string; unidade_id: string; codigo: string; entradas: string[] | null }>>`
        SELECT TRIM(e.id) AS id, TRIM(e.nome) AS nome, TRIM(e.unidade_id) AS unidade_id, TRIM(t.codigo) AS codigo,
               (SELECT array_agg(k ORDER BY k) FROM equipamento_io_estado s, jsonb_object_keys(COALESCE(s.inputs, '{}'::jsonb)) k
                 WHERE TRIM(s.equipamento_id) = TRIM(e.id)) AS entradas
          FROM equipamentos e JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id
         WHERE TRIM(e.unidade_id) = ANY(${ids}::text[]) AND e.deleted_at IS NULL
           AND (t.codigo = 'INVERSOR' OR t.codigo LIKE 'TON%')
         ORDER BY e.nome`,
      this.prisma.$queryRaw<any[]>`SELECT * FROM falta_energia_regra_unidade WHERE unidade_id = ANY(${ids}::text[])`,
    ]);
    return unidades.map((u) => {
      const g = regras.find((x) => String(x.unidade_id).trim() === u.id);
      return {
        unidade_id: u.id,
        unidade: u.nome,
        planta: u.planta,
        tons: eqs.filter((e) => e.unidade_id === u.id && e.codigo.startsWith('TON')).map((e) => ({
          id: e.id,
          nome: e.nome,
          entradas: e.entradas?.length ? e.entradas : ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8'],
        })),
        inversores: eqs.filter((e) => e.unidade_id === u.id && e.codigo === 'INVERSOR').map((e) => ({ id: e.id, nome: e.nome })),
        config: g
          ? {
              ton_id: String(g.ton_id).trim(),
              bi: g.bi,
              bi_ok_valor: Number(g.bi_ok_valor),
              inversor_ids: Array.isArray(g.inversor_ids) && g.inversor_ids.length ? g.inversor_ids.map((x: string) => x.trim()) : null,
              reclamar_concessionaria: g.modo === 'ativo',
            }
          : null,
      };
    });
  }

  /** Salva (ou remove, com `d` nulo) os pontos da unidade. Configurada pela tela = avisa as pessoas. */
  async salvar(
    unidadeId: string,
    d: { ton_id: string; bi: string; bi_ok_valor: number; inversor_ids: string[] | null; reclamar_concessionaria: boolean } | null,
  ) {
    if (!d) {
      await this.prisma.$executeRaw`DELETE FROM falta_energia_regra_unidade WHERE unidade_id = ${unidadeId}`;
      this.pendentes.delete(unidadeId);
      return { ok: true, removido: true };
    }
    // TON e inversores têm que ser da própria unidade.
    const daUnidade = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT TRIM(id) AS id FROM equipamentos
       WHERE TRIM(unidade_id) = ${unidadeId} AND deleted_at IS NULL
         AND TRIM(id) = ANY(${[d.ton_id, ...(d.inversor_ids ?? [])]}::text[])`;
    const ok = new Set(daUnidade.map((x) => x.id));
    if (!ok.has(d.ton_id) || (d.inversor_ids ?? []).some((i) => !ok.has(i))) {
      throw new BadRequestException('TON e inversores precisam ser desta unidade.');
    }
    const modo = d.reclamar_concessionaria ? 'ativo' : 'registrar';
    const inv = d.inversor_ids?.length ? d.inversor_ids : null;
    await this.prisma.$executeRaw`
      INSERT INTO falta_energia_regra_unidade (unidade_id, ton_id, bi, bi_ok_valor, inversor_ids, modo, notificar)
      VALUES (${unidadeId}, ${d.ton_id}, ${d.bi}, ${d.bi_ok_valor}, ${inv}::text[], ${modo}, true)
      ON CONFLICT (unidade_id) DO UPDATE SET ton_id = EXCLUDED.ton_id, bi = EXCLUDED.bi, bi_ok_valor = EXCLUDED.bi_ok_valor,
        inversor_ids = EXCLUDED.inversor_ids, modo = EXCLUDED.modo, notificar = true, updated_at = now()`;
    return { ok: true };
  }
}
