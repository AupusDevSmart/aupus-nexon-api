import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService } from '@/core';
import { MailService } from '@/core/mail/mail.service';
import { novoId26 } from '@/core/common/cliente-info';
import { NotificacoesPushService, type CategoriaNotificacao } from '@/core/modules/usuarios/notificacoes-push.service';
import { WhatsappService } from '../monitoramento-fv/notificacao/whatsapp.service';
import { NotificacoesEquipamentoService, type InfoEquipamento, type UsuarioAcesso } from './notificacoes-equipamento.service';
import {
  classificarLog,
  EVENTO_COM_FIM,
  eventosDoTipo,
  faltaProntaParaEnviar,
  funcaoAnsi,
  lembreteVencido,
  mensagemFalta,
  mensagemRetorno,
  montarLembrete,
  montarMensagem,
  ROTULO_EVENTO,
  SEM_COMUNICACAO_MIN,
  type Canal,
  type Evento,
} from './notificacoes-equipamento.regras';

const CATEGORIA: Record<Evento, CategoriaNotificacao> = {
  abertura_protecao: 'alarmes_criticos',
  falha: 'alarmes_criticos',
  falta_energia: 'alarmes_criticos',
  sem_comunicacao: 'alarmes_atencao',
  abertura_comando: 'comandos',
  fechamento_comando: 'comandos',
};

/** Eventos que a mensagem consolidada da falta de energia já cobre (não sai um por equipamento). */
const COBERTOS_PELA_FALTA: ReadonlySet<Evento> = new Set<Evento>(['sem_comunicacao', 'falha', 'abertura_protecao']);

const COMANDO: ReadonlySet<Evento> = new Set<Evento>(['abertura_comando', 'fechamento_comando']);

const escapar = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * NEXON-213 — disparo das notificações configuradas em Relatórios › Notificações.
 *
 * Lê o que as fontes já gravam em `logs_mqtt` (proteção do relé, sem comunicação, comando, alarme
 * de falha) e `falta_energia_eventos`; cada evento notificado vira uma linha em
 * `notificacoes_ocorrencias` (dedupe pelo único, lembrete e aviso de retorno). O INSERT/UPDATE
 * condicional é a trava: duas instâncias não mandam a mesma mensagem.
 */
@Injectable()
export class NotificacoesDisparoService {
  private readonly logger = new Logger(NotificacoesDisparoService.name);
  private rodando = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: NotificacoesEquipamentoService,
    private readonly mail: MailService,
    private readonly whatsapp: WhatsappService,
    private readonly push: NotificacoesPushService,
  ) {}

  @Interval(30_000)
  async tick() {
    if (this.rodando || process.env.NOTIFICACOES_EQUIPAMENTO_DESLIGADAS === '1') return;
    this.rodando = true;
    try {
      await this.fecharEncerrados();
      await this.novosEventos();
      await this.lembretes();
      await this.faltas();
    } catch (e) {
      if (!String((e as Error)?.message).includes('notificacoes_')) this.logger.error(`[notificacoes] tick: ${(e as Error).message}`);
      else this.logger.warn(`[notificacoes] tabelas ausentes (rodar db/manual-migrations/2026-12-19_notificacoes_equipamento.sql)`);
    } finally {
      this.rodando = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Eventos de logs_mqtt
  // ---------------------------------------------------------------------------

  /** Lembrete para quando o evento termina: alarme resolvido fecha a ocorrência. */
  private async fecharEncerrados() {
    await this.prisma.$executeRaw`
      UPDATE notificacoes_ocorrencias o SET fim_em = COALESCE(l.resolvido_em, now())
        FROM logs_mqtt l
       WHERE o.origem_tipo = 'log' AND o.fim_em IS NULL AND l.id = o.origem_id::bpchar AND l.resolvido_em IS NOT NULL`;
    await this.prisma.$executeRaw`
      UPDATE notificacoes_ocorrencias o SET fim_em = now()
       WHERE o.origem_tipo = 'log' AND o.fim_em IS NULL
         AND NOT EXISTS (SELECT 1 FROM logs_mqtt l WHERE l.id = o.origem_id::bpchar)`;
  }

  private async novosEventos() {
    const linhas = await this.prisma.$queryRaw<any[]>`
      SELECT TRIM(l.id) AS id, l.tipo, TRIM(l.equipamento_id) AS equipamento_id, l.severidade, l.status,
             l.comando_semantico, l.dados_snapshot AS snapshot, l.created_at, l.mensagem, TRIM(l.usuario_id) AS usuario_id
        FROM logs_mqtt l
       WHERE ((l.tipo = 'comando' AND l.status = 'ok' AND l.created_at >= now() - interval '10 minutes')
           OR (l.tipo = 'alerta' AND l.resolvido_em IS NULL AND COALESCE(l.dados_snapshot->>'origem', '') <> 'comunicacao'
               AND l.created_at >= now() - interval '10 minutes')
           OR (l.tipo = 'alerta' AND l.resolvido_em IS NULL AND (l.dados_snapshot->>'origem') = 'comunicacao'
               AND l.created_at >= now() - interval '2 days'))
         AND NOT EXISTS (SELECT 1 FROM notificacoes_ocorrencias o WHERE o.origem_tipo = 'log' AND o.origem_id = TRIM(l.id))
       ORDER BY l.created_at
       LIMIT 300`;
    const agora = new Date();
    for (const l of linhas) {
      try {
        await this.processarLog(l, agora);
      } catch (e) {
        this.logger.warn(`[notificacoes] log ${l.id}: ${(e as Error).message}`);
      }
    }
  }

  private async processarLog(l: any, agora: Date) {
    const snap = (l.snapshot ?? {}) as Record<string, any>;
    const evento = classificarLog({ tipo: l.tipo, severidade: l.severidade, status: l.status, comando_semantico: l.comando_semantico, snapshot: snap });
    if (evento === 'sem_comunicacao') {
      if (snap.silencioso || snap.absorvido_pela_ton) return this.marcarVisto(l, 'nenhum');
      const desde = snap.desde ? new Date(snap.desde) : new Date(l.created_at);
      // Ainda não fez 30 min: volta no próximo tick.
      if (agora.getTime() - desde.getTime() < SEM_COMUNICACAO_MIN * 60_000) return;
    }
    if (!evento) return this.marcarVisto(l, 'nenhum');

    const alvos = evento === 'abertura_protecao' ? [l.equipamento_id, ...(await this.djsDoRele(l.equipamento_id))] : [l.equipamento_id];
    let enviou = false;
    for (const alvo of [...new Set(alvos)]) {
      const info = await this.config.info(alvo);
      if (!info || !eventosDoTipo(info.familia, info.tem_nobreak).includes(evento)) continue;
      if (COBERTOS_PELA_FALTA.has(evento) && info.unidade_id && (await this.faltaAberta(info.unidade_id))) continue;
      const { cfg, usuarios } = await this.regraEfetiva(info, evento);
      if (!cfg) continue;
      // Alarme que abre e fecha sem parar não vira enxurrada: um envio por equipamento e evento a cada 10 min.
      if (!COMANDO.has(evento) && (await this.enviouHaPouco(info.id, evento))) continue;
      const inicio = evento === 'sem_comunicacao' && snap.desde ? new Date(snap.desde) : new Date(l.created_at);
      const causa =
        evento === 'abertura_protecao'
          ? funcaoAnsi(snap.codigo)
          : evento === 'falha'
            ? String(l.mensagem ?? '').slice(0, 140)
            : evento === 'abertura_comando' || evento === 'fechamento_comando'
              ? await this.nomeUsuario(l.usuario_id)
              : null;
      const texto = montarMensagem({ evento, equipamento: info.nome, instalacao: info.unidade_nome, em: inicio, causa });
      const id = await this.reservar({
        equipamento_id: info.id,
        unidade_id: info.unidade_id,
        evento,
        origem_tipo: 'log',
        origem_id: l.id,
        inicio,
        fim: EVENTO_COM_FIM[evento] ? null : inicio,
        usuario_ids: usuarios.map((u) => u.id),
        canais: cfg.canais,
        mensagem: texto,
      });
      if (!id) continue;
      await this.enviar(usuarios, cfg.canais, evento, ROTULO_EVENTO[evento], texto);
      enviou = true;
    }
    if (!enviou) await this.marcarVisto(l, evento);
  }

  private async lembretes() {
    const abertas = await this.prisma.$queryRaw<any[]>`
      SELECT id, equipamento_id, evento, inicio_em, ultimo_envio_em, mensagem
        FROM notificacoes_ocorrencias
       WHERE origem_tipo = 'log' AND fim_em IS NULL AND envios > 0
       ORDER BY ultimo_envio_em
       LIMIT 200`;
    const agora = new Date();
    for (const o of abertas) {
      try {
        const info = await this.config.info(o.equipamento_id);
        if (!info) continue;
        const { cfg, usuarios } = await this.regraEfetiva(info, o.evento as Evento);
        if (!cfg?.lembrete || !lembreteVencido(o.ultimo_envio_em, cfg.lembrete_min, agora)) continue;
        // Trava: só quem virar o ultimo_envio_em manda.
        const n = await this.prisma.$executeRaw`
          UPDATE notificacoes_ocorrencias SET ultimo_envio_em = now(), envios = envios + 1
           WHERE id = ${o.id} AND fim_em IS NULL AND ultimo_envio_em = ${o.ultimo_envio_em}`;
        if (!n) continue;
        const texto = montarLembrete(o.mensagem ?? ROTULO_EVENTO[o.evento as Evento], new Date(o.inicio_em), agora);
        await this.enviar(usuarios, cfg.canais, o.evento as Evento, `Lembrete · ${ROTULO_EVENTO[o.evento as Evento]}`, texto);
      } catch (e) {
        this.logger.warn(`[notificacoes] lembrete ${o.id}: ${(e as Error).message}`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Falta de energia: uma mensagem por instalação, com protocolo (ou fallback) e retorno
  // ---------------------------------------------------------------------------

  private async faltas() {
    const eventos = await this.prisma.$queryRaw<any[]>`
      SELECT f.id, TRIM(f.equipamento_id) AS equipamento_id, TRIM(f.unidade_id) AS unidade_id, f.status, f.protocolo,
             f.concessionaria, f.inicio_em, f.fim_em,
             o.id AS oc_id, o.visto_em, o.envios, o.usuario_ids, o.canais, o.retorno_enviado_em, o.fim_em AS oc_fim
        FROM falta_energia_eventos f
        LEFT JOIN notificacoes_ocorrencias o ON o.origem_tipo = 'falta' AND o.origem_id = f.id
       WHERE f.created_at >= now() - interval '3 days' AND f.status <> 'AGUARDANDO'
         AND (o.id IS NULL OR (o.fim_em IS NULL) OR (o.envios > 0 AND o.retorno_enviado_em IS NULL AND f.fim_em IS NOT NULL))
       LIMIT 100`;
    const agora = new Date();
    for (const f of eventos) {
      try {
        await this.processarFalta(f, agora);
      } catch (e) {
        this.logger.warn(`[notificacoes] falta ${f.id}: ${(e as Error).message}`);
      }
    }
  }

  private async processarFalta(f: any, agora: Date) {
    if (!f.oc_id) {
      // Primeira vez que a falta aparece confirmada: marca o relógio dos 5 min do protocolo.
      const fechado = f.status === 'CANCELADO' || !!f.fim_em;
      await this.prisma.$executeRaw`
        INSERT INTO notificacoes_ocorrencias (id, equipamento_id, unidade_id, evento, origem_tipo, origem_id, inicio_em, fim_em)
        VALUES (${novoId26()}, ${f.equipamento_id ?? f.id}, ${f.unidade_id}, 'falta_energia', 'falta', ${f.id}, ${f.inicio_em},
                ${fechado ? agora : null})
        ON CONFLICT DO NOTHING`;
      return;
    }
    // Já mandou a falta: retorno é obrigatório, para os mesmos destinatários.
    if (f.envios > 0) {
      if (!f.fim_em || f.retorno_enviado_em) return;
      const n = await this.prisma.$executeRaw`
        UPDATE notificacoes_ocorrencias SET retorno_enviado_em = now(), fim_em = ${f.fim_em}
         WHERE id = ${f.oc_id} AND retorno_enviado_em IS NULL`;
      if (!n) return;
      // Mesmos destinatários do aviso de falta, desde que ainda tenham acesso à instalação.
      const comAcesso = new Set((await this.acessoATons(f)).map((u) => u.id));
      const usuarios = (await this.usuariosPorId(f.usuario_ids ?? [])).filter((u) => comAcesso.has(u.id));
      const instalacao = await this.nomeInstalacao(f.unidade_id);
      const texto = mensagemRetorno({ instalacao, inicio: new Date(f.inicio_em), fim: new Date(f.fim_em), protocolo: f.protocolo });
      await this.enviar(usuarios, f.canais ?? [], 'falta_energia', 'Energia restabelecida', texto);
      return;
    }
    if (f.status === 'CANCELADO' || f.fim_em) {
      // Voltou antes de mandarmos: nada a avisar (nem retorno).
      await this.prisma.$executeRaw`UPDATE notificacoes_ocorrencias SET fim_em = now() WHERE id = ${f.oc_id} AND fim_em IS NULL`;
      return;
    }
    if (!faltaProntaParaEnviar({ status: f.status, protocolo: f.protocolo }, new Date(f.visto_em), agora)) return;

    const { usuarios, canais } = await this.destinatariosDaFalta(f);
    if (!usuarios.length || !canais.length) {
      await this.prisma.$executeRaw`UPDATE notificacoes_ocorrencias SET fim_em = now() WHERE id = ${f.oc_id} AND fim_em IS NULL`;
      return;
    }
    const instalacao = await this.nomeInstalacao(f.unidade_id);
    const texto = mensagemFalta({
      instalacao,
      inicio: new Date(f.inicio_em),
      distribuidora: f.concessionaria,
      protocolo: f.protocolo,
      situacao: f.unidade_id ? await this.situacaoDaInstalacao(f.unidade_id) : [],
    });
    const n = await this.prisma.$executeRaw`
      UPDATE notificacoes_ocorrencias
         SET envios = 1, ultimo_envio_em = now(), usuario_ids = ${usuarios.map((u) => u.id)}::text[], canais = ${canais}::text[],
             mensagem = ${texto.slice(0, 600)}
       WHERE id = ${f.oc_id} AND envios = 0`;
    if (!n) return;
    await this.enviar(usuarios, canais, 'falta_energia', 'Falta de energia', texto);
  }

  private async tonsDaFalta(f: any): Promise<Array<{ id: string }>> {
    return this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT TRIM(e.id) AS id FROM equipamentos e
       WHERE e.deleted_at IS NULL AND COALESCE(e.tem_nobreak, false)
         AND (TRIM(e.id) = ${f.equipamento_id ?? ''} OR (${f.unidade_id}::text IS NOT NULL AND TRIM(e.unidade_id) = ${f.unidade_id ?? ''}))`;
  }

  /** Quem tem acesso a alguma TON da falta (hoje). */
  private async acessoATons(f: any): Promise<UsuarioAcesso[]> {
    const todos = new Map<string, UsuarioAcesso>();
    for (const { id } of await this.tonsDaFalta(f)) {
      const info = await this.config.info(id);
      if (info) (await this.config.usuariosComAcesso(info)).forEach((u) => todos.set(u.id, u));
    }
    return [...todos.values()];
  }

  /** Soma as regras de falta de energia das TONs com nobreak da instalação. */
  private async destinatariosDaFalta(f: any): Promise<{ usuarios: UsuarioAcesso[]; canais: Canal[] }> {
    const tons = await this.tonsDaFalta(f);
    const usuarios = new Map<string, UsuarioAcesso>();
    const canais = new Set<Canal>();
    for (const { id } of tons) {
      const info = await this.config.info(id);
      if (!info || info.familia !== 'ton') continue;
      const { cfg, usuarios: us } = await this.regraEfetiva(info, 'falta_energia');
      if (!cfg) continue;
      cfg.canais.forEach((c) => canais.add(c));
      us.forEach((u) => usuarios.set(u.id, u));
    }
    return { usuarios: [...usuarios.values()], canais: [...canais] };
  }

  /** "DJ MT aberto por proteção 27 (subtensão)", "3 equipamentos sem comunicação". */
  private async situacaoDaInstalacao(unidadeId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ nome: string; origem: string | null; kind: string | null; codigo: string | null }>>`
      SELECT TRIM(e.nome) AS nome, l.dados_snapshot->>'origem' AS origem, l.dados_snapshot->>'kind' AS kind,
             l.dados_snapshot->>'codigo' AS codigo
        FROM logs_mqtt l JOIN equipamentos e ON e.id = l.equipamento_id
       WHERE TRIM(e.unidade_id) = ${unidadeId} AND l.tipo = 'alerta' AND l.resolvido_em IS NULL
         AND l.created_at >= now() - interval '2 days'`;
    const protecao = rows.filter((r) => r.kind === 'protecao_rele' && r.codigo !== '86_painel').map((r) => `${r.nome} aberto por proteção ${funcaoAnsi(r.codigo)}`);
    const semCom = rows.filter((r) => r.origem === 'comunicacao').length;
    return [...new Set(protecao)].slice(0, 4).concat(semCom ? [`${semCom} equipamento${semCom > 1 ? 's' : ''} sem comunicação`] : []);
  }

  // ---------------------------------------------------------------------------
  // Envio
  // ---------------------------------------------------------------------------

  private async enviar(usuarios: UsuarioAcesso[], canais: Canal[], evento: Evento, titulo: string, texto: string) {
    const quer = new Set(canais);
    for (const u of usuarios) {
      if (quer.has('whatsapp') && u.telefone) {
        await this.whatsapp.enviarParaNumero(u.telefone, texto, u.nome).catch((e) => this.logger.warn(`[notificacoes] WhatsApp ${u.id}: ${e.message}`));
      }
      if (quer.has('email') && u.email) {
        const html = `<p>${escapar(texto).replace(/\n/g, '<br>')}</p><p style="color:#888;font-size:12px">NexON · Aupus Energia. Quem recebe é configurado em Relatórios › Notificações.</p>`;
        await this.mail.sendAviso(u.email, `NexON · ${titulo}`, html).catch(() => false);
      }
      if (quer.has('push')) await this.push.enviar(u.id, CATEGORIA[evento], titulo, texto);
    }
    this.logger.log(`[notificacoes] ${evento} → ${usuarios.length} pessoa(s) por ${[...quer].join(', ')}`);
  }

  // ---------------------------------------------------------------------------

  /** Regra que vale agora, com os destinatários que ainda têm acesso. `cfg` nulo = não notifica. */
  private async regraEfetiva(info: InfoEquipamento, evento: Evento) {
    const comAcesso = await this.config.usuariosComAcesso(info);
    const cfg = (await this.config.configuracao(info, comAcesso)).find((c) => c.evento === evento);
    if (!cfg?.ativo || !cfg.canais.length) return { cfg: null, usuarios: [] as UsuarioAcesso[] };
    const ids = new Set(cfg.usuario_ids);
    const usuarios = comAcesso.filter((u) => ids.has(u.id));
    return usuarios.length ? { cfg, usuarios } : { cfg: null, usuarios };
  }

  private async reservar(o: {
    equipamento_id: string;
    unidade_id: string | null;
    evento: Evento;
    origem_tipo: 'log' | 'falta';
    origem_id: string;
    inicio: Date;
    fim: Date | null;
    usuario_ids: string[];
    canais: Canal[];
    mensagem: string;
  }): Promise<string | null> {
    const id = novoId26();
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO notificacoes_ocorrencias
        (id, equipamento_id, unidade_id, evento, origem_tipo, origem_id, inicio_em, fim_em, ultimo_envio_em, envios, usuario_ids, canais, mensagem)
      VALUES (${id}, ${o.equipamento_id}, ${o.unidade_id}, ${o.evento}, ${o.origem_tipo}, ${o.origem_id}, ${o.inicio}, ${o.fim},
              now(), 1, ${o.usuario_ids}::text[], ${o.canais}::text[], ${o.mensagem.slice(0, 600)})
      ON CONFLICT DO NOTHING
      RETURNING id`;
    return rows[0]?.id ?? null;
  }

  /** Evento sem notificação: grava como visto para não reprocessar a cada 30 s. */
  private async marcarVisto(l: any, evento: string) {
    await this.prisma.$executeRaw`
      INSERT INTO notificacoes_ocorrencias (id, equipamento_id, evento, origem_tipo, origem_id, inicio_em, fim_em)
      VALUES (${novoId26()}, ${l.equipamento_id}, ${evento}, 'log', ${l.id}, ${new Date(l.created_at)}, now())
      ON CONFLICT DO NOTHING`;
  }

  private async enviouHaPouco(equipamentoId: string, evento: Evento): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ n: number }>>`
      SELECT 1 AS n FROM notificacoes_ocorrencias
       WHERE equipamento_id = ${equipamentoId} AND evento = ${evento} AND envios > 0
         AND created_at >= now() - interval '10 minutes' LIMIT 1`;
    return rows.length > 0;
  }

  private async faltaAberta(unidadeId: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ n: number }>>`
      SELECT 1 AS n FROM falta_energia_eventos
       WHERE TRIM(unidade_id) = ${unidadeId} AND fim_em IS NULL AND status <> 'CANCELADO' LIMIT 1`;
    return rows.length > 0;
  }

  /** DJs ligados ao relé (mesma resolução da oscilografia: vínculo modbus_bi ou io_config). */
  private async djsDoRele(releId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ dj: string }>>`
      SELECT DISTINCT TRIM(p.equipamento_id) AS dj
        FROM iot_vinculos v JOIN equipamento_pontos p ON p.id = v.equipamento_ponto_id
       WHERE v.fonte_tipo = 'modbus_bi' AND v.deleted_at IS NULL AND TRIM(v.fonte_equipamento_id) = ${releId}
      UNION
      SELECT DISTINCT TRIM(kv.value->>'equipamento_id') AS dj
        FROM iot_componentes c, jsonb_each(COALESCE(c.props->'io_config'->'bi', '{}'::jsonb)) kv
       WHERE TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id', '')) = ${releId}
         AND COALESCE(kv.value->>'equipamento_id', '') <> ''`.catch(() => [] as Array<{ dj: string }>);
    return rows.map((r) => r.dj).filter(Boolean);
  }

  private async nomeUsuario(id: string | null): Promise<string | null> {
    if (!id) return null;
    const u = await this.prisma.usuarios.findFirst({ where: { id }, select: { nome: true } });
    return u?.nome?.trim() || null;
  }

  private async usuariosPorId(ids: string[]): Promise<UsuarioAcesso[]> {
    if (!ids.length) return [];
    const us = await this.prisma.usuarios.findMany({
      where: { id: { in: ids }, deleted_at: null },
      select: { id: true, nome: true, email: true, telefone: true, role: true },
    });
    return us.map((u) => ({ id: u.id.trim(), nome: u.nome?.trim() || '', email: u.email ?? null, telefone: u.telefone ?? null, papel: u.role ?? '' }));
  }

  private async nomeInstalacao(unidadeId: string | null): Promise<string> {
    if (!unidadeId) return 'instalação';
    const u = await this.prisma.unidades.findFirst({ where: { id: unidadeId }, select: { nome: true, planta: { select: { nome: true } } } });
    return u ? `${u.nome?.trim()}${u.planta?.nome ? ` (${u.planta.nome.trim()})` : ''}` : 'instalação';
  }
}
