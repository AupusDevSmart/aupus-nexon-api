/**
 * NEXON-248 — leitura em lote dos pontos de alarme e da origem de cada um. Funções soltas (não
 * serviço) para o cadastro, que mora em core, usar sem depender do módulo.
 */
import type { PrismaService } from '@/core';
import { normalizar, type EventoCadastravel, type FatosEquipamento } from './catalogo-pontos';
import type { LeituraPonto } from './pontos-alarme.regras';

export interface PontoMarcado {
  equipamento_id: string;
  codigo: string;
  rotulo: string;
  evento: EventoCadastravel;
  /** Ligado direto a uma entrada na Topologia (BI da TON ou campo do relé). */
  ligado: boolean;
  /** Limite ajustado no cadastro (geração abaixo de X %, conectado há X min). */
  parametro: number | null;
}

/** Comando ou estado marcado no cadastro. `operacao` = executado ou calculado pelo NexON, sem saída nem entrada própria. */
export interface PontoOperacaoMarcado {
  equipamento_id: string;
  tipo_eq: string | null;
  grupo: 'comando' | 'status';
  nome: string;
  automatico: boolean;
  ligado: boolean;
  /** Só em comando: prazo do retorno, em segundos. */
  parametro: number | null;
}

const limpar = (ids: string[]) => [...new Set(ids.map((i) => String(i ?? '').trim()).filter(Boolean))];

/** Pontos de alarme marcados no cadastro. */
export async function lerPontosMarcados(prisma: PrismaService, equipamentoIds: string[]): Promise<PontoMarcado[]> {
  const ids = limpar(equipamentoIds);
  if (!ids.length) return [];
  return prisma.$queryRaw<PontoMarcado[]>`
    SELECT TRIM(p.equipamento_id) AS equipamento_id, p.codigo, TRIM(p.nome) AS rotulo, p.evento, p.parametro::float8 AS parametro,
           (EXISTS (SELECT 1 FROM ton_bi b WHERE b.equipamento_ponto_id = p.id AND b.ativo AND b.deleted_at IS NULL)
            OR EXISTS (SELECT 1 FROM iot_vinculos v WHERE v.equipamento_ponto_id = p.id AND v.fonte_tipo = 'modbus_bi'
                         AND v.ativo AND v.deleted_at IS NULL)) AS ligado
      FROM equipamento_pontos p
     WHERE p.equipamento_id = ANY(${ids}::bpchar[]) AND p.tipo = 'alarme' AND p.ativo AND p.deleted_at IS NULL
     ORDER BY p.ordem, p.nome`;
}

/** Comandos e estados marcados no cadastro. */
export async function lerPontosOperacao(prisma: PrismaService, equipamentoIds: string[]): Promise<PontoOperacaoMarcado[]> {
  const ids = limpar(equipamentoIds);
  if (!ids.length) return [];
  return prisma.$queryRaw<PontoOperacaoMarcado[]>`
    SELECT TRIM(p.equipamento_id) AS equipamento_id, t.codigo AS tipo_eq, TRIM(p.nome) AS nome, p.parametro::float8 AS parametro,
           CASE WHEN p.tipo = 'comando' OR p.evento = 'comando' THEN 'comando' ELSE 'status' END AS grupo,
           p.tipo = 'operacao' AS automatico,
           (EXISTS (SELECT 1 FROM ton_bi b WHERE b.equipamento_ponto_id = p.id AND b.ativo AND b.deleted_at IS NULL)
            OR EXISTS (SELECT 1 FROM iot_vinculos v WHERE v.equipamento_ponto_id = p.id AND v.fonte_tipo = 'modbus_bi'
                         AND v.ativo AND v.deleted_at IS NULL)) AS ligado
      FROM equipamento_pontos p
      JOIN equipamentos e ON e.id = p.equipamento_id AND e.deleted_at IS NULL
      LEFT JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id
     WHERE p.equipamento_id = ANY(${ids}::bpchar[]) AND p.tipo IN ('comando', 'status', 'operacao') AND p.ativo AND p.deleted_at IS NULL
     ORDER BY (p.tipo = 'operacao') DESC, p.ordem, p.nome`;
}

/** Tudo que decide se um alarme tem origem, numa consulta só. */
export async function lerFatos(prisma: PrismaService, equipamentoIds: string[]): Promise<Map<string, FatosEquipamento & { scs: boolean }>> {
  const ids = limpar(equipamentoIds);
  if (!ids.length) return new Map();
  const rows = await prisma.$queryRaw<any[]>`
    WITH alvo AS (
      SELECT e.id, e.unidade_id, COALESCE(e.scs, false) AS scs
        FROM equipamentos e WHERE e.id = ANY(${ids}::bpchar[]) AND e.deleted_at IS NULL
    ), fonte AS (
      -- o próprio equipamento e o aparelho que mede por ele (mesma associação da Medição)
      SELECT id AS alvo_id, id AS fonte_id FROM alvo
      UNION
      SELECT a.id, (c.props->>'equipamento_id')::bpchar
        FROM alvo a JOIN iot_componentes c ON c.props->>'disjuntor_equipamento_id' = TRIM(a.id)
       WHERE COALESCE(c.props->>'equipamento_id', '') <> ''
    ), rele AS (
      SELECT p.equipamento_id AS alvo_id
        FROM iot_vinculos v JOIN equipamento_pontos p ON p.id = v.equipamento_ponto_id AND p.deleted_at IS NULL
       WHERE v.fonte_tipo = 'modbus_bi' AND v.ativo AND v.deleted_at IS NULL AND p.equipamento_id IN (SELECT id FROM alvo)
      UNION
      SELECT (kv.value->>'equipamento_id')::bpchar
        FROM iot_componentes c, jsonb_each(CASE WHEN jsonb_typeof(c.props->'io_config'->'bi') = 'object' THEN c.props->'io_config'->'bi' ELSE '{}'::jsonb END) kv
       WHERE COALESCE(kv.value->>'equipamento_id', '') <> ''
    )
    SELECT TRIM(a.id) AS id, a.scs,
           (SELECT array_agg(p.nome) FROM equipamento_pontos p
             WHERE p.equipamento_id = a.id AND p.tipo = 'status' AND p.ativo AND p.deleted_at IS NULL
               AND (EXISTS (SELECT 1 FROM ton_bi b WHERE b.equipamento_ponto_id = p.id AND b.ativo AND b.deleted_at IS NULL)
                    OR EXISTS (SELECT 1 FROM iot_vinculos v WHERE v.equipamento_ponto_id = p.id AND v.fonte_tipo = 'modbus_bi'
                                 AND v.ativo AND v.deleted_at IS NULL))) AS status_ligados,
           EXISTS (SELECT 1 FROM rele r WHERE r.alvo_id = a.id) AS tem_rele,
           EXISTS (SELECT 1 FROM fonte f JOIN equipamentos_dados d ON d.equipamento_id = f.fonte_id
                    WHERE f.alvo_id = a.id AND d.timestamp_dados > (now() AT TIME ZONE 'UTC') - interval '7 days') AS tem_leitura,
           COALESCE(u.demanda_carga, 0) > 0 AS demanda_consumo, COALESCE(u.demanda_geracao, 0) > 0 AS demanda_geracao,
           EXISTS (SELECT 1 FROM pivo_config c WHERE c.equipamento_id = a.id AND c.bloqueio_ponta->>'ativo' = 'true') AS bloqueio_ponta,
           CASE WHEN EXISTS (SELECT 1 FROM falta_energia_regra_unidade f WHERE TRIM(f.unidade_id) = TRIM(a.unidade_id)) THEN 'regra'
                WHEN EXISTS (SELECT 1 FROM equipamentos t WHERE t.unidade_id = a.unidade_id AND t.tem_nobreak AND t.deleted_at IS NULL) THEN 'nobreak'
           END AS falta_unidade,
           (SELECT array_agg(DISTINCT r.campo_json) FROM regras_logs_mqtt r
             WHERE r.equipamento_id = a.id AND r.ativo AND r.deleted_at IS NULL) AS campos,
           EXISTS (SELECT 1 FROM unidade_usina_config c
                    WHERE TRIM(c.unidade_id) = TRIM(a.unidade_id) AND c.fonte_irradiancia IN ('satelite', 'solarimetro')
                      AND COALESCE(c.kwp_dc, u.potencia, 0) > 0) AS geracao_esperada,
           EXISTS (SELECT 1 FROM ocpp_charge_points o WHERE TRIM(o.equipamento_id) = TRIM(a.id)) AS tem_ocpp
      FROM alvo a LEFT JOIN unidades u ON u.id = a.unidade_id`;
  return new Map(
    rows.map((r) => [
      r.id as string,
      {
        scs: !!r.scs,
        statusLigados: (r.status_ligados ?? []).map(normalizar),
        temRele: !!r.tem_rele,
        temLeitura: !!r.tem_leitura,
        demandaConsumo: !!r.demanda_consumo,
        demandaGeracao: !!r.demanda_geracao,
        bloqueioPonta: !!r.bloqueio_ponta,
        faltaDaUnidade: r.falta_unidade ?? null,
        camposComLimite: r.campos ?? [],
        geracaoEsperada: !!r.geracao_esperada,
        temOcpp: !!r.tem_ocpp,
      },
    ]),
  );
}

/**
 * Valor de cada ponto de status e alarme ligado na Topologia. Entrada da TON vale por 24 h (ela
 * publica quando muda); campo do relé, por 5 min. Mais velho que isso não decide.
 */
export async function lerLeituras(prisma: PrismaService, ids: string[]): Promise<Map<string, LeituraPonto[]>> {
  const rows = await prisma.$queryRaw<Array<{ eq: string; nome: string; tipo: 'status' | 'alarme'; codigo: string | null; bruto: string | null; inv: boolean }>>`
    SELECT TRIM(p.equipamento_id) AS eq, TRIM(p.nome) AS nome, p.tipo, p.codigo, COALESCE(b.invertido, false) AS inv,
           CASE WHEN io.updated_at > now() - interval '24 hours' THEN io.inputs->>('d' || b.bi_numero) END AS bruto
      FROM equipamento_pontos p
      JOIN ton_bi b ON b.equipamento_ponto_id = p.id AND b.ativo AND b.deleted_at IS NULL
      LEFT JOIN equipamento_io_estado io ON io.equipamento_id = b.ton_id
     WHERE p.equipamento_id = ANY(${ids}::bpchar[]) AND p.tipo IN ('status', 'alarme') AND p.ativo AND p.deleted_at IS NULL
    UNION ALL
    SELECT TRIM(p.equipamento_id), TRIM(p.nome), p.tipo, p.codigo, COALESCE(v.params->>'invertido', '') = 'true', d.dados->>v.sinal
      FROM equipamento_pontos p
      JOIN iot_vinculos v ON v.equipamento_ponto_id = p.id AND v.fonte_tipo = 'modbus_bi' AND v.ativo AND v.deleted_at IS NULL
      LEFT JOIN LATERAL (
        SELECT x.dados FROM equipamentos_dados x
         WHERE x.equipamento_id = v.fonte_equipamento_id AND x.timestamp_dados > (now() AT TIME ZONE 'UTC') - interval '5 minutes'
         ORDER BY x.timestamp_dados DESC LIMIT 1
      ) d ON true
     WHERE p.equipamento_id = ANY(${ids}::bpchar[]) AND p.tipo IN ('status', 'alarme') AND p.ativo AND p.deleted_at IS NULL`;
  const out = new Map<string, LeituraPonto[]>();
  for (const r of rows) {
    const n = r.bruto === null || r.bruto === '' ? NaN : Number(r.bruto === 'true' ? 1 : r.bruto === 'false' ? 0 : r.bruto);
    const bit = n ? 1 : 0;
    const valor = Number.isFinite(n) ? ((r.inv ? 1 - bit : bit) as 0 | 1) : null;
    out.set(r.eq, [...(out.get(r.eq) ?? []), { nome: r.nome, tipo: r.tipo, codigo: r.codigo, valor }]);
  }
  return out;
}
