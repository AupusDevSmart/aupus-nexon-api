import { Injectable } from '@nestjs/common';
import { PrismaService } from '@/core';
import { CAP_POTENCIA_GLITCH_KW, diaLocal, somarDias } from './agregado-diario';
import { AgregadoDiarioService } from './agregado-diario.service';
import {
  KW_FLUXO_SQL,
  LACUNA_MAX_S,
  PASSO_FLUXO_S,
  diasDoPeriodo,
  janelaUtc,
  montarFluxo,
  montarFluxoDias,
  type BaldeFluxo,
  type PeriodoFluxo,
} from './fluxo-energia';

/**
 * Gráfico do DJ (NEXON-219): `GET /equipamentos-dados/:id/fluxo`. `:id` = medidor do DJ (PM) ou o relé.
 * Dia: baldes de 5 min com a potência média (consumida/injetada) e a energia integrada (cada leitura vale
 * até a próxima, no máximo 5 min), direto de `equipamentos_dados`. Semana/mês: kWh por dia do resumo diário
 * (`AgregadoDiarioService.fluxoPorDia`, ADR 0003), com a mesma integração — o total do dia bate com a barra
 * do mesmo dia na semana/mês.
 */
@Injectable()
export class FluxoEnergiaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agregado: AgregadoDiarioService,
  ) {}

  async fluxo(id: string, periodo: PeriodoFluxo, data: string) {
    if (periodo !== 'dia') {
      const { inicio, fim } = diasDoPeriodo(periodo, data);
      // Dias futuros não são consultados (vêm null).
      const amanha = somarDias(diaLocal(new Date()), 1);
      const depoisDoFim = somarDias(fim, 1);
      const medidos = await this.agregado.fluxoPorDia(id, inicio, depoisDoFim < amanha ? depoisDoFim : amanha);
      return { equipamento_id: id, ...montarFluxoDias(periodo, data, medidos) };
    }

    const { de, ate } = janelaUtc(periodo, data);
    // Lê 5 min além da meia-noite só para a última leitura do dia ter a seguinte (mesma conta do resumo diário).
    const baldes = await this.prisma.$queryRaw<BaldeFluxo[]>`
      WITH l AS (
        SELECT timestamp_dados AS ts, ${KW_FLUXO_SQL} AS kw
        FROM equipamentos_dados
        WHERE equipamento_id = ANY(${[id]}::bpchar[])
          AND timestamp_dados >= ${de}::timestamp
          AND timestamp_dados < ${ate}::timestamp + interval '5 minutes'
          AND (potencia_ativa_kw IS NULL OR ABS(potencia_ativa_kw) < ${CAP_POTENCIA_GLITCH_KW})
      ), h AS (
        SELECT ts, kw,
               LEAST(EXTRACT(EPOCH FROM (LEAD(ts) OVER (ORDER BY ts) - ts)), ${LACUNA_MAX_S}) / 3600.0 AS dt
        FROM l WHERE kw IS NOT NULL
      )
      SELECT (FLOOR(EXTRACT(EPOCH FROM ts) / ${PASSO_FLUXO_S}) * ${PASSO_FLUXO_S})::float8 AS b,
             AVG(GREATEST(kw, 0))::float8 AS consumida_kw,
             AVG(GREATEST(-kw, 0))::float8 AS injetada_kw,
             COALESCE(SUM(GREATEST(kw, 0) * dt), 0)::float8 AS consumida_kwh,
             COALESCE(SUM(GREATEST(-kw, 0) * dt), 0)::float8 AS injetada_kwh
      FROM h
      WHERE ts < ${ate}::timestamp
      GROUP BY 1
      ORDER BY 1`;
    return { equipamento_id: id, ...montarFluxo(periodo, data, baldes) };
  }
}
