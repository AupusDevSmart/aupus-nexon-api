import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService, ScopedUser } from '@/core';
import { MqttService } from '../../../shared/mqtt/mqtt.service';
import { temColunasRevisao } from '../../rele-oscilografia/colunas-revisao';
import { ReleOscilografiaService, type MaisNova, type Rele } from '../../rele-oscilografia/rele-oscilografia.service';
import type { OrigemOscilografia, StatusOscilografia } from '../oscilografia.types';
import { statusRevisao } from '../oscilografias-regras';
import { CamposDj, DetectorTrip, temBandeirola } from './gatilho';

/** «Baixar nova do relé»: intervalo mínimo por DJ desde o início/fim do último pedido. */
const INTERVALO_MANUAL_MS = 60_000;
/** Mesmo relé + mesma proteção: no máximo uma lista nesse intervalo (dobra a cada repetição). */
const DEDUPE_MS = 2 * 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;
/** Repetição = novo disparo da mesma chave dentro disso (senão o intervalo volta a 2 min). */
const REPETICAO_MS = 60 * 60_000;
/** Abertura do DJ sem linha de comando em logs_mqtt nessa janela = abertura sem comando. */
const JANELA_COMANDO_MS = 15_000;
/** Espera depois do trip antes de listar (o relé termina de gravar; a linha de comando entra no log). */
const ESPERA_TRIP_MS = 5_000;
/** Gatilho sem gravação nova na 1ª lista: lista de novo uma vez depois disso. */
const RELISTA_MS = 60_000; // o relé termina os ciclos pós-falta (busca pós-evento do relé também espera 1 min)
/** Bandeirola subiu há menos disso = abertura por proteção (a busca pós-evento do relé cuida). */
const JANELA_PROTECAO_MS = 2 * 60_000;
/** Cache relé → DJ/campos de posição. */
const CACHE_RELE_MS = 10 * 60_000;
/** Pedido de pessoa espera a lista da TON por no máximo isso (abaixo do timeout do nginx). */
const ESPERA_LISTA_MANUAL_MS = 45_000;
/** Gatilho espera o relé terminar o download em curso por no máximo isso. */
const ESPERA_LIVRE_AUTO_MS = 5 * 60_000;

export interface ContextoSolicitacao {
  logMqttId?: string | null;
  protecaoCodigo?: string | null;
  protecaoFases?: string | null;
  disparoEm?: Date | null;
}

export interface Solicitada {
  id: string;
  status: StatusOscilografia;
  /** Para a auditoria: gravação nova, a que já estava baixando, ou a mais nova que já estava no NexON. */
  situacao?: 'nova' | 'em_andamento' | 'ja_no_nexon';
}

interface ReleCache {
  em: number;
  djId: string | null;
  campos: CamposDj | null;
}

const t = (s: unknown) => String(s ?? '').trim();
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
function comPrazo<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let tm: NodeJS.Timeout | undefined;
  const limite = new Promise<null>((res) => { tm = setTimeout(() => res(null), ms); tm.unref?.(); });
  return Promise.race([p, limite]).finally(() => clearTimeout(tm));
}

/**
 * Pedido de oscilografia para /oscilografias (NEXON-219) sobre o transporte do relé
 * (`ReleOscilografiaService`: `osc lista` → baixa a mais nova primeiro → bruto em rele_oscilografias).
 * Aqui ficam só as regras do DJ: reserva por relé (dois cliques = um pedido), 60 s por DJ no manual,
 * marcação da linha (DJ, origem, trip) e o gatilho do trip.
 *
 * Gatilho (RELE_OSC_AUTO, ligado por padrão): DJ fechado→aberto SEM proteção (nenhuma bandeirola
 * nos 2 min) e sem comando do DJ em logs_mqtt nos 15 s anteriores. Trip por proteção é da busca
 * pós-evento do relé (alarme `rele.protecao_atuada`). Lê a telemetria crua no MqttService (hook
 * síncrono, só memória, nunca lança). A lista passa pela mesma fila do relé (um `osc lista` por vez).
 */
@Injectable()
export class OscilografiaAquisicaoService implements OnModuleInit {
  private readonly logger = new Logger('OscilografiaAquisicao');
  private readonly emCurso = new Map<string, Promise<Solicitada>>(); // releId → pedido em andamento
  private readonly ultimaPorDj = new Map<string, number>(); // DJ → ms do último início/fim
  private readonly disparos = new Map<string, { em: number; n: number }>(); // `${relé}|${motivo}` → último e repetições
  private readonly ultimaBandeirola = new Map<string, number>(); // relé → ms da última bandeirola 0→1
  private readonly detector = new DetectorTrip();
  private readonly releCache = new Map<string, ReleCache>();
  /** Esperas (o teste encurta). */
  esperaTripMs = ESPERA_TRIP_MS;
  relistaMs = RELISTA_MS;
  esperaManualMs = ESPERA_LISTA_MANUAL_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mqtt: MqttService,
    private readonly rele: ReleOscilografiaService,
  ) {}

  onModuleInit() {
    if (this.autoLigado()) {
      this.mqtt.setReleTelemetriaHook((id, dados) => this.observarTelemetria(id, dados));
      this.logger.log('Gatilho de oscilografia no trip LIGADO (RELE_OSC_AUTO)');
    }
  }

  autoLigado(): boolean {
    return process.env.RELE_OSC_AUTO !== 'off';
  }

  // ===================================================================== pedido

  /**
   * Pede a gravação mais nova do relé do DJ (ou do próprio relé). Manual devolve quando a TON
   * responde a lista (status `baixando`, ou o da revisão se a mais nova já estava no NexON).
   */
  async solicitar(equipamentoId: string, origem: OrigemOscilografia, user: ScopedUser | null = null, ctx: ContextoSolicitacao = {}): Promise<Solicitada> {
    const eq = t(equipamentoId);
    if (!eq) throw new BadRequestException('Equipamento não informado.');
    const rele = await this.rele.resolver(eq);
    if (!rele) throw new BadRequestException('Este disjuntor não tem relé com oscilografia configurada (relé, TON ou modelo no diagrama IoT).');
    if (!this.mqtt.isConnected()) throw new ServiceUnavailableException('Broker MQTT não conectado no momento.');

    const djId = eq !== rele.releId ? eq : rele.djId ?? (await this.djDoRele(rele.releId)).djId;
    const chaveDj = djId ?? rele.releId;
    const andamento = this.emCurso.get(rele.releId);
    if (andamento) {
      if (origem !== 'manual') return andamento;
      // Pessoa não espera uma aquisição automática (pode levar minutos): devolve a que o relé está
      // baixando agora, ou espera no máximo o prazo da lista manual.
      const agora = this.rele.baixandoAgora(rele.releId);
      if (agora) return { id: agora, status: 'baixando', situacao: 'em_andamento' };
      const r = await comPrazo(andamento.catch(() => null), this.esperaManualMs);
      if (r) return { ...r, situacao: 'em_andamento' };
      const depois = this.rele.baixandoAgora(rele.releId);
      if (depois) return { id: depois, status: 'baixando', situacao: 'em_andamento' };
      throw new ServiceUnavailableException('O relé está ocupado lendo a memória; tente de novo em instantes.');
    }
    if (origem === 'manual') {
      const ultima = this.ultimaPorDj.get(chaveDj);
      if (ultima !== undefined && Date.now() - ultima < INTERVALO_MANUAL_MS) {
        throw new HttpException('Aguarde um minuto para baixar outra oscilografia deste disjuntor.', HttpStatus.TOO_MANY_REQUESTS);
      }
    }

    // Reserva síncrona (sem await entre conferir e reservar): dois pedidos juntos viram um.
    const pedido = this.executar(rele, djId, origem, user, ctx);
    this.emCurso.set(rele.releId, pedido);
    this.ultimaPorDj.set(chaveDj, Date.now());
    try {
      return await pedido;
    } finally {
      if (this.emCurso.get(rele.releId) === pedido) this.emCurso.delete(rele.releId);
      this.ultimaPorDj.set(chaveDj, Date.now());
    }
  }

  private async executar(rele: Rele, djId: string | null, origem: OrigemOscilografia, user: ScopedUser | null, ctx: ContextoSolicitacao): Promise<Solicitada> {
    const manual = origem === 'manual';
    const pedir = () =>
      this.rele.baixarMaisNova(rele, {
        user: user ?? undefined,
        silencioso: !manual,
        esperaListaMs: manual ? ESPERA_LISTA_MANUAL_MS : undefined,
        esperarLivreMs: manual ? 0 : ESPERA_LIVRE_AUTO_MS,
      });
    let r = await pedir();
    if (r.ocupado) return { id: r.rowId, status: 'baixando', situacao: 'em_andamento' };
    if (!manual && !this.doTrip(r, ctx.disparoEm)) {
      // O relé pode ainda estar gravando: tenta mais uma lista antes de desistir.
      await dormir(this.relistaMs);
      r = await pedir();
      if (r.ocupado) return { id: r.rowId, status: 'baixando', situacao: 'em_andamento' };
      if (!this.doTrip(r, ctx.disparoEm)) {
        this.logger.warn(`[osc] ${rele.nome}: ${origem} sem gravação nova no relé (mais nova ${r.rowId} já estava no NexON)`);
        return { id: r.rowId, status: this.statusDe(r), situacao: 'ja_no_nexon' };
      }
    }
    const status = await this.marcar(r, djId, origem, ctx);
    this.logger.log(`[osc] ${r.rowId} ${origem} DJ=${djId ?? '-'} relé=${rele.nome} por=${user?.id ?? 'auto'} → ${status}`);
    return { id: r.rowId, status, situacao: r.criada ? 'nova' : 'ja_no_nexon' };
  }

  private statusDe(r: MaisNova): StatusOscilografia {
    return statusRevisao({ status: r.status, vista_em: r.vistaEm, analisada_em: r.analisadaEm }, this.rele.naFila(r.rowId));
  }

  /** A gravação mais nova é deste trip? Nova nesta lista, ou carimbo do relé a ±2 min do disparo. */
  private doTrip(r: MaisNova, disparoEm?: Date | null): boolean {
    if (r.criada) return true;
    if (!r.tsInicio || !disparoEm) return false;
    return Math.abs(r.tsInicio.getTime() + 3 * 3600_000 - disparoEm.getTime()) <= DEDUPE_MS;
  }

  /** DJ, origem e trip na linha (só preenche o que está vazio; origem só em gravação nova ou da varredura). */
  private async marcar(r: MaisNova, djId: string | null, origem: OrigemOscilografia, ctx: ContextoSolicitacao): Promise<StatusOscilografia> {
    const trocarOrigem = r.criada || origem !== 'manual';
    const disparo = origem === 'manual' ? null : ctx.disparoEm ?? null;
    // Sem o SQL 2026-12-14e (colunas da revisão): o download segue, só não marca.
    if (!(await temColunasRevisao(this.prisma))) return this.statusDe(r);
    try {
      const rows = await this.prisma.$queryRaw<Array<{ status: string; vista_em: Date | null; analisada_em: Date | null }>>`
        UPDATE rele_oscilografias SET
          equipamento_id  = COALESCE(equipamento_id, ${djId}),
          origem          = CASE WHEN ${trocarOrigem} AND origem IN ('varredura', 'manual') THEN ${origem} ELSE origem END,
          disparo_em      = COALESCE(disparo_em, ${disparo}::timestamp),
          log_mqtt_id     = COALESCE(log_mqtt_id, ${t(ctx.logMqttId) || null}),
          protecao_codigo = COALESCE(protecao_codigo, ${t(ctx.protecaoCodigo).slice(0, 10) || null}),
          protecao_fases  = COALESCE(protecao_fases, ${t(ctx.protecaoFases).slice(0, 10) || null}),
          updated_at      = now()
        WHERE id = ${r.rowId}::bpchar
        RETURNING status, vista_em, analisada_em`;
      const row = rows[0];
      if (!row) return this.statusDe(r);
      return statusRevisao({ ...row, status: r.status === 'baixando' ? 'baixando' : row.status }, this.rele.naFila(r.rowId));
    } catch (e) {
      this.logger.warn(`[osc] marcar ${r.rowId}: ${(e as Error).message}`);
      return this.statusDe(r);
    }
  }

  /** Relé → DJ que ele protege e os campos de posição (aberto/fechado) na telemetria dele. */
  private async djDoRele(releEquipId: string): Promise<{ djId: string | null; campos: CamposDj | null }> {
    const rows = await this.prisma.$queryRaw<Array<{ dj: string; campo: string; papel: string }>>`
      SELECT TRIM(p.equipamento_id) AS dj, COALESCE(v.sinal, '') AS campo, COALESCE(v.papel, '') AS papel
        FROM iot_vinculos v JOIN equipamento_pontos p ON p.id = v.equipamento_ponto_id
       WHERE v.fonte_tipo = 'modbus_bi' AND v.deleted_at IS NULL AND TRIM(v.fonte_equipamento_id) = ${releEquipId}
      UNION ALL
      SELECT TRIM(kv.value->>'equipamento_id') AS dj, kv.key AS campo, '' AS papel
        FROM iot_componentes c, jsonb_each(COALESCE(c.props->'io_config'->'bi', '{}'::jsonb)) kv
       WHERE TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id', '')) = ${releEquipId}
         AND COALESCE(kv.value->>'equipamento_id', '') <> ''`;
    // Papel do vínculo (aberto/fechado) primeiro; no io_config antigo o nome do campo diz o papel.
    const papel = (r: { campo: string; papel: string }) =>
      /^(aberto|fechado)$/i.test(r.papel) ? r.papel.toLowerCase() : /aberto/i.test(r.campo) ? 'aberto' : /fechado/i.test(r.campo) ? 'fechado' : '';
    const comPosicao = rows.filter((r) => r.dj && r.campo && papel(r));
    const djId = comPosicao[0]?.dj ?? rows.find((r) => r.dj)?.dj ?? null;
    const doDj = comPosicao.filter((r) => r.dj === djId);
    const campos = doDj.length
      ? { aberto: doDj.find((r) => papel(r) === 'aberto')?.campo ?? null, fechado: doDj.find((r) => papel(r) === 'fechado')?.campo ?? null }
      : null;
    return { djId, campos };
  }

  // ===================================================================== gatilho do trip

  /** Telemetria crua de qualquer equipamento (hook do MqttService). Barato, síncrono e nunca lança. */
  observarTelemetria(equipamentoId: string, d: Record<string, unknown>) {
    try {
      const releId = t(equipamentoId);
      if (!releId || !d || typeof d !== 'object' || !temBandeirola(d)) return;
      const cache = this.releCache.get(releId);
      if (!cache || Date.now() - cache.em > CACHE_RELE_MS) {
        // Busca uma vez (assíncrono); a leitura de agora já serve de referência para o detector.
        this.releCache.set(releId, { em: Date.now(), djId: cache?.djId ?? null, campos: cache?.campos ?? null });
        this.djDoRele(releId)
          .then((r) => this.releCache.set(releId, { em: Date.now(), ...r }))
          .catch(() => undefined);
      }
      const eventos = this.detector.avaliar(releId, d, cache?.campos ?? null);
      if (!eventos.length) return;
      const agora = Date.now();
      // Trip por proteção é do relé: o alarme de proteção dispara a busca pós-evento
      // (ReleOscilografiaService.aoAtuarProtecao). Aqui fica só a abertura SEM proteção e sem comando.
      if (eventos.some((e) => e.tipo === 'bandeirola')) this.ultimaBandeirola.set(releId, agora);
      if (!eventos.some((e) => e.tipo === 'abertura')) return;
      if (agora - (this.ultimaBandeirola.get(releId) ?? 0) < JANELA_PROTECAO_MS) return;
      const chave = `${releId}|abertura`;
      if (!this.podeDisparar(chave, agora)) return;
      const dj = cache?.djId ?? null;
      setTimeout(() => {
        // Bandeirola chegou num frame logo depois, ou o alarme de proteção já agendou a busca: é dele.
        if (agora - (this.ultimaBandeirola.get(releId) ?? 0) < JANELA_PROTECAO_MS || this.rele.buscaAgendada(releId)) {
          this.desfazerDisparo(chave);
          return;
        }
        // Confere o comando depois da espera (a linha de comando é gravada após o ack da TON).
        this.aberturaSemComando(dj, new Date(agora))
          .then((sem) => {
            if (sem) this.disparar(releId, 'abertura_sem_comando', { disparoEm: new Date(agora) });
            else this.desfazerDisparo(chave);
          })
          .catch((e) => this.logger.warn(`[osc] conferência de comando: ${e?.message ?? e}`));
      }, this.esperaTripMs).unref?.();
    } catch (e: any) {
      this.logger.warn(`[osc] gatilho: ${e?.message ?? e}`);
    }
  }

  /**
   * Mesmo relé + mesmo motivo: uma lista a cada 2 min; repetindo (posição piscando), o intervalo
   * dobra até 30 min. Sem repetição por 1 h, volta a 2 min.
   */
  private podeDisparar(chave: string, agora: number): boolean {
    const d = this.disparos.get(chave);
    if (d) {
      const intervalo = Math.min(DEDUPE_MS * 2 ** (d.n - 1), BACKOFF_MAX_MS);
      if (agora - d.em < intervalo) return false;
      this.disparos.set(chave, { em: agora, n: agora - d.em < REPETICAO_MS ? d.n + 1 : 1 });
      return true;
    }
    if (this.disparos.size > 2000) this.disparos.clear();
    this.disparos.set(chave, { em: agora, n: 1 });
    return true;
  }

  private desfazerDisparo(chave: string) {
    const d = this.disparos.get(chave);
    if (!d) return;
    if (d.n <= 1) this.disparos.delete(chave);
    else this.disparos.set(chave, { em: 0, n: d.n - 1 });
  }

  private async aberturaSemComando(djId: string | null, em: Date): Promise<boolean> {
    if (!djId) return true;
    const rows = await this.prisma.$queryRaw<Array<{ n: number }>>`
      SELECT COUNT(*)::int AS n FROM logs_mqtt
       WHERE tipo = 'comando' AND TRIM(equipamento_id) = ${djId}
         AND created_at BETWEEN ${new Date(em.getTime() - JANELA_COMANDO_MS)} AND ${new Date(em.getTime() + 5000)}`;
    return !(rows[0]?.n > 0);
  }

  private disparar(releId: string, origem: 'bandeirola' | 'abertura_sem_comando', ctx: ContextoSolicitacao) {
    this.solicitar(releId, origem, null, ctx)
      .then((r) => this.logger.log(`[osc] automática ${origem} relé=${releId} → ${r.id} (${r.status})`))
      .catch((e) => this.logger.warn(`[osc] automática ${origem} relé=${releId} não iniciou: ${e?.message ?? e}`));
  }
}
