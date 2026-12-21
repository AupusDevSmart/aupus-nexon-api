import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@/core';
import { INTERVALO_H, INTERVALO_MS, potenciaEsperadaKw } from '../geracao-analise/geracao-calculo';
import { GeracaoConfigService } from '../geracao-analise/geracao-config.service';
import { IrradianciaService } from '../geracao-analise/irradiancia/irradiancia.service';
import { diaLocal } from '../geracao-analise/geracao-datas';

/** Abaixo disso o cálculo do esperado erra demais (nascer e pôr do sol). */
const IRRADIANCIA_MINIMA = 200;
/** O satélite publica com até 3 h de atraso: a hora avaliada pode ser a última disponível, não a corrente. */
const ATRASO_MAXIMO_MS = 4 * 3_600_000;
const VALIDADE_MS = 10 * 60_000;

/** Última hora fechada (4 intervalos seguidos de 15 min), toda com sol suficiente; senão null. */
export function horaAvaliada(irradiancia: Map<number, number>, agora: number): number[] | null {
  const fechados = [...irradiancia.keys()].filter((t) => t + INTERVALO_MS <= agora && agora - t <= ATRASO_MAXIMO_MS).sort((x, y) => x - y).slice(-4);
  if (fechados.length < 4 || fechados[3] - fechados[0] !== 3 * INTERVALO_MS) return null;
  return fechados.every((t) => irradiancia.get(t)! >= IRRADIANCIA_MINIMA) ? fechados : null;
}

/** kWp do inversor: o da usina rateado pela potência AC (o cadastro não tem kWp por inversor). */
export function kwpDoInversor(kwpUsina: number | null, inversores: Array<{ id: string; potenciaKw: number | null }>, id: string): number | null {
  const eu = inversores.find((i) => i.id === id);
  if (!kwpUsina || !eu) return null;
  if (inversores.length === 1) return kwpUsina;
  if (!inversores.every((i) => i.potenciaKw)) return null;
  return (kwpUsina * eu.potenciaKw!) / inversores.reduce((s, i) => s + i.potenciaKw!, 0);
}

/**
 * NEXON-250 — energia gerada ÷ esperada do inversor na última hora, em %. Mesma conta da análise de
 * geração (NEXON-16). null = sem fonte de irradiância, sem kWp, com pouco sol ou sem leitura.
 */
@Injectable()
export class GeracaoEsperadaService {
  private readonly logger = new Logger(GeracaoEsperadaService.name);
  private readonly cache = new Map<string, { em: number; pct: number | null }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: GeracaoConfigService,
    private readonly irradiancia: IrradianciaService,
  ) {}

  async percentual(inversorId: string, agora = Date.now()): Promise<number | null> {
    const c = this.cache.get(inversorId);
    if (c && agora - c.em < VALIDADE_MS) return c.pct;
    const pct = await this.calcular(inversorId, agora).catch((e) => {
      this.logger.warn(`${inversorId}: ${(e as Error).message}`);
      return null;
    });
    this.cache.set(inversorId, { em: agora, pct });
    return pct;
  }

  private async calcular(id: string, agora: number): Promise<number | null> {
    const [e] = await this.prisma.$queryRaw<Array<{ unidade: string | null }>>`
      SELECT TRIM(unidade_id) AS unidade FROM equipamentos WHERE id = ${id}::bpchar AND deleted_at IS NULL`;
    if (!e?.unidade) return null;
    const ctx = await this.config.contexto(e.unidade);
    const kwp = kwpDoInversor(ctx.config.kwpDc, ctx.inversores, id);
    if (ctx.config.fonte === 'nenhuma' || !kwp) return null;
    const hoje = diaLocal(new Date(agora));
    const g = await this.irradiancia.observada(ctx, hoje, hoje, new Date(agora));
    const hora = horaAvaliada(g, agora);
    if (!hora) return null;
    const esperado = hora.reduce((s, t) => s + potenciaEsperadaKw(kwp, g.get(t)!, ctx.config.fatorDesempenho) * INTERVALO_H, 0);
    const [r] = await this.prisma.$queryRaw<Array<{ kw: number | null }>>`
      SELECT AVG(GREATEST(potencia_ativa_kw, 0))::float8 AS kw FROM equipamentos_dados
       WHERE equipamento_id = ${id}::bpchar AND potencia_ativa_kw IS NOT NULL
         AND timestamp_dados >= ${new Date(hora[0])} AND timestamp_dados < ${new Date(hora[3] + INTERVALO_MS)}`;
    // Sem leitura na hora é Sem comunicação, não geração baixa.
    return r?.kw == null || !(esperado > 0) ? null : (r.kw / esperado) * 100;
  }
}
