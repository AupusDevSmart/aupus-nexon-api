import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService } from '@/core';
import {
  CAP_POTENCIA_GLITCH_KW,
  diaLocal,
  diasEntre,
  dividirIntervalo,
  faltantes,
  escolherEnergiaDia,
  inicioDoDiaUtcSql,
  montarEnergiaPeriodo,
  somarDias,
  type EnergiaDia,
  type LinhaDia,
  type MedidasEnergiaDia,
} from './agregado-diario';
import { CATEGORIA_FLUXO, type FluxoEnergia } from '@/shared/util/categoria-fluxo.backend';

/**
 * Resumo diário por equipamento (energia, potência média, leituras) para os gráficos
 * de mês e ano do sinóptico.
 *
 * Sem ele, cada clique em Mês/Ano relia o período inteiro de `equipamentos_dados`
 * (5,6 GB, linha de ~1,2 KB com o JSON): 15–60 s com o cache de 128 MB do Postgres.
 * Dia fechado não muda, então é calculado uma vez e guardado em `equipamentos_dados_dia`;
 * ontem e hoje são calculados na hora. Leitura que chega atrasada (gateway que estava
 * offline) apaga o dia guardado na varredura de 5 em 5 min e ele é recalculado no
 * próximo pedido. DDL em db/manual-migrations/2026-10-20d_equipamentos_dados_dia.sql.
 */
@Injectable()
export class AgregadoDiarioService {
  private readonly logger = new Logger(AgregadoDiarioService.name);
  private semTabela = false;

  constructor(private readonly prisma: PrismaService) {}

  /** Uma linha por equipamento × dia com leitura, dias locais em [inicio, fim). */
  async porDia(ids: string[], inicio: string, fim: string): Promise<LinhaDia[]> {
    if (!ids.length || inicio >= fim) return [];
    const { fechado, vivo } = dividirIntervalo(inicio, fim, diaLocal(new Date()));
    const linhas: LinhaDia[] = [];
    if (fechado) linhas.push(...(await this.fechados(ids, fechado.inicio, fechado.fim)));
    if (vivo) linhas.push(...(await this.calcular(ids, vivo.inicio, vivo.fim)));
    return linhas.filter((l) => l.num_leituras > 0).sort((a, b) => a.dia.localeCompare(b.dia));
  }

  /**
   * Energia de um dia local de UM equipamento (campo Energia do card expandido nos apps, NEXON-189).
   * Inversor: contador total (energiaInversores). Disjuntor/medidor: registrador `phf`/`phr` do medidor;
   * sem ele, integral da potência (estimado). Lacuna entre leituras conta no máximo 5 min, para gateway
   * fora do ar não virar energia.
   */
  async energiaDoDia(id: string, dia: string): Promise<EnergiaDia & { equipamento_id: string; dia: string }> {
    const ini = inicioDoDiaUtcSql(dia);
    const fim = inicioDoDiaUtcSql(somarDias(dia, 1));
    const ids = [id];
    const inv = await this.energiaInversores(ids, ini, fim);
    const doDia = inv.find((i) => i.dia === dia);
    const [m] = await this.prisma.$queryRaw<MedidasEnergiaDia[]>`
      WITH l AS (
        SELECT timestamp_dados AS ts, potencia_ativa_kw AS pot,
               CASE WHEN dados->>'phf' ~ '^[0-9]+([.][0-9]+)?$' THEN NULLIF((dados->>'phf')::numeric, 0) END AS phf,
               CASE WHEN dados->>'phr' ~ '^[0-9]+([.][0-9]+)?$' THEN NULLIF((dados->>'phr')::numeric, 0) END AS phr
        FROM equipamentos_dados
        WHERE equipamento_id = ANY(${ids}::bpchar[])
          AND timestamp_dados >= ${ini}::timestamp - interval '2 days'
          AND timestamp_dados < ${fim}::timestamp
          AND (potencia_ativa_kw IS NULL OR potencia_ativa_kw < ${CAP_POTENCIA_GLITCH_KW})
      ), h AS (
        SELECT *, LEAST(EXTRACT(EPOCH FROM (LEAD(ts) OVER (ORDER BY ts) - ts)), 300) / 3600 AS dt
        FROM l WHERE ts >= ${ini}::timestamp
      )
      SELECT
        (SELECT COUNT(*) FROM h)::int AS num_leituras,
        (SELECT MAX(phf) FROM h)::float8 AS phf_fim,
        (SELECT MAX(phf) FROM l WHERE ts < ${ini}::timestamp)::float8 AS phf_antes,
        (SELECT MIN(phf) FROM h)::float8 AS phf_inicio,
        (SELECT MAX(phr) FROM h)::float8 AS phr_fim,
        (SELECT MAX(phr) FROM l WHERE ts < ${ini}::timestamp)::float8 AS phr_antes,
        (SELECT MIN(phr) FROM h)::float8 AS phr_inicio,
        (SELECT SUM(GREATEST(pot, 0) * dt) FILTER (WHERE pot IS NOT NULL) FROM h)::float8 AS integral_import,
        (SELECT SUM(GREATEST(-pot, 0) * dt) FILTER (WHERE pot IS NOT NULL) FROM h)::float8 AS integral_export,
        (SELECT MAX(ABS(pot)) FROM h)::float8 AS pot_max_kw`;
    if (doDia) {
      return {
        equipamento_id: id, dia, energia_kwh: doDia.energia, exportado_kwh: null,
        estimado: false, fonte: 'contador', num_leituras: Number(m?.num_leituras) || 0,
      };
    }
    return { equipamento_id: id, dia, ...escolherEnergiaDia(m) };
  }

  /**
   * Energia de cada dia local em [inicio, fim) de UM equipamento (barras de Semana/Mês do modal do
   * equipamento nos apps, NEXON-190). Mesma regra do `energiaDoDia`, numa consulta só: o "antes" de cada dia é
   * o maior registrador dos dias anteriores da janela (que começa 2 dias antes do período).
   */
  async energiaPorPeriodo(id: string, inicio: string, fim: string): Promise<Array<EnergiaDia & { dia: string }>> {
    const ini = inicioDoDiaUtcSql(inicio);
    const ate = inicioDoDiaUtcSql(fim);
    const ids = [id];
    const inv = await this.energiaInversores(ids, ini, ate);
    const medidas = await this.prisma.$queryRaw<Array<MedidasEnergiaDia & { dia: string }>>`
      WITH l AS (
        SELECT timestamp_dados AS ts, potencia_ativa_kw AS pot,
               (timestamp_dados - interval '3 hours')::date AS dia,
               CASE WHEN dados->>'phf' ~ '^[0-9]+([.][0-9]+)?$' THEN NULLIF((dados->>'phf')::numeric, 0) END AS phf,
               CASE WHEN dados->>'phr' ~ '^[0-9]+([.][0-9]+)?$' THEN NULLIF((dados->>'phr')::numeric, 0) END AS phr
        FROM equipamentos_dados
        WHERE equipamento_id = ANY(${ids}::bpchar[])
          AND timestamp_dados >= ${ini}::timestamp - interval '2 days'
          AND timestamp_dados < ${ate}::timestamp
          AND (potencia_ativa_kw IS NULL OR potencia_ativa_kw < ${CAP_POTENCIA_GLITCH_KW})
      ), h AS (
        SELECT *, LEAST(EXTRACT(EPOCH FROM (LEAD(ts) OVER (ORDER BY ts) - ts)), 300) / 3600 AS dt FROM l
      ), d AS (
        SELECT dia, COUNT(*)::int AS num_leituras,
               MAX(phf) AS phf_fim, MIN(phf) AS phf_inicio, MAX(phr) AS phr_fim, MIN(phr) AS phr_inicio,
               SUM(GREATEST(pot, 0) * dt) FILTER (WHERE pot IS NOT NULL AND dt IS NOT NULL) AS integral_import,
               SUM(GREATEST(-pot, 0) * dt) FILTER (WHERE pot IS NOT NULL AND dt IS NOT NULL) AS integral_export,
               MAX(ABS(pot)) AS pot_max_kw
        FROM h GROUP BY dia
      )
      SELECT dia::text AS dia, num_leituras,
             phf_fim::float8, phf_inicio::float8, phr_fim::float8, phr_inicio::float8,
             (MAX(phf_fim) OVER (ORDER BY dia ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING))::float8 AS phf_antes,
             (MAX(phr_fim) OVER (ORDER BY dia ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING))::float8 AS phr_antes,
             integral_import::float8, integral_export::float8, pot_max_kw::float8
      FROM d ORDER BY dia`;
    return montarEnergiaPeriodo(diasEntre(inicio, fim), medidas, inv);
  }

  /** Fluxo de energia do equipamento pela categoria (CONSUMO = carga; BIDIRECIONAL = importa e exporta). */
  async fluxoDe(id: string): Promise<FluxoEnergia | null> {
    const eq = await this.prisma.equipamentos.findFirst({
      where: { id, deleted_at: null },
      select: { tipo_equipamento_rel: { select: { categoria: { select: { nome: true } } } } },
    });
    const nome = eq?.tipo_equipamento_rel?.categoria?.nome;
    return (nome && CATEGORIA_FLUXO[nome]) || null;
  }

  private async fechados(ids: string[], inicio: string, fim: string): Promise<LinhaDia[]> {
    if (this.semTabela) return this.calcular(ids, inicio, fim);
    let guardadas: LinhaDia[];
    try {
      guardadas = await this.prisma.$queryRaw<LinhaDia[]>`
        SELECT dia::text AS dia, equipamento_id, energia_kwh AS energia_total,
               potencia_media_kw AS potencia_media, num_leituras
        FROM equipamentos_dados_dia
        WHERE equipamento_id = ANY(${ids}::bpchar[]) AND dia >= ${inicio}::date AND dia < ${fim}::date`;
    } catch (e: any) {
      // Tabela ainda não criada (SQL manual não rodou): segue calculando tudo na hora.
      if (String(e?.message ?? '').includes('equipamentos_dados_dia')) this.semTabela = true;
      this.logger.warn(`Resumo diário indisponível, calculando na hora: ${e?.message ?? e}`);
      return this.calcular(ids, inicio, fim);
    }

    const { porEquipamento, intervalo } = faltantes(ids, diasEntre(inicio, fim), guardadas);
    if (!intervalo) return guardadas;

    const idsFaltando = [...porEquipamento.keys()];
    const calculadas = await this.calcular(idsFaltando, intervalo.inicio, intervalo.fim);
    const porChave = new Map(calculadas.map((c) => [`${c.equipamento_id.trim()}|${c.dia}`, c]));
    // Guarda também o dia sem leitura (num_leituras 0): sem isso ele seria recalculado
    // a cada pedido.
    const novas: LinhaDia[] = [];
    for (const [id, dias] of porEquipamento) {
      for (const dia of dias) {
        novas.push(
          porChave.get(`${id}|${dia}`) ?? { dia, equipamento_id: id, energia_total: null, potencia_media: null, num_leituras: 0 },
        );
      }
    }
    await this.guardar(novas);
    return [...guardadas, ...novas];
  }

  /**
   * Energia do dia por equipamento, direto das leituras. Mesma regra do gráfico do dia:
   * inversor = contador total (energiaInversores); medidor só com potência = média × horas cobertas; senão
   * soma de energia_kwh. Dia local = (UTC → America/Sao_Paulo); o
   * `timestamp_dados AT TIME ZONE 'America/Sao_Paulo'` antigo tratava o UTC como hora local
   * e jogava as leituras das 21h–24h no dia seguinte.
   */
  private async calcular(ids: string[], inicio: string, fim: string): Promise<LinhaDia[]> {
    const linhas = await this.prisma.$queryRaw<LinhaDia[]>`
      SELECT
        ((timestamp_dados AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo')::date::text AS dia,
        equipamento_id,
        (CASE
          WHEN COUNT(dados->'energy'->>'daily_yield') >= 1
          THEN MAX((dados->'energy'->>'daily_yield')::numeric)
          WHEN COUNT(energia_kwh) < COUNT(*) / 2 AND COUNT(potencia_ativa_kw) > 0
          THEN AVG(potencia_ativa_kw) * EXTRACT(EPOCH FROM (MAX(timestamp_dados) - MIN(timestamp_dados))) / 3600
          ELSE SUM(energia_kwh)
        END)::float8 AS energia_total,
        AVG(potencia_ativa_kw)::float8 AS potencia_media,
        COUNT(*)::int AS num_leituras
      FROM equipamentos_dados
      WHERE equipamento_id = ANY(${ids}::bpchar[])
        AND timestamp_dados >= ${inicioDoDiaUtcSql(inicio)}::timestamp
        AND timestamp_dados < ${inicioDoDiaUtcSql(fim)}::timestamp
        AND (potencia_ativa_kw IS NULL OR potencia_ativa_kw < ${CAP_POTENCIA_GLITCH_KW})
      GROUP BY 1, 2`;
    // Inversor: energia pelo contador total (ver energiaInversores), não MAX(daily_yield).
    const inv = await this.energiaInversores(ids, inicioDoDiaUtcSql(inicio), inicioDoDiaUtcSql(fim));
    const porChave = new Map(inv.map((i) => [`${i.equipamento_id}|${i.dia}`, i.energia]));
    return linhas.map((l) => {
      const equipamento_id = l.equipamento_id.trim();
      const e = porChave.get(`${equipamento_id}|${l.dia}`);
      return { ...l, equipamento_id, energia_total: e ?? l.energia_total };
    });
  }

  /**
   * Energia do INVERSOR por dia local, em [inicio, fim) (timestamps UTC 'YYYY-MM-DD HH:MM:SS').
   * Só devolve equipamentos com contador de energia (energy.total_yield / daily_yield).
   *
   * Fonte principal: contador TOTAL (vitalício, nunca zera) — energia do dia = maior total
   * do dia − maior total do dia anterior (o 1º dia compara com as leituras antes de
   * `inicio`, olhando até 2 dias para trás). Total 0 (reboot) é descartado.
   *
   * Por que não MAX(daily_yield): o contador diário zera na hora do relógio do inversor,
   * não à meia-noite de Brasília. Leitura das 00:00 com o total de ontem virava a geração
   * de hoje (UFV Aupus II 02/12: 1,99 MWh no lugar de 420 kWh); zeramento no meio do dia
   * perdia energia (UBS) ou contava em dobro (Prevest 01/12).
   *
   * Reserva (sem total, sem leitura anterior, ou total implausível — negativo ou acima de
   * 14 h × a maior potência do dia): soma dos acréscimos do contador diário, recomeçando a
   * cada zeramento CONFIRMADO (a leitura seguinte continua baixa; queda isolada = glitch).
   */
  async energiaInversores(
    ids: string[],
    inicio: string,
    fim: string,
  ): Promise<Array<{ equipamento_id: string; dia: string; energia: number }>> {
    if (!ids.length) return [];
    const linhas = await this.prisma.$queryRaw<Array<{ equipamento_id: string; dia: string; energia: number }>>`
      WITH l AS (
        SELECT equipamento_id AS eq, timestamp_dados AS ts,
               CASE WHEN timestamp_dados < ${inicio}::timestamp THEN NULL
                    ELSE ((timestamp_dados AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo')::date END AS dia,
               NULLIF((dados->'energy'->>'total_yield')::numeric, 0) AS tot,
               (dados->'energy'->>'daily_yield')::numeric AS dy,
               potencia_ativa_kw AS pot
        FROM equipamentos_dados
        WHERE equipamento_id = ANY(${ids}::bpchar[])
          AND timestamp_dados >= ${inicio}::timestamp - interval '2 days'
          AND timestamp_dados < ${fim}::timestamp
          AND (dados->'energy' ? 'daily_yield' OR dados->'energy' ? 'total_yield')
          AND (potencia_ativa_kw IS NULL OR potencia_ativa_kw < ${CAP_POTENCIA_GLITCH_KW})
      ), v AS (
        SELECT *, LAG(dy) OVER w AS dy_ant, LEAD(dy) OVER w AS dy_prox
        FROM l WINDOW w AS (PARTITION BY eq ORDER BY ts)
      ), r AS (
        SELECT *, (dy_ant IS NOT NULL AND dy < dy_ant AND COALESCE(dy_prox, dy) < dy_ant) AS zerou FROM v
      ), sg AS (
        SELECT *, SUM(zerou::int) OVER (PARTITION BY eq ORDER BY ts) AS seg FROM r
      ), inc AS (
        SELECT eq, dia, tot, pot, CASE
            WHEN dy IS NULL OR dy_ant IS NULL THEN 0
            WHEN zerou THEN dy
            ELSE GREATEST(dy - COALESCE(MAX(dy) OVER (PARTITION BY eq, seg ORDER BY ts
                   ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), dy), 0)
          END AS d_dy
        FROM sg
      ), dias AS (
        -- dia NULL = leituras antes de "inicio": só servem de base para o 1º dia
        SELECT eq, dia, SUM(d_dy) AS e_diario, MAX(tot) AS tot_max, MAX(pot) AS pot_max
        FROM inc GROUP BY eq, dia
      ), comp AS (
        SELECT *, tot_max - LAG(tot_max) OVER (PARTITION BY eq ORDER BY dia NULLS FIRST) AS e_total FROM dias
      )
      SELECT eq AS equipamento_id, dia::text AS dia,
        (CASE WHEN e_total IS NOT NULL AND e_total >= 0 AND e_total <= COALESCE(pot_max, 0) * 14 + 2
              THEN e_total ELSE e_diario END)::float8 AS energia
      FROM comp WHERE dia IS NOT NULL`;
    return linhas.map((l) => ({ ...l, equipamento_id: l.equipamento_id.trim(), energia: Number(l.energia) || 0 }));
  }

  private async guardar(linhas: LinhaDia[]): Promise<void> {
    if (!linhas.length) return;
    try {
      await this.prisma.$executeRaw`
        INSERT INTO equipamentos_dados_dia (equipamento_id, dia, energia_kwh, potencia_media_kw, num_leituras)
        SELECT equipamento_id, dia, energia_total, potencia_media, num_leituras
        FROM jsonb_to_recordset(${JSON.stringify(linhas)}::jsonb)
          AS x(equipamento_id char(26), dia date, energia_total float8, potencia_media float8, num_leituras int)
        ON CONFLICT (equipamento_id, dia) DO UPDATE SET
          energia_kwh = EXCLUDED.energia_kwh,
          potencia_media_kw = EXCLUDED.potencia_media_kw,
          num_leituras = EXCLUDED.num_leituras,
          calculado_em = now()`;
    } catch (e: any) {
      // Não guardar só faz o próximo pedido recalcular; a resposta já está pronta.
      this.logger.warn(`Falha ao guardar resumo diário: ${e?.message ?? e}`);
    }
  }

  /**
   * Leitura atrasada: apaga o dia guardado de quem recebeu leitura nova desde a última
   * varredura (pelo índice de created_at, só as linhas novas). A janela volta 5 min para
   * pegar inserção que estava em transação. Rodar em mais de uma instância é inofensivo.
   */
  @Interval(5 * 60_000)
  async invalidarAtrasadas(): Promise<void> {
    if (this.semTabela || process.env.AGREGADO_DIARIO_JOB === 'off') return;
    try {
      const n = await this.prisma.$executeRaw`
        WITH marca AS (
          SELECT ate FROM equipamentos_dados_dia_marca WHERE id = 1
        ), recentes AS (
          SELECT ed.equipamento_id, ed.timestamp_dados, ed.created_at
          FROM equipamentos_dados ed, marca
          WHERE ed.created_at > marca.ate - interval '5 minutes'
        ), apagados AS (
          DELETE FROM equipamentos_dados_dia d
          USING (SELECT DISTINCT equipamento_id,
                        ((timestamp_dados AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo')::date AS dia
                 FROM recentes) novos
          WHERE d.equipamento_id = novos.equipamento_id AND d.dia = novos.dia
        )
        UPDATE equipamentos_dados_dia_marca m
        SET ate = GREATEST(m.ate, COALESCE((SELECT MAX(created_at) FROM recentes), m.ate))
        WHERE m.id = 1`;
      if (!n) this.logger.warn('Marca do resumo diário ausente (equipamentos_dados_dia_marca id=1)');
    } catch (e: any) {
      this.logger.warn(`Varredura do resumo diário falhou: ${e?.message ?? e}`);
    }
  }
}
