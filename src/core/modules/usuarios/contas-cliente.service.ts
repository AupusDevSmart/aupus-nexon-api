import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../../prisma/prisma.service';
import { PermissionScopeService } from '../auth/permission-scope.service';
import { isGlobal, isGestorConta, Papel, papelCanonico, podeCadastrar, ROLE_DO_PAPEL } from '../auth/papeis';
import { mensagemPapel } from './regras-gestao-usuario';
import { ContaLinha, ContasRepo, PapelNaConta, tabelaContasAusente } from './contas.repo';
import { Requisitante, UsuariosService } from './usuarios.service';
import { VinculosOperadorService } from './vinculos-operador.service';
import { AuditoriaAcessosService } from './auditoria-acessos.service';
import { erroCpfCnpj, erroTelefone, normalizarTelefoneBr, somenteDigitos } from '../../common/documentos';

/** Papel do usuário novo, como a tela pede. */
export type PapelNovoMembro = 'admin' | 'operador' | 'morador';

export interface NovoMembroDto {
  nome: string;
  email: string;
  telefone?: string | null;
  papel: PapelNovoMembro;
  /** Administrador: plantas em que ele atua. */
  plantaIds?: string[];
  /** Morador: planta com carregador, instalação, apartamento e validade (AAAA-MM-DD). */
  morador?: { plantaId: string; unidadeId?: string | null; apartamento?: string | null; validade?: string | null };
  /**
   * E-mail que já tem usuário no NexON: nome/telefone diferentes do cadastro só
   * entram com este aceite (o cadastro é um só e muda em todos os proprietários).
   */
  atualizarDados?: boolean;
}

/** Resultado da busca por e-mail antes de cadastrar (NEXON-224). */
export interface UsuarioPorEmail {
  existe: boolean;
  id?: string;
  nome?: string;
  email?: string;
  telefone?: string | null;
  /** Papel em que dá para adicionar (o primeiro de `papeis`); null = nenhum. */
  papel?: PapelNovoMembro | null;
  /** Papéis em que ele pode entrar neste proprietário. */
  papeis?: PapelNovoMembro[];
  /** Papel que ele já tem no NexON, como a tela mostra. */
  papelAtual?: 'proprietario' | 'admin' | 'operador' | 'morador' | null;
  /** Já é membro deste proprietário. */
  jaNaConta?: boolean;
  /** Quantos outros proprietários o usuário já tem. */
  outrosProprietarios?: number;
  podeAdicionar?: boolean;
  motivo?: string | null;
}

/**
 * Em que papel um usuário que já existe pode entrar em outro proprietário
 * (NEXON-224). Operador e morador entram no mesmo papel. Proprietário ou
 * Administrador de outra conta entra como Administrador, só pela equipe Aupus:
 * o papel global dele não muda e o acesso às plantas soma as contas.
 */
export function papeisParaExistente(papelExistente: Papel, papelReq: Papel): PapelNovoMembro[] {
  if (papelExistente === 'operador') return ['operador'];
  if (papelExistente === 'morador') return ['morador'];
  if ((papelExistente === 'proprietario' || papelExistente === 'admin_conta') && isGlobal(papelReq)) return ['admin'];
  return [];
}

const PAPEL_DO_MEMBRO: Record<PapelNovoMembro, { papel: Papel; naConta: PapelNaConta }> = {
  admin: { papel: 'admin_conta', naConta: 'admin' },
  operador: { papel: 'operador', naConta: 'operador' },
  morador: { papel: 'morador', naConta: 'morador' },
};

/** Equipamento do tipo carregador (mesma regra do módulo do carregador). */
const SQL_E_CARREGADOR = `(e.tipo_equipamento ILIKE '%carregador%' OR te.codigo ILIKE '%CARREGADOR%' OR te.nome ILIKE '%carregador%')`;

/**
 * Contas de cliente (ADR 0008): o cliente da Aupus (fazenda, condomínio) tem um
 * super usuário (titular), que cria Administradores e os aloca em plantas; os
 * dois criam Operadores (alocados por equipamento, vínculo do ADR 0002) e
 * Moradores (planta com carregador).
 *
 * Quem vê o quê:
 * - equipe Aupus (admin, analistas): todas as contas;
 * - titular: a conta dele inteira;
 * - Administrador da conta: a conta dele, só as plantas alocadas;
 * - operador, morador: nenhuma.
 */
@Injectable()
export class ContasClienteService {
  private readonly logger = new Logger(ContasClienteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: PermissionScopeService,
    private readonly repo: ContasRepo,
    private readonly usuarios: UsuariosService,
    private readonly vinculos: VinculosOperadorService,
    private readonly auditoria: AuditoriaAcessosService,
    private readonly moduleRef: ModuleRef,
  ) {}

  // ==========================================================================
  // Leitura
  // ==========================================================================

  async listar(req: Requisitante) {
    const papel = papelCanonico(req.role);
    let filtro: string | null = null;
    if (!isGlobal(papel)) {
      const g = await this.scope.getConta(req);
      if (!g?.contaId) {
        if (isGestorConta(papel)) return [];
        throw new ForbiddenException('Seu perfil não administra usuários de proprietário');
      }
      filtro = g.contaId;
    }
    try {
      const rows = await this.prisma.$queryRaw<any[]>`
        SELECT TRIM(c.id) AS id, c.nome, c.documento, c.ativo, c.created_at,
               TRIM(c.titular_id) AS titular_id, t.nome AS titular_nome, t.email AS titular_email,
               (SELECT COUNT(*) FROM plantas p WHERE p.proprietario_id = c.titular_id AND p.deleted_at IS NULL)::int AS plantas,
               (SELECT COUNT(*) FROM conta_usuarios m WHERE m.conta_id = c.id AND m.removido_em IS NULL AND m.papel = 'admin')::int AS admins,
               (SELECT COUNT(*) FROM conta_usuarios m WHERE m.conta_id = c.id AND m.removido_em IS NULL AND m.papel = 'operador')::int AS operadores,
               (SELECT COUNT(*) FROM conta_usuarios m WHERE m.conta_id = c.id AND m.removido_em IS NULL AND m.papel = 'morador')::int AS moradores
        FROM contas c
        JOIN usuarios t ON t.id = c.titular_id
        WHERE c.removido_em IS NULL AND (${filtro}::text IS NULL OR c.id = ${filtro}::bpchar)
        ORDER BY c.nome`;
      return rows;
    } catch (e) {
      if (tabelaContasAusente(e)) return [];
      throw e;
    }
  }

  /** Conta com plantas (→ instalações) e membros, recortada para o Administrador da conta. */
  async detalhe(contaId: string, req: Requisitante) {
    const { conta, plantasPermitidas, papelReq } = await this.acesso(contaId, req);
    const plantas = await this.plantasDaConta(conta.titular_id, plantasPermitidas);
    const doTitular = plantas.map((p) => p.id);

    const membros = await this.prisma.$queryRaw<Array<{
      id: string; nome: string; email: string; telefone: string | null; status: string | null;
      papel: PapelNaConta; created_at: Date; criado_por_nome: string | null;
    }>>`
      SELECT TRIM(u.id) AS id, u.nome, u.email, u.telefone, u.status, m.papel, m.created_at, cr.nome AS criado_por_nome
      FROM conta_usuarios m
      JOIN usuarios u ON u.id = m.usuario_id AND u.deleted_at IS NULL
      LEFT JOIN usuarios cr ON cr.id = m.criado_por
      WHERE m.conta_id = ${conta.id}::bpchar AND m.removido_em IS NULL
      ORDER BY CASE m.papel WHEN 'titular' THEN 0 WHEN 'admin' THEN 1 WHEN 'operador' THEN 2 ELSE 3 END, u.nome`;
    const ids = membros.map((m) => m.id);

    const [adminPlantas, opEquip, moradores] = ids.length
      ? await Promise.all([
          this.prisma.$queryRaw<Array<{ usuario_id: string; planta_id: string }>>`
            SELECT TRIM(usuario_id) AS usuario_id, TRIM(planta_id) AS planta_id FROM conta_admin_plantas
            WHERE conta_id = ${conta.id}::bpchar`,
          this.prisma.$queryRaw<Array<{ operador_id: string; planta_id: string; n: number; validade: string | null }>>`
            SELECT TRIM(v.operador_id) AS operador_id, TRIM(COALESCE(e.planta_id, u.planta_id)) AS planta_id,
                   COUNT(*)::int AS n, to_char(v.validade, 'YYYY-MM-DD') AS validade
            FROM operador_vinculos v
            JOIN operador_vinculo_equipamentos ve ON ve.vinculo_id = v.id
            JOIN equipamentos e ON e.id = ve.equipamento_id AND e.deleted_at IS NULL
            LEFT JOIN unidades u ON u.id = e.unidade_id
            WHERE v.proprietario_id = ${conta.titular_id}::bpchar AND v.removido_em IS NULL
              AND TRIM(v.operador_id) = ANY(${ids}::text[])
            GROUP BY v.operador_id, COALESCE(e.planta_id, u.planta_id), v.validade`,
          this.prisma.$queryRaw<Array<{ id: string; usuario_id: string; planta_id: string; unidade_id: string | null; apartamento: string | null; validade: string | null; ativo: boolean }>>`
            SELECT TRIM(id) AS id, TRIM(usuario_id) AS usuario_id, TRIM(planta_id) AS planta_id, TRIM(unidade_id) AS unidade_id,
                   apartamento, to_char(validade, 'YYYY-MM-DD') AS validade, ativo
            FROM moradores
            WHERE deleted_at IS NULL AND TRIM(usuario_id) = ANY(${ids}::text[]) AND TRIM(planta_id) = ANY(${doTitular}::text[])`,
        ])
      : [[], [], []];

    const visivel = (pid: string) => !plantasPermitidas || plantasPermitidas.includes(pid);
    const lista = membros
      .map((m) => {
        const pAdmin = adminPlantas.filter((a) => a.usuario_id === m.id).map((a) => a.planta_id).filter((p) => doTitular.includes(p));
        const eqs = opEquip.filter((o) => o.operador_id === m.id);
        const mor = moradores.filter((x) => x.usuario_id === m.id);
        return {
          id: m.id,
          nome: m.nome,
          email: m.email,
          telefone: m.telefone,
          status: m.status,
          papel: m.papel,
          criado_em: m.created_at,
          criado_por: m.criado_por_nome,
          plantas: m.papel === 'admin' ? pAdmin
            : m.papel === 'operador' ? [...new Set(eqs.map((e) => e.planta_id))]
            : m.papel === 'morador' ? [...new Set(mor.map((x) => x.planta_id))]
            : doTitular,
          equipamentos: eqs.filter((e) => visivel(e.planta_id)).reduce((s, e) => s + Number(e.n), 0),
          validade: eqs[0]?.validade ?? mor[0]?.validade ?? null,
          moradias: mor.filter((x) => visivel(x.planta_id)),
        };
      })
      // Administrador da conta vê ele mesmo e os operadores/moradores das plantas dele.
      .filter((m) => {
        if (papelReq !== 'admin_conta') return true;
        if (m.id === req.id?.trim()) return true;
        if (m.papel === 'titular' || m.papel === 'admin') return false;
        return m.plantas.length === 0 || m.plantas.some(visivel);
      });

    return {
      conta: { id: conta.id, nome: conta.nome, documento: conta.documento, ativo: conta.ativo, titular_id: conta.titular_id },
      meu_papel: papelReq,
      pode_cadastrar: this.papeisNovos(papelReq),
      plantas,
      membros: lista,
    };
  }

  // ==========================================================================
  // Gravação
  // ==========================================================================

  async atualizar(contaId: string, dados: { nome?: string; documento?: string | null }, req: Requisitante) {
    const { conta, papelReq } = await this.acesso(contaId, req);
    if (papelReq === 'admin_conta') throw new ForbiddenException('Só o proprietário ou a equipe Aupus alteram este cadastro');
    if (dados.nome !== undefined && !dados.nome.trim()) throw new BadRequestException('Informe o nome');
    if (dados.documento !== undefined && dados.documento !== null) {
      const erro = erroCpfCnpj(dados.documento);
      if (erro) throw new BadRequestException(erro);
      dados = { ...dados, documento: somenteDigitos(dados.documento) || null };
    }
    await this.repo.atualizar(conta, dados, req);
    return this.detalhe(contaId, req);
  }

  async criarMembro(contaId: string, dto: NovoMembroDto, req: Requisitante) {
    const { conta, plantasPermitidas, papelReq } = await this.acesso(contaId, req);
    const alvo = PAPEL_DO_MEMBRO[dto?.papel];
    if (!alvo) throw new BadRequestException('Papel inválido (admin, operador ou morador)');
    if (!podeCadastrar(papelReq, alvo.papel)) throw new ForbiddenException(mensagemPapel(alvo.papel));
    const nome = dto.nome?.trim();
    const email = dto.email?.trim().toLowerCase();
    if (!nome) throw new BadRequestException('Nome obrigatório');
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BadRequestException('E-mail inválido');
    const erroTel = erroTelefone(dto.telefone);
    if (erroTel) throw new BadRequestException(erroTel);
    dto = { ...dto, telefone: normalizarTelefoneBr(dto.telefone) || null };

    const plantasConta = await this.repo.plantasDoTitular(conta.titular_id);
    const alcance = (plantasPermitidas ?? plantasConta).filter((p) => plantasConta.includes(p));

    let plantasAdmin: string[] = [];
    if (dto.papel === 'admin') {
      plantasAdmin = [...new Set((dto.plantaIds ?? []).map((p) => p.trim()).filter(Boolean))];
      const fora = plantasAdmin.filter((p) => !alcance.includes(p));
      if (fora.length) throw new ForbiddenException('Planta de outro proprietário');
    }
    if (dto.papel === 'morador') {
      const pid = dto.morador?.plantaId?.trim();
      if (!pid) throw new BadRequestException('Escolha a planta do morador');
      if (!alcance.includes(pid)) throw new ForbiddenException('Planta fora do seu escopo');
      if (!(await this.temCarregador(pid))) throw new BadRequestException('Morador só em planta com carregador (eletroposto)');
    }

    // Já existe? Operador e morador podem estar em mais de uma conta.
    const existente = await this.prisma.usuarios.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, deleted_at: null },
      select: { id: true, nome: true },
    });
    let usuario: { id: string; nome: string };
    let reaproveitado = false;
    if (existente) {
      const { papel } = await this.usuarios.papelDoUsuario(existente.id);
      if (!papeisParaExistente(papel, papelReq).includes(dto.papel)) {
        throw new BadRequestException('Este e-mail já tem usuário no NexON com outro papel. Use outro e-mail ou fale com a Aupus.');
      }
      usuario = { id: existente.id.trim(), nome: existente.nome };
      reaproveitado = true;
      await this.atualizarDadosExistente(conta, usuario, nome, dto.telefone ?? null, !!dto.atualizarDados, req);
      usuario.nome = nome;
    } else {
      const criado: any = await this.usuarios.create(
        { nome, email, telefone: dto.telefone ?? undefined, roleNames: [ROLE_DO_PAPEL[alvo.papel as Exclude<Papel, 'outro'>]] } as any,
        req as any,
      );
      usuario = { id: String(criado.id).trim(), nome };
    }

    await this.repo.incluirMembro(conta.id, usuario, alvo.naConta, req, dto.papel === 'admin' ? plantasAdmin : []);
    if (dto.papel === 'admin') await this.repo.definirPlantasAdmin(conta, usuario, plantasAdmin, req);
    if (dto.papel === 'morador') {
      await this.carregador().salvarMorador({
        nome,
        email,
        planta_id: dto.morador!.plantaId.trim(),
        unidade_id: dto.morador?.unidadeId?.trim() || null,
        apartamento: dto.morador?.apartamento?.trim() || null,
        validade: dto.morador?.validade || null,
      }, req);
    }
    this.scope.invalidarAcesso(usuario.id);
    return { id: usuario.id, existente: reaproveitado, papel: dto.papel };
  }

  /**
   * Busca por e-mail antes de cadastrar (NEXON-224): se o usuário já existe em
   * outro proprietário, a tela oferece adicioná-lo aqui com os dados preenchidos.
   * Só quem pode cadastrar nesta conta busca, e volta só nome, e-mail e telefone.
   */
  async buscarPorEmail(contaId: string, emailBruto: string, req: Requisitante): Promise<UsuarioPorEmail> {
    const { conta, papelReq } = await this.acesso(contaId, req);
    if (!this.papeisNovos(papelReq).length) throw new ForbiddenException('Sem permissão para cadastrar usuários');
    const email = emailBruto?.trim().toLowerCase();
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { existe: false };
    const u = await this.prisma.usuarios.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, deleted_at: null },
      select: { id: true, nome: true, email: true, telefone: true },
    });
    if (!u) return { existe: false };
    const id = u.id.trim();
    const { papel } = await this.usuarios.papelDoUsuario(id);
    const contas = await this.repo.contasDoMembro(id);
    const jaNaConta = contas.some((c) => c.conta_id === conta.id);
    const outrosProprietarios = new Set(contas.filter((c) => c.conta_id !== conta.id).map((c) => c.conta_id)).size;
    const podeCriar = this.papeisNovos(papelReq);
    const possiveis = papeisParaExistente(papel, papelReq);
    const papeis = possiveis.filter((p) => podeCriar.includes(p));
    const papelAtual =
      papel === 'proprietario' ? 'proprietario' : papel === 'admin_conta' ? 'admin' : papel === 'operador' ? 'operador' : papel === 'morador' ? 'morador' : null;
    let motivo: string | null = null;
    if (jaNaConta) motivo = 'Já faz parte deste proprietário.';
    else if (!possiveis.length) motivo = 'Este e-mail é de um administrador ou proprietário de outra conta. Para dar acesso aqui, fale com a Aupus.';
    else if (!papeis.length) motivo = mensagemPapel(PAPEL_DO_MEMBRO[possiveis[0]].papel);
    // Fora do que dá para adicionar: só o motivo, sem dados de quem é de outro proprietário.
    if (motivo) return { existe: true, podeAdicionar: false, motivo, jaNaConta };
    return {
      existe: true,
      id,
      nome: u.nome,
      email: u.email,
      telefone: u.telefone ?? null,
      papel: papeis[0] ?? null,
      papeis,
      papelAtual,
      jaNaConta,
      outrosProprietarios,
      podeAdicionar: !motivo,
      motivo,
    };
  }

  /**
   * Usuário reaproveitado com nome/telefone diferentes: o cadastro é um só, então
   * só muda com o aceite explícito (a tela avisa que vale para os outros
   * proprietários) e fica na trilha com antes/depois e os proprietários afetados.
   */
  private async atualizarDadosExistente(
    conta: ContaLinha,
    usuario: { id: string; nome: string },
    nome: string,
    telefone: string | null,
    aceito: boolean,
    req: Requisitante,
  ) {
    const atual = await this.prisma.usuarios.findFirst({ where: { id: usuario.id }, select: { nome: true, telefone: true } });
    const antes = { nome: atual?.nome ?? usuario.nome, telefone: atual?.telefone ?? null };
    const depois = { nome, telefone: telefone ?? antes.telefone };
    const mudou = antes.nome !== depois.nome || (telefone != null && somenteDigitos(antes.telefone ?? '') !== somenteDigitos(telefone));
    if (!mudou) return;
    if (!aceito) {
      throw new BadRequestException('Os dados mudam este usuário em todos os proprietários dele. Confirme para alterar ou mantenha os dados atuais.');
    }
    await this.prisma.usuarios.update({ where: { id: usuario.id }, data: { nome: depois.nome, telefone: depois.telefone, updated_at: new Date() } });
    const contas = await this.repo.contasDoMembro(usuario.id);
    await this.auditoria.registrar({
      autorId: req.id ?? null,
      autorNome: req.nome ?? null,
      alvoUsuarioId: usuario.id,
      alvoNome: depois.nome,
      acao: 'usuario_alterado',
      mensagem: `Cadastro de ${depois.nome} alterado ao adicionar no proprietário ${conta.nome ?? conta.id} (vale para todos os proprietários dele)`,
      detalhes: {
        antes,
        depois,
        origem: 'adicionar_existente',
        conta_id: conta.id,
        contas_afetadas: [...new Set([conta.id, ...contas.map((c) => c.conta_id)])],
      },
      objetoTipo: 'usuario',
      objetoId: usuario.id,
    });
  }

  /** Plantas do Administrador da conta (só titular e equipe Aupus). */
  async definirPlantasAdmin(contaId: string, usuarioId: string, plantaIds: string[], req: Requisitante) {
    const { conta, papelReq } = await this.acesso(contaId, req);
    if (papelReq === 'admin_conta') throw new ForbiddenException('Só o proprietário escolhe as plantas dos administradores');
    const membro = await this.membro(conta, usuarioId);
    if (membro.papel !== 'admin') throw new BadRequestException('Só Administrador tem plantas escolhidas');
    const plantasConta = await this.repo.plantasDoTitular(conta.titular_id);
    const pedidas = [...new Set((plantaIds ?? []).map((p) => p.trim()).filter(Boolean))];
    if (pedidas.some((p) => !plantasConta.includes(p))) throw new ForbiddenException('Planta de outro proprietário');
    const r = await this.repo.definirPlantasAdmin(conta, membro, pedidas, req);
    this.scope.invalidarAcesso(membro.id);
    return { ...r, plantas: pedidas };
  }

  /**
   * Tira o usuário da conta:
   * - Operador: retira o acesso dele na conta (o Administrador só nas plantas dele);
   * - Morador: remove o cadastro de morador nas plantas da conta;
   * - Administrador: sai da conta e perde as plantas.
   * Sem nenhuma outra conta, o usuário fica Inativo (preservado para histórico).
   */
  async removerMembro(contaId: string, usuarioId: string, req: Requisitante, dispositivo?: string | null) {
    const { conta, plantasPermitidas, papelReq } = await this.acesso(contaId, req);
    const membro = await this.membro(conta, usuarioId);
    if (membro.id === req.id?.trim()) throw new ForbiddenException('Você não pode remover o próprio usuário');
    if (membro.papel === 'titular') throw new ForbiddenException('O proprietário não pode ser removido (fale com a Aupus para trocar)');
    const papelAlvo: Papel = PAPEL_DO_MEMBRO[membro.papel as PapelNovoMembro].papel;
    if (!podeCadastrar(papelReq, papelAlvo)) throw new ForbiddenException(mensagemPapel(papelAlvo));

    if (membro.papel === 'operador') {
      const tem = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT TRIM(id) AS id FROM operador_vinculos
        WHERE operador_id = ${membro.id}::bpchar AND proprietario_id = ${conta.titular_id}::bpchar AND removido_em IS NULL LIMIT 1`;
      if (tem.length) {
        await this.vinculos.remover(membro.id, conta.titular_id, req, dispositivo);
      }
      // Admin retira só a parte dele: se sobrou acesso em outra planta, continua membro.
      const sobrou = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT TRIM(id) AS id FROM operador_vinculos
        WHERE operador_id = ${membro.id}::bpchar AND proprietario_id = ${conta.titular_id}::bpchar AND removido_em IS NULL LIMIT 1`;
      if (!sobrou.length) await this.repo.removerMembro(conta.id, membro, req);
    } else if (membro.papel === 'morador') {
      const plantasConta = await this.repo.plantasDoTitular(conta.titular_id);
      const alcance = plantasPermitidas ?? plantasConta;
      const rows = await this.prisma.$queryRaw<Array<{ id: string; planta_id: string }>>`
        SELECT TRIM(id) AS id, TRIM(planta_id) AS planta_id FROM moradores
        WHERE deleted_at IS NULL AND usuario_id = ${membro.id}::bpchar AND TRIM(planta_id) = ANY(${alcance}::text[])`;
      for (const r of rows) await this.carregador().removerMorador(r.id, req);
      const resta = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT TRIM(id) AS id FROM moradores
        WHERE deleted_at IS NULL AND usuario_id = ${membro.id}::bpchar AND TRIM(planta_id) = ANY(${plantasConta}::text[]) LIMIT 1`;
      if (!resta.length) await this.repo.removerMembro(conta.id, membro, req);
    } else {
      await this.repo.removerMembro(conta.id, membro, req);
    }

    await this.desativarSemConta(membro, req);
    this.scope.invalidarAcesso(membro.id);
    return this.detalhe(contaId, req);
  }

  // ==========================================================================
  // Apoio
  // ==========================================================================

  /** Papéis que o requisitante pode criar nesta tela. */
  private papeisNovos(papelReq: Papel): PapelNovoMembro[] {
    return (Object.keys(PAPEL_DO_MEMBRO) as PapelNovoMembro[]).filter((k) => podeCadastrar(papelReq, PAPEL_DO_MEMBRO[k].papel));
  }

  /** Conta + o que o requisitante alcança nela; 403 sem dizer se a conta existe. */
  private async acesso(contaId: string, req: Requisitante): Promise<{ conta: ContaLinha; plantasPermitidas: string[] | null; papelReq: Papel }> {
    const papelReq = papelCanonico(req.role);
    const id = contaId?.trim();
    if (!id) throw new NotFoundException('Proprietário não encontrado');
    let conta: ContaLinha | null;
    try {
      conta = await this.repo.porId(id);
    } catch (e) {
      if (tabelaContasAusente(e)) throw new BadRequestException('Contas ainda não instaladas (SQL 2026-11-30a)');
      throw e;
    }
    if (isGlobal(papelReq)) {
      if (!conta) throw new NotFoundException('Proprietário não encontrado');
      return { conta, plantasPermitidas: null, papelReq };
    }
    const g = await this.scope.getConta(req);
    if (!conta || !g || g.contaId !== conta.id) throw new ForbiddenException('Recurso fora do escopo do usuario');
    return { conta, plantasPermitidas: g.papel === 'admin' ? g.plantas : null, papelReq };
  }

  private async membro(conta: ContaLinha, usuarioId: string) {
    const id = usuarioId?.trim();
    const papel = id ? await this.repo.papelNaConta(conta.id, id) : null;
    if (!papel) throw new NotFoundException('Usuário não é deste proprietário');
    const u = await this.prisma.usuarios.findFirst({ where: { id }, select: { nome: true, status: true } });
    return { id: id!, nome: u?.nome ?? id!, status: u?.status ?? null, papel };
  }

  /** Plantas da conta com as instalações e se têm carregador (morador). */
  private async plantasDaConta(titularId: string, permitidas: string[] | null) {
    const rows = await this.prisma.$queryRawUnsafe<Array<{
      planta_id: string; planta_nome: string; unidade_id: string | null; unidade_nome: string | null; carregador: boolean;
    }>>(
      `SELECT TRIM(p.id) AS planta_id, p.nome AS planta_nome, TRIM(u.id) AS unidade_id, u.nome AS unidade_nome,
              EXISTS (SELECT 1 FROM equipamentos e LEFT JOIN tipos_equipamentos te ON TRIM(te.id) = TRIM(e.tipo_equipamento_id)
                      LEFT JOIN unidades ue ON ue.id = e.unidade_id
                      WHERE e.deleted_at IS NULL AND COALESCE(e.planta_id, ue.planta_id) = p.id AND ${SQL_E_CARREGADOR}) AS carregador
       FROM plantas p
       LEFT JOIN unidades u ON u.planta_id = p.id AND u.deleted_at IS NULL
       WHERE p.proprietario_id = $1::bpchar AND p.deleted_at IS NULL
       ORDER BY p.nome, u.nome NULLS LAST`,
      titularId,
    );
    const mapa = new Map<string, { id: string; nome: string; carregador: boolean; unidades: Array<{ id: string; nome: string }> }>();
    for (const r of rows) {
      if (permitidas && !permitidas.includes(r.planta_id)) continue;
      let p = mapa.get(r.planta_id);
      if (!p) mapa.set(r.planta_id, (p = { id: r.planta_id, nome: r.planta_nome, carregador: !!r.carregador, unidades: [] }));
      if (r.unidade_id) p.unidades.push({ id: r.unidade_id, nome: r.unidade_nome ?? '' });
    }
    return [...mapa.values()];
  }

  private async temCarregador(plantaId: string): Promise<boolean> {
    const r = await this.prisma.$queryRawUnsafe<Array<{ ok: boolean }>>(
      `SELECT EXISTS (SELECT 1 FROM equipamentos e LEFT JOIN tipos_equipamentos te ON TRIM(te.id) = TRIM(e.tipo_equipamento_id)
              LEFT JOIN unidades ue ON ue.id = e.unidade_id
              WHERE e.deleted_at IS NULL AND COALESCE(e.planta_id, ue.planta_id) = $1::bpchar AND ${SQL_E_CARREGADOR}) AS ok`,
      plantaId,
    );
    return !!r[0]?.ok;
  }

  /** Administrador ou morador que ficou sem conta nenhuma: Inativo, com registro na trilha. */
  private async desativarSemConta(membro: { id: string; nome: string; status: string | null; papel: PapelNaConta }, req: Requisitante) {
    if (membro.papel === 'operador') return; // operador: ajustarAtivacao dos vínculos cuida
    const contas = await this.repo.contasDoMembro(membro.id);
    if (contas.length || membro.status === 'Inativo') return;
    await this.prisma.usuarios.update({ where: { id: membro.id }, data: { status: 'Inativo', updated_at: new Date() } });
    await this.auditoria.registrar({
      autorId: req.id ?? null,
      autorNome: req.nome ?? null,
      alvoUsuarioId: membro.id,
      alvoNome: membro.nome,
      acao: 'usuario_desativado',
      mensagem: `${membro.nome} desativado: saiu da última conta`,
      detalhes: { antes: membro.status, depois: 'Inativo', papel_na_conta: membro.papel },
      objetoTipo: 'usuario',
      objetoId: membro.id,
    });
  }

  /** Serviço do carregador, resolvido na hora (evita importar o módulo de feature no core). */
  private carregador(): {
    salvarMorador(body: any, user?: any): Promise<any>;
    removerMorador(id: string, user?: any): Promise<{ ok: boolean }>;
  } {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CarregadorEletricoService } = require('../../../modules/carregador-eletrico/carregador-eletrico.service');
    return this.moduleRef.get(CarregadorEletricoService, { strict: false });
  }
}
