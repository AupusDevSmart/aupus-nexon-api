import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PermissionScopeService, PrismaService } from '@/core';
import { type ClienteInfo } from '@/core/common/cliente-info';
import { capacidades, MSG_SOMENTE_LEITURA, papelCanonico } from '@/core/modules/auth/papeis';
import { normalizarPapel, type ScopedUser } from '@/core/modules/auth/permission-scope.service';
import { AuditoriaAcessosService, type AcaoAuditoria } from '@/core/modules/usuarios/auditoria-acessos.service';
import { sujeitoPermissaoPorUnidade } from '../equipamentos-cmd/restricoes-comando';
import type { DicionarioRele } from '../historico-eventos/traducao';
import { temColunasRevisao } from '../rele-oscilografia/colunas-revisao';
import { msDoCarimbo } from '../rele-oscilografia/osc-decoder';
import { ReleOscilografiaService } from '../rele-oscilografia/rele-oscilografia.service';
import { gerarComtrade, nomeBaseComtrade } from './comtrade';
import { driverPorCatalogo, mesclarConfig, regsDoBruto } from './drivers';
import type { OrigemOscilografia, OscilografiaNormalizada, StatusOscilografia } from './oscilografia.types';
import {
  erroRevisao,
  naoAnalisada,
  rotuloOscilografia,
  statusAoMarcar,
  statusRevisao,
  TransicaoInvalida,
} from './oscilografias-regras';
import { criarZip } from './zip';

export type UsuarioOscilografia = ScopedUser & { nome?: string | null; email?: string | null };

interface LinhaOscilografia {
  id: string;
  /** DJ; sem DJ marcado ainda, o relé. */
  equipamento_id: string;
  rele_id: string | null;
  log_mqtt_id: string | null;
  origem: OrigemOscilografia;
  /** Status da revisão (calculado de status_download + vista_em + analisada_em). */
  status: StatusOscilografia;
  status_download: string;
  disparo_em: Date;
  disparo_detectado: Date | null;
  protecao_codigo: string | null;
  protecao_fases: string | null;
  catalog_id: string | null;
  indice_rele: number | null;
  carimbo: bigint | number;
  soma: bigint | number | null;
  progresso: number | null;
  erro: string | null;
  motivo: string | null;
  comentario: string | null;
  aberta_em: Date | null;
  aberta_por: string | null;
  analisada_em: Date | null;
  analisada_por: string | null;
  baixada_em: Date | null;
  created_at: Date;
  updated_at: Date;
  equipamento_nome: string | null;
  aberta_por_nome: string | null;
  analisada_por_nome: string | null;
}

interface ContextoEquipamento {
  id: string;
  nome: string;
  unidade_id: string | null;
  planta_id: string | null;
}

const t = (v: string | null | undefined) => (v ? String(v).trim() : null);
const CACHE_MS = 5 * 60_000;
/** DJ → relé (resolver varre o diagrama: 3+ consultas). */
const CACHE_RELE_MS = 10 * 60_000;

function dataBR(d: Date | string | null | undefined): string {
  if (!d) return '';
  return new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

/** Tabela/colunas da revisão ainda não criadas (SQL manual não aplicado). */
function semColunas(e: unknown): boolean {
  return /42P01|42703|does not exist/.test(String((e as Error)?.message ?? e));
}

/** Relação de TC/TP válida (mesma regra de shared/util/rele-relacoes). */
function relacao(v: unknown): number | null {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) && n >= 1 && n <= 10000 ? Math.round(n) : null;
}

/**
 * Oscilografias do relé (NEXON-219), contrato em docs/OSCILOGRAFIAS.md, sobre `rele_oscilografias`
 * (bruto do relé baixado pela TON, módulo rele-oscilografia). O formato normalizado sai do bruto na
 * hora (driver do fabricante); o status da revisão sai do status de download + `vista_em` +
 * `analisada_em`; comentário = `analise`.
 *
 * Rotas com escopo do equipamento sempre; toda ação de usuário vai para auditoria_acessos
 * (objeto_tipo 'oscilografia').
 */
@Injectable()
export class OscilografiasService {
  private readonly logger = new Logger(OscilografiasService.name);
  private readonly cache = new Map<string, { em: number; dados: OscilografiaNormalizada }>();
  private readonly releDoEquip = new Map<string, { em: number; releId: string | null }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: PermissionScopeService,
    private readonly auditoria: AuditoriaAcessosService,
    private readonly rele: ReleOscilografiaService,
  ) {}

  // ---------------------------------------------------------------------------
  // Rotas
  // ---------------------------------------------------------------------------

  async listar(equipamentoId: string, user?: UsuarioOscilografia) {
    const eq = t(equipamentoId);
    if (!eq) throw new NotFoundException('equipamento nao encontrado');
    await this.scope.assertEntityInScope('equipamento', eq, user);
    if (!(await temColunasRevisao(this.prisma))) return { itens: [], nao_analisadas: 0 };
    const releId = await this.releIdDe(eq);
    let rows: Array<{
      id: string; rele_id: string | null; disparo_em: Date; protecao_codigo: string | null; protecao_fases: string | null;
      status: string; vista_em: Date | null; analisada_em: Date | null; origem: string; progresso: number | null;
      erro: string | null; motivo: string | null; analisada_por_nome: string | null;
    }>;
    let pendentes = 0;
    try {
      rows = await this.prisma.$queryRaw`
        SELECT TRIM(o.id) AS id, TRIM(o.rele_equipamento_id) AS rele_id,
               COALESCE(o.disparo_em, o.ts_inicio + interval '3 hours', o.created_at) AS disparo_em,
               o.protecao_codigo, o.protecao_fases, o.status, o.vista_em, o.analisada_em, o.origem, o.progresso,
               o.erro, o.motivo, ua.nome AS analisada_por_nome
          FROM rele_oscilografias o
          LEFT JOIN usuarios ua ON ua.id = o.analisada_por
         WHERE o.equipamento_id = ${eq}::bpchar OR o.rele_equipamento_id = ${eq}::bpchar
            OR (o.equipamento_id IS NULL AND o.rele_equipamento_id = ${releId}::bpchar)
         ORDER BY 3 DESC, o.created_at DESC
         LIMIT 200`;
      const c = await this.prisma.$queryRaw<Array<{ n: number }>>`
        SELECT COUNT(*)::int AS n FROM rele_oscilografias
         WHERE (equipamento_id = ${eq}::bpchar OR rele_equipamento_id = ${eq}::bpchar
                OR (equipamento_id IS NULL AND rele_equipamento_id = ${releId}::bpchar))
           AND status = 'completa' AND analisada_em IS NULL`;
      pendentes = Number(c[0]?.n ?? 0);
    } catch (e) {
      if (!semColunas(e)) throw e;
      this.logger.warn('[oscilografias] colunas ausentes: aplicar db/manual-migrations/2026-12-14e_rele_oscilografias_revisao.sql');
      return { itens: [], nao_analisadas: 0 };
    }
    const dics = await this.dicionarios(rows.map((r) => r.rele_id));
    return {
      itens: rows.map((r) => {
        const status = statusRevisao(r, this.rele.naFila(r.id));
        return {
          id: t(r.id),
          disparo_em: r.disparo_em,
          rotulo: rotuloOscilografia(r.protecao_codigo, r.origem, dics.get(t(r.rele_id) ?? '') ?? null, r.motivo),
          protecao_codigo: t(r.protecao_codigo),
          protecao_fases: t(r.protecao_fases),
          status,
          origem: r.origem,
          progresso: this.progresso(r.id, status, r.progresso),
          erro: erroRevisao(r, status),
          analisada_em: r.analisada_em,
          analisada_por_nome: r.analisada_por_nome ?? null,
        };
      }),
      nao_analisadas: pendentes,
    };
  }

  async obter(id: string, user?: UsuarioOscilografia) {
    const r = await this.linhaNoEscopo(id, user);
    return this.detalhe(r);
  }

  /** Formato normalizado. Primeira abertura: `nova` → `pendente` (+ auditoria `oscilografia_aberta`). */
  async dados(id: string, user?: UsuarioOscilografia, cliente?: ClienteInfo | null): Promise<OscilografiaNormalizada> {
    const r = await this.linhaNoEscopo(id, user);
    this.assertBaixada(r);
    const dados = await this.normalizar(r);

    if (!r.aberta_em) {
      const uid = t(user?.id) || null;
      const abriu = await this.prisma.$queryRaw<Array<{ analisada_em: Date | null }>>`
        UPDATE rele_oscilografias SET vista_em = now(), aberta_por = ${uid}, updated_at = now()
         WHERE id = ${r.id}::bpchar AND vista_em IS NULL
        RETURNING analisada_em`;
      if (abriu.length) {
        await this.auditar('oscilografia_aberta', r, user, cliente, `abriu a análise da oscilografia`, {
          status_antes: r.status,
          status_depois: abriu[0].analisada_em ? 'analisada' : 'pendente',
        });
      }
    }
    // Contagens do relé ficam só no COMTRADE (metade do payload a menos na tela).
    return dados.analogicos ? { ...dados, analogicos: dados.analogicos.map(({ contagens: _c, ...c }) => c) } : dados;
  }

  async atualizar(
    id: string,
    dto: { comentario?: string | null; analisada?: boolean },
    user?: UsuarioOscilografia,
    cliente?: ClienteInfo | null,
  ) {
    const r = await this.linhaNoEscopo(id, user);
    if (!capacidades(papelCanonico(user?.role)).configOperacional) throw new ForbiddenException(MSG_SOMENTE_LEITURA);
    const uid = t(user?.id) || null;

    if (dto.comentario !== undefined) {
      const novo = dto.comentario === null ? null : String(dto.comentario).trim().slice(0, 2000) || null;
      if (novo !== (r.comentario ?? null)) {
        await this.prisma.$executeRaw`
          UPDATE rele_oscilografias SET analise = ${novo}, updated_at = now() WHERE id = ${r.id}::bpchar`;
        await this.auditar('oscilografia_comentada', r, user, cliente, novo ? 'comentou a oscilografia' : 'apagou o comentário da oscilografia', {
          comentario: { antes: r.comentario ?? null, depois: novo },
        });
      }
    }

    if (dto.analisada !== undefined) {
      let novo: StatusOscilografia;
      try {
        novo = statusAoMarcar(r.status, dto.analisada === true);
      } catch (e) {
        if (e instanceof TransicaoInvalida) throw new ConflictException(e.message);
        throw e;
      }
      if (novo !== r.status) {
        const marcar = novo === 'analisada';
        const mudou = await this.prisma.$executeRaw`
          UPDATE rele_oscilografias
             SET analisada_em = CASE WHEN ${marcar} THEN now() ELSE NULL END,
                 analisada_por = ${marcar ? uid : null},
                 aberta_por = CASE WHEN vista_em IS NULL THEN ${uid} ELSE aberta_por END,
                 vista_em = COALESCE(vista_em, now()),
                 updated_at = now()
           WHERE id = ${r.id}::bpchar AND status = 'completa' AND (analisada_em IS NOT NULL) = ${r.status === 'analisada'}`;
        if (!mudou) throw new ConflictException('A oscilografia mudou enquanto você editava; recarregue');
        await this.auditar(
          'oscilografia_analisada',
          r,
          user,
          cliente,
          marcar ? 'marcou como analisada a oscilografia' : 'desmarcou como analisada a oscilografia',
          { analisada: marcar, status_antes: r.status, status_depois: novo },
        );
      }
    }

    return this.obter(r.id, user);
  }

  /** .zip com o COMTRADE (.cfg + .dat, C37.111-1999 ASCII). */
  async comtrade(id: string, user?: UsuarioOscilografia, cliente?: ClienteInfo | null): Promise<{ nome: string; zip: Buffer }> {
    return this.exportarComtrade(await this.linhaNoEscopo(id, user), user, cliente);
  }

  /**
   * GET /rele-oscilografia/:id/comtrade (rota antiga do relé): mesmo arquivo de /oscilografias/:id/comtrade,
   * com o escopo de antes (o relé da gravação, não o DJ).
   */
  async comtradeDoRele(id: string, user?: UsuarioOscilografia, cliente?: ClienteInfo | null): Promise<{ nome: string; zip: Buffer }> {
    const r = await this.linha(id);
    await this.scope.assertEntityInScope('equipamento', r.rele_id ?? r.equipamento_id, user);
    return this.exportarComtrade(r, user, cliente);
  }

  private async exportarComtrade(r: LinhaOscilografia, user?: UsuarioOscilografia, cliente?: ClienteInfo | null): Promise<{ nome: string; zip: Buffer }> {
    this.assertBaixada(r);
    const dados = await this.normalizar(r);
    const estacao = r.equipamento_nome ?? 'Disjuntor';
    const base = nomeBaseComtrade(estacao, dados.inicio);
    const { cfg, dat } = gerarComtrade(dados, { estacao, dispositivo: r.catalog_id ?? 'rele' });
    const zip = criarZip([
      { nome: `${base}.cfg`, conteudo: cfg },
      { nome: `${base}.dat`, conteudo: dat },
    ]);
    await this.auditar('oscilografia_exportada', r, user, cliente, 'exportou em COMTRADE a oscilografia', {
      formato: 'comtrade-1999-ascii',
      arquivo: `${base}.zip`,
      bytes: zip.length,
    });
    return { nome: `${base}.zip`, zip };
  }

  /**
   * «Baixar nova do relé». Escopo do equipamento + permissão de comandar na instalação (o mesmo
   * recorte do acionar ponto; a permission `equipamentos.acionar_ponto` fica no controller).
   * `solicitar` é o OscilografiaAquisicaoService.solicitar.
   */
  async baixarManual(
    equipamentoId: string,
    user: UsuarioOscilografia | undefined,
    cliente: ClienteInfo | null | undefined,
    solicitar: (equipamentoId: string) => Promise<{ id: string; status: StatusOscilografia; situacao?: string }>,
  ): Promise<{ id: string; status: StatusOscilografia }> {
    const eq = t(equipamentoId);
    if (!eq) throw new NotFoundException('equipamento nao encontrado');
    await this.scope.assertEntityInScope('equipamento', eq, user);
    const ctx = await this.contextoEquipamento(eq);
    if (!ctx) throw new NotFoundException('equipamento nao encontrado');
    if ((await this.comandarNaUnidade(eq, user)) === false) {
      throw new ForbiddenException({ message: 'Sem permissão para comandar nesta instalação', code: 'SEM_PERMISSAO_UNIDADE' });
    }

    let r: { id: string; status: StatusOscilografia; situacao?: string };
    try {
      r = await solicitar(eq);
    } catch (e) {
      await this.registrar('oscilografia_baixada_manual', ctx, user, cliente, {
        mensagem: `${this.quem(user)} pediu oscilografia nova do relé de ${ctx.nome} e falhou: ${(e as Error).message}`,
        objetoId: ctx.id,
        objetoTipo: 'equipamento',
        resultado: 'erro',
        extra: { equipamento_id: ctx.id, erro: (e as Error).message },
      });
      throw e;
    }
    await this.registrar('oscilografia_baixada_manual', ctx, user, cliente, {
      mensagem: `${this.quem(user)} pediu oscilografia nova do relé de ${ctx.nome}`,
      objetoId: r.id,
      objetoTipo: 'oscilografia',
      resultado: 'ok',
      extra: { equipamento_id: ctx.id, oscilografia_id: r.id, origem: 'manual', status: r.status, situacao: r.situacao ?? null },
    });
    return { id: r.id, status: r.status };
  }

  // ---------------------------------------------------------------------------
  // Internos
  // ---------------------------------------------------------------------------

  private async linhaNoEscopo(id: string, user?: UsuarioOscilografia): Promise<LinhaOscilografia> {
    const r = await this.linha(id);
    await this.scope.assertEntityInScope('equipamento', r.equipamento_id, user);
    return r;
  }

  /** Linha da oscilografia SEM checar escopo (quem chama checa). */
  private async linha(id: string): Promise<LinhaOscilografia> {
    const oid = t(id);
    if (!oid || oid.length > 26) throw new NotFoundException('Oscilografia não encontrada');
    if (!(await temColunasRevisao(this.prisma))) throw new NotFoundException('Oscilografia não encontrada');
    let rows: LinhaOscilografia[];
    try {
      rows = await this.prisma.$queryRaw<LinhaOscilografia[]>`
        SELECT TRIM(o.id) AS id, TRIM(COALESCE(o.equipamento_id, o.rele_equipamento_id)) AS equipamento_id,
               TRIM(o.rele_equipamento_id) AS rele_id, TRIM(o.log_mqtt_id) AS log_mqtt_id, o.origem,
               o.status AS status_download,
               COALESCE(o.disparo_em, o.ts_inicio + interval '3 hours', o.created_at) AS disparo_em,
               o.disparo_em AS disparo_detectado, o.protecao_codigo, o.protecao_fases, TRIM(o.catalog_id) AS catalog_id,
               o.idx AS indice_rele, o.carimbo, o.soma, o.progresso, o.erro, o.motivo, o.analise AS comentario,
               o.vista_em AS aberta_em, TRIM(o.aberta_por) AS aberta_por, o.analisada_em, TRIM(o.analisada_por) AS analisada_por,
               o.baixada_em, o.created_at, o.updated_at,
               e.nome AS equipamento_nome, uo.nome AS aberta_por_nome, ua.nome AS analisada_por_nome
          FROM rele_oscilografias o
          LEFT JOIN equipamentos e ON e.id = COALESCE(o.equipamento_id, o.rele_equipamento_id)
          LEFT JOIN usuarios uo ON uo.id = o.aberta_por
          LEFT JOIN usuarios ua ON ua.id = o.analisada_por
         WHERE o.id = ${oid}::bpchar`;
    } catch (e) {
      if (!semColunas(e)) throw e;
      throw new NotFoundException('Oscilografia não encontrada');
    }
    const r = rows[0];
    if (!r) throw new NotFoundException('Oscilografia não encontrada');
    r.equipamento_nome = t(r.equipamento_nome);
    r.status = statusRevisao({ status: r.status_download, vista_em: r.aberta_em, analisada_em: r.analisada_em }, this.rele.naFila(r.id));
    r.erro = erroRevisao({ status: r.status_download, erro: r.erro }, r.status);
    return r;
  }

  private assertBaixada(r: LinhaOscilografia): void {
    if (r.status === 'baixando') throw new ConflictException(`A oscilografia ainda está sendo baixada do relé (${this.progresso(r.id, r.status, r.progresso)}%)`);
    if (r.status === 'erro') throw new ConflictException(`A oscilografia falhou ao baixar do relé${r.erro ? `: ${r.erro}` : ''}`);
  }

  /** Relé do DJ (ou o próprio relé), cache de 10 min: a lista é aberta a cada clique no modal. */
  private async releIdDe(eq: string): Promise<string | null> {
    const c = this.releDoEquip.get(eq);
    if (c && Date.now() - c.em < CACHE_RELE_MS) return c.releId;
    const releId = (await this.rele.resolver(eq).catch(() => null))?.releId ?? null;
    if (this.releDoEquip.size > 500) this.releDoEquip.clear();
    this.releDoEquip.set(eq, { em: Date.now(), releId });
    return releId;
  }

  /** 0–100: o download em memória manda; baixada = 100. */
  private progresso(id: string, status: StatusOscilografia, gravado: number | null): number {
    if (status !== 'baixando' && status !== 'erro') return 100;
    if (status === 'baixando') return this.rele.progressoAoVivo(id) ?? Number(gravado ?? 0);
    return Number(gravado ?? 0);
  }

  /**
   * Bruto do relé → formato normalizado (driver pelo catalog_id). Parâmetros: catálogo
   * (`mapeamento.oscilografia`) + RTC/RTP lidos do relé (telemetria perto da gravação) ou do diagrama
   * (`props.tc_ratio/tp_ratio`). Cache curto em memória (detalhe, dados e COMTRADE da mesma tela).
   */
  private async normalizar(r: LinhaOscilografia): Promise<OscilografiaNormalizada> {
    const chave = `${r.id}|${String(r.soma ?? '')}`;
    const c = this.cache.get(chave);
    if (c && Date.now() - c.em < CACHE_MS) return c.dados;

    const driver = driverPorCatalogo(r.catalog_id);
    if (!driver) throw new BadRequestException(`O modelo do relé (${r.catalog_id ?? 'sem catálogo'}) ainda não tem leitura de oscilografia no NexON.`);
    const [bruto, cat, comp] = await Promise.all([
      this.prisma.$queryRaw<Array<{ dados: Buffer | null }>>`SELECT dados FROM rele_oscilografias WHERE id = ${r.id}::bpchar`,
      this.prisma.$queryRaw<Array<{ osc: any }>>`
        SELECT mapeamento->'oscilografia' AS osc FROM iot_device_modelos WHERE mapeamento->>'catalog_id' = ${r.catalog_id} LIMIT 1`,
      r.rele_id
        ? this.prisma.$queryRaw<Array<{ props: any }>>`
            SELECT c.props FROM iot_componentes c
             WHERE c.tipo = 'rele_protecao'
               AND TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id')) = ${r.rele_id}
             LIMIT 1`
        : Promise.resolve([] as Array<{ props: any }>),
    ]);
    const dados = bruto[0]?.dados;
    if (!dados) throw new ConflictException('A oscilografia ainda não foi baixada por completo.');
    const msRele = msDoCarimbo(Number(r.carimbo), cat[0]?.osc?.bytes_invertidos === true);
    let leitura: Record<string, any> = r.rele_id ? await this.rele.leituraPerto(r.rele_id, msRele).catch(() => ({})) : {};
    // Leitura com `_rel` já está no primário (aplicarRelacoesRele); sem ele, no secundário do TC/TP.
    const telemetriaPrimaria = !!leitura?._rel;
    if (r.rele_id && !leitura?._rel) {
      // Relógio do relé errado ou relé sem leitura no minuto: RTC/RTP da última leitura que os trouxe (30 dias).
      const ult = await this.prisma.$queryRaw<Array<{ rel: any }>>`
        SELECT dados->'_rel' AS rel FROM equipamentos_dados
         WHERE equipamento_id = ${r.rele_id}::bpchar AND timestamp_dados >= now() - interval '30 days' AND dados ? '_rel'
         ORDER BY timestamp_dados DESC LIMIT 1`.catch(() => [] as Array<{ rel: any }>);
      if (ult[0]?.rel) leitura = { ...leitura, _rel: ult[0].rel };
    }
    const props = comp[0]?.props ?? {};
    // RTC/RTP: o que o relé informou (aplicado na chegada da telemetria) ganha do diagrama.
    const rtc = relacao(leitura?._rel?.rtc) ?? relacao(leitura?.rtc_fn) ?? relacao(props.tc_ratio);
    const rtp = relacao(leitura?._rel?.rtp) ?? relacao(leitura?.rtp) ?? relacao(props.tp_ratio);
    const cfg = mesclarConfig(driver, cat[0]?.osc, { ...(rtc ? { rtc } : {}), ...(rtp ? { rtp } : {}) });
    const telemetria: Record<string, number> = {};
    for (const k of ['ia', 'ib', 'ic', 'va', 'vb', 'vc']) if (leitura?.[k] != null && Number.isFinite(Number(leitura[k]))) telemetria[k] = Number(leitura[k]);
    let out: OscilografiaNormalizada;
    try {
      out = driver.decodificar(regsDoBruto(dados), cfg, { disparoEm: r.disparo_detectado ?? r.baixada_em ?? r.created_at, telemetria, telemetria_primaria: telemetriaPrimaria });
    } catch (e) {
      throw new ConflictException(`Não deu para decodificar a oscilografia: ${(e as Error).message}`);
    }
    if (this.cache.size > 30) this.cache.clear();
    this.cache.set(chave, { em: Date.now(), dados: out });
    return out;
  }

  private async detalhe(r: LinhaOscilografia) {
    const dic = r.rele_id ? (await this.dicionarios([r.rele_id])).get(t(r.rele_id)!) ?? null : null;
    let resumo: { taxa_hz: number; freq_nominal: number; amostras: number; inicio_falta_ms: number | null; abertura_ms: number | null } | null = null;
    if (r.status_download === 'completa') {
      try {
        const d = await this.normalizar(r);
        resumo = {
          taxa_hz: d.taxa_hz,
          freq_nominal: d.freq_nominal,
          amostras: d.analogicos[0]?.amostras.length ?? 0,
          inicio_falta_ms: d.inicio_falta_ms,
          abertura_ms: d.abertura_ms,
        };
      } catch (e) {
        this.logger.warn(`[oscilografias] ${r.id}: resumo indisponível: ${(e as Error).message}`);
      }
    }
    return {
      id: r.id,
      equipamento: { id: r.equipamento_id, nome: r.equipamento_nome ?? null },
      rele_id: t(r.rele_id),
      log_mqtt_id: t(r.log_mqtt_id),
      origem: r.origem,
      status: r.status,
      nao_analisada: naoAnalisada(r.status),
      rotulo: rotuloOscilografia(r.protecao_codigo, r.origem, dic, r.motivo),
      disparo_em: r.disparo_em,
      protecao_codigo: t(r.protecao_codigo),
      protecao_fases: t(r.protecao_fases),
      fabricante_driver: r.catalog_id ?? '',
      indice_rele: r.indice_rele,
      taxa_hz: resumo?.taxa_hz ?? null,
      freq_nominal: resumo?.freq_nominal ?? null,
      amostras: resumo?.amostras ?? null,
      inicio_falta_ms: resumo?.inicio_falta_ms ?? null,
      abertura_ms: resumo?.abertura_ms ?? null,
      progresso: this.progresso(r.id, r.status, r.progresso),
      erro: r.erro,
      comentario: r.comentario,
      aberta_em: r.aberta_em,
      aberta_por_nome: r.aberta_por_nome ?? null,
      analisada_em: r.analisada_em,
      analisada_por_nome: r.analisada_por_nome ?? null,
      baixada_em: r.baixada_em,
      created_at: r.created_at,
    };
  }

  /** Dicionário de eventos do relé no driver (iot_device_modelos.mapeamento.eventos_rele), por relé. */
  private async dicionarios(releIds: Array<string | null>): Promise<Map<string, DicionarioRele>> {
    const ids = [...new Set(releIds.map((x) => t(x)).filter((x): x is string => !!x))];
    const mapa = new Map<string, DicionarioRele>();
    for (const releId of ids) {
      const rows = await this.prisma.$queryRaw<Array<{ dic: unknown }>>`
        SELECT m.mapeamento->'eventos_rele' AS dic
          FROM iot_componentes c
          JOIN iot_device_modelos m
            ON TRIM(m.id) = TRIM(c.props->>'modelo_id')
            OR (c.props->>'catalog_id' IS NOT NULL AND m.mapeamento->>'catalog_id' = c.props->>'catalog_id')
         WHERE COALESCE(NULLIF(TRIM(c.equipamento_id), ''), TRIM(c.props->>'equipamento_id')) = ${releId}
           AND m.mapeamento ? 'eventos_rele'
         LIMIT 1`.catch(() => [] as Array<{ dic: unknown }>);
      const d = rows[0]?.dic;
      if (d && typeof d === 'object' && !Array.isArray(d)) mapa.set(releId, d as DicionarioRele);
    }
    return mapa;
  }

  private async contextoEquipamento(equipamentoId: string): Promise<ContextoEquipamento | null> {
    const rows = await this.prisma.$queryRaw<ContextoEquipamento[]>`
      SELECT TRIM(e.id) AS id, e.nome,
             TRIM(COALESCE(e.unidade_id, pai.unidade_id)) AS unidade_id,
             TRIM(COALESCE(e.planta_id, pai.planta_id, un.planta_id)) AS planta_id
        FROM equipamentos e
        LEFT JOIN equipamentos pai ON pai.id = e.equipamento_pai_id
        LEFT JOIN unidades un ON un.id = COALESCE(e.unidade_id, pai.unidade_id)
       WHERE e.id = ${equipamentoId}::bpchar AND e.deleted_at IS NULL`;
    return rows[0] ?? null;
  }

  /**
   * Permissão por instalação (usuario_unidade_permissoes.comandar), igual ao acionar ponto.
   * null = usuário fora desse modelo (vale só a permission do papel).
   */
  private async comandarNaUnidade(equipamentoId: string, user?: UsuarioOscilografia): Promise<boolean | null> {
    const userId = t(user?.id);
    if (!userId || !sujeitoPermissaoPorUnidade(papelCanonico(user?.role))) return null;
    try {
      const rows = await this.prisma.$queryRaw<Array<{ linhas: number; comandar: boolean | null }>>`
        SELECT
          (SELECT COUNT(*) FROM usuario_unidade_permissoes WHERE usuario_id = ${userId}::bpchar)::int AS linhas,
          (SELECT up.comandar FROM usuario_unidade_permissoes up
             JOIN equipamentos e ON e.id = ${equipamentoId}::bpchar
             LEFT JOIN equipamentos pai ON pai.id = e.equipamento_pai_id
            WHERE up.usuario_id = ${userId}::bpchar
              AND up.unidade_id = COALESCE(e.unidade_id, pai.unidade_id)
            LIMIT 1) AS comandar`;
      const r = rows[0];
      return r && Number(r.linhas) > 0 ? r.comandar === true : null;
    } catch (e) {
      this.logger.debug?.(`[oscilografias] permissão por instalação indisponível: ${(e as Error).message}`);
      return null;
    }
  }

  private quem(user?: UsuarioOscilografia): string {
    return user?.nome?.trim() || user?.email?.trim() || 'Usuário';
  }

  /** Auditoria de uma ação sobre a oscilografia `r` (objeto_tipo 'oscilografia'). */
  private async auditar(
    acao: AcaoAuditoria,
    r: LinhaOscilografia,
    user: UsuarioOscilografia | undefined,
    cliente: ClienteInfo | null | undefined,
    verbo: string,
    extra: Record<string, unknown>,
  ): Promise<void> {
    const ctx = (await this.contextoEquipamento(r.equipamento_id).catch(() => null)) ?? {
      id: r.equipamento_id,
      nome: r.equipamento_nome ?? r.equipamento_id,
      unidade_id: null,
      planta_id: null,
    };
    const rotulo = rotuloOscilografia(r.protecao_codigo, r.origem, null, r.motivo);
    await this.registrar(acao, ctx, user, cliente, {
      mensagem: `${this.quem(user)} ${verbo} «${rotulo}» de ${ctx.nome} (${dataBR(r.disparo_em)})`,
      objetoTipo: 'oscilografia',
      objetoId: r.id,
      resultado: 'ok',
      extra: {
        oscilografia_id: r.id,
        equipamento_id: r.equipamento_id,
        protecao: t(r.protecao_codigo),
        protecao_fases: t(r.protecao_fases),
        rotulo,
        origem: r.origem,
        disparo_em: r.disparo_em,
        log_mqtt_id: t(r.log_mqtt_id),
        ...extra,
      },
    });
  }

  private async registrar(
    acao: AcaoAuditoria,
    ctx: ContextoEquipamento,
    user: UsuarioOscilografia | undefined,
    cliente: ClienteInfo | null | undefined,
    o: { mensagem: string; objetoTipo: string; objetoId: string; resultado: 'ok' | 'erro'; extra: Record<string, unknown> },
  ): Promise<void> {
    try {
      await this.auditoria.registrar({
        autorId: t(user?.id),
        autorNome: user?.nome ?? null,
        alvoUsuarioId: null,
        acao,
        mensagem: o.mensagem,
        plantaIds: ctx.planta_id ? [ctx.planta_id] : [],
        unidadeIds: ctx.unidade_id ? [ctx.unidade_id] : [],
        dispositivo: cliente?.dispositivo ?? null,
        objetoTipo: o.objetoTipo,
        objetoId: o.objetoId,
        resultado: o.resultado,
        detalhes: {
          usuario: user
            ? { id: t(user.id), nome: user.nome ?? null, email: user.email ?? null, papel: user.role ? normalizarPapel(user.role) : null }
            : null,
          equipamento: { id: ctx.id, nome: ctx.nome },
          ip: cliente?.ip ?? null,
          ...o.extra,
        },
      });
    } catch (e) {
      this.logger.warn(`[oscilografias] auditoria ${acao} falhou: ${(e as Error).message}`);
    }
  }
}
