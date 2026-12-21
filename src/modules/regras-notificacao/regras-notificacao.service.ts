import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, PermissionScopeService, ScopedUser } from '@/core';
import { AuditoriaAcessosService } from '@/core/modules/usuarios/auditoria-acessos.service';
import { isGlobal, papelCanonico, ROTULO_PAPEL, type Papel } from '@/core/modules/auth/papeis';
import type { ClienteInfo } from '@/core/common/cliente-info';
import { CreateRegraNotificacaoDto, QueryRegrasNotificacaoDto, UpdateRegraNotificacaoDto } from './dto/regra-notificacao.dto';
import { EVENTOS_NOTIFICACAO, GRUPOS_NOTIFICACAO, lerItens, type ItemNotificacao } from './regras-notificacao.constants';
import { diffRegra, resumirAlteracoes, rotuloCanais, rotuloEvento, rotuloGrupos, rotuloOrigens, type AlteracaoCampo } from './regras-notificacao-auditoria';
import { atualizarCodigos, PontosNotificacaoService, type PontoNotificacao } from './pontos-notificacao.service';
import { PessoasAcessoService, type EquipamentoInfo } from './pessoas-acesso.service';

type Autor = ScopedUser & { nome?: string | null; email?: string | null };
type Regra = Prisma.regras_notificacaoGetPayload<object>;
type DadosRegra = Partial<
  Pick<Regra, 'nome' | 'canais' | 'papeis' | 'usuario_ids' | 'ativo' | 'eventos' | 'equipamento_ids' | 'planta_ids' | 'vale_desde' | 'origens'>
> & { itens?: ItemNotificacao[] };

const limpar = (ids?: string[] | null) => [...new Set((ids ?? []).map((i) => String(i).trim()).filter(Boolean))];

/**
 * NEXON-247 — Notificações: quais pontos de quais equipamentos avisam, por quais canais e para quem.
 * O envio é do AvisosService. Criar, editar e excluir gravam na trilha de acesso
 * (auditoria_acessos, acao 'regra_notificacao').
 */
@Injectable()
export class RegrasNotificacaoService {
  private readonly logger = new Logger(RegrasNotificacaoService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly scopeService: PermissionScopeService,
    private readonly auditoria: AuditoriaAcessosService,
    private readonly pontos: PontosNotificacaoService,
    private readonly acesso: PessoasAcessoService,
  ) {}

  // ─────────────────────────────── opções do modal ───────────────────────────────

  /**
   * Equipamentos que a pessoa vê, com os pontos de alarme de cada um. Sem ponto marcado também vem
   * (lista vazia): a tela diz onde marcar. `notificacaoId` traz junto os pontos já gravados nela.
   */
  async equipamentosPossiveis(user?: ScopedUser, notificacaoId?: string) {
    const gravados = notificacaoId ? (await this.findOne(notificacaoId, user)).itens : [];
    const [plantas, eqs] = await Promise.all([this.scopeService.getScope(user), this.scopeService.getEquipamentosScope(user)]);
    const c: Prisma.Sql[] = [Prisma.sql`e.deleted_at IS NULL`, Prisma.sql`p.deleted_at IS NULL`];
    if (this.scopeService.isScoped(plantas)) c.push(Prisma.sql`TRIM(p.id) = ANY(${plantas}::text[])`);
    if (eqs) c.push(Prisma.sql`TRIM(e.id) = ANY(${eqs}::text[])`);
    const rows = await this.prisma.$queryRaw<Array<{ id: string; nome: string; tipo: string | null; unidade: string | null; planta_id: string; planta: string }>>`
      SELECT TRIM(e.id) AS id, TRIM(e.nome) AS nome, COALESCE(TRIM(t.nome), TRIM(e.tipo_equipamento)) AS tipo,
             TRIM(u.nome) AS unidade, TRIM(p.id) AS planta_id, TRIM(p.nome) AS planta
        FROM equipamentos e
        LEFT JOIN unidades u ON u.id = e.unidade_id
        JOIN plantas p ON p.id = COALESCE(e.planta_id, u.planta_id)
        LEFT JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id
       WHERE ${Prisma.join(c, ' AND ')}
       ORDER BY p.nome, u.nome, e.nome`;
    const pontos = await this.pontos.porEquipamento(rows.map((r) => r.id), gravados);
    return rows.map((r) => ({ ...r, pontos: pontos.get(r.id) ?? [] }));
  }

  /** Grupos e pessoas com acesso a algum dos equipamentos. Quem não é da Aupus não vê a equipe Aupus. */
  async destinatariosPossiveis(equipamentoIds: string[], user?: ScopedUser) {
    const ids = limpar(equipamentoIds);
    const infos = await this.exigirAcesso(ids, user);
    const porEquip = await this.acesso.porEquipamento([...infos.values()]);
    const verEquipe = this.daAupus(user);
    const pessoas = new Map<string, { id: string; nome: string; papel: Papel; rotulo_papel: string; equipamentos: number }>();
    for (const lista of porEquip.values()) {
      for (const p of lista) {
        if (!verEquipe && isGlobal(p.papel)) continue;
        const atual = pessoas.get(p.id);
        if (atual) atual.equipamentos++;
        else pessoas.set(p.id, { id: p.id, nome: p.nome, papel: p.papel, rotulo_papel: ROTULO_PAPEL[p.papel] ?? p.papel, equipamentos: 1 });
      }
    }
    const lista = [...pessoas.values()].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    const grupos = GRUPOS_NOTIFICACAO.map((g) => ({
      id: g.id,
      rotulo: g.rotulo,
      papeis: verEquipe ? g.papeis : g.papeis.filter((p) => !isGlobal(p)),
      total: lista.filter((p) => g.papeis.includes(p.papel)).length,
    })).filter((g) => g.papeis.length && g.total > 0);
    return { grupos, pessoas: lista };
  }

  // ─────────────────────────────── cadastro ───────────────────────────────

  async create(dto: CreateRegraNotificacaoDto, user?: Autor, cliente?: ClienteInfo) {
    const data = await this.montar(dto, undefined, user);
    const { itens, ...resto } = data;
    const autor = user?.id?.trim() ?? null;
    const regra = await this.prisma.regras_notificacao.create({
      data: { ...(resto as Prisma.regras_notificacaoCreateInput), itens: itens as unknown as Prisma.InputJsonValue, created_by: autor, updated_by: autor },
    });
    await this.auditar('criada', regra, diffRegra({}, regra as any), user, cliente);
    return this.enriquecer([regra]).then((r) => r[0]);
  }

  async findAll(query: QueryRegrasNotificacaoDto, user?: ScopedUser) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.regras_notificacaoWhereInput = { deleted_at: null };
    if (query.evento && query.evento !== 'all') where.eventos = { has: query.evento };
    if (query.canal && query.canal !== 'all') where.canais = { has: query.canal };
    if (query.ativo && query.ativo !== 'all') where.ativo = query.ativo === 'true';
    if (query.search?.trim()) where.nome = { contains: query.search.trim(), mode: 'insensitive' };
    const AND: Prisma.regras_notificacaoWhereInput[] = [];
    if (query.plantaId && query.plantaId !== 'all') AND.push({ planta_ids: { has: query.plantaId.trim() } });

    // Quem tem escopo só vê a notificação inteira dentro dele (a mesma regra de abrir e editar).
    const [plantas, eqs] = await Promise.all([this.scopeService.getScope(user), this.scopeService.getEquipamentosScope(user)]);
    if (this.scopeService.isScoped(plantas) || eqs) {
      const candidatas = await this.prisma.regras_notificacao.findMany({ where: { deleted_at: null }, select: { id: true, planta_ids: true, equipamento_ids: true } });
      AND.push({ id: { in: candidatas.filter((r) => this.dentro(r, plantas, eqs)).map((r) => r.id) } });
    }
    if (AND.length) where.AND = AND;

    const [data, total] = await Promise.all([
      this.prisma.regras_notificacao.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: [{ ativo: 'desc' }, { nome: 'asc' }] }),
      this.prisma.regras_notificacao.count({ where }),
    ]);
    return { data: await this.enriquecer(data), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string, user?: ScopedUser) {
    return this.enriquecer([await this.buscar(id, user)]).then((r) => r[0]);
  }

  async update(id: string, dto: UpdateRegraNotificacaoDto, user?: Autor, cliente?: ClienteInfo) {
    const antes = await this.buscar(id, user);
    const data = await this.montar(dto, antes, user);
    const alteracoes = diffRegra(antes as any, data as any);
    if (!alteracoes.length) return this.enriquecer([antes]).then((r) => r[0]);

    // Religou ou trocou os pontos: o que já estava acontecendo antes não vira aviso agora.
    const religou = data.ativo === true && !antes.ativo;
    if (religou || alteracoes.some((a) => a.campo === 'itens')) data.vale_desde = new Date();
    const { itens, ...resto } = data;
    const regra = await this.prisma.regras_notificacao.update({
      where: { id: antes.id },
      data: { ...resto, ...(itens ? { itens: itens as unknown as Prisma.InputJsonValue } : {}), updated_by: user?.id?.trim() ?? null },
    });
    await this.auditar('editada', regra, alteracoes, user, cliente);
    return this.enriquecer([regra]).then((r) => r[0]);
  }

  async remove(id: string, user?: Autor, cliente?: ClienteInfo) {
    const regra = await this.buscar(id, user);
    await this.prisma.regras_notificacao.update({
      where: { id: regra.id },
      data: { deleted_at: new Date(), updated_by: user?.id?.trim() ?? null },
    });
    await this.auditar('excluida', regra, [], user, cliente);
  }

  // ─────────────────────────────── internos ───────────────────────────────

  private daAupus(user?: ScopedUser): boolean {
    return !user || isGlobal(papelCanonico(user.role));
  }

  private dentro(r: { planta_ids: string[]; equipamento_ids: string[] }, plantas: string[] | null | undefined, eqs: string[] | null): boolean {
    if (this.scopeService.isScoped(plantas as any)) {
      const p = new Set(plantas as string[]);
      if (!r.planta_ids.length || !r.planta_ids.every((x) => p.has(x.trim()))) return false;
    }
    if (eqs) {
      const e = new Set(eqs);
      if (!r.equipamento_ids.length || !r.equipamento_ids.every((x) => e.has(x.trim()))) return false;
    }
    return true;
  }

  private async buscar(id: string, user?: ScopedUser): Promise<Regra> {
    const regra = await this.prisma.regras_notificacao.findFirst({ where: { id: id.trim(), deleted_at: null } });
    if (!regra) throw new NotFoundException('Notificação não encontrada');
    const [plantas, eqs] = await Promise.all([this.scopeService.getScope(user), this.scopeService.getEquipamentosScope(user)]);
    if (!this.dentro(regra, plantas, eqs)) throw new ForbiddenException('Notificação fora das suas plantas');
    return regra;
  }

  /** Equipamentos existentes e dentro do escopo de quem pede; senão recusa. */
  private async exigirAcesso(ids: string[], user?: ScopedUser): Promise<Map<string, EquipamentoInfo>> {
    const infos = await this.acesso.infos(ids);
    const [plantas, eqs] = await Promise.all([this.scopeService.getScope(user), this.scopeService.getEquipamentosScope(user)]);
    const p = this.scopeService.isScoped(plantas) ? new Set(plantas) : null;
    const e = eqs ? new Set(eqs) : null;
    const ok = ids.every((id) => {
      const i = infos.get(id);
      return !!i?.planta_id && (!p || p.has(i.planta_id)) && (!e || e.has(id));
    });
    if (!ok) throw new ForbiddenException('Escolha só equipamentos que você acompanha');
    return infos;
  }

  private async montar(dto: UpdateRegraNotificacaoDto, antes: Regra | undefined, user?: Autor): Promise<DadosRegra> {
    const out: DadosRegra = {};
    if (dto.nome !== undefined) {
      out.nome = dto.nome.trim();
      if (!out.nome) throw new BadRequestException('Dê um nome para a notificação');
    }
    if (dto.canais !== undefined) out.canais = limpar(dto.canais);
    if (dto.origens !== undefined) out.origens = limpar(dto.origens);
    if (dto.papeis !== undefined) out.papeis = limpar(dto.papeis).map((p) => papelCanonico(p));
    if (dto.usuario_ids !== undefined) out.usuario_ids = limpar(dto.usuario_ids);
    if (dto.ativo !== undefined) out.ativo = dto.ativo;

    let itensAntes = lerItens(antes?.itens);
    let infos: Map<string, EquipamentoInfo> | null = null;
    if (dto.itens !== undefined) {
      const itens = lerItens(dto.itens);
      const ids = itens.map((i) => i.equipamento_id);
      if (new Set(ids).size !== ids.length) throw new BadRequestException('Equipamento repetido na notificação');
      infos = await this.exigirAcesso(ids, user);
      const catalogo = await this.pontos.porEquipamento(ids, itensAntes);
      itensAntes = atualizarCodigos(itensAntes, catalogo);
      const eventos = new Set<string>();
      for (const i of itens) {
        const doEquip = new Map((catalogo.get(i.equipamento_id) ?? []).map((p) => [p.codigo, p]));
        const fora = i.pontos.filter((c) => !doEquip.has(c));
        if (fora.length) throw new BadRequestException(`${infos.get(i.equipamento_id)?.nome}: ponto que não existe nesse equipamento (${fora.join(', ')})`);
        const antigos = itensAntes.find((a) => a.equipamento_id === i.equipamento_id)?.pontos ?? [];
        const semOrigem = i.pontos.filter((c) => !doEquip.get(c)!.disponivel && !antigos.includes(c)).map((c) => doEquip.get(c)!.rotulo);
        if (semOrigem.length) throw new BadRequestException(`${infos.get(i.equipamento_id)?.nome}: sem origem na Topologia (${semOrigem.join(', ')})`);
        i.pontos.forEach((c) => eventos.add(doEquip.get(c)!.evento));
      }
      out.itens = itens;
      out.equipamento_ids = ids;
      out.planta_ids = limpar([...infos.values()].map((i) => i.planta_id ?? ''));
      out.eventos = EVENTOS_NOTIFICACAO.filter((e) => eventos.has(e));
    }

    const papeis = out.papeis ?? antes?.papeis ?? [];
    const usuarios = out.usuario_ids ?? antes?.usuario_ids ?? [];
    if (!papeis.length && !usuarios.length) throw new BadRequestException('Escolha quem recebe: ao menos um grupo ou uma pessoa');

    // Quem não é da Aupus não inclui a equipe Aupus (o que já estava na notificação pode ficar).
    const novosPapeis = (out.papeis ?? []).filter((p) => !(antes?.papeis ?? []).includes(p));
    if (!this.daAupus(user) && novosPapeis.some((p) => isGlobal(p as Papel))) throw new ForbiddenException('Escolha só grupos da sua conta');

    // Pessoa nova precisa ter acesso a algum dos equipamentos.
    const novas = (out.usuario_ids ?? []).filter((id) => !(antes?.usuario_ids ?? []).includes(id));
    if (novas.length) {
      infos ??= await this.acesso.infos(itensAntes.map((i) => i.equipamento_id));
      const comAcesso = [...(await this.acesso.porEquipamento([...infos.values()])).values()].flat();
      const permitidas = new Set(comAcesso.filter((p) => this.daAupus(user) || !isGlobal(p.papel)).map((p) => p.id));
      const fora = novas.filter((id) => !permitidas.has(id));
      if (fora.length) throw new BadRequestException(`${fora.length} pessoa(s) sem acesso aos equipamentos escolhidos`);
    }
    return out;
  }

  /** Nomes de equipamentos, eventos e pessoas para a tabela e o modal (ids continuam na notificação). */
  private async enriquecer(regras: Regra[]) {
    const equipIds = limpar(regras.flatMap((r) => r.equipamento_ids));
    const usuarioIds = limpar(regras.flatMap((r) => r.usuario_ids));
    const [infos, catalogo, usuarios] = await Promise.all([
      this.acesso.infos(equipIds),
      equipIds.length ? this.pontos.porEquipamento(equipIds, regras.flatMap((x) => lerItens(x.itens))) : Promise.resolve(new Map<string, PontoNotificacao[]>()),
      usuarioIds.length
        ? this.prisma.usuarios.findMany({ where: { id: { in: usuarioIds } }, select: { id: true, nome: true, role: true } })
        : Promise.resolve([] as Array<{ id: string; nome: string; role: string }>),
    ]);
    const pessoa = new Map(usuarios.map((u) => [u.id.trim(), { id: u.id.trim(), nome: u.nome, rotulo_papel: ROTULO_PAPEL[papelCanonico(u.role)] }]));
    return regras.map((r) => {
      const itens = atualizarCodigos(lerItens(r.itens), catalogo);
      // O evento de cada ponto vem do cadastro de hoje (a Aupus pode reclassificar); sem ele, o gravado.
      const eventos = new Set(itens.flatMap((i) => (catalogo.get(i.equipamento_id) ?? []).filter((p) => i.pontos.includes(p.codigo)).map((p) => p.evento as string)));
      return {
        id: r.id.trim(),
        nome: r.nome,
        ativo: r.ativo,
        canais: r.canais,
        origens: r.origens,
        papeis: r.papeis,
        grupos: rotuloGrupos(r.papeis),
        usuario_ids: r.usuario_ids.map((u) => u.trim()),
        usuarios: r.usuario_ids.map((id) => pessoa.get(id.trim()) ?? { id: id.trim(), nome: null, rotulo_papel: null }),
        itens,
        eventos: EVENTOS_NOTIFICACAO.filter((e) => (eventos.size ? eventos.has(e) : r.eventos.includes(e))),
        equipamentos: itens.map((i) => {
          const e = infos.get(i.equipamento_id);
          return { id: i.equipamento_id, nome: e?.nome ?? null, tipo: e?.tipo ?? null, unidade: e?.unidade ?? null, planta_id: e?.planta_id ?? null, planta: e?.planta ?? null };
        }),
        created_at: r.created_at,
        updated_at: r.updated_at,
      };
    });
  }

  private async auditar(operacao: 'criada' | 'editada' | 'excluida', regra: Regra, alteracoes: AlteracaoCampo[], user?: Autor, cliente?: ClienteInfo) {
    try {
      const [n] = await this.enriquecer([regra]);
      const nomes = n.equipamentos.map((e) => e.nome ?? e.id);
      const plantas = [...new Set(n.equipamentos.map((e) => e.planta).filter(Boolean))];
      const quem = [...n.grupos, ...n.usuarios.map((u) => u.nome ?? u.id)];
      const onde = `${nomes.length <= 3 ? nomes.join(', ') : `${nomes.length} equipamentos`}${plantas.length ? ` (${plantas.join(', ')})` : ''}`;
      const detalhe =
        operacao === 'editada'
          ? `${resumirAlteracoes(alteracoes)} · ${onde}`
          : `${n.eventos.map(rotuloEvento).join(', ')} · ${onde}${n.eventos.some((e) => e === 'comando' || e === 'estado') ? ` · origem: ${rotuloOrigens(regra.origens)}` : ''} · ${rotuloCanais(regra.canais)} · recebe: ${quem.join(', ')}`;
      await this.auditoria.registrar({
        autorId: user?.id ?? null,
        alvoUsuarioId: null,
        acao: 'regra_notificacao',
        mensagem: `Notificação ${operacao} — ${regra.nome}: ${detalhe}`.slice(0, 1000),
        plantaIds: regra.planta_ids,
        dispositivo: cliente?.dispositivo ?? null,
        objetoTipo: 'regra_notificacao',
        objetoId: regra.id.trim(),
        resultado: 'ok',
        autorNome: user?.nome ?? null,
        rota: '/regras-notificacao',
        detalhes: {
          operacao,
          usuario: user
            ? { id: user.id?.trim() ?? null, nome: user.nome ?? null, email: user.email ?? null, papel: user.role ? papelCanonico(user.role) : null }
            : null,
          notificacao: {
            id: n.id,
            nome: n.nome,
            eventos: n.eventos,
            canais: n.canais,
            origens: n.origens,
            grupos: n.grupos,
            pessoas: n.usuarios,
            equipamentos: n.equipamentos.map((e) => ({ ...e, pontos: n.itens.find((i) => i.equipamento_id === e.id)?.pontos ?? [] })),
            ativo: n.ativo,
          },
          campos_alterados: alteracoes.map((a) => a.campo),
          alteracoes,
          ip: cliente?.ip ?? null,
          user_agent: cliente?.userAgent ?? null,
        },
      });
    } catch (e) {
      this.logger.warn(`[auditoria] notificação não registrada (${regra.id}): ${(e as Error).message}`);
    }
  }
}
