import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService } from '@/core';
import { MailService } from '@/core/mail/mail.service';
import { novoId26 } from '@/core/common/cliente-info';
import { NotificacoesPushService, type CategoriaNotificacao } from '@/core/modules/usuarios/notificacoes-push.service';
import { WhatsappService } from '../monitoramento-fv/notificacao/whatsapp.service';
import { HistoricoEventosService } from '../historico-eventos/historico-eventos.service';
import type { EventoHistorico } from '../historico-eventos/historico-eventos.types';
import { avisosDeOperacao } from '../historico-eventos/operacao';
import { PontosAlarmeService } from '../equipamento-pontos/pontos-alarme.service';
import { isGlobal } from '@/core/modules/auth/papeis';
import { atualizarCodigos, PontosNotificacaoService } from './pontos-notificacao.service';
import { EstadosOperacaoService } from './estados-operacao.service';
import { PessoasAcessoService, type EquipamentoInfo, type Pessoa } from './pessoas-acesso.service';
import { lerItens, type EventoNotificacao, type ItemNotificacao } from './regras-notificacao.constants';
import {
  casar,
  chaveDaOcorrencia,
  JANELA_MS,
  mensagemDoAviso,
  mensagemDoRetorno,
  mensagemSemComunicacao,
  motivoParaNaoAvisar,
  REPETICAO_MS,
  tituloDoAviso,
  type Casamento,
} from './avisos.regras';

interface Notificacao {
  id: string;
  nome: string;
  canais: string[];
  papeis: string[];
  usuario_ids: string[];
  vale_desde: Date;
  origens: string[];
  itens: ItemNotificacao[];
}

interface Envio {
  id: string;
  ev: EventoHistorico;
  c: Casamento;
  pessoas: Pessoa[];
  titulo: string;
  mensagem: string;
  /** Texto para a equipe Aupus quando difere (nome de quem mandou). */
  mensagemAupus?: string;
}

type Suprimido = 'repetido' | 'sem_destinatario' | 'falta_de_energia';

const CATEGORIA: Record<EventoNotificacao, CategoriaNotificacao> = {
  falha: 'alarmes_criticos',
  falta_energia: 'alarmes_criticos',
  alerta: 'alarmes_atencao',
  sem_comunicacao: 'alarmes_atencao',
  comando: 'comandos',
  estado: 'comandos',
};

/** Comando sem confirmação conta como Alerta. */
const eventoDoAviso = (x: { ev: EventoHistorico; c: Casamento }): EventoNotificacao => (x.ev.aviso?.alerta ? 'alerta' : x.c.pontos[0].evento);

const escapar = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** A conta de demanda do medidor lê muitas leituras e só muda a cada 15 min: um ciclo em cada 4 (2 min). */
const CICLOS_DO_MEDIDOR = 4;

/**
 * NEXON-247 — envia os avisos de Configurações › Notificações.
 *
 * A fonte é o próprio Histórico de eventos (`paraAvisos`): o que a pessoa vê lá é o que avisa. Cada
 * notificação + ocorrência vira uma linha em `notificacoes_envios`; o INSERT com ON CONFLICT é a
 * trava (duas instâncias não mandam a mesma mensagem) e a linha aparece no Histórico. O acesso de
 * cada pessoa é conferido na hora do envio.
 */
@Injectable()
export class AvisosService {
  private readonly logger = new Logger(AvisosService.name);
  private rodando = false;
  private ciclo = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly historico: HistoricoEventosService,
    private readonly pontos: PontosNotificacaoService,
    private readonly acesso: PessoasAcessoService,
    private readonly mail: MailService,
    private readonly whatsapp: WhatsappService,
    private readonly push: NotificacoesPushService,
    private readonly prazos: PontosAlarmeService,
    private readonly estados: EstadosOperacaoService,
  ) {}

  @Interval(30_000)
  async tick() {
    if (this.rodando || process.env.NOTIFICACOES_DESLIGADAS === '1') return;
    this.rodando = true;
    try {
      await this.avaliar();
    } catch (e) {
      this.logger.error(`[avisos] ciclo: ${(e as Error).message}`);
    } finally {
      this.rodando = false;
    }
  }

  async avaliar(agora = new Date()) {
    const notificacoes = await this.ativas();
    const ids = [...new Set(notificacoes.flatMap((n) => n.itens.map((i) => i.equipamento_id)))];
    if (!ids.length) return;
    const comMedidor = this.ciclo++ % CICLOS_DO_MEDIDOR === 0;
    const [ocorrencias, catalogo, prazos] = await Promise.all([
      this.historico.paraAvisos(ids, new Date(agora.getTime() - JANELA_MS), agora, comMedidor),
      this.pontos.porEquipamento(ids, notificacoes.flatMap((n) => n.itens)),
      this.prazos.prazosDeRetorno(ids),
    ]);
    for (const n of notificacoes) n.itens = atualizarCodigos(n.itens, catalogo);
    const mudancas = await this.estados.mudancas(notificacoes.flatMap((n) => n.itens), agora).catch((e) => {
      this.logger.warn(`[avisos] estados: ${(e as Error).message}`);
      return [] as EventoHistorico[];
    });
    // Alarme sai pelo próprio evento; comando e estado viram avisos à parte (envio, retorno, mudança).
    const eventos = [
      ...ocorrencias.filter((e) => e.pontos?.length),
      ...[...ocorrencias, ...mudancas].flatMap((e) => avisosDeOperacao(e, (prazos.get(e.equipamento.id) ?? 60) * 1000, agora)),
    ];
    if (!eventos.length) return;

    const infos = await this.acesso.infos([...new Set([...ids, ...eventos.map((e) => e.equipamento.id)])]);
    // A mesma pessoa em duas notificações recebe a ocorrência uma vez só por canal.
    const jaRecebeu = new Set<string>();
    for (const n of notificacoes) {
      try {
        await this.processar(n, eventos, infos, catalogo, jaRecebeu, agora);
      } catch (e) {
        this.logger.warn(`[avisos] ${n.nome}: ${(e as Error).message}`);
      }
    }
    await this.retornos(eventos, infos, agora);
  }

  private async ativas(): Promise<Notificacao[]> {
    const rows = await this.prisma.regras_notificacao.findMany({ where: { ativo: true, deleted_at: null } });
    return rows
      .map((r) => ({ id: r.id.trim(), nome: r.nome, canais: r.canais, papeis: r.papeis, usuario_ids: r.usuario_ids.map((u) => u.trim()), vale_desde: r.vale_desde, origens: r.origens, itens: lerItens(r.itens) }))
      .filter((n) => n.itens.length && n.canais.length);
  }

  private async processar(
    n: Notificacao,
    eventos: EventoHistorico[],
    infos: Map<string, EquipamentoInfo>,
    catalogo: Parameters<typeof casar>[4],
    jaRecebeu: Set<string>,
    agora: Date,
  ) {
    const candidatos = eventos
      .filter((ev) => !motivoParaNaoAvisar(ev, n.vale_desde, agora) && (!ev.aviso || n.origens.includes(ev.aviso.origem)))
      .map((ev) => ({ ev, c: casar(ev, infos.get(ev.equipamento.id)?.unidade_id ?? null, n.itens, infos, catalogo) }))
      .filter((x): x is { ev: EventoHistorico; c: Casamento } => !!x.c);
    if (!candidatos.length) return;

    const vistos = new Set(
      (await this.prisma.$queryRaw<Array<{ chave: string }>>`
        SELECT chave FROM notificacoes_envios WHERE notificacao_id = ${n.id} AND chave = ANY(${candidatos.map((x) => chaveDaOcorrencia(x.ev))}::text[])`).map((r) => r.chave),
    );
    const novos = candidatos.filter((x) => !vistos.has(chaveDaOcorrencia(x.ev)));
    if (!novos.length) return;

    const comAcesso = await this.acesso.porEquipamento([...new Map(novos.flatMap((x) => x.c.equipamentos).map((e) => [e.id, infos.get(e.id)!])).values()]);
    const papeis = new Set(n.papeis);
    const escolhidos = new Set(n.usuario_ids);
    const envios: Envio[] = [];
    for (const { ev, c } of novos) {
      const pessoas = [...new Map(c.equipamentos.flatMap((e) => comAcesso.get(e.id) ?? []).map((p) => [p.id, p])).values()].filter(
        (p) => papeis.has(p.papel) || escolhidos.has(p.id),
      );
      const titulo = tituloDoAviso(ev, c.pontos);
      const mensagem = mensagemDoAviso(ev, c, agora);
      const suprimido: Suprimido | null = !pessoas.length
        ? 'sem_destinatario'
        : (await this.cobertoPelaFalta(n, ev, c))
          ? 'falta_de_energia'
          : (await this.avisouHaPouco(n, ev, c, agora))
            ? 'repetido'
            : null;
      const id = await this.reservar(n, ev, c, pessoas, titulo, mensagem, suprimido);
      if (id && !suprimido) envios.push({ id, ev, c, pessoas, titulo, mensagem, ...(ev.aviso ? { mensagemAupus: mensagemDoAviso(ev, c, agora, true) } : {}) });
      else if (id && suprimido === 'sem_destinatario') this.logger.warn(`[avisos] ${n.nome}: ninguém com acesso para receber "${mensagem}"`);
    }

    for (const g of this.agrupar(envios)) await this.enviar(n, g, jaRecebeu, agora);
  }

  /** Vários equipamentos sem comunicação na mesma instalação, para as mesmas pessoas = um envio. */
  private agrupar(envios: Envio[]): Envio[][] {
    const grupos = new Map<string, Envio[]>();
    for (const e of envios) {
      const chave = e.ev.pontos?.includes('sem_comunicacao')
        ? `com|${e.c.equipamentos[0].unidade_id}|${e.pessoas.map((p) => p.id).sort().join()}`
        : e.id;
      grupos.set(chave, [...(grupos.get(chave) ?? []), e]);
    }
    return [...grupos.values()];
  }

  private async enviar(n: Notificacao, g: Envio[], jaRecebeu: Set<string>, agora: Date) {
    const varios = g.length > 1;
    const eq = g[0].c.equipamentos[0];
    const titulo = varios ? `${g.length} equipamentos sem comunicação` : g[0].titulo;
    const texto = varios ? mensagemSemComunicacao(eq.unidade, g.map((e) => ({ nome: e.c.equipamentos[0].nome, em: e.ev.em })), agora) : g[0].mensagem;
    const ocorrencia = g.map((e) => chaveDaOcorrencia(e.ev)).sort().join('+');
    const pode = (p: Pessoa, canal: string) => {
      const chave = `${ocorrencia}|${p.id}|${canal}`;
      if (jaRecebeu.has(chave)) return false;
      jaRecebeu.add(chave);
      return true;
    };
    const paraAupus = varios ? undefined : g[0].mensagemAupus;
    // Só a equipe Aupus vê o nome de quem é da Aupus; o cliente lê "Equipe Aupus".
    const publicos: Array<[Pessoa[], string, string]> = paraAupus && paraAupus !== texto
      ? [[g[0].pessoas.filter((p) => !isGlobal(p.papel)), titulo, texto], [g[0].pessoas.filter((p) => isGlobal(p.papel)), tituloDoAviso(g[0].ev, g[0].c.pontos, true), paraAupus]]
      : [[g[0].pessoas, titulo, texto]];
    const entregues: Record<string, number> = {};
    for (const [pessoas, t, m] of publicos) {
      for (const [canal, q] of Object.entries(await this.entregar(pessoas, n.canais, eventoDoAviso(g[0]), t, m, pode))) entregues[canal] = (entregues[canal] ?? 0) + q;
    }
    await this.prisma.$executeRaw`
      UPDATE notificacoes_envios SET entregues = ${JSON.stringify(entregues)}::jsonb WHERE id = ANY(${g.map((e) => e.id)}::text[])`;
    this.logger.log(`[avisos] ${n.nome}: "${texto.split('\n')[0]}" → ${JSON.stringify(entregues)}`);
  }

  /** Quantas pessoas receberam por canal. Erro de um não impede os outros. */
  private async entregar(
    pessoas: Pessoa[],
    canais: string[],
    evento: EventoNotificacao,
    titulo: string,
    texto: string,
    pode: (p: Pessoa, canal: string) => boolean = () => true,
  ): Promise<Record<string, number>> {
    const ok: Record<string, number> = {};
    for (const canal of canais) {
      ok[canal] = 0;
      for (const p of pessoas) {
        try {
          const contato = canal === 'whatsapp' ? p.telefone : canal === 'email' ? p.email : p.id;
          if (!contato) continue;
          if (!pode(p, canal)) ok[canal]++; // já recebeu esta ocorrência por outra notificação
          else if (canal === 'whatsapp') {
            await this.whatsapp.enviarParaNumero(contato, texto, p.nome);
            ok[canal]++;
          } else if (canal === 'email') {
            const html = `<p>${escapar(texto).replace(/\n/g, '<br>')}</p><p style="color:#888;font-size:12px">NexON · Aupus Energia. Quem recebe é configurado em Configurações › Notificações.</p>`;
            if (await this.mail.sendAviso(contato, `NexON · ${titulo}`, html)) ok[canal]++;
          } else if (canal === 'push' && (await this.push.enviar(contato, CATEGORIA[evento], titulo, texto))) ok[canal]++;
        } catch (e) {
          this.logger.warn(`[avisos] ${canal} para ${p.id}: ${(e as Error).message}`);
        }
      }
    }
    return ok;
  }

  /** Energia voltou: avisa quem recebeu a falta e ainda tem acesso. */
  private async retornos(eventos: EventoHistorico[], infos: Map<string, EquipamentoInfo>, agora: Date) {
    const encerradas = new Map(eventos.filter((e) => e.da_unidade && e.fim_em).map((e) => [e.id, e]));
    if (!encerradas.size) return;
    const abertos = await this.prisma.$queryRaw<Array<{ id: string; evento_id: string; equipamento_ids: string[]; canais: string[]; usuario_ids: string[]; ocorrido_em: Date }>>`
      SELECT id, evento_id, equipamento_ids, canais, usuario_ids, ocorrido_em FROM notificacoes_envios
       WHERE evento = 'falta_energia' AND enviado_em IS NOT NULL AND retorno_enviado_em IS NULL
         AND evento_id = ANY(${[...encerradas.keys()]}::text[])`;
    for (const a of abertos) {
      const n = await this.prisma.$executeRaw`UPDATE notificacoes_envios SET retorno_enviado_em = now() WHERE id = ${a.id} AND retorno_enviado_em IS NULL`;
      if (!n) continue;
      const ev = encerradas.get(a.evento_id)!;
      const equips = a.equipamento_ids.map((id) => infos.get(id)).filter((i): i is EquipamentoInfo => !!i);
      const receberam = new Set(a.usuario_ids);
      const pessoas = [...new Map([...(await this.acesso.porEquipamento(equips)).values()].flat().map((p) => [p.id, p])).values()].filter((p) => receberam.has(p.id));
      const texto = mensagemDoRetorno(equips[0]?.unidade ?? null, a.ocorrido_em, new Date(ev.fim_em!), agora, ev.chamado?.protocolo);
      await this.entregar(pessoas, a.canais, 'falta_energia', 'Energia normalizada', texto);
    }
  }

  // ─────────────────────────────── travas ───────────────────────────────

  /** Uma linha por notificação + ocorrência; `null` = outro ciclo ou instância já pegou. */
  private async reservar(n: Notificacao, ev: EventoHistorico, c: Casamento, pessoas: Pessoa[], titulo: string, mensagem: string, suprimido: Suprimido | null) {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO notificacoes_envios
        (id, notificacao_id, notificacao_nome, chave, evento_id, equipamento_id, equipamento_ids, unidade_id, da_unidade, evento, pontos,
         titulo, mensagem, canais, usuario_ids, suprimido, ocorrido_em, enviado_em)
      VALUES (${novoId26()}, ${n.id}, ${n.nome}, ${chaveDaOcorrencia(ev).slice(0, 160)}, ${ev.id.slice(0, 120)}, ${c.equipamentos[0].id},
              ${c.equipamentos.map((e) => e.id)}::text[], ${c.equipamentos[0].unidade_id}, ${!!ev.da_unidade}, ${eventoDoAviso({ ev, c })},
              ${c.pontos.map((p) => p.codigo)}::text[], ${titulo.slice(0, 200)}, ${mensagem.slice(0, 600)}, ${n.canais}::text[],
              ${pessoas.map((p) => p.id)}::text[], ${suprimido}, ${new Date(ev.em)}, ${suprimido ? null : new Date()})
      ON CONFLICT (notificacao_id, chave) DO NOTHING
      RETURNING id`;
    return rows[0]?.id ?? null;
  }

  private async avisouHaPouco(n: Notificacao, ev: EventoHistorico, c: Casamento, agora: Date): Promise<boolean> {
    // Cada comando avisa: ligar, desligar e ligar de novo são três fatos.
    if (ev.aviso && ev.aviso.fase !== 'estado') return false;
    const desde = new Date(agora.getTime() - REPETICAO_MS);
    // "trip", "disjuntor aberto" e "carregador em falha" acompanham o motivo: não fazem de um 27 a repetição de um 59
    const todos = c.pontos.map((p) => p.codigo);
    const codigos = todos.length > 1 ? todos.filter((x) => !['trip', 'disjuntor_aberto', 'carregador_falha'].includes(x)) : todos;
    const rows = await this.prisma.$queryRaw<unknown[]>`
      SELECT 1 FROM notificacoes_envios
       WHERE notificacao_id = ${n.id} AND enviado_em >= ${desde} AND pontos && ${codigos}::text[]
         AND ((${!!ev.da_unidade} AND da_unidade AND unidade_id = ${c.equipamentos[0].unidade_id})
              OR (NOT ${!!ev.da_unidade} AND equipamento_id = ${c.equipamentos[0].id}))
       LIMIT 1`;
    return rows.length > 0;
  }

  /** Falta de energia em curso, já avisada por esta notificação, explica o equipamento calado. */
  private async cobertoPelaFalta(n: Notificacao, ev: EventoHistorico, c: Casamento): Promise<boolean> {
    if (!ev.pontos?.includes('sem_comunicacao') || !c.equipamentos[0].unidade_id) return false;
    const rows = await this.prisma.$queryRaw<unknown[]>`
      SELECT 1 FROM notificacoes_envios
       WHERE notificacao_id = ${n.id} AND unidade_id = ${c.equipamentos[0].unidade_id} AND evento = 'falta_energia'
         AND enviado_em IS NOT NULL AND retorno_enviado_em IS NULL AND ocorrido_em >= now() - interval '2 days'
       LIMIT 1`;
    return rows.length > 0;
  }
}
