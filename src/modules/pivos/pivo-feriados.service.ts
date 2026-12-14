import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService, ScopedUser } from '@/core';
import { capacidades, MSG_SOMENTE_LEITURA, papelCanonico } from '../../core/modules/auth/papeis';
import { definirFeriadosExtras, feriadosAneel } from '../../shared/util/feriados-ponta';
import { lerData } from './pivo-agenda.util';
import { PivosService } from './pivos.service';

const pad = (n: number) => String(n).padStart(2, '0');
const isoDe = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

interface LinhaFeriado { id: string; nome: string; data: Date; recorrente: boolean }

/**
 * Feriados sem horário de ponta (NEXON-215). A lista da ANEEL é calculada
 * (shared/util/feriados-ponta.ts); os extras são as linhas ativas do tipo NACIONAL da
 * tabela `feriados`, recarregadas a cada 10 min para o bloqueio (comando, agenda,
 * automação). Incluir/remover extra: só quem mexe em tarifas (Admin/analistas), com
 * trilha no pivô de onde a pessoa mexeu (logs_mqtt, comando_semantico 'pivo.feriados_ponta').
 */
@Injectable()
export class PivoFeriadosService implements OnModuleInit {
  private readonly logger = new Logger(PivoFeriadosService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pivos: PivosService,
  ) {}

  async onModuleInit() {
    await this.recarregar();
  }

  @Interval(600_000)
  async recarregar(): Promise<void> {
    try {
      const rows = await this.extras();
      definirFeriadosExtras(rows.map((r) => (r.recorrente ? isoDe(r.data).slice(5) : isoDe(r.data))));
    } catch (e) {
      this.logger.warn(`[ponta] feriados extras não carregados: ${(e as Error).message}`);
    }
  }

  private extras() {
    return this.prisma.feriados.findMany({
      where: { ativo: true, tipo: 'NACIONAL' },
      select: { id: true, nome: true, data: true, recorrente: true },
      orderBy: { data: 'asc' },
    }) as Promise<LinhaFeriado[]>;
  }

  /** Feriados sem ponta de um ano: os da ANEEL e os do cadastro (que podem ser removidos). */
  async listar(pivoId: string, anoQ: unknown, user?: ScopedUser) {
    await this.pivos.getConfig(pivoId, user);   // escopo: só quem vê o pivô
    const anoN = Number(anoQ);
    const ano = Number.isInteger(anoN) && anoN >= 2000 && anoN <= 2100 ? anoN : Number(isoDe(new Date()).slice(0, 4));
    const aneel = feriadosAneel(ano);
    const datasAneel = new Set(aneel.map((f) => f.data));
    const cadastro = (await this.extras())
      .map((r) => ({ id: r.id.trim(), nome: r.nome, data: r.recorrente ? `${ano}${isoDe(r.data).slice(4)}` : isoDe(r.data), recorrente: r.recorrente }))
      .filter((r) => r.data.startsWith(`${ano}-`) && !datasAneel.has(r.data));
    const pode = !!user && capacidades(papelCanonico(user.role)).tarifas;
    return {
      ano,
      pode_editar: pode,
      feriados: [
        ...aneel.map((f) => ({ ...f, origem: 'aneel' as const })),
        ...cadastro.map((f) => ({ ...f, origem: 'cadastro' as const })),
      ].sort((a, b) => a.data.localeCompare(b.data)),
    };
  }

  async incluir(pivoId: string, body: { data?: unknown; nome?: unknown; recorrente?: unknown }, user?: ScopedUser) {
    this.exigirTarifas(user);
    const { equipamento_id: eqId } = await this.pivos.getConfig(pivoId, user);
    const data = lerData(body?.data);
    const nome = String(body?.nome ?? '').trim().slice(0, 120);
    if (!data) throw new BadRequestException('Data inválida');
    if (nome.length < 2) throw new BadRequestException('Informe o nome do feriado');
    const recorrente = body?.recorrente === true;
    if (feriadosAneel(Number(data.slice(0, 4))).some((f) => f.data === data)) {
      throw new BadRequestException('Esta data já é feriado da ANEEL');
    }
    const criado = await this.prisma.feriados.create({
      data: { nome, data: new Date(`${data}T00:00:00Z`), tipo: 'NACIONAL', geral: true, recorrente, ativo: true, descricao: 'Sem horário de ponta (NEXON-215)' },
      select: { id: true },
    });
    await this.recarregar();
    await this.trilha(eqId, `Feriado sem ponta incluído: ${nome} ${data}${recorrente ? ' (todo ano)' : ''}`, user);
    return { id: criado.id.trim(), data, nome, recorrente };
  }

  async remover(pivoId: string, feriadoId: string, user?: ScopedUser) {
    this.exigirTarifas(user);
    const { equipamento_id: eqId } = await this.pivos.getConfig(pivoId, user);
    const f = await this.prisma.feriados.findFirst({ where: { id: feriadoId.trim(), ativo: true, tipo: 'NACIONAL' } });
    if (!f) throw new NotFoundException('Feriado não encontrado');
    await this.prisma.feriados.update({ where: { id: f.id }, data: { ativo: false } });
    await this.recarregar();
    await this.trilha(eqId, `Feriado sem ponta removido: ${f.nome} ${isoDe(f.data)}${f.recorrente ? ' (todo ano)' : ''}`, user);
    return { ok: true };
  }

  private exigirTarifas(user?: ScopedUser) {
    if (!user || !capacidades(papelCanonico(user.role)).tarifas) throw new ForbiddenException(MSG_SOMENTE_LEITURA);
  }

  /** Trilha no pivô de onde mexeu: muda o bloqueio de TODOS os pivôs, então fica dito no texto. */
  private async trilha(pivoId: string, mensagem: string, user?: ScopedUser) {
    try {
      await this.prisma.logs_mqtt.create({
        data: {
          tipo: 'comando', equipamento_id: pivoId.trim(), severidade: 'INFO', status: 'gravado',
          mensagem: `${mensagem} · vale para todos os pivôs`.slice(0, 500),
          usuario_id: user?.id?.trim() || null, comando_semantico: 'pivo.feriados_ponta',
        },
      });
    } catch (e) {
      this.logger.warn(`[trilha] feriado sem ponta não registrado: ${(e as Error).message}`);
    }
  }
}
