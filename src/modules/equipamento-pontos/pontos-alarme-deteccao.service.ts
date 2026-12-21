import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService } from '@/core';
import { SsuMedidorService } from '../equipamentos-dados/services/ssu-medidor.service';
import { ultrapassou } from '../equipamentos-dados/services/ssu-medidor.util';
import { avaliarCondicao, getValueByPath } from '../regras-logs-mqtt/regras-logs-mqtt.helpers';
import { CAMPO_DO_LIMITE, type EventoCadastravel } from './catalogo-pontos';
import { atuado, CONFIRMAR_MS, recente, severidadeDoEvento, type AoVivoMedidor, type Contexto, type LeituraPonto, type UltimaSequenciaPivo } from './pontos-alarme.regras';

/** Chave do advisory lock deste tick (única entre os serviços com tick). */
const LOCK_KEY = 71_248_001;
const MEDIDOR = ['projecao_consumo', 'projecao_geracao', 'fp_indutivo', 'fp_capacitivo'];
const PIVO = ['falha_seguranca', 'pressao_baixa', 'bloqueio_ponta'];

interface Ponto { equipamento_id: string; nome_eq: string; codigo: string; rotulo: string; evento: EventoCadastravel }

/**
 * NEXON-248 — ponto de alarme marcado no cadastro que atua vira UMA linha em logs_mqtt (tipo
 * 'alerta', dados_snapshot.kind = 'ponto_alarme', .codigo, .evento); resolve sozinha quando
 * normaliza ou quando o ponto é desmarcado. Não envia nada: quem notifica é o disparo.
 *
 * Fora daqui, para não repetir o mesmo fato: proteção do relé (protecao-rele-alarme), sem
 * comunicação (alarmes-comunicacao), ultrapassagem, inversor em falha e abertura sem comando.
 */
@Injectable()
export class PontosAlarmeDeteccaoService {
  private readonly logger = new Logger('PontosAlarme');
  private rodando = false;
  /** equipamento|codigo → desde quando está atuado sem ter aberto ainda. */
  private readonly pendentes = new Map<string, number>();

  constructor(private readonly prisma: PrismaService, private readonly ssu: SsuMedidorService) {}

  @Interval(30_000)
  async tick() {
    if (this.rodando || process.env.PONTOS_ALARME === 'off') return;
    this.rodando = true;
    try {
      await this.prisma.$transaction(async (tx) => {
        const lock = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(${LOCK_KEY}) AS ok`;
        if (lock[0]?.ok) await this.avaliarTodos();
      }, { timeout: 60_000, maxWait: 10_000 });
    } catch (e: any) {
      this.logger.warn(`tick: ${e?.message ?? e}`);
    } finally {
      this.rodando = false;
    }
  }

  async avaliarTodos(agora = Date.now()) {
    const [pontos, abertos] = await Promise.all([this.pontos(), this.abertos()]);
    const marcados = new Set(pontos.map((p) => `${p.equipamento_id}|${p.codigo}`));
    for (const [chave, id] of abertos) if (!marcados.has(chave)) await this.resolver(id, 'Ponto desmarcado no cadastro');
    for (const chave of this.pendentes.keys()) if (!marcados.has(chave)) this.pendentes.delete(chave);
    if (!pontos.length) return;

    const porEq = new Map<string, Ponto[]>();
    for (const p of pontos) porEq.set(p.equipamento_id, [...(porEq.get(p.equipamento_id) ?? []), p]);
    const ids = [...porEq.keys()];
    const [leituras, reles] = await Promise.all([this.leituras(ids), this.comRele(ids)]);

    for (const [id, lista] of porEq) {
      try {
        const codigos = lista.map((p) => p.codigo);
        const x: Contexto = {
          leituras: leituras.get(id) ?? [],
          temRele: reles.has(id),
          sequencia: codigos.some((c) => PIVO.includes(c)) ? await this.ultimaSequencia(id) : undefined,
          medidor: codigos.some((c) => MEDIDOR.includes(c)) ? await this.medidor(id) : null,
          limites: await this.limites(id, codigos),
        };
        for (const p of lista) await this.avaliar(p, x, abertos.get(`${id}|${p.codigo}`), agora);
      } catch (e: any) {
        this.logger.warn(`${id}: ${e?.message ?? e}`);
      }
    }
  }

  private async avaliar(p: Ponto, x: Contexto, aberto: string | undefined, agora: number) {
    const chave = `${p.equipamento_id}|${p.codigo}`;
    const v = atuado(p.codigo, x);
    if (v === null) return;
    if (!v) {
      this.pendentes.delete(chave);
      if (aberto) await this.resolver(aberto, 'Normalizou');
      return;
    }
    if (aberto || !recente(p.codigo, x)) return;
    const desde = this.pendentes.get(chave) ?? agora;
    this.pendentes.set(chave, desde);
    if (agora - desde < (CONFIRMAR_MS[p.codigo] ?? 0)) return;
    this.pendentes.delete(chave);
    await this.prisma.logs_mqtt.create({
      data: {
        tipo: 'alerta', equipamento_id: p.equipamento_id, severidade: severidadeDoEvento(p.evento),
        mensagem: `${p.nome_eq}: ${p.rotulo}`.slice(0, 500),
        dados_snapshot: { kind: 'ponto_alarme', codigo: p.codigo, evento: p.evento, rotulo: p.rotulo, desde: new Date(desde).toISOString() },
      },
    });
    this.logger.warn(`alarme aberto: ${p.nome_eq} · ${p.rotulo}`);
  }

  private async resolver(logId: string, motivo: string) {
    const fim = JSON.stringify({ normalizado_em: new Date().toISOString(), normalizado_por: motivo });
    await this.prisma.$executeRaw`
      UPDATE logs_mqtt SET resolvido_em = now(), dados_snapshot = dados_snapshot || ${fim}::jsonb
       WHERE id = ${logId}::bpchar AND resolvido_em IS NULL`;
  }

  private async pontos(): Promise<Ponto[]> {
    return this.prisma.$queryRaw<Ponto[]>`
      SELECT TRIM(e.id) AS equipamento_id, TRIM(e.nome) AS nome_eq, p.codigo, TRIM(p.nome) AS rotulo, p.evento
        FROM equipamento_pontos p JOIN equipamentos e ON e.id = p.equipamento_id AND e.deleted_at IS NULL
       WHERE p.tipo = 'alarme' AND p.ativo AND p.deleted_at IS NULL`;
  }

  /** equipamento|codigo → id da linha aberta. */
  private async abertos(): Promise<Map<string, string>> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; equipamento_id: string; codigo: string }>>`
      SELECT TRIM(id) AS id, TRIM(equipamento_id) AS equipamento_id, dados_snapshot->>'codigo' AS codigo
        FROM logs_mqtt
       WHERE tipo = 'alerta' AND resolvido_em IS NULL AND (dados_snapshot->>'kind') = 'ponto_alarme'`;
    return new Map(rows.map((r) => [`${r.equipamento_id}|${r.codigo}`, r.id]));
  }

  /**
   * Valor de cada ponto de status e alarme ligado na Topologia. Entrada da TON vale por 24 h (ela
   * publica quando muda); campo do relé, por 5 min. Mais velho que isso não decide.
   */
  private async leituras(ids: string[]): Promise<Map<string, LeituraPonto[]>> {
    const rows = await this.prisma.$queryRaw<Array<{ eq: string; nome: string; tipo: 'status' | 'alarme'; codigo: string | null; bruto: string | null; inv: boolean }>>`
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

  private async comRele(ids: string[]): Promise<Set<string>> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT DISTINCT TRIM(p.equipamento_id) AS id
        FROM iot_vinculos v JOIN equipamento_pontos p ON p.id = v.equipamento_ponto_id AND p.deleted_at IS NULL
       WHERE v.fonte_tipo = 'modbus_bi' AND v.ativo AND v.deleted_at IS NULL AND p.equipamento_id = ANY(${ids}::bpchar[])`;
    return new Set(rows.map((r) => r.id));
  }

  private async ultimaSequencia(id: string): Promise<UltimaSequenciaPivo | null> {
    const [s] = await this.prisma.$queryRaw<Array<{ acao: string; origem: string; erro: string | null; idade_s: number }>>`
      SELECT acao, origem, erro, EXTRACT(EPOCH FROM now()::timestamp - COALESCE(finished_at, created_at))::float8 AS idade_s
        FROM pivo_sequencias
       WHERE equipamento_id = ${id}::bpchar AND status NOT IN ('agendada', 'cancelada')
       ORDER BY created_at DESC LIMIT 1`;
    return s ? { acao: s.acao, origem: s.origem, erro: s.erro, idadeMs: Number(s.idade_s) * 1000 } : null;
  }

  /** Mesmas contas da ficha do medidor (docs/MEDIDOR-SSU.md). */
  private async medidor(id: string): Promise<AoVivoMedidor | null> {
    const [f] = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT TRIM(c.props->>'equipamento_id') AS id FROM iot_componentes c
       WHERE c.props->>'disjuntor_equipamento_id' = ${id} AND COALESCE(c.props->>'equipamento_id', '') <> '' LIMIT 1`;
    const v = await this.ssu.aoVivo(f?.id ?? id);
    const contr = { carga: v.contratadas.carga_kw, geracao: v.contratadas.geracao_kw };
    const fp = v.grandezas.fp_apurado;
    return {
      online: v.comunicacao.online,
      projecaoKw: v.intervalo?.projecao_kw ?? null,
      passaDaTolerancia: (kw) => ultrapassou(kw, contr),
      fp: fp?.valor != null ? { valor: fp.valor, natureza: fp.natureza } : null,
    };
  }

  /** Temperatura e isolamento do inversor: o limite é o da regra de alarme cadastrada no equipamento. */
  private async limites(id: string, codigos: string[]): Promise<Record<string, boolean | null>> {
    const alvo = codigos.filter((c) => CAMPO_DO_LIMITE[c]);
    if (!alvo.length) return {};
    const [regras, [ult]] = await Promise.all([
      this.prisma.$queryRaw<Array<{ campo: string; operador: string; valor: number }>>`
        SELECT campo_json AS campo, operador, valor::float8 AS valor FROM regras_logs_mqtt
         WHERE equipamento_id = ${id}::bpchar AND ativo AND deleted_at IS NULL AND campo_json = ANY(${alvo.map((c) => CAMPO_DO_LIMITE[c])}::text[])`,
      this.prisma.$queryRaw<Array<{ dados: any }>>`
        SELECT dados FROM equipamentos_dados
         WHERE equipamento_id = ${id}::bpchar AND timestamp_dados > (now() AT TIME ZONE 'UTC') - interval '10 minutes'
         ORDER BY timestamp_dados DESC LIMIT 1`,
    ]);
    const out: Record<string, boolean | null> = {};
    for (const c of alvo) {
      const lido = ult ? getValueByPath(ult.dados, CAMPO_DO_LIMITE[c]) : undefined;
      const doCampo = regras.filter((r) => r.campo === CAMPO_DO_LIMITE[c]);
      out[c] = typeof lido !== 'number' || !doCampo.length ? null : doCampo.some((r) => avaliarCondicao(lido, r.operador, r.valor));
    }
    return out;
  }
}
