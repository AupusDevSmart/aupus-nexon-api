import { Injectable } from '@nestjs/common';
import { PrismaService, PermissionScopeService } from '@/core';
import { papelCanonico, type Papel } from '@/core/modules/auth/papeis';

export interface EquipamentoInfo {
  id: string;
  nome: string;
  tipo: string | null;
  unidade_id: string | null;
  unidade: string | null;
  planta_id: string | null;
  planta: string | null;
  proprietario_id: string | null;
}

export interface Pessoa {
  id: string;
  nome: string;
  email: string | null;
  telefone: string | null;
  papel: Papel;
}

/** Nomes da tabela `roles` dos papéis globais (inverso de papelCanonico). */
const ROLES_GLOBAIS = ['super_admin', 'admin', 'analista_automacao', 'analista', 'analista_operacao', 'gerente'];

const unicos = (ids: Array<string | null | undefined>) => [...new Set(ids.map((i) => (i ?? '').trim()).filter(Boolean))];

/**
 * Quem tem acesso a cada equipamento, em lote (mesma regra de NotificacoesEquipamentoService e do
 * ADR 0002): equipe Aupus, dono da planta, Administradores da conta alocados na planta e operadores
 * com o equipamento liberado. Falha de consulta PROPAGA: na dúvida ninguém recebe, nunca a mais.
 */
@Injectable()
export class PessoasAcessoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: PermissionScopeService,
  ) {}

  async infos(ids: string[]): Promise<Map<string, EquipamentoInfo>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.$queryRaw<EquipamentoInfo[]>`
      SELECT TRIM(e.id) AS id, TRIM(e.nome) AS nome, COALESCE(TRIM(t.nome), TRIM(e.tipo_equipamento)) AS tipo,
             TRIM(u.id) AS unidade_id, TRIM(u.nome) AS unidade, TRIM(p.id) AS planta_id, TRIM(p.nome) AS planta,
             TRIM(p.proprietario_id) AS proprietario_id
        FROM equipamentos e
        LEFT JOIN unidades u ON u.id = e.unidade_id
        LEFT JOIN plantas p ON p.id = COALESCE(e.planta_id, u.planta_id)
        LEFT JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id
       WHERE e.id = ANY(${ids}::bpchar[]) AND e.deleted_at IS NULL`;
    return new Map(rows.map((r) => [r.id, r]));
  }

  /** equipamento → pessoas com acesso hoje. */
  async porEquipamento(infos: EquipamentoInfo[]): Promise<Map<string, Pessoa[]>> {
    const comPlanta = infos.filter((i) => i.planta_id);
    if (!comPlanta.length) return new Map();
    const plantas = unicos(comPlanta.map((i) => i.planta_id));
    const donos = unicos(comPlanta.map((i) => i.proprietario_id));
    const [admins, operadores] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string; planta_id: string }>>`
        SELECT DISTINCT TRIM(ap.usuario_id) AS id, TRIM(ap.planta_id) AS planta_id
          FROM conta_admin_plantas ap
          JOIN contas c ON c.id = ap.conta_id AND c.removido_em IS NULL AND c.ativo
          JOIN conta_usuarios m ON m.conta_id = c.id AND m.usuario_id = ap.usuario_id AND m.papel = 'admin' AND m.removido_em IS NULL
          JOIN plantas p ON p.id = ap.planta_id AND p.proprietario_id = c.titular_id
         WHERE TRIM(ap.planta_id) = ANY(${plantas}::text[])`,
      this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT DISTINCT TRIM(v.operador_id) AS id FROM operador_vinculos v
         WHERE TRIM(v.proprietario_id) = ANY(${donos}::text[]) AND v.removido_em IS NULL
           AND (v.validade IS NULL OR v.validade >= (now() AT TIME ZONE 'America/Sao_Paulo')::date)`,
    ]);
    const liberados = new Map<string, Set<string>>();
    for (const { id } of operadores) {
      const acesso = await this.scope.getAcessoOperador(id); // em cache no serviço
      if (acesso) liberados.set(id, acesso.equipamentos);
    }
    const usuarios = await this.prisma.usuarios.findMany({
      where: { deleted_at: null, status: { not: 'Inativo' }, OR: [{ role: { in: ROLES_GLOBAIS } }, { id: { in: unicos([...donos, ...admins.map((a) => a.id), ...liberados.keys()]) } }] },
      select: { id: true, nome: true, email: true, telefone: true, role: true },
      orderBy: { nome: 'asc' },
    });
    const pessoas: Pessoa[] = usuarios.map((u) => ({
      id: u.id.trim(),
      nome: u.nome?.trim() || u.email || u.id.trim(),
      email: u.email ?? null,
      telefone: u.telefone ?? null,
      papel: papelCanonico(u.role),
    }));
    const globais = new Set(usuarios.filter((u) => ROLES_GLOBAIS.includes(String(u.role ?? ''))).map((u) => u.id.trim()));
    const adminsDaPlanta = new Set(admins.map((a) => `${a.planta_id}|${a.id}`));
    return new Map(
      comPlanta.map((i) => [
        i.id,
        pessoas.filter(
          (p) => globais.has(p.id) || p.id === i.proprietario_id || adminsDaPlanta.has(`${i.planta_id}|${p.id}`) || !!liberados.get(p.id)?.has(i.id),
        ),
      ]),
    );
  }
}
