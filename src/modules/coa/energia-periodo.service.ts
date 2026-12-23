import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService, PermissionScopeService, ScopedUser } from '@/core';
import { AgregadoDiarioService } from '../equipamentos-dados/services/agregado-diario.service';
import { diaLocal, somarDias } from '../equipamentos-dados/services/agregado-diario';
import { FonteGeracaoService } from '../geracao-analise/fonte-geracao.service';
import { CacheRevalidado } from '../../shared/util/cache-revalidado';
import { chaveDoEscopo } from './chave-escopo';
import { somarPeriodos, type TotaisPeriodo } from './energia-periodo';

export interface EnergiaPeriodoResposta extends TotaisPeriodo {
  /** Dia local (Brasília) de referência. */
  dia: string;
  /** Há inversor / Power Meter nas plantas: false = o app mostra "—" naquela coluna. */
  temGeracao: boolean;
  temConsumo: boolean;
  plantas: Array<{ id: string; nome: string } & TotaisPeriodo>;
  calculadoEm: string;
}

const CACHE_MS = 2 * 60_000;

/**
 * Totais Hoje / Mês / Ano do Início dos apps (NEXON-184), só das plantas com status
 * "ativa". Geração = inversores, consumo = Power Meters, pelo resumo diário (ADR 0003).
 * Regra da soma em energia-periodo.ts.
 */
@Injectable()
export class EnergiaPeriodoService {
  private readonly logger = new Logger(EnergiaPeriodoService.name);
  private readonly cache = new CacheRevalidado<EnergiaPeriodoResposta>(CACHE_MS, 5 * 60_000, (e) =>
    this.logger.warn(`[energia-periodo] atualização em segundo plano falhou: ${e instanceof Error ? e.message : e}`));

  constructor(
    private readonly prisma: PrismaService,
    private readonly scopeService: PermissionScopeService,
    private readonly agregado: AgregadoDiarioService,
    private readonly fontes: FonteGeracaoService,
  ) {}

  async totais(user?: ScopedUser, agora = new Date()): Promise<EnergiaPeriodoResposta> {
    return this.cache.obter(await this.chaveDoCache(user), () => this.calcular(user, agora));
  }

  private async chaveDoCache(user?: ScopedUser): Promise<string> {
    return chaveDoEscopo(...(await Promise.all([this.scopeService.getScope(user), this.scopeService.acessoPorEquipamento(user)])));
  }

  /** Totais globais sempre prontos (NEXON-253; ver CoaService.aquecer). */
  @Interval(110_000)
  async aquecer(): Promise<void> {
    if (process.env.NODE_ENV !== 'production' || process.env.COA_AQUECER === 'off') return;
    await this.cache.recalcular(await this.chaveDoCache(), () => this.calcular(undefined, new Date()))
      .catch((e) => this.logger.warn(`[energia-periodo] aquecimento falhou: ${e?.message ?? e}`));
  }

  private async calcular(user: ScopedUser | undefined, agora: Date): Promise<EnergiaPeriodoResposta> {
    const hoje = diaLocal(agora);
    const scope = await this.scopeService.getScope(user);
    const scopeFilter = this.scopeService.isScoped(scope)
      ? (scope.length === 0 ? { id: '__NEVER__' } : { id: { in: scope } })
      : {};
    const acesso = await this.scopeService.acessoPorEquipamento(user);
    const liberado = (id: string) => !acesso || acesso.equipamentos.has(id);

    const plantas = await this.prisma.plantas.findMany({
      where: { deleted_at: null, status: 'ativa', ...scopeFilter },
      select: { id: true, nome: true },
      orderBy: { nome: 'asc' },
    });
    const unidades = await this.prisma.unidades.findMany({
      where: {
        deleted_at: null,
        planta_id: { in: plantas.map((p) => p.id) },
        ...(acesso && { id: { in: [...acesso.unidades] } }),
      },
      select: { id: true, planta_id: true },
    });
    const plantaDaUnidade = new Map(unidades.map((u) => [u.id.trim(), String(u.planta_id).trim()]));
    const unidadeIds = [...plantaDaUnidade.keys()];

    const papel = new Map<string, { plantaId: string; tipo: 'geracao' | 'consumo' }>();
    if (unidadeIds.length) {
      // Inversores: mesma lista da análise de geração (um por tópico MQTT, sem a TON).
      const inversores = await this.fontes.inversoresComChave(unidadeIds);
      for (const [u, invs] of inversores) {
        const plantaId = plantaDaUnidade.get(u);
        if (!plantaId) continue;
        for (const i of invs) if (liberado(i.id)) papel.set(i.id, { plantaId, tipo: 'geracao' });
      }
      // Power Meters: só a categoria "Power Meter". O medidor da concessionária (Padrão de
      // Energia, SSU, Gateway) mede o líquido no ponto de conexão e fica de fora.
      const medidores = await this.prisma.$queryRaw<Array<{ id: string; u: string }>>`
        SELECT TRIM(e.id) AS id, TRIM(e.unidade_id) AS u
        FROM equipamentos e
        JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id
        JOIN categorias_equipamentos c ON c.id = t.categoria_id
        WHERE e.unidade_id = ANY(${unidadeIds}::bpchar[]) AND e.deleted_at IS NULL
          AND c.nome = 'Power Meter'`;
      for (const m of medidores) {
        const plantaId = plantaDaUnidade.get(m.u);
        if (plantaId && liberado(m.id) && !papel.has(m.id)) papel.set(m.id, { plantaId, tipo: 'consumo' });
      }
    }

    const ids = [...papel.keys()];
    const linhas = ids.length ? await this.agregado.porDia(ids, `${hoje.slice(0, 4)}-01-01`, somarDias(hoje, 1)) : [];
    const { total, porPlanta } = somarPeriodos(linhas, papel, hoje);
    const tipos = [...papel.values()];
    const vazio = { geracaoKwh: 0, consumoKwh: 0 };

    this.logger.log(`[energia-periodo] ${plantas.length} planta(s), ${ids.length} equipamento(s), ${linhas.length} dia(s)`);
    return {
      dia: hoje,
      ...total,
      temGeracao: tipos.some((t) => t.tipo === 'geracao'),
      temConsumo: tipos.some((t) => t.tipo === 'consumo'),
      plantas: plantas.map((p) => {
        const t = porPlanta.get(p.id.trim());
        return { id: p.id.trim(), nome: p.nome, hoje: t?.hoje ?? vazio, mes: t?.mes ?? vazio, ano: t?.ano ?? vazio };
      }),
      calculadoEm: agora.toISOString(),
    };
  }
}
