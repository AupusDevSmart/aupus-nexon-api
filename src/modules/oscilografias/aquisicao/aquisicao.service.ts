import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { PrismaService } from '@/core';
import { MqttService } from '../../../shared/mqtt/mqtt.service';
import { OscilografiasService } from '../oscilografias.service';
import type { OrigemOscilografia } from '../oscilografia.types';
import { BlocoLeitura, ConfigOscilografia, DriverOscilografia, driverPorCatalogo, escritaPermitida, mesclarConfig } from '../drivers';
import { CamposDj, DetectorTrip, temBandeirola } from './gatilho';
import { lerResposta, mensagemErroTon, MontadorBloco, RespostaBloco } from './montador';

/** Tempo total de uma aquisição (índice + seleção + bloco + releituras). */
const TIMEOUT_TOTAL_MS = 90_000;
/** Sem nenhum pedaço novo por tanto tempo = a TON parou de mandar. */
const SILENCIO_MS = 20_000;
/** Rodadas de releitura do que faltou. */
const RODADAS_FALTANTES = 3;
/** Não abre outra automática para o mesmo DJ dentro disso (manual sempre pode). */
const DEDUPE_MS = 2 * 60_000;
/** Abertura do DJ sem linha de comando em logs_mqtt nessa janela = abertura sem comando. */
const JANELA_COMANDO_MS = 15_000;
/** Cache relé → DJ/campos de posição. */
const CACHE_RELE_MS = 10 * 60_000;
/** «Baixar nova do relé»: intervalo mínimo por DJ desde o início/fim da última aquisição. */
const INTERVALO_MANUAL_MS = 60_000;
/** TON respondeu `ocupado` (ainda terminando a leitura anterior): espera e tenta de novo. */
const ESPERA_OCUPADO_MS = 3_000;
const TENTATIVAS_OCUPADO = 5;
/** Varredura de linhas presas em `baixando` (API caiu no meio, processo travado). */
const VARREDURA_MS = 5 * 60_000;

export interface ContextoSolicitacao {
  logMqttId?: string | null;
  protecaoCodigo?: string | null;
  protecaoFases?: string | null;
  disparoEm?: Date | null;
}

/** O que a aquisição precisa saber do relé (resolvido a partir do DJ ou do próprio relé). */
export interface AlvoRele {
  djId: string;
  releEquipId: string | null;
  deviceNome: string;
  deviceAddr: number | null;
  tonTopico: string;
  tonNome: string;
  catalogId: string | null;
  driver: DriverOscilografia;
  cfg: ConfigOscilografia;
}

interface ReleCache {
  em: number;
  djId: string | null;
  campos: CamposDj | null;
}

const t = (s: unknown) => String(s ?? '').trim();
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Erro devolvido pela TON (ack ou `cmd/resp`), com o código cru para decidir se tenta de novo. */
class ErroTon extends Error {
  constructor(readonly codigo: string) {
    super(mensagemErroTon(codigo));
  }
}

/** Cancelamento de uma aquisição (prazo estourado): `abortar` solta a espera da faixa em curso. */
interface Cancelamento {
  v: boolean;
  abortar?: () => void;
}

/** Quem espera respostas de um `mbbloco`: só aceita do tópico da TON alvo. */
interface Ouvinte {
  topico: string;
  fn: (r: RespostaBloco) => void;
}

/**
 * Aquisição de oscilografia pela TON (NEXON-219, docs/OSCILOGRAFIAS.md):
 * lê a quantidade no relé (`mbbloco` de 1 registrador), seleciona a mais nova (`mbescreve`, só a
 * lista branca do firmware), baixa o bloco (`mbbloco`) remontando os pedaços de `<base>/cmd/resp`,
 * pede de novo o que faltar e entrega ao driver do fabricante. Uma aquisição por TON de cada vez.
 *
 * Gatilho automático (bandeirola 0→1 ou DJ abriu sem comando) só com `OSCILOGRAFIA_AUTO=1`:
 * produção fica quieta até as TONs receberem o firmware com `mbbloco`.
 */
@Injectable()
export class OscilografiaAquisicaoService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('OscilografiaAquisicao');
  private readonly ouvintes = new Map<string, Ouvinte>();
  private readonly filaPorTon = new Map<string, Promise<unknown>>();
  private readonly emCurso = new Map<string, Promise<string>>(); // djId → id da oscilografia (reservado antes de criar)
  private readonly ultimaPorDj = new Map<string, number>(); // djId → ms do último início/fim
  private varredura: NodeJS.Timeout | undefined;
  /** Espera depois de `ocupado` e prazo total (o teste encurta). */
  esperaOcupadoMs = ESPERA_OCUPADO_MS;
  prazoTotalMs = TIMEOUT_TOTAL_MS;
  private readonly ultimoDisparo = new Map<string, number>(); // relé → ms
  private readonly detector = new DetectorTrip();
  private readonly releCache = new Map<string, ReleCache>();
  private readonly onResp = (ev: { topic: string; dados: unknown }) => this.rotearResposta(ev);
  private readonly onDados = (ev: { equipamentoId: string; dados: any }) => this.observarTelemetria(ev);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mqtt: MqttService,
    private readonly oscilografias: OscilografiasService,
  ) {}

  onModuleInit() {
    this.mqtt.on('cmd_resp', this.onResp);
    // Linhas que ficaram em `baixando` quando a API caiu/reiniciou no meio da leitura.
    void this.varrerPresas(2, 'A API reiniciou durante a leitura; baixe de novo.');
    this.varredura = setInterval(
      () => void this.varrerPresas(3, 'A leitura parou sem resposta; baixe de novo.'),
      VARREDURA_MS,
    );
    this.varredura.unref?.();
    if (this.autoLigado()) {
      this.mqtt.on('equipamento_dados', this.onDados);
      this.logger.log('Gatilho automático de oscilografia LIGADO (OSCILOGRAFIA_AUTO=1)');
    }
  }

  onModuleDestroy() {
    if (this.varredura) clearInterval(this.varredura);
    this.mqtt.off('cmd_resp', this.onResp);
    this.mqtt.off('equipamento_dados', this.onDados);
  }

  private autoLigado(): boolean {
    return process.env.OSCILOGRAFIA_AUTO === '1';
  }

  /** `baixando` parado há mais de `minutos` → erro. Sem a tabela (SQL manual não aplicado) fica quieto. */
  async varrerPresas(minutos: number, erro: string): Promise<number> {
    try {
      const n = await this.prisma.$executeRaw`
        UPDATE oscilografias SET status = 'erro', erro = ${erro}, updated_at = now()
         WHERE status = 'baixando' AND updated_at < now() - make_interval(mins => ${minutos}::int)`;
      if (n) this.logger.warn(`[osc] ${n} oscilografia(s) presa(s) em baixando → erro`);
      return Number(n) || 0;
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (!/relation "oscilografias" does not exist|42P01/.test(msg)) this.logger.warn(`[osc] varredura: ${msg}`);
      return 0;
    }
  }

  // ===================================================================== pedido

  async solicitar(
    equipamentoId: string,
    origem: OrigemOscilografia,
    user: any | null = null,
    ctx: ContextoSolicitacao = {},
  ): Promise<{ id: string; status: 'baixando' }> {
    const alvo = await this.resolverAlvo(t(equipamentoId));
    if (!this.mqtt.isConnected()) throw new ServiceUnavailableException('Broker MQTT não conectado no momento.');

    const djId = alvo.djId;
    const andamento = this.emCurso.get(djId);
    if (andamento) return { id: await andamento, status: 'baixando' };
    if (origem === 'manual') {
      const ultima = this.ultimaPorDj.get(djId);
      if (ultima !== undefined && Date.now() - ultima < INTERVALO_MANUAL_MS) {
        throw new HttpException('Aguarde um minuto para baixar outra oscilografia deste disjuntor.', HttpStatus.TOO_MANY_REQUESTS);
      }
    }

    // Reserva o DJ já (sem await entre conferir e reservar): dois pedidos juntos viram uma aquisição.
    let reservar!: (id: string) => void;
    let desistir!: (e: unknown) => void;
    const reserva = new Promise<string>((res, rej) => { reservar = res; desistir = rej; });
    reserva.catch(() => undefined);
    this.emCurso.set(djId, reserva);
    const liberar = () => { if (this.emCurso.get(djId) === reserva) this.emCurso.delete(djId); };

    const disparoEm = ctx.disparoEm ?? new Date();
    let id: string;
    try {
      if (origem !== 'manual' && (await this.oscilografias.existeRecente(djId, new Date(Date.now() - DEDUPE_MS)))) {
        throw new BadRequestException('Já existe oscilografia deste disjuntor nos últimos 2 minutos.');
      }
      ({ id } = await this.oscilografias.criarBaixando({
        equipamentoId: djId,
        releId: alvo.releEquipId,
        logMqttId: ctx.logMqttId ?? null,
        origem,
        disparoEm,
        protecaoCodigo: ctx.protecaoCodigo ?? null,
        protecaoFases: ctx.protecaoFases ?? null,
        driver: alvo.driver.id,
      }));
    } catch (e) {
      liberar();
      desistir(e);
      throw e;
    }
    reservar(id);
    this.ultimaPorDj.set(djId, Date.now());
    this.logger.log(`[osc] ${id} ${origem} DJ=${djId} relé=${alvo.deviceNome} TON=${alvo.tonNome} por=${user?.id ?? 'auto'}`);

    // Uma por TON (o firmware recusa a segunda com "ocupado"): encadeia na fila da TON. A fila só
    // anda quando a leitura anterior acabou de verdade (executarComPrazo espera o fim real).
    const anterior = this.filaPorTon.get(alvo.tonTopico) ?? Promise.resolve();
    const atual = anterior
      .catch(() => undefined)
      .then(() => this.executarComPrazo(id, alvo, disparoEm))
      .catch(() => undefined)
      .finally(() => {
        liberar();
        this.ultimaPorDj.set(djId, Date.now());
        if (this.filaPorTon.get(alvo.tonTopico) === atual) this.filaPorTon.delete(alvo.tonTopico);
      });
    this.filaPorTon.set(alvo.tonTopico, atual);
    return { id, status: 'baixando' };
  }

  private async executarComPrazo(id: string, alvo: AlvoRele, disparoEm: Date): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const prazo = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error(`Tempo esgotado (${Math.round(this.prazoTotalMs / 1000)} s) baixando do relé.`)), this.prazoTotalMs);
    });
    const cancelado: Cancelamento = { v: false };
    const exec = this.executar(id, alvo, disparoEm, cancelado);
    try {
      const dados = await Promise.race([exec, prazo]);
      await this.oscilografias.concluir(id, dados);
      this.logger.log(`[osc] ${id} concluída (${dados.analogicos[0]?.amostras.length ?? 0} amostras)`);
      await this.ligarAoTrip(id, alvo, disparoEm).catch((e) => this.logger.warn(`[osc] ${id} ligar ao trip: ${e?.message ?? e}`));
    } catch (e: any) {
      cancelado.v = true;
      cancelado.abortar?.();
      const msg = String(e?.message ?? e ?? 'Falha ao baixar do relé');
      this.logger.warn(`[osc] ${id} falhou: ${msg}`);
      await this.oscilografias.falhar(id, msg).catch(() => undefined);
    } finally {
      if (timer) clearTimeout(timer);
      // Prazo estourado não para a leitura em curso: espera o fim real antes de soltar a fila da TON.
      await Promise.allSettled([exec]);
    }
  }

  /** Índice → seleção → bloco → driver. */
  private async executar(id: string, alvo: AlvoRele, disparoEm: Date, cancelado: Cancelamento) {
    const { driver, cfg } = alvo;
    const plano = driver.planejar(cfg);
    this.mqtt.assinarRespostas(alvo.tonTopico);

    // 1. Quantidade/índice da mais nova
    const idx = await this.lerBloco(alvo, { start: plano.regIndice, count: 1 }, cancelado);
    const indice = driver.indiceMaisNova(idx.regs[0], cfg);
    if (indice === null) throw new Error('O relé não tem oscilografia gravada.');

    // 2. Seleciona a oscilografia no relé (FC06 só no registrador da lista branca do firmware)
    if (!escritaPermitida(cfg.regs_escrita, plano.regSelecao, indice)) {
      throw new Error(
        `A seleção da oscilografia (registrador ${plano.regSelecao} = ${indice}) está fora da lista branca de escrita do relé. Confira o catálogo do modelo.`,
      );
    }
    if (cancelado.v) throw new Error('cancelada');
    await this.comOcupado(() => this.comando(alvo, { mbescreve: { reg: plano.regSelecao, valor: indice } }), cancelado);
    await dormir(Math.max(0, Number(cfg.espera_selecao_ms) || 0));
    if (cancelado.v) throw new Error('cancelada');

    // 3. Bloco de dados (pode ter mais de um bloco no plano)
    const total = plano.blocos.reduce((s, b) => s + b.count, 0);
    let feitos = 0;
    let ultimoPct = 0;
    const partes: Uint16Array[] = [];
    for (const bloco of plano.blocos) {
      const m = await this.lerBloco(alvo, bloco, cancelado, (n) => {
        const pct = Math.floor(((feitos + n) / total) * 95);
        if (pct >= ultimoPct + 10) {
          ultimoPct = pct;
          this.oscilografias.atualizarProgresso(id, pct).catch(() => undefined);
        }
      });
      feitos += bloco.count;
      partes.push(m.regs);
    }
    const regs = new Uint16Array(total);
    let off = 0;
    for (const p of partes) {
      regs.set(p, off);
      off += p.length;
    }
    await this.oscilografias.atualizarProgresso(id, 98).catch(() => undefined);
    return driver.decodificar(regs, { ...cfg, indice_lido: indice }, { disparoEm });
  }

  /** Lê um bloco inteiro pela TON, pedindo de novo o que faltar (até 3 rodadas). */
  private async lerBloco(
    alvo: AlvoRele,
    bloco: BlocoLeitura,
    cancelado: Cancelamento,
    progresso?: (recebidos: number) => void,
  ): Promise<MontadorBloco> {
    const m = new MontadorBloco(bloco.start, bloco.count);
    let pedidos: BlocoLeitura[] = [bloco];
    for (let rodada = 0; rodada <= RODADAS_FALTANTES && pedidos.length; rodada++) {
      for (const p of pedidos) {
        if (cancelado.v) throw new Error('cancelada');
        await this.comOcupado(() => this.pedirFaixa(alvo, p, m, cancelado, progresso), cancelado);
      }
      pedidos = m.faltando();
      if (pedidos.length) this.logger.warn(`[osc] ${alvo.deviceNome}: faltaram ${pedidos.length} faixa(s) (rodada ${rodada + 1})`);
    }
    if (!m.completo()) throw new Error(`A TON não entregou o bloco inteiro do relé (${m.recebidos}/${m.count} registradores).`);
    return m;
  }

  /** TON `ocupado` (terminando a leitura anterior): espera e tenta de novo, até 5 vezes. */
  private async comOcupado<T>(fazer: () => Promise<T>, cancelado: Cancelamento): Promise<T> {
    for (let tentativa = 0; ; tentativa++) {
      try {
        return await fazer();
      } catch (e) {
        if (!(e instanceof ErroTon && e.codigo === 'ocupado') || tentativa >= TENTATIVAS_OCUPADO || cancelado.v) throw e;
        this.logger.warn(`[osc] TON ocupada; nova tentativa em ${this.esperaOcupadoMs} ms (${tentativa + 1}/${TENTATIVAS_OCUPADO})`);
        await dormir(this.esperaOcupadoMs);
        if (cancelado.v) throw new Error('cancelada');
      }
    }
  }

  /** Um `mbbloco` (faixa ≤ 16384): espera os pedaços até `fim`, erro ou silêncio. */
  private async pedirFaixa(
    alvo: AlvoRele,
    faixa: BlocoLeitura,
    m: MontadorBloco,
    cancelado: Cancelamento,
    progresso?: (n: number) => void,
  ): Promise<void> {
    const cmdId = randomBytes(6).toString('hex');
    let fimResolver: (v: void) => void;
    let fimRejeitar: (e: Error) => void;
    const fim = new Promise<void>((res, rej) => { fimResolver = res; fimRejeitar = rej; });
    fim.catch(() => undefined); // erro pode chegar antes do ack: o await abaixo ainda recebe a rejeição
    let silencio: NodeJS.Timeout | undefined;
    const armar = () => {
      if (silencio) clearTimeout(silencio);
      silencio = setTimeout(() => fimResolver(), SILENCIO_MS); // sem erro: o que faltar vira releitura
    };
    const fimFaixa = faixa.start + faixa.count;
    this.ouvintes.set(cmdId, {
      topico: `${alvo.tonTopico}/cmd/resp`,
      fn: (r) => {
        if (r.erro) return fimRejeitar(new ErroTon(r.erro));
        if (typeof r.hex === 'string' && Number.isInteger(r.start)) {
          const n = r.hex.length / 4;
          if (r.start! < faixa.start || r.start! + n > fimFaixa) {
            this.logger.debug(`[osc] ${cmdId}: pedaço ${r.start}+${n} fora da faixa pedida ${faixa.start}+${faixa.count}, ignorado`);
          } else {
            try {
              if (m.aplicar(r.start!, r.hex)) progresso?.(m.recebidos);
            } catch {
              /* pedaço corrompido: fica faltando e é relido */
            }
          }
        }
        if (r.fim) fimResolver();
        else armar();
      },
    });
    cancelado.abortar = () => fimRejeitar(new Error('cancelada'));
    try {
      await this.comando(alvo, {
        mbbloco: { fn: alvo.cfg.fn, start: faixa.start, count: faixa.count, por_msg: alvo.cfg.por_msg },
      }, cmdId);
      armar();
      await fim;
    } finally {
      if (silencio) clearTimeout(silencio);
      this.ouvintes.delete(cmdId);
      cancelado.abortar = undefined;
    }
  }

  /** Publica `{device, addr?, ...}` no `<base>/cmd` e exige ack ok. */
  private async comando(alvo: AlvoRele, corpo: Record<string, unknown>, cmdId?: string): Promise<void> {
    const payload = { device: alvo.deviceNome, ...(alvo.deviceAddr ? { addr: alvo.deviceAddr } : {}), ...corpo };
    let ack;
    try {
      ack = await this.mqtt.publishCommand(alvo.tonTopico, payload, { timeoutMs: 6000, maxAttempts: 3, cmdId });
    } catch {
      throw new Error(`A TON "${alvo.tonNome}" não respondeu ao pedido de oscilografia.`);
    }
    if (ack.status === 'error') throw new ErroTon(String(ack.msg ?? ''));
  }

  /** `cmd/resp` casado por cmd_id E pelo tópico da TON alvo (outra TON não injeta pedaço). */
  private rotearResposta(ev: { topic?: string; dados?: unknown } | null | undefined) {
    try {
      const r = lerResposta(ev?.dados);
      if (!r) return;
      const ouvinte = this.ouvintes.get(r.cmd_id);
      if (!ouvinte) return;
      const topico = String(ev?.topic ?? '').trim();
      if (topico !== ouvinte.topico) {
        this.logger.debug(`[osc] resposta ${r.cmd_id} veio de "${topico}" (esperado "${ouvinte.topico}"), ignorada`);
        return;
      }
      ouvinte.fn(r);
    } catch (e: any) {
      this.logger.warn(`[osc] resposta: ${e?.message ?? e}`);
    }
  }

  // ===================================================================== resolução

  /** DJ (ou o próprio relé) → relé de proteção, TON, nome Modbus, driver e parâmetros. */
  async resolverAlvo(equipamentoId: string): Promise<AlvoRele> {
    const id = t(equipamentoId);
    if (!id) throw new BadRequestException('Equipamento não informado.');
    // Só relés de diagramas da mesma unidade (ou planta) do equipamento pedido. Ordem: o próprio relé,
    // o vínculo explícito DJ↔relé (iot_vinculos), o io_config.bi antigo e por último o io_config.bo.
    const comps = await this.prisma.$queryRaw<Array<{ id: string; projeto_id: string; props: any; modelo_id: string | null; eq: string | null; eh_rele: boolean }>>`
      WITH escopo AS (
        SELECT TRIM(COALESCE(e.unidade_id, pai.unidade_id)) AS unidade_id,
               TRIM(COALESCE(e.planta_id, pai.planta_id, u.planta_id)) AS planta_id
          FROM equipamentos e
          LEFT JOIN equipamentos pai ON pai.id = e.equipamento_pai_id
          LEFT JOIN unidades u ON u.id = COALESCE(e.unidade_id, pai.unidade_id)
         WHERE TRIM(e.id) = ${id} AND e.deleted_at IS NULL
         LIMIT 1
      ), candidatos AS (
        SELECT c.id, c.projeto_id, c.props, c.modelo_id,
               TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id', '')) AS eq
          FROM iot_componentes c
          JOIN iot_projetos pj ON pj.id = c.projeto_id AND pj.deleted_at IS NULL
          JOIN unidades up ON up.id = pj.unidade_id
          JOIN escopo s ON TRIM(pj.unidade_id) = s.unidade_id
                        OR (COALESCE(s.planta_id, '') <> '' AND TRIM(up.planta_id) = s.planta_id)
         WHERE c.tipo = 'rele_protecao'
      ), priorizados AS (
        SELECT k.*,
               CASE
                 WHEN k.eq = ${id} THEN 0
                 WHEN k.eq IN (
                   SELECT TRIM(v.fonte_equipamento_id) FROM iot_vinculos v
                     JOIN equipamento_pontos p ON p.id = v.equipamento_ponto_id
                    WHERE v.fonte_tipo IN ('modbus_bi', 'modbus_bo') AND v.deleted_at IS NULL AND TRIM(p.equipamento_id) = ${id}) THEN 1
                 WHEN EXISTS (SELECT 1 FROM jsonb_each(COALESCE(k.props->'io_config'->'bi', '{}'::jsonb)) kv
                               WHERE TRIM(COALESCE(kv.value->>'equipamento_id', '')) = ${id}) THEN 2
                 WHEN EXISTS (SELECT 1 FROM jsonb_each(COALESCE(k.props->'io_config'->'bo', '{}'::jsonb)) kv
                                JOIN equipamento_pontos p ON TRIM(p.id) = TRIM(kv.value->>'ponto_id')
                               WHERE TRIM(p.equipamento_id) = ${id}) THEN 3
               END AS prioridade
          FROM candidatos k
      )
      SELECT id, projeto_id, props, modelo_id, NULLIF(eq, '') AS eq, (prioridade = 0) AS eh_rele
        FROM priorizados
       WHERE prioridade IS NOT NULL
       ORDER BY prioridade, id
       LIMIT 1`;
    const c = comps[0];
    if (!c) throw new BadRequestException('Nenhum relé de proteção ligado a este disjuntor no diagrama IoT.');
    const props = c.props ?? {};
    const deviceNome = t(props.name);
    if (!deviceNome) throw new BadRequestException('O relé no diagrama IoT está sem nome (o firmware casa pelo nome).');

    const modelo = await this.prisma.$queryRaw<Array<{ mapeamento: any }>>`
      SELECT m.mapeamento FROM iot_device_modelos m
       WHERE (${c.modelo_id}::text IS NOT NULL AND m.id = ${c.modelo_id}::bpchar)
          OR (${t(props.catalog_id)} <> '' AND m.mapeamento->>'catalog_id' = ${t(props.catalog_id)})
       ORDER BY (m.id = ${c.modelo_id ?? ''}::bpchar) DESC
       LIMIT 1`;
    const mapeamento = modelo[0]?.mapeamento ?? {};
    const catalogId = t(props.catalog_id) || t(mapeamento?.catalog_id) || null;
    const driver = driverPorCatalogo(catalogId);
    if (!driver) throw new BadRequestException(`O modelo do relé (${catalogId ?? 'sem catálogo'}) ainda não tem leitura de oscilografia no NexON.`);
    const num = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
    const cfg = mesclarConfig(driver, mapeamento?.oscilografia, {
      ...(num(props.tc_ratio) ? { rtc: num(props.tc_ratio) } : {}),
      ...(num(props.tp_ratio) ? { rtp: num(props.tp_ratio) } : {}),
    });

    const ton = await this.tonDoComponente(c.id, c.projeto_id);
    if (!ton) throw new BadRequestException('Não achei a TON (com tópico MQTT habilitado) ligada a este relé no diagrama IoT.');

    const releEquipId = c.eq || null;
    const djId = c.eh_rele ? (await this.djDoRele(releEquipId ?? id)).djId ?? id : id;
    return {
      djId,
      releEquipId,
      deviceNome,
      deviceAddr: num(props.modbus_address) ?? null,
      tonTopico: ton.topico,
      tonNome: ton.nome,
      catalogId,
      driver,
      cfg,
    };
  }

  /** BFS nas conexões do projeto até a TON mais próxima (igual ao comando do relé). */
  private async tonDoComponente(compId: string, projetoId: string): Promise<{ topico: string; nome: string } | null> {
    const [comps, conns] = await Promise.all([
      this.prisma.iot_componentes.findMany({ where: { projeto_id: projetoId }, select: { id: true, tipo: true, equipamento_id: true } }),
      this.prisma.iot_conexoes.findMany({ where: { projeto_id: projetoId }, select: { from_comp_id: true, to_comp_id: true } }),
    ]);
    const adj = new Map<string, string[]>();
    for (const cn of conns) {
      if (!cn.from_comp_id || !cn.to_comp_id) continue;
      adj.set(cn.from_comp_id, [...(adj.get(cn.from_comp_id) ?? []), cn.to_comp_id]);
      adj.set(cn.to_comp_id, [...(adj.get(cn.to_comp_id) ?? []), cn.from_comp_id]);
    }
    const byId = new Map(comps.map((x) => [x.id, x]));
    const vistos = new Set([compId]);
    const fila = [compId];
    let tonEq: string | null = null;
    while (fila.length) {
      const atual = fila.shift()!;
      const comp = byId.get(atual);
      if (atual !== compId && comp && String(comp.tipo ?? '').toLowerCase().startsWith('ton') && comp.equipamento_id) {
        tonEq = comp.equipamento_id.trim();
        break;
      }
      for (const nb of adj.get(atual) ?? []) if (!vistos.has(nb)) { vistos.add(nb); fila.push(nb); }
    }
    if (!tonEq) return null;
    const ton = await this.prisma.equipamentos.findFirst({
      where: { id: tonEq, deleted_at: null },
      select: { nome: true, topico_mqtt: true, mqtt_habilitado: true },
    });
    const topico = ton?.topico_mqtt?.trim();
    if (!topico || !ton?.mqtt_habilitado) return null;
    return { topico, nome: ton.nome };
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

  // ===================================================================== gatilho automático

  /** Telemetria de qualquer equipamento (evento do MqttService). Barato e nunca lança. */
  private observarTelemetria(ev: { equipamentoId: string; dados: any }) {
    try {
      const releId = t(ev?.equipamentoId);
      const d = ev?.dados?.dados;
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
      if (agora - (this.ultimoDisparo.get(releId) ?? 0) < DEDUPE_MS) return;
      const band = eventos.find((e) => e.tipo === 'bandeirola');
      if (band && band.tipo === 'bandeirola') {
        this.ultimoDisparo.set(releId, agora);
        this.disparar(releId, 'bandeirola', { protecaoCodigo: band.codigo, protecaoFases: band.fases, disparoEm: new Date(agora) });
        return;
      }
      // Abertura: confere o comando depois de 5 s (a linha de comando é gravada após o ack da TON).
      this.ultimoDisparo.set(releId, agora);
      const dj = cache?.djId ?? null;
      setTimeout(() => {
        this.aberturaSemComando(dj, new Date(agora))
          .then((sem) => {
            if (sem) this.disparar(releId, 'abertura_sem_comando', { disparoEm: new Date(agora) });
            else this.ultimoDisparo.delete(releId);
          })
          .catch((e) => this.logger.warn(`[osc] conferência de comando: ${e?.message ?? e}`));
      }, 5000).unref?.();
    } catch (e: any) {
      this.logger.warn(`[osc] gatilho: ${e?.message ?? e}`);
    }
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
      .then((r) => this.logger.log(`[osc] automática ${origem} relé=${releId} → ${r.id}`))
      .catch((e) => this.logger.warn(`[osc] automática ${origem} relé=${releId} não iniciou: ${e?.message ?? e}`));
  }

  /**
   * Liga a oscilografia ao trip em logs_mqtt (alarme de proteção do relé, aberto pelo
   * ProtecaoReleAlarmeService em até ~30 s) quando ainda não veio ligada.
   */
  private async ligarAoTrip(id: string, alvo: AlvoRele, disparoEm: Date): Promise<void> {
    if (!alvo.releEquipId) return;
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT TRIM(id) AS id FROM logs_mqtt
       WHERE tipo = 'alerta' AND (dados_snapshot->>'kind') = 'protecao_rele'
         AND TRIM(equipamento_id) = ${alvo.releEquipId}
         AND created_at BETWEEN ${new Date(disparoEm.getTime() - 60_000)} AND ${new Date(disparoEm.getTime() + 120_000)}
       ORDER BY created_at ASC
       LIMIT 1`;
    if (!rows[0]) return;
    await this.prisma.$executeRaw`
      UPDATE oscilografias SET log_mqtt_id = ${rows[0].id}::bpchar, updated_at = now()
       WHERE id = ${id}::bpchar AND log_mqtt_id IS NULL`;
  }
}
