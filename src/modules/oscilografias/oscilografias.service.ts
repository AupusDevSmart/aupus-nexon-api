import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PermissionScopeService, PrismaService } from '@/core';
import { novoId26, type ClienteInfo } from '@/core/common/cliente-info';
import { capacidades, MSG_SOMENTE_LEITURA, papelCanonico } from '@/core/modules/auth/papeis';
import { normalizarPapel, type ScopedUser } from '@/core/modules/auth/permission-scope.service';
import { AuditoriaAcessosService, type AcaoAuditoria } from '@/core/modules/usuarios/auditoria-acessos.service';
import { sujeitoPermissaoPorUnidade } from '../equipamentos-cmd/restricoes-comando';
import type { DicionarioRele } from '../historico-eventos/traducao';
import { gerarComtrade, nomeBaseComtrade } from './comtrade';
import type {
  NovaOscilografia,
  OrigemOscilografia,
  OscilografiaNormalizada,
  StatusOscilografia,
} from './oscilografia.types';
import {
  naoAnalisada,
  progressoValido,
  resumoNormalizada,
  rotuloOscilografia,
  statusAoMarcar,
  TransicaoInvalida,
} from './oscilografias-regras';
import { OscilografiasStorageService } from './oscilografias-storage.service';
import { criarZip } from './zip';

export type UsuarioOscilografia = ScopedUser & { nome?: string | null; email?: string | null };

interface LinhaOscilografia {
  id: string;
  equipamento_id: string;
  rele_id: string | null;
  log_mqtt_id: string | null;
  origem: OrigemOscilografia;
  status: StatusOscilografia;
  disparo_em: Date;
  protecao_codigo: string | null;
  protecao_fases: string | null;
  fabricante_driver: string;
  indice_rele: number | null;
  taxa_hz: unknown;
  freq_nominal: unknown;
  amostras: number | null;
  inicio_falta_ms: unknown;
  abertura_ms: unknown;
  arquivo_dados: string | null;
  progresso: number;
  erro: string | null;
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
const num = (v: unknown): number | null => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));

function dataBR(d: Date | string | null | undefined): string {
  if (!d) return '';
  return new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

/** A tabela ainda não foi criada (SQL manual não aplicado). */
function tabelaAusente(e: unknown): boolean {
  return /relation "oscilografias" does not exist|42P01/.test(String((e as Error)?.message ?? e));
}

/**
 * Oscilografias do relé (NEXON-219): tabela `oscilografias` (SQL manual 2026-12-14b, fora do schema
 * Prisma) + JSON normalizado em OSCILOGRAFIAS_STORAGE_DIR. Contrato em docs/OSCILOGRAFIAS.md.
 *
 * - Métodos de escrita usados pela aquisição (`oscilografias/aquisicao`): criarBaixando,
 *   atualizarProgresso, concluir, falhar, existeRecente.
 * - Métodos das rotas (escopo do equipamento sempre): listar, obter, dados, atualizar, comtrade,
 *   baixarManual. Toda ação de usuário vai para auditoria_acessos (objeto_tipo 'oscilografia').
 */
@Injectable()
export class OscilografiasService {
  private readonly logger = new Logger(OscilografiasService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: PermissionScopeService,
    private readonly auditoria: AuditoriaAcessosService,
    private readonly storage: OscilografiasStorageService,
  ) {}

  // ---------------------------------------------------------------------------
  // Aquisição
  // ---------------------------------------------------------------------------

  async criarBaixando(p: NovaOscilografia): Promise<{ id: string }> {
    const id = novoId26();
    const indice = p.indiceRele === null || p.indiceRele === undefined || !Number.isFinite(Number(p.indiceRele)) ? null : Math.trunc(Number(p.indiceRele));
    await this.prisma.$executeRaw`
      INSERT INTO oscilografias
        (id, equipamento_id, rele_id, log_mqtt_id, origem, status, disparo_em, protecao_codigo, protecao_fases,
         fabricante_driver, indice_rele, progresso, created_at, updated_at)
      VALUES
        (${id}, ${t(p.equipamentoId)}, ${t(p.releId)}, ${t(p.logMqttId)}, ${p.origem}, 'baixando', ${p.disparoEm},
         ${t(p.protecaoCodigo)?.slice(0, 10) ?? null}, ${t(p.protecaoFases)?.slice(0, 10) ?? null},
         ${String(p.driver ?? '').slice(0, 40)}, ${indice}, 0, now(), now())`;
    return { id };
  }

  async atualizarProgresso(id: string, pct: number): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE oscilografias SET progresso = ${progressoValido(pct)}, updated_at = now()
       WHERE id = ${t(id)}::bpchar AND status = 'baixando'`;
  }

  /** Grava o JSON normalizado e passa para `nova` (baixada, nunca aberta). */
  async concluir(id: string, dados: OscilografiaNormalizada): Promise<void> {
    const oid = t(id);
    const rows = await this.prisma.$queryRaw<Array<{ equipamento_id: string }>>`
      SELECT equipamento_id FROM oscilografias WHERE id = ${oid}::bpchar`;
    if (!rows.length) throw new NotFoundException('Oscilografia não encontrada');
    const r = resumoNormalizada(dados);
    const rel = await this.storage.salvar(rows[0].equipamento_id, oid!, dados);
    await this.prisma.$executeRaw`
      UPDATE oscilografias
         SET status = 'nova', progresso = 100, erro = NULL, arquivo_dados = ${rel},
             taxa_hz = ${r.taxa_hz}, freq_nominal = ${r.freq_nominal}, amostras = ${r.amostras},
             inicio_falta_ms = ${r.inicio_falta_ms}, abertura_ms = ${r.abertura_ms},
             baixada_em = now(), updated_at = now()
       WHERE id = ${oid}::bpchar`;
  }

  async falhar(id: string, erro: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE oscilografias SET status = 'erro', erro = ${String(erro ?? 'Falha ao baixar do relé').slice(0, 2000)}, updated_at = now()
       WHERE id = ${t(id)}::bpchar`;
  }

  /** Já existe oscilografia (baixando ou baixada) do equipamento desde `desde`? Falhas não contam. */
  async existeRecente(equipamentoId: string, desde: Date): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ n: number }>>`
      SELECT COUNT(*)::int AS n FROM oscilografias
       WHERE equipamento_id = ${t(equipamentoId)}::bpchar
         AND status <> 'erro'
         AND (disparo_em >= ${desde} OR created_at >= ${desde})`;
    return Number(rows[0]?.n ?? 0) > 0;
  }

  // ---------------------------------------------------------------------------
  // Rotas
  // ---------------------------------------------------------------------------

  async listar(equipamentoId: string, user?: UsuarioOscilografia) {
    const eq = t(equipamentoId);
    if (!eq) throw new NotFoundException('equipamento nao encontrado');
    await this.scope.assertEntityInScope('equipamento', eq, user);
    let rows: LinhaOscilografia[];
    let pendentes = 0;
    try {
      rows = await this.prisma.$queryRaw<LinhaOscilografia[]>`
        SELECT o.id, o.equipamento_id, o.rele_id, o.disparo_em, o.protecao_codigo, o.protecao_fases, o.status,
               o.origem, o.progresso, o.erro, o.analisada_em, ua.nome AS analisada_por_nome
          FROM oscilografias o
          LEFT JOIN usuarios ua ON ua.id = o.analisada_por
         WHERE o.equipamento_id = ${eq}::bpchar
         ORDER BY o.disparo_em DESC, o.created_at DESC
         LIMIT 200`;
      const c = await this.prisma.$queryRaw<Array<{ n: number }>>`
        SELECT COUNT(*)::int AS n FROM oscilografias
         WHERE equipamento_id = ${eq}::bpchar AND status IN ('nova', 'pendente')`;
      pendentes = Number(c[0]?.n ?? 0);
    } catch (e) {
      if (!tabelaAusente(e)) throw e;
      this.logger.warn('[oscilografias] tabela ausente: aplicar db/manual-migrations/2026-12-14b_oscilografias.sql');
      return { itens: [], nao_analisadas: 0 };
    }
    const dics = await this.dicionarios(rows.map((r) => r.rele_id));
    return {
      itens: rows.map((r) => ({
        id: t(r.id),
        disparo_em: r.disparo_em,
        rotulo: rotuloOscilografia(r.protecao_codigo, r.origem, dics.get(t(r.rele_id) ?? '') ?? null),
        protecao_codigo: t(r.protecao_codigo),
        protecao_fases: t(r.protecao_fases),
        status: r.status,
        origem: r.origem,
        progresso: Number(r.progresso ?? 0),
        erro: r.erro,
        analisada_em: r.analisada_em,
        analisada_por_nome: r.analisada_por_nome ?? null,
      })),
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
    const dados = await this.storage.ler(r.arquivo_dados);
    if (!dados) throw new NotFoundException('Arquivo da oscilografia não encontrado');

    if (!r.aberta_em) {
      const uid = t(user?.id);
      const abriu = await this.prisma.$queryRaw<Array<{ status: string }>>`
        UPDATE oscilografias
           SET status = CASE WHEN status = 'nova' THEN 'pendente' ELSE status END,
               aberta_em = now(), aberta_por = ${uid}, updated_at = now()
         WHERE id = ${r.id}::bpchar AND aberta_em IS NULL
        RETURNING status`;
      if (abriu.length) {
        await this.auditar('oscilografia_aberta', r, user, cliente, `abriu a análise da oscilografia`, {
          status_antes: r.status,
          status_depois: abriu[0].status,
        });
      }
    }
    return dados;
  }

  async atualizar(
    id: string,
    dto: { comentario?: string | null; analisada?: boolean },
    user?: UsuarioOscilografia,
    cliente?: ClienteInfo | null,
  ) {
    const r = await this.linhaNoEscopo(id, user);
    if (!capacidades(papelCanonico(user?.role)).configOperacional) throw new ForbiddenException(MSG_SOMENTE_LEITURA);
    const uid = t(user?.id);

    if (dto.comentario !== undefined) {
      const novo = dto.comentario === null ? null : String(dto.comentario).trim().slice(0, 2000) || null;
      if (novo !== (r.comentario ?? null)) {
        await this.prisma.$executeRaw`
          UPDATE oscilografias SET comentario = ${novo}, updated_at = now() WHERE id = ${r.id}::bpchar`;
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
          UPDATE oscilografias
             SET status = ${novo},
                 analisada_em = ${marcar ? new Date() : null}, analisada_por = ${marcar ? uid : null},
                 aberta_em = COALESCE(aberta_em, now()), aberta_por = COALESCE(aberta_por, ${uid}),
                 updated_at = now()
           WHERE id = ${r.id}::bpchar AND status = ${r.status}`;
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
    const r = await this.linhaNoEscopo(id, user);
    this.assertBaixada(r);
    const dados = await this.storage.ler(r.arquivo_dados);
    if (!dados) throw new NotFoundException('Arquivo da oscilografia não encontrado');
    const estacao = r.equipamento_nome ?? 'Disjuntor';
    const base = nomeBaseComtrade(estacao, dados.inicio);
    const { cfg, dat } = gerarComtrade(dados, { estacao, dispositivo: r.fabricante_driver });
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
    solicitar: (equipamentoId: string) => Promise<{ id: string }>,
  ): Promise<{ id: string; status: 'baixando' }> {
    const eq = t(equipamentoId);
    if (!eq) throw new NotFoundException('equipamento nao encontrado');
    await this.scope.assertEntityInScope('equipamento', eq, user);
    const ctx = await this.contextoEquipamento(eq);
    if (!ctx) throw new NotFoundException('equipamento nao encontrado');
    if ((await this.comandarNaUnidade(eq, user)) === false) {
      throw new ForbiddenException({ message: 'Sem permissão para comandar nesta instalação', code: 'SEM_PERMISSAO_UNIDADE' });
    }

    let r: { id: string };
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
      extra: { equipamento_id: ctx.id, oscilografia_id: r.id, origem: 'manual' },
    });
    return { id: r.id, status: 'baixando' };
  }

  // ---------------------------------------------------------------------------
  // Internos
  // ---------------------------------------------------------------------------

  private async linhaNoEscopo(id: string, user?: UsuarioOscilografia): Promise<LinhaOscilografia> {
    const oid = t(id);
    if (!oid) throw new NotFoundException('Oscilografia não encontrada');
    const rows = await this.prisma.$queryRaw<LinhaOscilografia[]>`
      SELECT o.*, e.nome AS equipamento_nome, uo.nome AS aberta_por_nome, ua.nome AS analisada_por_nome
        FROM oscilografias o
        LEFT JOIN equipamentos e ON e.id = o.equipamento_id
        LEFT JOIN usuarios uo ON uo.id = o.aberta_por
        LEFT JOIN usuarios ua ON ua.id = o.analisada_por
       WHERE o.id = ${oid}::bpchar`;
    const r = rows[0];
    if (!r) throw new NotFoundException('Oscilografia não encontrada');
    r.id = t(r.id)!;
    r.equipamento_id = t(r.equipamento_id)!;
    await this.scope.assertEntityInScope('equipamento', r.equipamento_id, user);
    return r;
  }

  private assertBaixada(r: LinhaOscilografia): void {
    if (r.status === 'baixando') throw new ConflictException(`A oscilografia ainda está sendo baixada do relé (${Number(r.progresso ?? 0)}%)`);
    if (r.status === 'erro') throw new ConflictException(`A oscilografia falhou ao baixar do relé${r.erro ? `: ${r.erro}` : ''}`);
  }

  private async detalhe(r: LinhaOscilografia) {
    const dic = r.rele_id ? (await this.dicionarios([r.rele_id])).get(t(r.rele_id)!) ?? null : null;
    return {
      id: r.id,
      equipamento: { id: r.equipamento_id, nome: r.equipamento_nome ?? null },
      rele_id: t(r.rele_id),
      log_mqtt_id: t(r.log_mqtt_id),
      origem: r.origem,
      status: r.status,
      nao_analisada: naoAnalisada(r.status),
      rotulo: rotuloOscilografia(r.protecao_codigo, r.origem, dic),
      disparo_em: r.disparo_em,
      protecao_codigo: t(r.protecao_codigo),
      protecao_fases: t(r.protecao_fases),
      fabricante_driver: r.fabricante_driver,
      indice_rele: r.indice_rele,
      taxa_hz: num(r.taxa_hz),
      freq_nominal: num(r.freq_nominal),
      amostras: r.amostras,
      inicio_falta_ms: num(r.inicio_falta_ms),
      abertura_ms: num(r.abertura_ms),
      progresso: Number(r.progresso ?? 0),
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
    const rotulo = rotuloOscilografia(r.protecao_codigo, r.origem);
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
