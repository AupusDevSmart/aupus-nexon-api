import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { PrismaService, PermissionScopeService, ScopedUser } from '@/core';
import { Prisma } from '@/core';

import {
  CreateEquipamentoPontoDto,
  UpdateEquipamentoPontoDto,
  EquipamentoPontoResponseDto,
  PONTO_TIPOS,
} from './dto/equipamento-ponto.dto';

/**
 * CRUD de pontos logicos por equipamento.
 *
 * Regras:
 *  - Equipamento precisa existir (deleted_at IS NULL).
 *  - Equipamento precisa estar com automacao=true para receber pontos. Se nao,
 *    409 com mensagem orientativa — frontend marca o check antes de adicionar.
 *  - nome eh UNIQUE por equipamento (banco garante via @@unique). Conflict
 *    eh mapeado pra 409.
 *  - Soft delete via deleted_at.
 *  - Listagem filtra deleted_at IS NULL por padrao; equipamento alvo pode estar
 *    soft-deletado, mas a maioria dos consumidores nao se importa.
 */
@Injectable()
export class EquipamentoPontosService {
  private readonly logger = new Logger(EquipamentoPontosService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly scopeService: PermissionScopeService,
  ) {}

  async list(equipamentoId: string, user?: ScopedUser): Promise<EquipamentoPontoResponseDto[]> {
    const eqId = equipamentoId.trim();
    await this.assertEquipamentoExists(eqId);
    if (user) await this.scopeService.assertEntityInScope('equipamento', eqId, user);

    const rows = await this.prisma.equipamento_pontos.findMany({
      where: { equipamento_id: eqId, deleted_at: null, tipo: { not: 'operacao' } },
      orderBy: [{ ordem: 'asc' }, { tipo: 'asc' }, { nome: 'asc' }],
    });
    // Comando ligado a uma BO ON/OFF (ton_bo.pulso_ms = 0): a tela oferece Ligar/Desligar em vez do pulso.
    const onoff = new Set(
      (await this.prisma.ton_bo.findMany({
        where: { equipamento_ponto_id: { in: rows.filter((r) => r.tipo === 'comando').map((r) => r.id) }, pulso_ms: 0, ativo: true, deleted_at: null },
        select: { equipamento_ponto_id: true },
      })).map((b) => (b.equipamento_ponto_id ?? '').trim()),
    );
    return rows.map((r) => ({ ...this.toResponse(r), ...(r.tipo === 'comando' ? { onoff: onoff.has(r.id.trim()) } : {}) }));
  }

  async create(
    equipamentoId: string,
    dto: CreateEquipamentoPontoDto,
    user?: ScopedUser,
  ): Promise<EquipamentoPontoResponseDto> {
    const eqId = equipamentoId.trim();
    await this.assertEquipamentoAutomatizado(eqId);
    if (user) await this.scopeService.assertEntityInScope('equipamento', eqId, user);

    if (!PONTO_TIPOS.includes(dto.tipo)) {
      throw new BadRequestException(
        `tipo invalido (${dto.tipo}); aceito: ${PONTO_TIPOS.join(', ')}`,
      );
    }

    const nome = dto.nome.trim();
    const unidade = dto.unidade?.trim() ?? null;

    // Reaproveita soft-deletado com mesmo nome (UPDATE deleted_at=null + refresh).
    // Evita conflict no UNIQUE (equipamento_id, nome) quando user remove e recria
    // ponto com o mesmo nome. Preserva o id e o audit trail.
    const softDeletado = await this.prisma.equipamento_pontos.findFirst({
      where: { equipamento_id: eqId, nome, deleted_at: { not: null } },
      select: { id: true },
    });
    if (softDeletado) {
      const row = await this.prisma.equipamento_pontos.update({
        where: { id: softDeletado.id },
        data: {
          tipo: dto.tipo,
          nome,
          unidade,
          ordem: dto.ordem ?? 0,
          ativo: dto.ativo ?? true,
          deleted_at: null,
        },
      });
      return this.toResponse(row);
    }

    try {
      const row = await this.prisma.equipamento_pontos.create({
        data: {
          equipamento_id: eqId,
          tipo: dto.tipo,
          nome,
          unidade,
          ordem: dto.ordem ?? 0,
          ativo: dto.ativo ?? true,
        },
      });
      return this.toResponse(row);
    } catch (err: unknown) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException(
          `Ja existe ponto com nome "${dto.nome}" para esse equipamento`,
        );
      }
      throw err;
    }
  }

  async update(
    equipamentoId: string,
    pontoId: string,
    dto: UpdateEquipamentoPontoDto,
    user?: ScopedUser,
  ): Promise<EquipamentoPontoResponseDto> {
    const eqId = equipamentoId.trim();
    const pId = pontoId.trim();
    await this.assertPontoExists(eqId, pId);
    if (user) await this.scopeService.assertEntityInScope('equipamento', eqId, user);

    if (dto.tipo !== undefined && !PONTO_TIPOS.includes(dto.tipo)) {
      throw new BadRequestException(
        `tipo invalido (${dto.tipo}); aceito: ${PONTO_TIPOS.join(', ')}`,
      );
    }

    const data: Prisma.equipamento_pontosUpdateInput = {};
    if (dto.tipo !== undefined) data.tipo = dto.tipo;
    if (dto.nome !== undefined) data.nome = dto.nome.trim();
    if (dto.unidade !== undefined)
      data.unidade = dto.unidade?.trim() ?? null;
    if (dto.ordem !== undefined) data.ordem = dto.ordem;
    if (dto.ativo !== undefined) data.ativo = dto.ativo;

    try {
      const row = await this.prisma.equipamento_pontos.update({
        where: { id: pId },
        data,
      });
      return this.toResponse(row);
    } catch (err: unknown) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException(
          `Ja existe ponto com nome "${dto.nome}" para esse equipamento`,
        );
      }
      throw err;
    }
  }

  async remove(equipamentoId: string, pontoId: string, user?: ScopedUser): Promise<void> {
    const eqId = equipamentoId.trim();
    const pId = pontoId.trim();
    await this.assertPontoExists(eqId, pId);
    if (user) await this.scopeService.assertEntityInScope('equipamento', eqId, user);

    // Cascade manual: ton_bo.equipamento_ponto_id -> NULL antes de soft-delete.
    // FK do schema eh ON DELETE SET NULL mas so atua em hard delete; soft delete
    // deixaria mapeamentos orfaos apontando pra ponto inexistente.
    await this.prisma.$transaction(async (tx) => {
      await tx.ton_bo.updateMany({
        where: { equipamento_ponto_id: pId, deleted_at: null },
        data: { equipamento_ponto_id: null },
      });
      await tx.equipamento_pontos.update({
        where: { id: pId },
        data: { deleted_at: new Date() },
      });
    });
  }

  private async assertEquipamentoExists(equipamentoId: string) {
    const eq = await this.prisma.equipamentos.findFirst({
      where: { id: equipamentoId, deleted_at: null },
      select: { id: true, automacao: true },
    });
    if (!eq) {
      throw new NotFoundException(
        `Equipamento ${equipamentoId} nao encontrado`,
      );
    }
    return eq;
  }

  private async assertEquipamentoAutomatizado(equipamentoId: string) {
    const eq = await this.assertEquipamentoExists(equipamentoId);
    if (eq.automacao) return;
    // Modelo novo (Fase 7): quem manda é "Possui SCS" (colunas scs_comando/
    // scs_status). `automacao` é o flag legado — aceito os dois enquanto convivem.
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
      SELECT (COALESCE(scs_comando, false) OR COALESCE(scs_status, false)) AS ok
      FROM equipamentos WHERE TRIM(id) = ${equipamentoId.trim()} LIMIT 1`;
    if (rows[0]?.ok) return;
    throw new ConflictException(
      'Equipamento sem SCS. Marque "Possui SCS" (comando/status) no cadastro antes de adicionar pontos.',
    );
  }

  private async assertPontoExists(equipamentoId: string, pontoId: string) {
    const ponto = await this.prisma.equipamento_pontos.findFirst({
      where: { id: pontoId, equipamento_id: equipamentoId, deleted_at: null },
      select: { id: true },
    });
    if (!ponto) {
      throw new NotFoundException(
        `Ponto ${pontoId} nao encontrado no equipamento ${equipamentoId}`,
      );
    }
  }

  private isUniqueViolation(err: unknown): boolean {
    return (
      err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
    );
  }

  private toResponse = (row: {
    id: string;
    equipamento_id: string;
    tipo: string;
    nome: string;
    unidade: string | null;
    ordem: number;
    ativo: boolean;
    evento?: string | null;
    created_at: Date;
    updated_at: Date;
  }): EquipamentoPontoResponseDto => ({
    id: row.id,
    equipamento_id: row.equipamento_id,
    tipo: row.tipo as EquipamentoPontoResponseDto['tipo'],
    nome: row.nome,
    evento: row.evento ?? null,
    unidade: row.unidade,
    ordem: row.ordem,
    ativo: row.ativo,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}
