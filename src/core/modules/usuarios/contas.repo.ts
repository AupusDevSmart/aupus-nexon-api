import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { novoId26 } from '../../common/cliente-info';
import { AuditoriaAcessosService } from './auditoria-acessos.service';
import type { Requisitante } from './usuarios.service';

/** Papel do usuário DENTRO da conta (tabela conta_usuarios). */
export type PapelNaConta = 'titular' | 'admin' | 'operador' | 'morador';

export interface ContaLinha {
  id: string;
  nome: string;
  documento: string | null;
  titular_id: string;
  ativo: boolean;
}

/** Erro de tabela ausente: SQL 2026-11-30a ainda não aplicado. */
export function tabelaContasAusente(e: unknown): boolean {
  return /relation "conta(s|_usuarios|_admin_plantas)" does not exist/i.test((e as Error)?.message ?? '');
}

/**
 * Acesso às tabelas de conta (ADR 0008): conta do cliente, membros e plantas
 * dos Administradores da conta. Só SQL + trilha; as regras de quem pode o quê
 * ficam em ContasClienteService / UsuariosService.
 *
 * Toda gravação vai para `auditoria_acessos` com objeto_tipo 'conta',
 * objeto_id = conta e `detalhes.conta_id`, para buscar tudo de uma conta.
 */
@Injectable()
export class ContasRepo {
  private readonly logger = new Logger(ContasRepo.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditoria: AuditoriaAcessosService,
  ) {}

  async porId(contaId: string): Promise<ContaLinha | null> {
    const [c] = await this.prisma.$queryRaw<ContaLinha[]>`
      SELECT TRIM(id) AS id, nome, documento, TRIM(titular_id) AS titular_id, ativo
      FROM contas WHERE id = ${contaId.trim()}::bpchar AND removido_em IS NULL`;
    return c ?? null;
  }

  async doTitular(titularId: string): Promise<ContaLinha | null> {
    try {
      const [c] = await this.prisma.$queryRaw<ContaLinha[]>`
        SELECT TRIM(id) AS id, nome, documento, TRIM(titular_id) AS titular_id, ativo
        FROM contas WHERE titular_id = ${titularId.trim()}::bpchar AND removido_em IS NULL LIMIT 1`;
      return c ?? null;
    } catch (e) {
      if (tabelaContasAusente(e)) return null;
      throw e;
    }
  }

  /** Plantas da conta = plantas do titular. */
  async plantasDoTitular(titularId: string): Promise<string[]> {
    return (
      await this.prisma.plantas.findMany({ where: { proprietario_id: titularId.trim(), deleted_at: null }, select: { id: true } })
    ).map((p) => p.id.trim());
  }

  /** Cria a conta do proprietário (titular). Já existindo, devolve a existente. */
  async criarParaTitular(
    titular: { id: string; nome: string; documento?: string | null },
    autor?: Requisitante,
    nome?: string | null,
  ): Promise<ContaLinha | null> {
    try {
      const existe = await this.doTitular(titular.id);
      if (existe) return existe;
      const id = novoId26();
      const nomeConta = (nome?.trim() || titular.nome).slice(0, 200);
      await this.prisma.$executeRaw`
        INSERT INTO contas (id, nome, documento, titular_id, criado_por)
        VALUES (${id}, ${nomeConta}, ${titular.documento?.slice(0, 20) ?? null}, ${titular.id.trim()}, ${autor?.id?.trim() ?? null})`;
      await this.prisma.$executeRaw`
        INSERT INTO conta_usuarios (id, conta_id, usuario_id, papel, criado_por)
        VALUES (${novoId26()}, ${id}, ${titular.id.trim()}, 'titular', ${autor?.id?.trim() ?? null})`;
      await this.trilha(autor, 'conta_criada', id, titular, `${titular.nome} liberado para gerir usuários (${nomeConta})`, {
        conta_nome: nomeConta,
        titular_id: titular.id.trim(),
      }, await this.plantasDoTitular(titular.id));
      return this.porId(id);
    } catch (e) {
      if (tabelaContasAusente(e)) {
        this.logger.warn('[contas] tabela ausente (SQL 2026-11-30a não aplicado): conta não criada');
        return null;
      }
      throw e;
    }
  }

  async atualizar(conta: ContaLinha, dados: { nome?: string; documento?: string | null }, autor: Requisitante) {
    const nome = dados.nome?.trim() ? dados.nome.trim().slice(0, 200) : conta.nome;
    const documento = dados.documento === undefined ? conta.documento : (dados.documento?.trim().slice(0, 20) || null);
    if (nome === conta.nome && documento === conta.documento) return;
    await this.prisma.$executeRaw`
      UPDATE contas SET nome = ${nome}, documento = ${documento}, updated_at = now() WHERE id = ${conta.id}::bpchar`;
    await this.trilha(autor, 'conta_alterada', conta.id, null, `Cadastro do proprietário ${conta.nome} alterado`, {
      antes: { nome: conta.nome, documento: conta.documento },
      depois: { nome, documento },
    }, await this.plantasDoTitular(conta.titular_id));
  }

  async papelNaConta(contaId: string, usuarioId: string): Promise<PapelNaConta | null> {
    try {
      const [m] = await this.prisma.$queryRaw<Array<{ papel: PapelNaConta }>>`
        SELECT papel FROM conta_usuarios
        WHERE conta_id = ${contaId.trim()}::bpchar AND usuario_id = ${usuarioId.trim()}::bpchar AND removido_em IS NULL
        LIMIT 1`;
      return m?.papel ?? null;
    } catch (e) {
      if (tabelaContasAusente(e)) return null;
      throw e;
    }
  }

  /** Contas ativas em que o usuário é membro (qualquer papel). */
  async contasDoMembro(usuarioId: string): Promise<Array<{ conta_id: string; papel: PapelNaConta }>> {
    try {
      return await this.prisma.$queryRaw<Array<{ conta_id: string; papel: PapelNaConta }>>`
        SELECT TRIM(m.conta_id) AS conta_id, m.papel FROM conta_usuarios m
        JOIN contas c ON c.id = m.conta_id AND c.removido_em IS NULL
        WHERE m.usuario_id = ${usuarioId.trim()}::bpchar AND m.removido_em IS NULL`;
    } catch (e) {
      if (tabelaContasAusente(e)) return [];
      throw e;
    }
  }

  /** Ids dos membros ativos (opcionalmente só dos papéis pedidos). */
  async membros(contaId: string, papeis?: PapelNaConta[]): Promise<string[]> {
    try {
      const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT TRIM(usuario_id) AS id FROM conta_usuarios
        WHERE conta_id = ${contaId.trim()}::bpchar AND removido_em IS NULL
          AND (${papeis ?? null}::text[] IS NULL OR papel = ANY(${papeis ?? null}::text[]))`;
      return rows.map((r) => r.id);
    } catch (e) {
      if (tabelaContasAusente(e)) return [];
      throw e;
    }
  }

  /** Inclui (ou mantém) o usuário na conta. Mudou de papel na conta: atualiza. */
  async incluirMembro(
    contaId: string,
    usuario: { id: string; nome?: string | null },
    papel: PapelNaConta,
    autor?: Requisitante | null,
    plantaIds: string[] = [],
  ): Promise<void> {
    try {
      const atual = await this.papelNaConta(contaId, usuario.id);
      if (atual === papel) return;
      if (atual) {
        await this.prisma.$executeRaw`
          UPDATE conta_usuarios SET papel = ${papel}
          WHERE conta_id = ${contaId.trim()}::bpchar AND usuario_id = ${usuario.id.trim()}::bpchar AND removido_em IS NULL`;
      } else {
        await this.prisma.$executeRaw`
          INSERT INTO conta_usuarios (id, conta_id, usuario_id, papel, criado_por)
          VALUES (${novoId26()}, ${contaId.trim()}, ${usuario.id.trim()}, ${papel}, ${autor?.id?.trim() ?? null})`;
      }
      const conta = await this.porId(contaId);
      await this.trilha(autor ?? undefined, 'conta_membro_incluido', contaId, usuario,
        `${usuario.nome ?? usuario.id} incluído em ${conta?.nome ?? contaId} como ${ROTULO_NA_CONTA[papel]}`,
        { papel, papel_antes: atual }, plantaIds);
    } catch (e) {
      if (tabelaContasAusente(e)) return;
      throw e;
    }
  }

  async removerMembro(contaId: string, usuario: { id: string; nome?: string | null }, autor?: Requisitante | null): Promise<void> {
    try {
      const atual = await this.papelNaConta(contaId, usuario.id);
      if (!atual) return;
      const plantas = await this.plantasDoAdmin(contaId, usuario.id);
      await this.prisma.$executeRaw`
        UPDATE conta_usuarios SET removido_em = now(), removido_por = ${autor?.id?.trim() ?? null}
        WHERE conta_id = ${contaId.trim()}::bpchar AND usuario_id = ${usuario.id.trim()}::bpchar AND removido_em IS NULL`;
      await this.prisma.$executeRaw`
        DELETE FROM conta_admin_plantas WHERE conta_id = ${contaId.trim()}::bpchar AND usuario_id = ${usuario.id.trim()}::bpchar`;
      const conta = await this.porId(contaId);
      await this.trilha(autor ?? undefined, 'conta_membro_removido', contaId, usuario,
        `${usuario.nome ?? usuario.id} removido de ${conta?.nome ?? contaId} (${ROTULO_NA_CONTA[atual]})`,
        { papel: atual, plantas_admin: plantas }, plantas);
    } catch (e) {
      if (tabelaContasAusente(e)) return;
      throw e;
    }
  }

  async plantasDoAdmin(contaId: string, usuarioId: string): Promise<string[]> {
    try {
      return (
        await this.prisma.$queryRaw<Array<{ id: string }>>`
          SELECT TRIM(planta_id) AS id FROM conta_admin_plantas
          WHERE conta_id = ${contaId.trim()}::bpchar AND usuario_id = ${usuarioId.trim()}::bpchar`
      ).map((r) => r.id);
    } catch (e) {
      if (tabelaContasAusente(e)) return [];
      throw e;
    }
  }

  /** Grava as plantas do Administrador da conta (lista final) e registra o que entrou e saiu. */
  async definirPlantasAdmin(
    conta: ContaLinha,
    usuario: { id: string; nome?: string | null },
    plantaIds: string[],
    autor: Requisitante | undefined,
  ): Promise<{ entram: string[]; saem: string[] }> {
    const antes = new Set(await this.plantasDoAdmin(conta.id, usuario.id));
    const depois = new Set(plantaIds.map((p) => p.trim()).filter(Boolean));
    const entram = [...depois].filter((p) => !antes.has(p));
    const saem = [...antes].filter((p) => !depois.has(p));
    if (!entram.length && !saem.length) return { entram, saem };
    await this.prisma.$transaction(async (tx) => {
      if (saem.length) {
        await tx.$executeRaw`
          DELETE FROM conta_admin_plantas
          WHERE conta_id = ${conta.id}::bpchar AND usuario_id = ${usuario.id.trim()}::bpchar AND TRIM(planta_id) = ANY(${saem}::text[])`;
      }
      for (const p of entram) {
        await tx.$executeRaw`
          INSERT INTO conta_admin_plantas (conta_id, usuario_id, planta_id, criado_por)
          VALUES (${conta.id}, ${usuario.id.trim()}, ${p}, ${autor?.id?.trim() ?? null})
          ON CONFLICT DO NOTHING`;
      }
    });
    const nomes = await this.nomesPlantas([...entram, ...saem]);
    const rotulo = (ids: string[]) => ids.map((i) => nomes.get(i) ?? i).join(', ');
    await this.trilha(autor, 'conta_admin_plantas', conta.id, usuario,
      `Plantas de ${usuario.nome ?? usuario.id} em ${conta.nome}: `
        + [entram.length ? `+ ${rotulo(entram)}` : '', saem.length ? `− ${rotulo(saem)}` : ''].filter(Boolean).join(' · '),
      { entram, saem, plantas: [...depois] }, [...new Set([...entram, ...saem])]);
    return { entram, saem };
  }

  private async nomesPlantas(ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.plantas.findMany({ where: { id: { in: ids } }, select: { id: true, nome: true } });
    return new Map(rows.map((r) => [r.id.trim(), r.nome]));
  }

  private async trilha(
    autor: Requisitante | undefined,
    acao: 'conta_criada' | 'conta_alterada' | 'conta_membro_incluido' | 'conta_membro_removido' | 'conta_admin_plantas',
    contaId: string,
    alvo: { id: string; nome?: string | null } | null,
    mensagem: string,
    detalhes: Record<string, unknown>,
    plantaIds: string[] = [],
  ) {
    await this.auditoria.registrar({
      autorId: autor?.id ?? null,
      autorNome: autor?.nome ?? null,
      alvoUsuarioId: alvo?.id ?? null,
      alvoNome: alvo?.nome ?? null,
      acao,
      mensagem,
      detalhes: { conta_id: contaId.trim(), ...detalhes },
      plantaIds,
      objetoTipo: 'conta',
      objetoId: contaId.trim(),
    });
  }
}

export const ROTULO_NA_CONTA: Record<PapelNaConta, string> = {
  titular: 'Proprietário',
  admin: 'Administrador',
  operador: 'Operador',
  morador: 'Morador',
};
