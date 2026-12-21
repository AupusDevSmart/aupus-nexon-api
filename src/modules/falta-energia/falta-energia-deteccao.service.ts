import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService } from '@/core';
import { novoId26 } from '@/core/common/cliente-info';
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
}

/**
 * Detecção de falta de energia / falta de fase / DJ caído por unidade (falta_energia_regra_unidade).
 * Modo 'registrar': só grava em falta_energia_deteccoes (aparece no Histórico para a Aupus).
 * Não abre chamado, não chama o robô da Equatorial, não notifica ninguém.
 */
@Injectable()
export class FaltaEnergiaDeteccaoService {
  private readonly logger = new Logger(FaltaEnergiaDeteccaoService.name);
  private rodando = false;
  private pendentes = new Map<string, { tipo: TipoDeteccao; desde: number } | null>();

  constructor(private readonly prisma: PrismaService) {}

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
       WHERE TRIM(e.unidade_id) = ${r.unidade_id} AND e.deleted_at IS NULL`;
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
    }
    if (c.confirmado && !abertas.some((a) => a.tipo === c.confirmado)) {
      await this.prisma.$executeRaw`
        INSERT INTO falta_energia_deteccoes (id, unidade_id, tipo, modo, inicio_em, detalhes)
        VALUES (${novoId26()}, ${r.unidade_id}, ${c.confirmado}, ${r.modo}, ${new Date(c.desde!)}, ${JSON.stringify(res.detalhes)}::jsonb)`;
      this.logger.warn(`[deteccao] ${r.unidade_id}: ${c.confirmado} detectado (modo ${r.modo}; nada é enviado)`);
    }
  }
}
