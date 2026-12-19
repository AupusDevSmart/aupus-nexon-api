import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService, PermissionScopeService, ScopedUser } from '@/core';
import { AuditoriaAcessosService } from '@/core/modules/usuarios/auditoria-acessos.service';
import { isGlobal, papelCanonico, type Papel } from '@/core/modules/auth/papeis';
import type { ClienteInfo } from '@/core/common/cliente-info';
import {
  CANAIS,
  configPadrao,
  DESCRICAO_EVENTO,
  EVENTO_COM_FIM,
  eventosDoTipo,
  familiaDoEquipamento,
  ROTULO_EVENTO,
  type Canal,
  type ConfigEvento,
  type Evento,
  type Familia,
} from './notificacoes-equipamento.regras';
import type { ConfigEventoDto } from './dto/notificacoes-equipamento.dto';

type Autor = ScopedUser & { nome?: string | null; role?: string | null };

export interface InfoEquipamento {
  id: string;
  nome: string;
  planta_id: string | null;
  planta_nome: string | null;
  proprietario_id: string | null;
  unidade_id: string | null;
  unidade_nome: string | null;
  familia: Familia;
  tem_nobreak: boolean;
}

export interface UsuarioAcesso {
  id: string;
  nome: string;
  email: string | null;
  telefone: string | null;
  papel: string;
}

/** Nomes da tabela `roles` dos papéis globais (inverso de papelCanonico). */
const ROLES_GLOBAIS = ['super_admin', 'admin', 'analista_automacao', 'analista', 'analista_operacao', 'gerente'];

const limpar = (ids?: string[] | null) => [...new Set((ids ?? []).map((i) => String(i).trim()).filter(Boolean))];

/**
 * NEXON-213 — Relatórios › Notificações. Por equipamento e evento: liga/desliga, canais,
 * destinatários (só quem tem acesso ao equipamento) e lembrete. Configura só admin e analistas;
 * toda gravação vai para auditoria_acessos (acao 'notificacao_equipamento').
 */
@Injectable()
export class NotificacoesEquipamentoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: PermissionScopeService,
    private readonly auditoria: AuditoriaAcessosService,
  ) {}

  // ---------------------------------------------------------------------------
  // Leitura
  // ---------------------------------------------------------------------------

  /** Equipamentos da instalação com a família (o seletor mostra o tipo). */
  async listarEquipamentos(unidadeId: string, user: Autor) {
    this.exigirEquipe(user);
    const u = await this.prisma.unidades.findFirst({ where: { id: unidadeId.trim(), deleted_at: null }, select: { planta_id: true } });
    if (!u) throw new NotFoundException('Instalação não encontrada');
    await this.scope.assertPlantaInScope(u.planta_id?.trim(), user);
    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT TRIM(e.id) AS id, TRIM(e.nome) AS nome, t.codigo, t.nome AS tipo_nome, e.tipo_equipamento AS texto,
             c.nome AS categoria, COALESCE(e.tem_nobreak, false) AS tem_nobreak,
             EXISTS (SELECT 1 FROM notificacoes_equipamento n WHERE n.equipamento_id = TRIM(e.id)) AS configurado
        FROM equipamentos e
        LEFT JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id
        LEFT JOIN categorias_equipamentos c ON c.id = t.categoria_id
       WHERE e.unidade_id = ${unidadeId.trim()}::bpchar AND e.deleted_at IS NULL
       ORDER BY e.nome`;
    return rows.map((r) => ({
      id: r.id,
      nome: r.nome,
      familia: familiaDoEquipamento({ codigo: r.codigo, nome: r.tipo_nome, texto: r.texto, categoria: r.categoria }),
      tipo: r.tipo_nome ?? r.texto ?? null,
      tem_nobreak: !!r.tem_nobreak,
      configurado: !!r.configurado,
    }));
  }

  async obter(equipamentoId: string, user: Autor) {
    this.exigirEquipe(user);
    const info = await this.carregar(equipamentoId, user);
    const usuarios = await this.usuariosComAcesso(info);
    const eventos = await this.configuracao(info, usuarios);
    return {
      equipamento: info,
      usuarios,
      eventos: eventos.map((c) => ({
        ...c,
        rotulo: ROTULO_EVENTO[c.evento],
        descricao: DESCRICAO_EVENTO[c.evento],
        tem_lembrete: EVENTO_COM_FIM[c.evento],
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // Gravação
  // ---------------------------------------------------------------------------

  async salvar(equipamentoId: string, eventos: ConfigEventoDto[], user: Autor, cliente?: ClienteInfo) {
    this.exigirEquipe(user);
    const info = await this.carregar(equipamentoId, user);
    const usuarios = await this.usuariosComAcesso(info);
    const antes = await this.configuracao(info, usuarios);
    const novos = this.validar(info, eventos, new Set(usuarios.map((u) => u.id)));
    await this.gravar(info.id, novos, user);
    await this.auditar(info, antes, novos, usuarios, user, cliente, 'salvou');
    return this.obter(info.id, user);
  }

  /**
   * "Repetir configuração": copia os eventos que o destino também tem. Destinatário sem acesso ao
   * destino fica de fora (e é contado na resposta).
   */
  async copiar(origemId: string, destinoIds: string[], user: Autor, cliente?: ClienteInfo) {
    this.exigirEquipe(user);
    const origem = await this.carregar(origemId, user);
    const config = await this.configuracao(origem, await this.usuariosComAcesso(origem));
    const resultado: Array<{ equipamento_id: string; nome: string; eventos: number; sem_acesso: number }> = [];
    for (const destinoId of limpar(destinoIds)) {
      if (destinoId === origem.id) continue;
      const destino = await this.carregar(destinoId, user);
      const usuarios = await this.usuariosComAcesso(destino);
      const comAcesso = new Set(usuarios.map((u) => u.id));
      const possiveis = new Set(eventosDoTipo(destino.familia, destino.tem_nobreak));
      let semAcesso = 0;
      const novos: ConfigEvento[] = config
        .filter((c) => possiveis.has(c.evento))
        .map((c) => {
          const ids = c.usuario_ids.filter((id) => comAcesso.has(id));
          semAcesso += c.usuario_ids.length - ids.length;
          return { ...c, usuario_ids: ids, padrao: false };
        });
      if (!novos.length) continue;
      const antes = await this.configuracao(destino, usuarios);
      await this.gravar(destino.id, novos, user);
      await this.auditar(destino, antes, novos, usuarios, user, cliente, `copiou de ${origem.nome}`);
      resultado.push({ equipamento_id: destino.id, nome: destino.nome, eventos: novos.length, sem_acesso: semAcesso });
    }
    return { copiados: resultado.length, equipamentos: resultado };
  }

  /** Cadastro da TON: tem nobreak? Sem ele, falta de energia não notifica nem abre reclamação. */
  async definirNobreak(equipamentoId: string, valor: boolean, user: Autor, cliente?: ClienteInfo) {
    this.exigirEquipe(user);
    const info = await this.carregar(equipamentoId, user);
    if (info.familia !== 'ton') throw new BadRequestException('Nobreak só vale para TON');
    if (info.tem_nobreak !== valor) {
      await this.prisma.$executeRaw`UPDATE equipamentos SET tem_nobreak = ${valor}, updated_at = now() WHERE TRIM(id) = ${info.id}`;
      await this.auditoria.registrar({
        autorId: user?.id?.trim() ?? null,
        alvoUsuarioId: null,
        acao: 'ton_nobreak',
        mensagem: `TON ${info.nome} (${info.planta_nome ?? '—'} / ${info.unidade_nome ?? '—'}): nobreak ${valor ? 'ligado' : 'desligado'}`,
        plantaIds: info.planta_id ? [info.planta_id] : [],
        unidadeIds: info.unidade_id ? [info.unidade_id] : [],
        dispositivo: cliente?.dispositivo ?? null,
        objetoTipo: 'equipamento',
        objetoId: info.id,
        resultado: 'ok',
        autorNome: user?.nome ?? null,
        rota: `/notificacoes-equipamento/${info.id}/nobreak`,
        detalhes: { equipamento: info.nome, antes: info.tem_nobreak, depois: valor },
      });
    }
    return this.obter(info.id, user);
  }

  // ---------------------------------------------------------------------------
  // Usado pelo disparo
  // ---------------------------------------------------------------------------

  async info(equipamentoId: string): Promise<InfoEquipamento | null> {
    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT TRIM(e.id) AS id, TRIM(e.nome) AS nome, TRIM(p.id) AS planta_id, TRIM(p.nome) AS planta_nome,
             TRIM(p.proprietario_id) AS proprietario_id, TRIM(u.id) AS unidade_id, TRIM(u.nome) AS unidade_nome,
             t.codigo, t.nome AS tipo_nome, e.tipo_equipamento AS texto, c.nome AS categoria,
             COALESCE(e.tem_nobreak, false) AS tem_nobreak
        FROM equipamentos e
        LEFT JOIN unidades u ON u.id = e.unidade_id
        LEFT JOIN plantas p ON p.id = COALESCE(e.planta_id, u.planta_id)
        LEFT JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id
        LEFT JOIN categorias_equipamentos c ON c.id = t.categoria_id
       WHERE TRIM(e.id) = ${equipamentoId.trim()} AND e.deleted_at IS NULL
       LIMIT 1`;
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      nome: r.nome,
      planta_id: r.planta_id ?? null,
      planta_nome: r.planta_nome ?? null,
      proprietario_id: r.proprietario_id ?? null,
      unidade_id: r.unidade_id ?? null,
      unidade_nome: r.unidade_nome ?? null,
      familia: familiaDoEquipamento({ codigo: r.codigo, nome: r.tipo_nome, texto: r.texto, categoria: r.categoria }),
      tem_nobreak: !!r.tem_nobreak,
    };
  }

  /**
   * Quem tem acesso ao equipamento: equipe Aupus (papéis globais), dono da planta, Administradores
   * da conta nessa planta e operadores com vínculo no equipamento (ou num equipamento pai).
   */
  async usuariosComAcesso(info: InfoEquipamento): Promise<UsuarioAcesso[]> {
    if (!info.planta_id) return [];
    const plantaId = info.planta_id;
    const [admins, operadores] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT DISTINCT TRIM(ap.usuario_id) AS id
          FROM conta_admin_plantas ap
          JOIN contas c ON c.id = ap.conta_id AND c.removido_em IS NULL AND c.ativo
          JOIN conta_usuarios m ON m.conta_id = c.id AND m.usuario_id = ap.usuario_id AND m.papel = 'admin' AND m.removido_em IS NULL
          JOIN plantas p ON p.id = ap.planta_id AND p.proprietario_id = c.titular_id
         WHERE TRIM(ap.planta_id) = ${plantaId}`.catch(() => [] as Array<{ id: string }>),
      info.proprietario_id
        ? this.prisma.$queryRaw<Array<{ id: string }>>`
            SELECT DISTINCT TRIM(v.operador_id) AS id FROM operador_vinculos v
             WHERE TRIM(v.proprietario_id) = ${info.proprietario_id} AND v.removido_em IS NULL
               AND (v.validade IS NULL OR v.validade >= (now() AT TIME ZONE 'America/Sao_Paulo')::date)`.catch(
            () => [] as Array<{ id: string }>,
          )
        : Promise.resolve([] as Array<{ id: string }>),
    ]);
    const operadoresComAcesso: string[] = [];
    for (const { id } of operadores) {
      const acesso = await this.scope.getAcessoOperador(id);
      if (acesso?.equipamentos.has(info.id)) operadoresComAcesso.push(id);
    }
    const ids = limpar([...(info.proprietario_id ? [info.proprietario_id] : []), ...admins.map((a) => a.id), ...operadoresComAcesso]);
    const usuarios = await this.prisma.usuarios.findMany({
      where: { deleted_at: null, OR: [{ role: { in: ROLES_GLOBAIS } }, ...(ids.length ? [{ id: { in: ids } }] : [])] },
      select: { id: true, nome: true, email: true, telefone: true, role: true },
      orderBy: { nome: 'asc' },
      take: 1000,
    });
    return usuarios.map((u) => ({
      id: u.id.trim(),
      nome: u.nome?.trim() || u.email || u.id.trim(),
      email: u.email ?? null,
      telefone: u.telefone ?? null,
      papel: papelCanonico(u.role),
    }));
  }

  /** Configuração efetiva de cada evento do equipamento (o salvo ou o padrão do app). */
  async configuracao(info: InfoEquipamento, comAcesso: UsuarioAcesso[]): Promise<ConfigEvento[]> {
    const salvos = await this.prisma.$queryRaw<any[]>`
      SELECT evento, ativo, canais, usuario_ids, lembrete, lembrete_min
        FROM notificacoes_equipamento WHERE equipamento_id = ${info.id}`;
    const porEvento = new Map(salvos.map((s) => [s.evento as string, s]));
    // Padrão da spec do app: quem é do cliente (dono, administrador, operador), não a equipe Aupus inteira.
    const ids = comAcesso.filter((u) => !isGlobal(u.papel as Papel)).map((u) => u.id);
    return eventosDoTipo(info.familia, info.tem_nobreak).map((evento) => {
      const s = porEvento.get(evento);
      if (!s) return configPadrao(evento, ids);
      return {
        evento,
        ativo: !!s.ativo,
        canais: limpar(s.canais) as Canal[],
        usuario_ids: limpar(s.usuario_ids),
        lembrete: !!s.lembrete && EVENTO_COM_FIM[evento],
        lembrete_min: Number(s.lembrete_min) || 60,
        padrao: false,
      };
    });
  }

  // ---------------------------------------------------------------------------

  private exigirEquipe(user: Autor) {
    if (!isGlobal(papelCanonico(user?.role))) {
      throw new ForbiddenException('Só admin e analistas configuram notificações');
    }
  }

  private async carregar(equipamentoId: string, user: Autor): Promise<InfoEquipamento> {
    const info = await this.info(String(equipamentoId ?? ''));
    if (!info) throw new NotFoundException('Equipamento não encontrado');
    await this.scope.assertPlantaInScope(info.planta_id, user);
    return info;
  }

  private validar(info: InfoEquipamento, eventos: ConfigEventoDto[], comAcesso: Set<string>): ConfigEvento[] {
    const possiveis = new Set(eventosDoTipo(info.familia, info.tem_nobreak));
    const vistos = new Set<string>();
    return eventos.map((e) => {
      const evento = e.evento as Evento;
      if (!possiveis.has(evento)) throw new BadRequestException(`O evento "${e.evento}" não existe para ${info.nome}`);
      if (vistos.has(evento)) throw new BadRequestException(`Evento repetido: ${e.evento}`);
      vistos.add(evento);
      const canais = limpar(e.canais).filter((c): c is Canal => (CANAIS as readonly string[]).includes(c));
      const usuario_ids = limpar(e.usuario_ids);
      const fora = usuario_ids.filter((id) => !comAcesso.has(id));
      if (fora.length) throw new BadRequestException(`${fora.length} destinatário(s) sem acesso a ${info.nome}`);
      if (e.ativo && !canais.length) throw new BadRequestException(`${ROTULO_EVENTO[evento]}: escolha ao menos um canal`);
      if (e.ativo && !usuario_ids.length) throw new BadRequestException(`${ROTULO_EVENTO[evento]}: escolha quem recebe`);
      const min = Math.round(Number(e.lembrete_min ?? 60));
      if (!(min >= 5 && min <= 1440)) throw new BadRequestException('O lembrete vai de 5 min a 24 h');
      return {
        evento,
        ativo: !!e.ativo,
        canais,
        usuario_ids,
        lembrete: !!e.lembrete && EVENTO_COM_FIM[evento],
        lembrete_min: min,
        padrao: false,
      };
    });
  }

  private async gravar(equipamentoId: string, eventos: ConfigEvento[], user: Autor) {
    const autor = user?.id?.trim() ?? null;
    await this.prisma.$transaction(
      eventos.map(
        (c) => this.prisma.$executeRaw`
          INSERT INTO notificacoes_equipamento (equipamento_id, evento, ativo, canais, usuario_ids, lembrete, lembrete_min, atualizado_por)
          VALUES (${equipamentoId}, ${c.evento}, ${c.ativo}, ${c.canais}::text[], ${c.usuario_ids}::text[], ${c.lembrete}, ${c.lembrete_min}, ${autor})
          ON CONFLICT (equipamento_id, evento) DO UPDATE SET
            ativo = EXCLUDED.ativo, canais = EXCLUDED.canais, usuario_ids = EXCLUDED.usuario_ids,
            lembrete = EXCLUDED.lembrete, lembrete_min = EXCLUDED.lembrete_min,
            atualizado_por = EXCLUDED.atualizado_por, updated_at = now()`,
      ),
    );
  }

  private async auditar(
    info: InfoEquipamento,
    antes: ConfigEvento[],
    depois: ConfigEvento[],
    usuarios: UsuarioAcesso[],
    user: Autor,
    cliente: ClienteInfo | undefined,
    verbo: string,
  ) {
    const nome = new Map(usuarios.map((u) => [u.id, u.nome]));
    const resumo = (c?: ConfigEvento) =>
      c
        ? {
            ativo: c.ativo,
            canais: c.canais,
            destinatarios: c.usuario_ids.map((id) => nome.get(id) ?? id),
            lembrete: c.lembrete ? `${c.lembrete_min} min` : 'não',
            padrao: c.padrao,
          }
        : null;
    const mapaAntes = new Map(antes.map((c) => [c.evento, c]));
    const mudancas = depois
      .map((c) => ({ evento: c.evento, rotulo: ROTULO_EVENTO[c.evento], antes: resumo(mapaAntes.get(c.evento)), depois: resumo(c) }))
      .filter((m) => m.antes?.padrao || JSON.stringify({ ...m.antes, padrao: false }) !== JSON.stringify({ ...m.depois, padrao: false }));
    if (!mudancas.length) return;
    await this.auditoria.registrar({
      autorId: user?.id?.trim() ?? null,
      alvoUsuarioId: null,
      acao: 'notificacao_equipamento',
      mensagem: `Notificações de ${info.nome} (${info.planta_nome ?? '—'} / ${info.unidade_nome ?? '—'}) — ${verbo}: ${mudancas
        .map((m) => `${m.rotulo} ${m.depois?.ativo ? `ligado (${m.depois.canais.join(', ')})` : 'desligado'}`)
        .join('; ')}`.slice(0, 1000),
      plantaIds: info.planta_id ? [info.planta_id] : [],
      unidadeIds: info.unidade_id ? [info.unidade_id] : [],
      dispositivo: cliente?.dispositivo ?? null,
      objetoTipo: 'equipamento',
      objetoId: info.id,
      resultado: 'ok',
      autorNome: user?.nome ?? null,
      rota: `/notificacoes-equipamento/${info.id}`,
      detalhes: { equipamento: info.nome, planta: info.planta_nome, instalacao: info.unidade_nome, operacao: verbo, mudancas },
    });
  }
}
