import { temColunasRevisao } from '../rele-oscilografia/colunas-revisao';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService, PermissionScopeService, ScopedUser, Prisma } from '@/core';
import { isGlobal, papelCanonico } from '@/core/modules/auth/papeis';
import { IoTService } from '../iot/iot.service';
import { CalculoCustosService } from '../equipamentos-dados/services/calculo-custos.service';
import { EquipamentosDadosService } from '../equipamentos-dados/equipamentos-dados.service';
import { anguloDoEncoder, brutoDoEncoder, parametrosEncoder } from '../pivos/pivo-posicao.util';
import { calibracaoVigente } from '../pivos/pivo-calibracao.repo';
import type {
  Ator,
  EventoHistorico,
  PaginaHistorico,
  ResumoHistorico,
  TipoEquipamentoHistorico,
} from './historico-eventos.types';
import { montarEventosPivo, type EventoPivoMontado, type LogPivo, type SeqPivo } from './montar-pivo';
import {
  montarEventosDisjuntor,
  type CmdDisjuntor,
  type FaltaEnergia,
  type OscilografiaRef,
  type ProtecaoRele,
  type TransicaoDisjuntor,
  type TransicaoModo,
  type ModoComando,
  type TripSoe,
} from './montar-disjuntor';
import { montarEventosInversor, type CmdInversor, type FalhaInversor } from './montar-inversor';
import { montarEventosMedidor } from './montar-medidor';
import { SsuMedidorService } from '../equipamentos-dados/services/ssu-medidor.service';
import { montarComandosCarregador } from './montar-carregador';
import { montarEventosAlertas, type AlertaLog } from './montar-alertas';
import { anexarAvisos, type EnvioParaHistorico } from './anexar-avisos';
import { ROTULO_DETECCAO, type TipoDeteccao } from '../falta-energia/falta-energia-deteccao.regras';
import { completarMarcador, numeroBR, polirLinhaDoTempo, type DicionarioRele } from './traducao';

interface EquipVisivel {
  id: string;
  nome: string;
  tipo: TipoEquipamentoHistorico;
  unidade_id: string | null;
  local: string | null;
}

export interface QueryHistorico {
  equipamentoId?: string;
  ate?: string;
  dias?: number;
  limit?: number;
}

const DIA_MS = 86_400_000;
const LIMITE_HISTORICO_DIAS = 180;
/** Primeira tentativa do histórico de um equipamento, antes da janela inteira. */
const DIAS_BUSCA_CURTA = 3;

/** Data → início do dia em Brasília (UTC−3, sem horário de verão). */
function inicioDoDiaSP(agora: Date): Date {
  const sp = new Date(agora.getTime() - 3 * 3600_000);
  return new Date(Date.UTC(sp.getUTCFullYear(), sp.getUTCMonth(), sp.getUTCDate()) + 3 * 3600_000);
}

/** Resumo da detecção para quem confere o teste: BI e tensões de cada inversor. */
function resumoDeteccao(d: any) {
  if (!d || typeof d !== 'object') return null;
  const itens: Array<{ rotulo: string; valor: string }> = [];
  if (d.bi !== undefined) itens.push({ rotulo: 'Contato do relé de subtensão', valor: Number(d.bi) ? 'tensão OK' : 'atuado (sem tensão)' });
  for (const i of Array.isArray(d.inversores) ? d.inversores : []) {
    const v = (Array.isArray(i.linha) ? i.linha : []).map((x: unknown) => (x == null ? '—' : `${Math.round(Number(x))} V`)).join(' / ');
    itens.push({ rotulo: String(i.nome ?? 'Inversor'), valor: `${v}${i.vdc != null ? ` · CC ${Math.round(Number(i.vdc))} V` : ''}` });
  }
  return itens.length ? itens : null;
}

const trimOrNull = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * Histórico de eventos (NEXON-203): um evento por comando/ocorrência, traduzido, com origem,
 * confirmação e selo de resultado. Mesma regra de acesso da lista de equipamentos: Aupus vê
 * tudo, proprietário as plantas dele, administrador as plantas alocadas, operador só os
 * equipamentos liberados. Perdeu o acesso → não vê mais os eventos antigos.
 */
@Injectable()
export class HistoricoEventosService {
  private readonly logger = new Logger(HistoricoEventosService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: PermissionScopeService,
    private readonly iot: IoTService,
    private readonly dados: EquipamentosDadosService,
    private readonly custos: CalculoCustosService,
    private readonly ssu: SsuMedidorService,
  ) {}

  async listar(q: QueryHistorico, user?: ScopedUser): Promise<PaginaHistorico> {
    const eqId = trimOrNull(q.equipamentoId);
    if (eqId && user) {
      await this.scope.assertEntityInScope('equipamento', eqId, user);
      await this.scope.assertEquipamentoLiberado(eqId, user);
    }
    const equipamentos = await this.equipamentosVisiveis(user, eqId ? [eqId] : null);
    const limit = Math.min(Math.max(Number(q.limit) || 30, 1), 100);
    const ate = q.ate && !Number.isNaN(new Date(q.ate).getTime()) ? new Date(q.ate) : new Date();
    // tela geral junta todos os equipamentos visíveis: janela menor para não pesar no banco
    const dias = Math.min(Math.max(Number(q.dias) || (eqId ? 30 : 7), 1), eqId ? 90 : 31);
    if (!equipamentos.length) return { eventos: [], proximo: null };

    const viewerAupus = this.viewerAupus(user);
    const buscar = async (n: number) => {
      const desde = new Date(ate.getTime() - n * DIA_MS);
      const { eventos, giros, perdas } = await this.montar(equipamentos, desde, ate, viewerAupus);
      await this.juntarAvisos(eventos, equipamentos, desde, ate);
      const ordenados = eventos.filter((e) => new Date(e.em) < ate && new Date(e.em) >= desde).sort((a, b) => +new Date(b.em) - +new Date(a.em));
      return { desde, giros, perdas, ordenados };
    };
    // Ficha do equipamento pede só os últimos eventos: quase sempre cabem em 3 dias, e ler 30 dias
    // de relé do disco levava ~10 s (NEXON-253). Não encheu a página, abre a janela inteira.
    const curta = eqId && !q.dias && dias > DIAS_BUSCA_CURTA ? await buscar(DIAS_BUSCA_CURTA) : null;
    const { desde, giros, perdas, ordenados } = curta && curta.ordenados.length > limit ? curta : await buscar(dias);
    const pagina = ordenados.slice(0, limit);
    await this.enriquecer(pagina, giros, perdas, user);

    const limiteAntigo = Date.now() - LIMITE_HISTORICO_DIAS * DIA_MS;
    const proximo = ordenados.length > limit ? pagina[pagina.length - 1].em : desde.getTime() > limiteAntigo ? desde.toISOString() : null;
    // campos internos do envio de avisos não fazem parte do contrato
    return { eventos: pagina.map(({ pontos: _p, da_unidade: _u, operacoes: _o, ...e }) => e), proximo };
  }

  /**
   * Ocorrências recentes para o envio de notificações (NEXON-247): a mesma montagem do Histórico,
   * sem recorte de pessoa, e com os tipos que a lista não mostra (transformador, carregador…). Os
   * comandos e estados vão em `operacoes` (NEXON-250). Um disjuntor de cada instalação entra junto, porque é nele que a falta de
   * energia é montada. `comMedidor` = inclui a conta de demanda (mais pesada).
   */
  async paraAvisos(ids: string[], desde: Date, ate: Date, comMedidor: boolean): Promise<EventoHistorico[]> {
    if (!ids.length) return [];
    const marcados = await this.equipamentosVisiveis(undefined, ids, true);
    const djs = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT DISTINCT ON (d.unidade_id) TRIM(d.id) AS id
        FROM equipamentos d JOIN tipos_equipamentos t ON t.id = d.tipo_equipamento_id
       WHERE d.deleted_at IS NULL AND UPPER(t.codigo) LIKE 'DISJUNTOR%'
         AND d.unidade_id IN (SELECT e.unidade_id FROM equipamentos e WHERE e.id = ANY(${ids}::bpchar[]) AND e.unidade_id IS NOT NULL)
       ORDER BY d.unidade_id, d.id`;
    const faltam = djs.map((d) => d.id).filter((id) => !marcados.some((m) => m.id === id));
    const equipamentos = faltam.length ? [...marcados, ...(await this.equipamentosVisiveis(undefined, faltam))] : marcados;
    const de = (t: TipoEquipamentoHistorico) => equipamentos.filter((e) => e.tipo === t);
    const atores = new AtoresCache(this.prisma);
    // Folga antes da janela: o comando sai da leitura antes da posição que ele causou, e a mesma abertura
    // viraria "sem comando"; a irrigação longa perderia a partida. O que é velho sai pela idade (avisos.regras).
    const desdeDj = new Date(desde.getTime() - 10 * 60_000);
    const partes = await Promise.all([
      this.eventosPivos(de('pivo'), new Date(desde.getTime() - 2 * DIA_MS), ate, true, atores).then((l) => l.map((m) => m.evento)).catch((e) => this.falhaParte('pivô', e)),
      this.comandosCarregadores(de('carregador'), desde, ate, atores).catch((e) => this.falhaParte('carregador', e)),
      this.eventosDisjuntores(de('disjuntor'), desdeDj, ate, true, atores).catch((e) => this.falhaParte('disjuntor', e)),
      this.eventosInversores(de('inversor'), desde, ate, true, atores, new Map()).catch((e) => this.falhaParte('inversor', e)),
      this.eventosAlertas(marcados, desde, ate).catch((e) => this.falhaParte('alertas', e)),
      this.eventosDeteccoes(de('disjuntor'), desde, ate, true).catch((e) => this.falhaParte('detecção de falta', e)),
      comMedidor ? this.eventosMedidores(de('medidor'), desde, ate).catch((e) => this.falhaParte('medidor', e)) : Promise.resolve([]),
    ]);
    const vistos = new Set<string>();
    const out: EventoHistorico[] = [];
    for (const e of partes.flat()) {
      // A mesma falta de energia vem em cada disjuntor da instalação: o alarme conta uma vez, a mudança de posição é de cada um.
      const pontos = vistos.has(e.id) ? [] : e.pontos ?? [];
      vistos.add(e.id);
      if (pontos.length || e.operacoes?.length) out.push({ ...e, pontos });
    }
    return out;
  }

  /**
   * Todo aviso enviado aparece no Histórico (NEXON-247): vira um passo do evento que o causou; sem o
   * evento na lista (ex.: falta de energia vista pelo medidor), vira uma linha própria.
   */
  private async juntarAvisos(eventos: EventoHistorico[], equipamentos: EquipVisivel[], desde: Date, ate: Date) {
    const ids = equipamentos.map((e) => e.id);
    const unidades = [...new Set(equipamentos.map((e) => e.unidade_id).filter((x): x is string => !!x))];
    const envios = await this.prisma.$queryRaw<EnvioParaHistorico[]>`
      SELECT id, evento_id, equipamento_id, unidade_id, da_unidade, equipamento_ids, evento, titulo, entregues,
             ocorrido_em, enviado_em, retorno_enviado_em
        FROM notificacoes_envios
       WHERE enviado_em IS NOT NULL AND ocorrido_em >= ${new Date(desde.getTime() - 2 * DIA_MS)} AND ocorrido_em < ${ate}
         AND (equipamento_id = ANY(${ids}::text[]) OR equipamento_ids && ${ids}::text[] OR (da_unidade AND unidade_id = ANY(${unidades}::text[])))
       ORDER BY enviado_em`.catch((e) => {
      this.logger.warn(`[historico] avisos indisponíveis: ${(e as Error)?.message}`);
      return [] as EnvioParaHistorico[];
    });
    if (envios.length) anexarAvisos(eventos, envios, (e) => {
      const eq = equipamentos.find((x) => x.id === e.equipamento_id) ?? equipamentos.find((x) => e.equipamento_ids?.includes(x.id));
      return eq ? this.refEquip(eq) : null;
    });
  }

  /** Cards da tela geral, com a mesma visibilidade da lista. */
  async resumo(user?: ScopedUser): Promise<ResumoHistorico> {
    const equipamentos = await this.equipamentosVisiveis(user, null);
    if (!equipamentos.length) return { eventos_hoje: 0, paradas_automaticas_hoje: 0, comandos_sem_confirmacao_hoje: 0, sem_comunicacao_agora: 0 };
    const agora = new Date();
    const hoje = inicioDoDiaSP(agora);
    const { eventos } = await this.montar(equipamentos, hoje, agora, this.viewerAupus(user));
    const deHoje = eventos.filter((e) => new Date(e.em) >= hoje);
    return {
      eventos_hoje: deHoje.length,
      paradas_automaticas_hoje: deHoje.filter((e) => e.categoria === 'parada_automatica').length,
      comandos_sem_confirmacao_hoje: deHoje.filter((e) => e.categoria === 'comando' && e.confirmacao === 'sem_confirmacao').length,
      sem_comunicacao_agora: await this.semComunicacaoAgora(equipamentos),
    };
  }

  // ─────────────────────────────── visibilidade ───────────────────────────────

  private viewerAupus(user?: ScopedUser): boolean {
    return !user || isGlobal(papelCanonico(user.role));
  }

  private async equipamentosVisiveis(user: ScopedUser | undefined, ids: string[] | null, todosOsTipos = false): Promise<EquipVisivel[]> {
    const plantas = await this.scope.getScope(user);
    const eqScope = await this.scope.getEquipamentosScope(user);
    const c: Prisma.Sql[] = [Prisma.sql`e.deleted_at IS NULL`];
    if (ids) c.push(Prisma.sql`TRIM(e.id) = ANY(${ids}::text[])`);
    if (this.scope.isScoped(plantas)) {
      c.push(plantas.length ? Prisma.sql`TRIM(COALESCE(un.planta_id, e.planta_id)) = ANY(${plantas}::text[])` : Prisma.sql`FALSE`);
    }
    if (eqScope) c.push(eqScope.length ? Prisma.sql`TRIM(e.id) = ANY(${eqScope}::text[])` : Prisma.sql`FALSE`);
    const rows = await this.prisma.$queryRaw<Array<{ id: string; nome: string | null; codigo: string | null; unidade_id: string | null; unidade: string | null; planta: string | null }>>`
      SELECT TRIM(e.id) AS id, e.nome, UPPER(COALESCE(te.codigo, '')) AS codigo, TRIM(e.unidade_id) AS unidade_id,
             un.nome AS unidade, p.nome AS planta
      FROM equipamentos e
      LEFT JOIN tipos_equipamentos te ON te.id = e.tipo_equipamento_id
      LEFT JOIN unidades un ON un.id = e.unidade_id
      LEFT JOIN plantas p ON TRIM(p.id) = TRIM(COALESCE(un.planta_id, e.planta_id))
      WHERE ${Prisma.join(c, ' AND ')}
        AND (${todosOsTipos} OR UPPER(COALESCE(te.codigo, '')) LIKE '%PIVO%' OR UPPER(COALESCE(te.codigo, '')) LIKE 'DISJUNTOR%' OR UPPER(COALESCE(te.codigo, '')) LIKE 'INVERSOR%'
             OR UPPER(COALESCE(te.codigo, '')) IN ('EQTL001', 'IMS_A966', 'CARREGADOR_ELETRICO') OR UPPER(COALESCE(te.codigo, '')) LIKE 'TRANSFORMADOR%')
      ORDER BY e.nome`;
    return rows.map((r) => {
      const tipo: TipoEquipamentoHistorico = r.codigo?.includes('PIVO') ? 'pivo' : r.codigo?.startsWith('DISJUNTOR') ? 'disjuntor' : r.codigo === 'EQTL001' || r.codigo === 'IMS_A966' ? 'medidor'
        : r.codigo?.startsWith('INVERSOR') ? 'inversor' : r.codigo === 'CARREGADOR_ELETRICO' ? 'carregador' : 'outro';
      const local = [trimOrNull(r.planta), trimOrNull(r.unidade)].filter((x, i, a) => x && a.indexOf(x) === i).join(' · ') || null;
      return { id: r.id, nome: (r.nome ?? '').trim() || 'Equipamento', tipo, unidade_id: r.unidade_id, local };
    });
  }

  private refEquip(e: EquipVisivel): EventoHistorico['equipamento'] {
    return { id: e.id, nome: e.nome, local: e.local, tipo: e.tipo };
  }

  // ─────────────────────────────── montagem ───────────────────────────────

  private async montar(equipamentos: EquipVisivel[], desde: Date, ate: Date, viewerAupus: boolean) {
    const eventos: EventoHistorico[] = [];
    const giros = new Map<string, { pivoId: string; ini: Date; fim: Date }>();
    const perdas = new Map<string, { inversorId: string; ini: Date; fim: Date | null }>();
    const atores = new AtoresCache(this.prisma);

    const pivos = equipamentos.filter((e) => e.tipo === 'pivo');
    const djs = equipamentos.filter((e) => e.tipo === 'disjuntor');
    const invs = equipamentos.filter((e) => e.tipo === 'inversor');
    const meds = equipamentos.filter((e) => e.tipo === 'medidor');

    const partes = await Promise.all([
      this.eventosPivos(pivos, desde, ate, viewerAupus, atores).catch((e) => this.falhaParte('pivô', e)),
      this.eventosDisjuntores(djs, desde, ate, viewerAupus, atores).catch((e) => this.falhaParte('disjuntor', e)),
      this.eventosInversores(invs, desde, ate, viewerAupus, atores, perdas).catch((e) => this.falhaParte('inversor', e)),
      this.eventosAlertas(equipamentos, desde, ate).catch((e) => this.falhaParte('alertas', e)),
      this.eventosDeteccoes(djs, desde, ate, viewerAupus).catch((e) => this.falhaParte('detecção de falta', e)),
      this.eventosMedidores(meds, desde, ate).catch((e) => this.falhaParte('medidor', e)),
    ]);
    const [p, d, i, a, f, m2] = partes as [EventoPivoMontado[], EventoHistorico[], EventoHistorico[], EventoHistorico[], EventoHistorico[], EventoHistorico[]];
    for (const m of p) {
      eventos.push(completarMarcador(polirLinhaDoTempo(m.evento)));
      if (m.giro) giros.set(m.evento.id, { pivoId: m.evento.equipamento.id, ...m.giro });
    }
    // falta de energia aparece em cada disjuntor da instalação; na tela geral, uma vez só
    const vistos = new Set<string>();
    for (const e of [...d, ...i, ...a, ...f, ...m2]) {
      if (vistos.has(e.id)) continue;
      vistos.add(e.id);
      eventos.push(completarMarcador(polirLinhaDoTempo(e)));
    }
    return { eventos, giros, perdas };
  }

  private falhaParte(parte: string, e: unknown): [] {
    this.logger.warn(`[historico] ${parte} indisponível: ${(e as Error)?.message}`);
    return [];
  }

  private async eventosPivos(pivos: EquipVisivel[], desde: Date, ate: Date, viewerAupus: boolean, atores: AtoresCache): Promise<EventoPivoMontado[]> {
    if (!pivos.length) return [];
    const ids = pivos.map((p) => p.id);
    // 1 dia antes: a irrigação que começou antes da janela e terminou dentro dela fecha certo
    const de = new Date(desde.getTime() - DIA_MS);
    const [seqs, logs, cfgs] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string; equipamento_id: string; acao: string; status: string; origem: string | null; usuario_id: string | null; erro: string | null; created_at: Date; finished_at: Date | null; irrigacao: unknown; passos: any }>>`
        SELECT TRIM(id) AS id, TRIM(equipamento_id) AS equipamento_id, acao, status, origem, TRIM(usuario_id) AS usuario_id, erro,
               created_at, finished_at, irrigacao, passos
        FROM pivo_sequencias
        WHERE equipamento_id = ANY(${ids}::bpchar[]) AND created_at >= ${de} AND created_at < ${ate}
        ORDER BY created_at`,
      this.prisma.$queryRaw<Array<{ id: string; equipamento_id: string; created_at: Date; status: string | null; semantico: string | null; mensagem: string | null; usuario_id: string | null }>>`
        SELECT TRIM(id) AS id, TRIM(equipamento_id) AS equipamento_id, created_at, status, comando_semantico AS semantico, mensagem, TRIM(usuario_id) AS usuario_id
        FROM logs_mqtt
        WHERE tipo = 'comando' AND equipamento_id = ANY(${ids}::bpchar[]) AND created_at >= ${de} AND created_at < ${ate}`,
      this.prisma.$queryRaw<Array<{ equipamento_id: string; parametros: any }>>`
        SELECT TRIM(equipamento_id) AS equipamento_id, parametros FROM pivo_config WHERE equipamento_id = ANY(${ids}::bpchar[])`.catch(() => []),
    ]);
    await atores.carregar([...seqs.map((s) => s.usuario_id), ...logs.map((l) => l.usuario_id)]);
    const out: EventoPivoMontado[] = [];
    for (const p of pivos) {
      const cfg = cfgs.find((c) => c.equipamento_id === p.id)?.parametros ?? {};
      const s: SeqPivo[] = seqs.filter((x) => x.equipamento_id === p.id).map((x) => ({
        ...x,
        usuario: atores.get(x.usuario_id),
        passos: Array.isArray(x.passos) ? x.passos : [],
      }));
      const l: LogPivo[] = logs.filter((x) => x.equipamento_id === p.id).map((x) => ({ ...x, usuario: atores.get(x.usuario_id) }));
      out.push(...montarEventosPivo(s, l, {
        equipamento: this.refEquip(p),
        viewerAupus,
        lamina100: Number(cfg?.lamina_100) || null,
        tempoVolta100h: Number(cfg?.tempo_volta_100) || null,
        girandoAgora: null,
      }));
    }
    return out;
  }

  private async eventosDisjuntores(djs: EquipVisivel[], desde: Date, ate: Date, viewerAupus: boolean, atores: AtoresCache): Promise<EventoHistorico[]> {
    if (!djs.length) return [];
    const ids = djs.map((d) => d.id);
    const unidades = [...new Set(djs.map((d) => d.unidade_id).filter((x): x is string => !!x))];
    const [cmds, faltas] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string; equipamento_id: string; created_at: Date; status: string | null; semantico: string | null; mensagem: string | null; usuario_id: string | null }>>`
        SELECT TRIM(id) AS id, TRIM(equipamento_id) AS equipamento_id, created_at, status, comando_semantico AS semantico, mensagem, TRIM(usuario_id) AS usuario_id
        FROM logs_mqtt
        WHERE tipo = 'comando' AND equipamento_id = ANY(${ids}::bpchar[]) AND created_at >= ${desde} AND created_at < ${ate}`,
      unidades.length
        ? this.prisma.$queryRaw<Array<{ id: string; unidade_id: string; inicio_em: Date; fim_em: Date | null; protocolo: string | null; chamado_id: string | null; numero: number | null; titulo: string | null; chamado_status: string | null; chamado_protocolo: string | null }>>`
            SELECT TRIM(f.id) AS id, TRIM(f.unidade_id) AS unidade_id, f.inicio_em, f.fim_em, f.protocolo, TRIM(f.chamado_id) AS chamado_id,
                   c.numero, c.titulo, c.status AS chamado_status, c.protocolo AS chamado_protocolo
            FROM falta_energia_eventos f
            LEFT JOIN chamados c ON TRIM(c.id) = TRIM(f.chamado_id)
            WHERE TRIM(f.unidade_id) = ANY(${unidades}::text[]) AND f.status <> 'CANCELADO'
              AND f.inicio_em < ${ate} AND COALESCE(f.fim_em, now()) >= ${desde}`.catch(() => [])
        : Promise.resolve([]),
    ]);
    await atores.carregar(cmds.map((c) => c.usuario_id));

    const porDj = await emLotes(djs, 8, async (dj) => {
      const fonte = await this.iot.statusFonteDoDisjuntor(dj.id).catch(() => null);
      const releId = fonte?.rele_equipamento_id?.trim() ?? null;
      const [[transicoes, protecoes, dicionario, tripsSoe], oscilografias, modos] = await Promise.all([
        releId
          ? Promise.all([
              this.transicoesPosicao(releId, fonte!.campo_fechado, fonte!.campo_aberto, desde, ate),
              this.protecoesDoRele(releId, desde, ate),
              this.dicionarioDoRele(releId),
              this.tripsSoe([releId, dj.id], desde, ate),
            ])
          : this.tripsSoe([dj.id], desde, ate).then((t) => [[] as TransicaoDisjuntor[], [] as ProtecaoRele[], null, t] as const),
        this.oscilografiasDoDisjuntor(dj.id, releId, desde, ate),
        releId ? this.modosDoRele(releId, desde, ate) : Promise.resolve([] as TransicaoModo[]),
      ]);
      const temPosicao = !!releId && !!(fonte?.campo_fechado || fonte?.campo_aberto);
      const c: CmdDisjuntor[] = cmds.filter((x) => x.equipamento_id === dj.id).map((x) => ({ ...x, usuario: atores.get(x.usuario_id) }));
      const f: FaltaEnergia[] = faltas
        .filter((x) => x.unidade_id === dj.unidade_id)
        .map((x) => ({
          id: x.id,
          inicio: x.inicio_em,
          fim: x.fim_em,
          protocolo: x.protocolo,
          chamado: x.chamado_id
            ? { id: x.chamado_id, numero: x.numero != null ? Number(x.numero) : null, titulo: x.titulo, status: x.chamado_status, protocolo: trimOrNull(x.chamado_protocolo) ?? trimOrNull(x.protocolo) }
            : null,
        }));
      const eventos = montarEventosDisjuntor(c, transicoes, protecoes, f, {
        equipamento: this.refEquip(dj),
        viewerAupus,
        temPosicao,
        dicionario,
        tripsSoe,
        oscilografias,
        modos,
      });
      if (!viewerAupus) for (const e of eventos) e.linha_do_tempo = e.linha_do_tempo.filter((p) => !p.texto.startsWith('Aviso Aupus'));
      return eventos;
    });
    return porDj.flat();
  }

  /** Mudanças de posição do disjuntor lidas do relé (sem a primeira leitura da janela). */
  private async transicoesPosicao(releId: string, campoFechado: string | null, campoAberto: string | null, desde: Date, ate: Date): Promise<TransicaoDisjuntor[]> {
    const campo = campoFechado ?? campoAberto;
    if (!campo) return [];
    const inverte = !campoFechado;
    const de = new Date(desde.getTime() - 3600_000);
    const rows = await this.prisma.$queryRaw<Array<{ t: Date; v: string | null }>>`
      SELECT t, v FROM (
        SELECT timestamp_dados AS t, dados->>${campo} AS v, LAG(dados->>${campo}) OVER (ORDER BY timestamp_dados) AS ant
        FROM equipamentos_dados
        WHERE equipamento_id = ${releId}::bpchar AND timestamp_dados >= ${de} AND timestamp_dados < ${ate}
          AND dados ? ${campo}
      ) x
      WHERE ant IS NOT NULL AND v IS DISTINCT FROM ant`.catch(() => []);
    const lig = (v: string | null) => v === '1' || v === 'true';
    return rows.filter((r) => r.v != null).map((r) => ({ em: r.t, fechado: inverte ? !lig(r.v) : lig(r.v) }));
  }

  /**
   * Trocas da chave Local/Remoto lidas do relé: `sel_local`/`sel_remoto` (URP6000) ou `local`/`remoto`.
   * Nenhuma das duas ligada (com o campo presente) = Desligado. Sem a primeira leitura da janela.
   */
  private async modosDoRele(releId: string, desde: Date, ate: Date): Promise<TransicaoModo[]> {
    const de = new Date(desde.getTime() - 3600_000);
    const rows = await this.prisma.$queryRaw<Array<{ t: Date; modo: ModoComando; ant: ModoComando }>>`
      SELECT t, modo, ant FROM (
        SELECT t, modo, LAG(modo) OVER (ORDER BY t) AS ant FROM (
          SELECT timestamp_dados AS t,
                 CASE WHEN COALESCE(dados->>'sel_local', dados->>'local') IN ('1', 'true') THEN 'Local'
                      WHEN COALESCE(dados->>'sel_remoto', dados->>'remoto') IN ('1', 'true') THEN 'Remoto'
                      ELSE 'Desligado' END AS modo
          FROM equipamentos_dados
          WHERE equipamento_id = ${releId}::bpchar AND timestamp_dados >= ${de} AND timestamp_dados < ${ate}
            AND (dados ? 'sel_local' OR dados ? 'local')
        ) m
      ) x
      WHERE ant IS NOT NULL AND modo IS DISTINCT FROM ant AND t >= ${desde}`.catch(() => []);
    return rows.map((r) => ({ em: r.t, modo: r.modo, anterior: r.ant }));
  }

  private async protecoesDoRele(releId: string, desde: Date, ate: Date): Promise<ProtecaoRele[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; created_at: Date; snap: any; resolvido_em: Date | null }>>`
      SELECT TRIM(id) AS id, created_at, dados_snapshot AS snap, resolvido_em
      FROM logs_mqtt
      WHERE tipo = 'alerta' AND equipamento_id = ${releId}::bpchar AND dados_snapshot->>'kind' = 'protecao_rele'
        AND created_at >= ${desde} AND created_at < ${ate}`.catch(() =>
      this.prisma.$queryRaw<Array<{ id: string; created_at: Date; snap: any; resolvido_em: Date | null }>>`
        SELECT TRIM(id) AS id, created_at, dados_snapshot AS snap, NULL::timestamp AS resolvido_em
        FROM logs_mqtt
        WHERE tipo = 'alerta' AND equipamento_id = ${releId}::bpchar AND dados_snapshot->>'kind' = 'protecao_rele'
          AND created_at >= ${desde} AND created_at < ${ate}`,
    );
    const data = (v: unknown) => (v ? new Date(String(v)) : null);
    return rows.map((r) => ({
      id: r.id,
      em: data(r.snap?.desde) ?? r.created_at,
      codigo: String(r.snap?.codigo ?? ''),
      fases: Array.isArray(r.snap?.fases) ? r.snap.fases.map(String) : [],
      normalizado_em: data(r.snap?.normalizado_em) ?? r.resolvido_em ?? null,
    }));
  }

  /** Alarmes de TRIP do SOE (soe-trip-alarme: logs_mqtt tipo 'alerta', kind 'trip'). */
  private async tripsSoe(ids: string[], desde: Date, ate: Date): Promise<TripSoe[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; created_at: Date; ts: string | null }>>`
      SELECT TRIM(id) AS id, created_at, dados_snapshot->>'ts_fonte' AS ts
      FROM logs_mqtt
      WHERE tipo = 'alerta' AND equipamento_id = ANY(${ids}::bpchar[]) AND dados_snapshot->>'kind' = 'trip'
        AND created_at >= ${desde} AND created_at < ${ate}`.catch(() => []);
    return rows.map((r) => {
      const ts = r.ts ? new Date(r.ts) : null;
      return { id: r.id, em: ts && !Number.isNaN(ts.getTime()) ? ts : r.created_at };
    });
  }

  /**
   * Oscilografias do disjuntor na janela (NEXON-219): `rele_oscilografias` marcadas com o DJ, ou do
   * relé dele ainda sem DJ. Instante = trip detectado pela API, senão o carimbo do relé (hora de
   * Brasília → UTC). Colunas da revisão vêm de SQL manual (2026-12-14e): sem elas → lista vazia.
   */
  private async oscilografiasDoDisjuntor(djId: string, releId: string | null, desde: Date, ate: Date): Promise<OscilografiaRef[]> {
    try {
      if (!(await temColunasRevisao(this.prisma))) return [];
      return await this.prisma.$queryRaw<OscilografiaRef[]>`
        SELECT id, log_mqtt_id, disparo_em FROM (
          SELECT TRIM(o.id) AS id, TRIM(o.log_mqtt_id) AS log_mqtt_id,
                 COALESCE(o.disparo_em, o.ts_inicio + interval '3 hours') AS disparo_em
          FROM rele_oscilografias o
          WHERE o.equipamento_id = ${djId}::bpchar
             OR (o.equipamento_id IS NULL AND o.rele_equipamento_id = ${releId}::bpchar)
        ) x
        WHERE disparo_em >= ${new Date(desde.getTime() - 5 * 60_000)} AND disparo_em < ${new Date(ate.getTime() + 5 * 60_000)}`;
    } catch (e) {
      this.logger.warn(`[historico] oscilografias indisponíveis: ${(e as Error)?.message}`);
      return [];
    }
  }

  /** Dicionário de eventos do relé no driver (iot_device_modelos.mapeamento.eventos_rele). */
  private async dicionarioDoRele(releId: string): Promise<DicionarioRele | null> {
    const rows = await this.prisma.$queryRaw<Array<{ dic: any }>>`
      SELECT m.mapeamento->'eventos_rele' AS dic
      FROM iot_componentes c
      JOIN iot_device_modelos m
        ON TRIM(m.id) = TRIM(c.props->>'modelo_id')
        OR (c.props->>'catalog_id' IS NOT NULL AND m.mapeamento->>'catalog_id' = c.props->>'catalog_id')
      WHERE COALESCE(NULLIF(TRIM(c.equipamento_id), ''), TRIM(c.props->>'equipamento_id')) = ${releId}
        AND m.mapeamento ? 'eventos_rele'
      LIMIT 1`.catch(() => []);
    const d = rows[0]?.dic;
    return d && typeof d === 'object' && !Array.isArray(d) ? (d as DicionarioRele) : null;
  }

  private async eventosInversores(
    invs: EquipVisivel[],
    desde: Date,
    ate: Date,
    viewerAupus: boolean,
    atores: AtoresCache,
    perdas: Map<string, { inversorId: string; ini: Date; fim: Date | null }>,
  ): Promise<EventoHistorico[]> {
    if (!invs.length) return [];
    const ids = invs.map((i) => i.id);
    // comandos sem limite inferior: o "antes" de um ajuste é o último valor aplicado, mesmo antigo
    const [cmds, estados, chamados] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string; equipamento_id: string; created_at: Date; status: string | null; semantico: string | null; tecnico: string | null; mensagem: string | null; usuario_id: string | null }>>`
        SELECT TRIM(id) AS id, TRIM(equipamento_id) AS equipamento_id, created_at, status, comando_semantico AS semantico,
               comando_tecnico AS tecnico, mensagem, TRIM(usuario_id) AS usuario_id
        FROM logs_mqtt
        WHERE tipo = 'comando' AND equipamento_id = ANY(${ids}::bpchar[]) AND created_at < ${ate}
        ORDER BY created_at DESC LIMIT 2000`,
      // só as leituras em falha/alarme (barato); leituras seguidas (< 20 min) = a mesma ocorrência
      this.prisma.$queryRaw<Array<{ equipamento_id: string; t: Date; classe: string }>>`
        SELECT TRIM(equipamento_id) AS equipamento_id, timestamp_dados AS t,
               CASE WHEN dados->'status'->>'work_state_text' = 'Fault' THEN 'falha' ELSE 'alarme' END AS classe
        FROM equipamentos_dados
        WHERE equipamento_id = ANY(${ids}::bpchar[]) AND timestamp_dados >= ${desde} AND timestamp_dados < ${ate}
          AND dados->'status'->>'work_state_text' IN ('Fault', 'Alarm Run')
        ORDER BY equipamento_id, timestamp_dados`.catch(() => []),
      this.prisma.$queryRaw<Array<{ id: string; equipamento_id: string; numero: number | null; titulo: string | null; status: string | null; protocolo: string | null; created_at: Date }>>`
        SELECT TRIM(id) AS id, TRIM(equipamento_id) AS equipamento_id, numero, titulo, status, protocolo, created_at
        FROM chamados
        WHERE deleted_at IS NULL AND equipamento_id = ANY(${ids}::bpchar[]) AND created_at >= ${new Date(desde.getTime() - DIA_MS)} AND created_at < ${ate}`.catch(() => []),
    ]);
    await atores.carregar(cmds.map((c) => c.usuario_id));

    const out: EventoHistorico[] = [];
    for (const inv of invs) {
      const c: CmdInversor[] = cmds.filter((x) => x.equipamento_id === inv.id).map((x) => ({ ...x, usuario: atores.get(x.usuario_id) }));
      const falhas: FalhaInversor[] = [];
      const meus = estados.filter((e) => e.equipamento_id === inv.id);
      for (let k = 0; k < meus.length; ) {
        let j = k;
        while (j + 1 < meus.length && meus[j + 1].classe === meus[k].classe && meus[j + 1].t.getTime() - meus[j].t.getTime() <= 20 * 60_000) j++;
        const ini = meus[k].t;
        const ultima = meus[j].t;
        const fim = Math.min(ate.getTime(), Date.now()) - ultima.getTime() > 15 * 60_000 ? ultima : null;
        const ch = chamados.find((x) => x.equipamento_id === inv.id && x.created_at.getTime() >= ini.getTime() - 600_000 && x.created_at.getTime() <= (fim ?? new Date()).getTime());
        falhas.push({
          ini,
          fim,
          tipo: meus[k].classe === 'falha' ? 'falha' : 'alarme',
          perdaKwh: null,
          perdaReais: null,
          chamado: ch ? { id: ch.id, numero: ch.numero != null ? Number(ch.numero) : null, titulo: ch.titulo, status: ch.status, protocolo: trimOrNull(ch.protocolo) } : null,
        });
        k = j + 1;
      }
      const evs = montarEventosInversor(c, falhas, { equipamento: this.refEquip(inv), viewerAupus });
      for (const f of falhas) if (f.tipo === 'falha') perdas.set(`invf:${inv.id}:${f.ini.getTime()}`, { inversorId: inv.id, ini: f.ini, fim: f.fim });
      out.push(...evs.filter((e) => new Date(e.em) >= desde));
    }
    return out;
  }

  /** Geração perdida ≈ potência média da última hora antes da falha × tempo parado (até 12 h). */
  private async perdaEstimadaKwh(invId: string, ini: Date, fim: Date): Promise<number | null> {
    const r = await this.prisma.$queryRaw<Array<{ kw: number | null }>>`
      SELECT AVG(potencia_ativa_kw)::float AS kw FROM equipamentos_dados
      WHERE equipamento_id = ${invId}::bpchar AND timestamp_dados >= ${new Date(ini.getTime() - 3600_000)} AND timestamp_dados < ${ini}
        AND potencia_ativa_kw IS NOT NULL`.catch(() => []);
    const kw = Number(r[0]?.kw);
    if (!(kw > 0)) return null;
    const horas = Math.min(Math.max(fim.getTime() - ini.getTime(), 0), 12 * 3600_000) / 3600_000;
    const kwh = Math.round(kw * horas * 10) / 10;
    return kwh > 0 ? kwh : null;
  }

  /** Alarmes (sem comunicação, ângulo, regras). Alarme da TON vale para os equipamentos afetados. */
  /**
   * Detecções de falta de energia / falta de fase / DJ caído (falta_energia_deteccoes). Em modo
   * 'registrar' são simulação: só a Aupus vê, com a etiqueta "Só registrado". Uma vez por
   * instalação (no primeiro disjuntor dela).
   */
  private async eventosDeteccoes(djs: EquipVisivel[], desde: Date, ate: Date, viewerAupus: boolean): Promise<EventoHistorico[]> {
    const unidades = [...new Set(djs.map((d) => d.unidade_id).filter((x): x is string => !!x))];
    if (!unidades.length) return [];
    const rows = await this.prisma.$queryRaw<Array<{ id: string; unidade_id: string; tipo: TipoDeteccao; modo: string; inicio_em: Date; fim_em: Date | null; detalhes: any }>>`
      SELECT TRIM(id) AS id, TRIM(unidade_id) AS unidade_id, tipo, modo, inicio_em, fim_em, detalhes
        FROM falta_energia_deteccoes
       WHERE TRIM(unidade_id) = ANY(${unidades}::text[]) AND inicio_em < ${ate} AND COALESCE(fim_em, now()) >= ${desde}`.catch(() => []);
    const out: EventoHistorico[] = [];
    for (const r of rows) {
      const simulacao = r.modo !== 'ativo';
      if (simulacao && !viewerAupus) continue;
      const dj = djs.find((d) => d.unidade_id === r.unidade_id);
      if (!dj) continue;
      const ini = new Date(r.inicio_em).toISOString();
      const fim = r.fim_em ? new Date(r.fim_em).toISOString() : null;
      const acao = r.tipo === 'DJ_CAIDO' ? 'avisaria as pessoas escolhidas' : 'reclamaria na concessionária';
      const ev: EventoHistorico = {
        id: `deteccao:${r.id}`,
        em: ini,
        fim_em: fim,
        equipamento: this.refEquip(dj),
        categoria: 'energia',
        // DJ caído = o disjuntor abriu com a rede normal; os outros são falta de energia
        pontos: r.tipo === 'DJ_CAIDO' ? ['disjuntor_aberto', 'abertura_sem_comando'] : r.tipo === 'FALTA_FASE' ? ['falta_fase'] : ['falta_energia'],
        da_unidade: true,
        titulo: ROTULO_DETECCAO[r.tipo] ?? r.tipo,
        etiqueta: simulacao
          ? { texto: fim ? 'Só registrado · normalizou' : 'Só registrado · ativo', tom: 'neutro' }
          : fim ? { texto: 'Normalizado', tom: 'ok' } : { texto: 'Ativo', tom: 'alerta' },
        origem: 'Sistema',
        confirmacao: null,
        criticidade: r.tipo === 'DJ_CAIDO' ? 'media' : 'alta',
        linha_do_tempo: [
          { em: ini, texto: simulacao ? `Detectado (teste: nada foi enviado; em produção ${acao})` : ROTULO_DETECCAO[r.tipo], tom: 'alerta' },
          ...(fim ? [{ em: fim, texto: 'Normalizou', tom: 'ok' as const }] : []),
        ],
        resumo: resumoDeteccao(r.detalhes),
        chamado: null,
        marcador: 'alerta',
        oscilografia_id: null,
      };
      out.push(ev);
    }
    return out;
  }

  private async comandosCarregadores(cves: EquipVisivel[], desde: Date, ate: Date, atores: AtoresCache): Promise<EventoHistorico[]> {
    if (!cves.length) return [];
    const rows = await this.prisma.$queryRaw<Array<{ id: string; equipamento_id: string; created_at: Date; status: string | null; semantico: string | null; mensagem: string | null; usuario_id: string | null }>>`
      SELECT TRIM(id) AS id, TRIM(equipamento_id) AS equipamento_id, created_at, status, comando_semantico AS semantico, mensagem, TRIM(usuario_id) AS usuario_id
        FROM logs_mqtt
       WHERE tipo = 'comando' AND equipamento_id = ANY(${cves.map((c) => c.id)}::bpchar[]) AND created_at >= ${desde} AND created_at < ${ate}`;
    await atores.carregar(rows.map((r) => r.usuario_id));
    return cves.flatMap((c) => montarComandosCarregador(rows.filter((r) => r.equipamento_id === c.id).map((r) => ({ ...r, usuario: atores.get(r.usuario_id) })), this.refEquip(c)));
  }

  /** Ultrapassagem da demanda contratada (NEXON-246), das leituras do próprio medidor ou do aparelho ligado a ele. */
  private async eventosMedidores(meds: EquipVisivel[], desde: Date, ate: Date): Promise<EventoHistorico[]> {
    // 1 dia antes: a ultrapassagem que começou antes da janela mantém o mesmo id e não é cortada no meio
    const de = new Date(desde.getTime() - DIA_MS);
    const listas = await emLotes(meds, 6, async (med) => {
      const fonte = (await this.iot.powerMeterByDisjuntor(med.id).catch(() => null))?.equipamento_id?.trim() || med.id;
      const { contr, grupos } = await this.ssu.ultrapassagens(fonte, de, ate);
      const evs = montarEventosMedidor(fonte, grupos, contr, this.refEquip(med)).filter((e) => new Date(e.em) >= desde);
      // Alarme de comunicação fica no aparelho que lê o medidor, não no medidor do unifilar.
      if (fonte !== med.id) evs.push(...(await this.eventosAlertas([{ ...med, id: fonte }], desde, ate)).map((e) => ({ ...e, equipamento: this.refEquip(med) })));
      return evs;
    });
    return listas.flat();
  }

  private async eventosAlertas(equipamentos: EquipVisivel[], desde: Date, ate: Date): Promise<EventoHistorico[]> {
    const ids = equipamentos.map((e) => e.id);
    const unidades = [...new Set(equipamentos.map((e) => e.unidade_id).filter((x): x is string => !!x))];
    const rows = await this.prisma.$queryRaw<Array<{ id: string; equipamento_id: string; unidade_id: string | null; created_at: Date; severidade: string | null; mensagem: string | null; snap: any; resolvido_em: Date | null; regra_nome: string | null }>>`
      SELECT TRIM(l.id) AS id, TRIM(l.equipamento_id) AS equipamento_id, TRIM(e.unidade_id) AS unidade_id, l.created_at, l.severidade::text AS severidade,
             l.mensagem, l.dados_snapshot AS snap, l.resolvido_em, r.nome AS regra_nome
      FROM logs_mqtt l
      JOIN equipamentos e ON e.id = l.equipamento_id
      LEFT JOIN regras_logs_mqtt r ON r.id = l.regra_id
      WHERE l.tipo = 'alerta' AND l.created_at >= ${new Date(desde.getTime() - 2 * DIA_MS)} AND l.created_at < ${ate}
        AND (l.equipamento_id = ANY(${ids}::bpchar[])
             OR (l.dados_snapshot->>'origem' = 'comunicacao' AND jsonb_array_length(COALESCE(l.dados_snapshot->'afetados', '[]'::jsonb)) > 0
                 AND TRIM(e.unidade_id) = ANY(${unidades}::text[])))`.catch(() => [] as any[]);
    const out: EventoHistorico[] = [];
    for (const eq of equipamentos) {
      const meus: AlertaLog[] = rows
        .filter((r) => r.equipamento_id === eq.id || (r.unidade_id === eq.unidade_id && Array.isArray(r.snap?.afetados) && r.snap.afetados.some((n: unknown) => String(n).trim() === eq.nome)))
        .map((r) => ({ id: r.equipamento_id === eq.id ? r.id : `${r.id}:${eq.id}`, created_at: r.created_at, severidade: r.severidade, mensagem: r.mensagem, snapshot: r.snap, resolvido_em: r.resolvido_em, regra_nome: r.regra_nome }));
      const origem = eq.tipo === 'inversor' ? 'Alarme do inversor' : 'Sistema';
      out.push(...montarEventosAlertas(meus, this.refEquip(eq), origem).filter((e) => new Date(e.em) >= desde || !e.fim_em));
    }
    return out;
  }

  private async semComunicacaoAgora(equipamentos: EquipVisivel[]): Promise<number> {
    const ids = equipamentos.map((e) => e.id);
    const unidades = [...new Set(equipamentos.map((e) => e.unidade_id).filter((x): x is string => !!x))];
    const rows = await this.prisma.$queryRaw<Array<{ equipamento_id: string; unidade_id: string | null; snap: any }>>`
      SELECT DISTINCT ON (l.equipamento_id) TRIM(l.equipamento_id) AS equipamento_id, TRIM(e.unidade_id) AS unidade_id, l.dados_snapshot AS snap
      FROM logs_mqtt l
      JOIN equipamentos e ON e.id = l.equipamento_id
      WHERE l.tipo = 'alerta' AND l.dados_snapshot->>'origem' = 'comunicacao' AND l.created_at >= now() - interval '3 days'
        AND (l.equipamento_id = ANY(${ids}::bpchar[]) OR TRIM(e.unidade_id) = ANY(${unidades}::text[]))
      ORDER BY l.equipamento_id, l.created_at DESC`.catch(() => []);
    const ativos = rows.filter((r) => r.snap?.sem_comunicacao !== false && !r.snap?.volta_em);
    let n = 0;
    for (const eq of equipamentos) {
      if (ativos.some((r) => r.equipamento_id === eq.id || (r.unidade_id === eq.unidade_id && Array.isArray(r.snap?.afetados) && r.snap.afetados.some((x: unknown) => String(x).trim() === eq.nome)))) n++;
    }
    return n;
  }

  // ─────────────────────────────── resumo das linhas da página ───────────────────────────────

  /** Ângulo final, energia e custo da irrigação; valor perdido do inversor. Só na página. */
  private async enriquecer(
    pagina: EventoHistorico[],
    giros: Map<string, { pivoId: string; ini: Date; fim: Date }>,
    perdas: Map<string, { inversorId: string; ini: Date; fim: Date | null }>,
    user?: ScopedUser,
  ) {
    await emLotes(pagina, 6, async (ev) => {
      const g = giros.get(ev.id);
      if (g) {
        const extra = await this.resumoIrrigacao(g.pivoId, g.ini, g.fim, user).catch(() => []);
        if (extra.length) ev.resumo = [...(ev.resumo ?? []), ...extra];
      }
      const p = perdas.get(ev.id);
      if (p) {
        const kwh = await this.perdaEstimadaKwh(p.inversorId, p.ini, p.fim ?? new Date());
        if (kwh) {
          ev.resumo = [...(ev.resumo ?? []), { rotulo: 'Geração perdida (estimada)', valor: `${numeroBR(kwh, 1)} kWh` }];
          if (!user || (await this.scope.podeVerValores(p.inversorId, user))) {
            const reais = await this.valorDaEnergia(p.inversorId, p.ini, kwh, user).catch(() => null);
            if (reais && reais > 0) ev.resumo.push({ rotulo: 'Valor perdido (estimado)', valor: `R$ ${numeroBR(reais, 2)}` });
          }
        }
      }
    });
  }

  private async resumoIrrigacao(pivoId: string, ini: Date, fim: Date, user?: ScopedUser) {
    const itens: Array<{ rotulo: string; valor: string }> = [];
    const angulo = await this.anguloEm(pivoId, fim).catch(() => null);
    if (angulo != null) itens.push({ rotulo: 'Ângulo final', valor: `${Math.round(angulo)}°` });
    if (user && !(await this.scope.podeVerValores(pivoId, user))) return itens;
    const idLeitura = await this.dados.idDaLeitura(pivoId, async (f) => !user || this.scope.podeVerValores(f, user)).catch(() => pivoId);
    const r = await this.custos.calcularCustos(idLeitura, ini, fim, 'custom').catch(() => null);
    const kwh = Number(r?.agregacao?.energia_total_kwh);
    const custo = Number(r?.custos?.custo_total);
    if (kwh > 0) itens.push({ rotulo: 'Energia', valor: `${numeroBR(kwh, 1)} kWh` });
    if (custo > 0) itens.push({ rotulo: 'Custo da energia', valor: `R$ ${numeroBR(custo, 2)}` });
    return itens;
  }

  /** Ângulo do pivô no instante (leitura do encoder mais próxima antes do fim, até 15 min). */
  private async anguloEm(pivoId: string, em: Date): Promise<number | null> {
    const cfg = await this.prisma.$queryRaw<Array<{ parametros: any }>>`
      SELECT parametros FROM pivo_config WHERE equipamento_id = ${pivoId}::bpchar LIMIT 1`.catch(() => []);
    const enc = parametrosEncoder(cfg[0]?.parametros);
    if (!enc.equipamentoId || enc.resolucao == null) return null;
    const cal = await calibracaoVigente(this.prisma as any, pivoId);
    if (!cal) return null;
    const rows = await this.prisma.$queryRaw<Array<{ dados: any }>>`
      SELECT dados FROM equipamentos_dados WHERE equipamento_id = ${enc.equipamentoId}::bpchar
        AND timestamp_dados <= ${em} AND timestamp_dados >= ${new Date(em.getTime() - 15 * 60_000)}
      ORDER BY timestamp_dados DESC LIMIT 1`.catch(() => []);
    const bruto = brutoDoEncoder(rows[0]?.dados);
    return bruto == null ? null : anguloDoEncoder(bruto, enc)?.angulo ?? null;
  }

  /** kWh × tarifa efetiva do dia do inversor (mesma conta do "Valor da energia"). */
  private async valorDaEnergia(invId: string, dia: Date, kwh: number, user?: ScopedUser): Promise<number | null> {
    const ini = inicioDoDiaSP(dia);
    const fim = new Date(Math.min(ini.getTime() + DIA_MS, Date.now()));
    const idLeitura = await this.dados.idDaLeitura(invId, async (f) => !user || this.scope.podeVerValores(f, user)).catch(() => invId);
    const r = await this.custos.calcularCustos(idLeitura, ini, fim, 'custom');
    const e = Number(r?.agregacao?.energia_total_kwh);
    const c = Number(r?.custos?.custo_total);
    if (!(e > 0) || !(c > 0)) return null;
    return Math.round(kwh * (c / e) * 100) / 100;
  }
}

/** Roda `fn` em lotes de `n` em paralelo (não abre 130 consultas de uma vez nem uma por vez). */
async function emLotes<T, R>(itens: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < itens.length; i += n) out.push(...(await Promise.all(itens.slice(i, i + n).map(fn))));
  return out;
}

/** Nome e papel de quem deu cada comando (uma consulta por lote). */
class AtoresCache {
  private readonly mapa = new Map<string, Ator>();
  constructor(private readonly prisma: PrismaService) {}

  async carregar(ids: Array<string | null>) {
    const faltam = [...new Set(ids.filter((x): x is string => !!x && !this.mapa.has(x)))];
    if (!faltam.length) return;
    const rows = await this.prisma.$queryRaw<Array<{ id: string; nome: string | null; role: string | null }>>`
      SELECT TRIM(id) AS id, nome, role::text AS role FROM usuarios WHERE TRIM(id) = ANY(${faltam}::text[])`.catch(() => []);
    for (const r of rows) this.mapa.set(r.id, { id: r.id, nome: r.nome, aupus: isGlobal(papelCanonico(r.role)) });
  }

  get(id: string | null): Ator | null {
    return id ? this.mapa.get(id) ?? { id, nome: null, aupus: false } : null;
  }
}
