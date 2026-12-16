import { Injectable, NotFoundException, BadRequestException, ForbiddenException, Logger } from '@nestjs/common';
import { PrismaService, PermissionScopeService, ScopedUser } from '@/core';
import { AuditoriaAcessosService } from '@/core/modules/usuarios/auditoria-acessos.service';
import { normalizarPapel } from '@/core/modules/auth/permission-scope.service';
import { capacidades, papelCanonico } from '@/core/modules/auth/papeis';
import type { ClienteInfo } from '@/core/common/cliente-info';
import { diffConfiguracaoDemanda, diffVazio, resumirDiff } from './configuracao-demanda-auditoria';
import { recortarEquipamentosIds } from './recorte-operador';
import { CreateConfiguracaoDemandaDto } from './dto/create-configuracao-demanda.dto';
import { UpdateConfiguracaoDemandaDto } from './dto/update-configuracao-demanda.dto';

@Injectable()
export class ConfiguracaoDemandaService {
  private readonly logger = new Logger(ConfiguracaoDemandaService.name);

  constructor(
    private prisma: PrismaService,
    private scopeService: PermissionScopeService,
    private auditoria: AuditoriaAcessosService,
  ) {}

  /**
   * Busca configuração por unidade
   */
  async findByUnidade(unidadeId: string, user?: ScopedUser) {
    if (user) await this.scopeService.assertEntityInScope('unidade', unidadeId.trim(), user);
    try {
      const configuracao = await this.prisma.$queryRaw<any[]>`
        SELECT
          c.id,
          c.unidade_id,
          c.fonte,
          c.equipamentos_ids,
          c.mostrar_detalhes,
          c.intervalo_atualizacao,
          c.aplicar_perdas,
          c.fator_perdas,
          c.valor_contratado,
          c.percentual_adicional,
          c.fluxo_fontes,
          c.created_at,
          c.updated_at,
          u.nome as unidade_nome
        FROM configuracao_demanda c
        JOIN unidades u ON u.id = c.unidade_id
        WHERE c.unidade_id = ${unidadeId}
        LIMIT 1
      `;

      if (!configuracao || configuracao.length === 0) {
        console.log(`📊 Nenhuma configuração encontrada para unidade ${unidadeId}`);
        return null;
      }

      const config = configuracao[0];

      // Limpar espaços dos campos de texto (PostgreSQL char fields podem ter padding)
      if (config.id && typeof config.id === 'string') {
        config.id = config.id.trim();
      }
      if (config.unidade_id && typeof config.unidade_id === 'string') {
        config.unidade_id = config.unidade_id.trim();
      }

      // Parse JSON field se necessário
      if (typeof config.equipamentos_ids === 'string') {
        config.equipamentos_ids = JSON.parse(config.equipamentos_ids);
      }
      const eqScope = user ? await this.scopeService.getEquipamentosScope(user) : null;
      if (eqScope) config.equipamentos_ids = recortarEquipamentosIds(config.equipamentos_ids, eqScope);
      if (config.fluxo_fontes && eqScope) {
        const f = config.fluxo_fontes as Record<string, string[]>;
        config.fluxo_fontes = Object.fromEntries(
          Object.entries(f).map(([k, v]) => [k, recortarEquipamentosIds(v, eqScope)]),
        );
      }

      console.log(`📊 Configuração encontrada para unidade ${unidadeId}:`, config.id);
      return config;
    } catch (error) {
      // Se o erro for porque a unidade não existe, retornar null para permitir criação
      console.log(`⚠️ Aviso ao buscar configuração: ${error.message}`);

      // Verificar se é apenas uma query vazia (sem resultados) - não é um erro real
      if (error.message && error.message.includes('No data returned')) {
        console.log(`📊 Nenhuma configuração encontrada para unidade ${unidadeId} (query vazia)`);
        return null;
      }

      // Para outros erros reais, ainda lanç-los
      console.error('Erro ao buscar configuração:', error);
      // Mas vamos retornar null ao invés de lançar erro para permitir criação
      return null;
    }
  }

  /**
   * Lista todas as configurações
   */
  async findAll(user?: ScopedUser) {
    try {
      // Scope RBAC: filtrar por planta no escopo, se houver
      const scope = await this.scopeService.getScope(user);
      const configuracoes = !this.scopeService.isScoped(scope)
        ? await this.prisma.$queryRaw<any[]>`
        SELECT
          c.id,
          c.unidade_id,
          c.fonte,
          c.equipamentos_ids,
          c.mostrar_detalhes,
          c.intervalo_atualizacao,
          c.aplicar_perdas,
          c.fator_perdas,
          c.valor_contratado,
          c.percentual_adicional,
          c.created_at,
          c.updated_at,
          u.nome as unidade_nome,
          p.nome as planta_nome
        FROM configuracao_demanda c
        JOIN unidades u ON u.id = c.unidade_id
        JOIN plantas p ON p.id = u.planta_id
        ORDER BY p.nome, u.nome
      `
        : scope.length === 0
        ? []
        : await this.prisma.$queryRaw<any[]>`
        SELECT
          c.id,
          c.unidade_id,
          c.fonte,
          c.equipamentos_ids,
          c.mostrar_detalhes,
          c.intervalo_atualizacao,
          c.aplicar_perdas,
          c.fator_perdas,
          c.valor_contratado,
          c.percentual_adicional,
          c.created_at,
          c.updated_at,
          u.nome as unidade_nome,
          p.nome as planta_nome
        FROM configuracao_demanda c
        JOIN unidades u ON u.id = c.unidade_id
        JOIN plantas p ON p.id = u.planta_id
        WHERE TRIM(p.id) = ANY(${scope})
        ORDER BY p.nome, u.nome
      `;

      // Operador: só instalações com equipamento liberado e, nelas, só os liberados.
      const eqScope = user ? await this.scopeService.getEquipamentosScope(user) : null;
      const unidades = eqScope ? new Set((await this.scopeService.getUnidadesScope(user)) ?? []) : null;

      // Parse JSON fields
      return configuracoes
        .filter((config) => !unidades || unidades.has(String(config.unidade_id ?? '').trim()))
        .map(config => {
          if (typeof config.equipamentos_ids === 'string') {
            config.equipamentos_ids = JSON.parse(config.equipamentos_ids);
          }
          if (eqScope) config.equipamentos_ids = recortarEquipamentosIds(config.equipamentos_ids, eqScope);
          return config;
        });
    } catch (error) {
      console.error('Erro ao listar configurações:', error);
      throw new BadRequestException('Erro ao listar configurações');
    }
  }

  /**
   * Cria nova configuração
   */
  async create(data: CreateConfiguracaoDemandaDto, userId?: string, user?: ScopedUser) {
    if (user && data.unidade_id) await this.scopeService.assertEntityInScope('unidade', data.unidade_id.trim(), user);
    try {
      // Verificar se unidade existe
      const unidade = await this.prisma.unidades.findUnique({
        where: { id: data.unidade_id }
      });

      if (!unidade) {
        throw new NotFoundException('Unidade não encontrada');
      }

      // Verificar se já existe configuração para esta unidade
      const existing = await this.findByUnidade(data.unidade_id);
      if (existing) {
        throw new BadRequestException('Já existe configuração para esta unidade');
      }

      // Gerar ID único
      const id = 'cfg' + Date.now().toString(36) + Math.random().toString(36).substr(2);
      const now = new Date();

      await this.prisma.$executeRaw`
        INSERT INTO configuracao_demanda (
          id,
          unidade_id,
          fonte,
          equipamentos_ids,
          mostrar_detalhes,
          intervalo_atualizacao,
          aplicar_perdas,
          fator_perdas,
          valor_contratado,
          percentual_adicional,
          created_at,
          updated_at,
          created_by
        ) VALUES (
          ${id},
          ${data.unidade_id},
          ${data.fonte || 'AGRUPAMENTO'},
          ${JSON.stringify((data.equipamentos_ids || []).map((id: string) => id.trim()))}::json,
          ${data.mostrar_detalhes !== false},
          ${data.intervalo_atualizacao || 30},
          ${data.aplicar_perdas !== false},
          ${data.fator_perdas || 3.0},
          ${data.valor_contratado || null},
          ${data.percentual_adicional || 10.0},
          ${now},
          ${now},
          ${userId || null}
        )
      `;

      return {
        id,
        ...data,
        created_at: now,
        updated_at: now,
        message: 'Configuração criada com sucesso'
      };
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof BadRequestException) {
        throw error;
      }
      console.error('Erro ao criar configuração:', error);
      throw new BadRequestException('Erro ao criar configuração');
    }
  }

  /**
   * Atualiza configuração existente
   */
  async update(id: string, data: UpdateConfiguracaoDemandaDto, userId?: string, user?: ScopedUser) {
    if (user) {
      const existing = await this.prisma.$queryRaw<any[]>`SELECT unidade_id FROM configuracao_demanda WHERE id = ${id.trim()} LIMIT 1`;
      const unidadeId = existing?.[0]?.unidade_id?.trim();
      if (unidadeId) await this.scopeService.assertEntityInScope('unidade', unidadeId, user);
    }
    console.log('\n⚠️ [SERVICE] update() chamado com ID:', id);
    console.log('  - Este ID parece ser unidadeId?', id.startsWith('cmh'));

    try {
      // Verificar se configuração existe
      const existing = await this.prisma.$queryRaw<any[]>`
        SELECT id FROM configuracao_demanda WHERE id = ${id}
      `;

      if (!existing || existing.length === 0) {
        console.error('❌ [SERVICE] Configuração não encontrada para ID:', id);
        throw new NotFoundException('Configuração não encontrada');
      }

      const now = new Date();
      const updates = [];
      const values = [];

      if (data.fonte !== undefined) {
        updates.push('fonte = $' + (values.length + 1));
        values.push(data.fonte);
      }

      if (data.equipamentos_ids !== undefined) {
        // Limpar espaços dos IDs antes de salvar
        console.log('  📝 [SERVICE-UPDATE] Atualizando equipamentos_ids:', data.equipamentos_ids);
        const equipamentosIdsTrimmed = data.equipamentos_ids.map((id: string) => id.trim());
        console.log('  📝 [SERVICE-UPDATE] IDs limpos:', equipamentosIdsTrimmed);
        updates.push('equipamentos_ids = $' + (values.length + 1) + '::json');
        values.push(JSON.stringify(equipamentosIdsTrimmed));
      }

      if (data.mostrar_detalhes !== undefined) {
        updates.push('mostrar_detalhes = $' + (values.length + 1));
        values.push(data.mostrar_detalhes);
      }

      if (data.intervalo_atualizacao !== undefined) {
        updates.push('intervalo_atualizacao = $' + (values.length + 1));
        values.push(data.intervalo_atualizacao);
      }

      if (data.aplicar_perdas !== undefined) {
        updates.push('aplicar_perdas = $' + (values.length + 1));
        values.push(data.aplicar_perdas);
      }

      if (data.fator_perdas !== undefined) {
        updates.push('fator_perdas = $' + (values.length + 1));
        values.push(data.fator_perdas);
      }

      if (data.valor_contratado !== undefined) {
        updates.push('valor_contratado = $' + (values.length + 1));
        values.push(data.valor_contratado);
      }

      if (data.percentual_adicional !== undefined) {
        updates.push('percentual_adicional = $' + (values.length + 1));
        values.push(data.percentual_adicional);
      }

      if (data.fluxo_fontes !== undefined) {
        updates.push('fluxo_fontes = $' + (values.length + 1) + '::jsonb');
        values.push(data.fluxo_fontes === null ? null : JSON.stringify(data.fluxo_fontes));
      }

      // Sempre atualizar updated_at e updated_by
      updates.push('updated_at = $' + (values.length + 1));
      values.push(now);

      if (userId) {
        updates.push('updated_by = $' + (values.length + 1));
        values.push(userId);
      }

      // Adicionar o ID no final
      values.push(id);

      const query = `
        UPDATE configuracao_demanda
        SET ${updates.join(', ')}
        WHERE id = $${values.length}
      `;

      await this.prisma.$executeRawUnsafe(query, ...values);

      return {
        id,
        ...data,
        updated_at: now,
        message: 'Configuração atualizada com sucesso'
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      console.error('Erro ao atualizar configuração:', error);
      throw new BadRequestException('Erro ao atualizar configuração');
    }
  }

  /**
   * Atualiza configuração por unidade_id (cria se não existir)
   */
  async updateByUnidade(
    unidadeId: string,
    data: UpdateConfiguracaoDemandaDto,
    userId?: string,
    user?: ScopedUser & { nome?: string | null; email?: string | null; permissions?: string[] },
    cliente?: ClienteInfo,
  ) {
    const uid = unidadeId.trim();
    if (user) await this.scopeService.assertEntityInScope('unidade', uid, user);

    const { demanda_geracao, demanda_carga, ...dataConfig } = data;
    const configAntes = await this.findByUnidade(uid);
    const unidadeAntes = await this.prisma.unidades.findFirst({
      where: { id: uid },
      select: { nome: true, demanda_geracao: true, demanda_carga: true, planta: { select: { id: true, nome: true } } },
    });

    // Demanda contratada é dado da unidade: mudar exige a mesma permissão do PUT /unidades/:id.
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    const mudaDemanda =
      (demanda_geracao !== undefined && num(demanda_geracao) !== num(unidadeAntes?.demanda_geracao)) ||
      (demanda_carga !== undefined && num(demanda_carga) !== num(unidadeAntes?.demanda_carga));
    // Demanda contratada é configuração técnica (NEXON-20): Admin e analistas (o
    // de operação não tem unidades.manage, mas configura).
    if (mudaDemanda && !user?.permissions?.includes('unidades.manage')
        && !capacidades(papelCanonico(user?.role)).configTecnica) {
      throw new ForbiddenException('Sem permissão para alterar a demanda contratada da unidade');
    }

    if (dataConfig.fluxo_fontes !== undefined) {
      dataConfig.fluxo_fontes = await this.sanitizarFluxoFontes(uid, dataConfig.fluxo_fontes);
    }
    const resultado = await this.salvarPorUnidade(uid, dataConfig, userId);

    // Demandas contratadas moram na unidade (o medidor do card e o gráfico leem de lá).
    const demandas: { demanda_geracao?: number | null; demanda_carga?: number | null } = {};
    if (demanda_geracao !== undefined) demandas.demanda_geracao = demanda_geracao;
    if (demanda_carga !== undefined) demandas.demanda_carga = demanda_carga;
    if (Object.keys(demandas).length > 0) {
      await this.prisma.unidades.update({ where: { id: uid }, data: demandas });
    }

    await this.auditar(uid, { ...(configAntes ?? {}), ...(unidadeAntes ?? {}) }, { ...data }, unidadeAntes, user, cliente);
    return resultado;
  }

  /**
   * Trilha (auditoria_acessos, acao 'configuracao_demanda'): só grava o que mudou,
   * com nomes de unidade, planta e equipamentos para a busca. Falha só loga.
   */
  private async auditar(
    unidadeId: string,
    antes: Record<string, unknown>,
    depois: Record<string, unknown>,
    unidade: { nome: string; planta: { id: string; nome: string } | null } | null,
    user?: ScopedUser & { nome?: string | null; email?: string | null },
    cliente?: ClienteInfo,
  ) {
    try {
      const diff = diffConfiguracaoDemanda(antes, depois);
      if (diffVazio(diff)) return;

      const idsCitados = [...diff.adicionados, ...diff.removidos];
      const equipamentos = idsCitados.length
        ? await this.prisma.equipamentos.findMany({
            where: { id: { in: idsCitados }, unidade_id: unidadeId },
            select: { id: true, nome: true },
          })
        : [];
      const nomes = Object.fromEntries(equipamentos.map((e) => [e.id.trim(), e.nome]));
      const comNome = (ids: string[]) => ids.map((id) => ({ id, nome: nomes[id] ?? null }));
      const plantaId = unidade?.planta?.id?.trim();
      const resumo = resumirDiff(diff, nomes);

      await this.auditoria.registrar({
        autorId: user?.id ?? null,
        alvoUsuarioId: null,
        acao: 'configuracao_demanda',
        mensagem: `Configuração da demanda alterada — ${unidade?.nome ?? unidadeId}: ${resumo}`,
        plantaIds: plantaId ? [plantaId] : [],
        unidadeIds: [unidadeId],
        dispositivo: cliente?.dispositivo ?? null,
        detalhes: {
          usuario: user
            ? {
                id: user.id?.trim() ?? null,
                nome: user.nome ?? null,
                email: user.email ?? null,
                papel: user.role ? normalizarPapel(user.role) : null,
              }
            : null,
          unidade: { id: unidadeId, nome: unidade?.nome ?? null },
          planta: plantaId ? { id: plantaId, nome: unidade?.planta?.nome ?? null } : null,
          campos_alterados: diff.campos.map((c) => c.campo),
          alteracoes: diff.campos,
          equipamentos_adicionados: comNome(diff.adicionados),
          equipamentos_removidos: comNome(diff.removidos),
          resumo,
          ip: cliente?.ip ?? null,
          user_agent: cliente?.userAgent ?? null,
        },
      });
    } catch (e) {
      this.logger.warn(`[auditoria] configuração da demanda não registrada (${unidadeId}): ${(e as Error).message}`);
    }
  }

  private async salvarPorUnidade(unidadeId: string, data: UpdateConfiguracaoDemandaDto, userId?: string) {
    console.log('\n🔍 [SERVICE] updateByUnidade iniciado');
    console.log('  - unidadeId:', unidadeId);
    console.log('  - data:', JSON.stringify(data, null, 2));
    console.log('  - userId:', userId);

    try {
      // Buscar configuração existente
      console.log('📊 [SERVICE] Buscando configuração existente...');
      const config = await this.findByUnidade(unidadeId);
      console.log('  - Configuração encontrada?', config ? 'SIM' : 'NÃO');

      if (!config) {
        console.log(`📝 [SERVICE] Criando nova configuração para unidade ${unidadeId}`);
        console.log('  📝 [SERVICE-CREATE] equipamentos_ids recebidos:', data.equipamentos_ids);
        console.log('  📝 [SERVICE-CREATE] quantidade de IDs:', data.equipamentos_ids?.length || 0);

        // Se não existe, criar nova configuração
        // Remover check de duplicação no create() para permitir criação
        const id = 'cfg' + Date.now().toString(36) + Math.random().toString(36).substr(2);
        const now = new Date();

        await this.prisma.$executeRaw`
          INSERT INTO configuracao_demanda (
            id,
            unidade_id,
            fonte,
            equipamentos_ids,
            mostrar_detalhes,
            intervalo_atualizacao,
            aplicar_perdas,
            fator_perdas,
            valor_contratado,
            percentual_adicional,
            fluxo_fontes,
            created_at,
            updated_at,
            created_by
          ) VALUES (
            ${id},
            ${unidadeId},
            ${data.fonte || 'AGRUPAMENTO'},
            ${(() => {
              const ids = (data.equipamentos_ids || []).map((id: string) => id.trim());
              console.log('  📝 [SERVICE-CREATE-SQL] Salvando IDs limpos no banco:', ids);
              return JSON.stringify(ids);
            })()}::json,
            ${data.mostrar_detalhes !== false},
            ${data.intervalo_atualizacao || 30},
            ${data.aplicar_perdas !== false},
            ${data.fator_perdas || 3.0},
            ${data.valor_contratado || null},
            ${data.percentual_adicional || 10.0},
            ${data.fluxo_fontes ? JSON.stringify(data.fluxo_fontes) : null}::jsonb,
            ${now},
            ${now},
            ${userId || null}
          )
        `;

        return {
          id,
          unidade_id: unidadeId,
          ...data,
          created_at: now,
          updated_at: now,
          message: 'Configuração criada com sucesso'
        };
      }

      console.log(`📝 Atualizando configuração ${config.id} para unidade ${unidadeId}`);
      console.log(`  - ID com trim: '${config.id}'`);
      console.log(`  - ID length: ${config.id.length}`);

      // Se existe, atualizar
      return this.update(config.id, data, userId);
    } catch (error) {
      console.error('❌ Erro ao atualizar/criar configuração por unidade:', error);

      // Se for erro específico, relançar
      if (error instanceof NotFoundException || error instanceof BadRequestException) {
        throw error;
      }

      // Erro genérico
      throw new BadRequestException('Erro ao salvar configuração de demanda');
    }
  }

  /**
   * Fontes do painel Demanda/Fluxo: só as chaves geracao/carga/rede, ids aparados, sem repetição
   * e só equipamentos DESTA unidade (um id de outra instalação nunca entra — isolamento por dono).
   */
  private async sanitizarFluxoFontes(
    unidadeId: string,
    f: { geracao?: string[]; carga?: string[]; rede?: string[] } | null | undefined,
  ): Promise<{ geracao: string[]; carga: string[]; rede: string[] } | null> {
    if (f === null || f === undefined) return null;
    const lista = (v: unknown) =>
      Array.isArray(v) ? [...new Set(v.map((x) => String(x ?? '').trim()).filter(Boolean))] : [];
    const bruto = { geracao: lista(f.geracao), carga: lista(f.carga), rede: lista(f.rede) };
    const todos = [...new Set([...bruto.geracao, ...bruto.carga, ...bruto.rede])];
    const daUnidade = todos.length
      ? await this.prisma.equipamentos.findMany({
          where: { id: { in: todos }, unidade_id: unidadeId, deleted_at: null },
          select: { id: true },
        })
      : [];
    const ok = new Set(daUnidade.map((e) => e.id.trim()));
    return {
      geracao: bruto.geracao.filter((id) => ok.has(id)),
      carga: bruto.carga.filter((id) => ok.has(id)),
      rede: bruto.rede.filter((id) => ok.has(id)),
    };
  }

  /**
   * Remove configuração
   */
  async remove(id: string, user?: ScopedUser) {
    if (user) {
      const existing = await this.prisma.$queryRaw<any[]>`SELECT unidade_id FROM configuracao_demanda WHERE id = ${id.trim()} LIMIT 1`;
      const unidadeId = existing?.[0]?.unidade_id?.trim();
      if (unidadeId) await this.scopeService.assertEntityInScope('unidade', unidadeId, user);
    }
    try {
      const result = await this.prisma.$executeRaw`
        DELETE FROM configuracao_demanda WHERE id = ${id}
      `;

      if (result === 0) {
        throw new NotFoundException('Configuração não encontrada');
      }

      return { message: 'Configuração removida com sucesso' };
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      console.error('Erro ao remover configuração:', error);
      throw new BadRequestException('Erro ao remover configuração');
    }
  }
}