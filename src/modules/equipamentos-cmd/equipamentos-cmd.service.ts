import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  BadGatewayException,
  GatewayTimeoutException,
  ServiceUnavailableException,
  ForbiddenException,
  HttpException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService, PermissionScopeService, ScopedUser } from '@/core';
import { MqttService, type CmdAckResult } from '../../shared/mqtt/mqtt.service';
import { VinculosMirrorService } from '../iot-vinculos/vinculos-mirror.service';
import { SendCommandDto } from './dto/send-command.dto';
import { CommandResultDto } from './dto/command-result.dto';
import { AcionarPontoResultDto } from './dto/acionar-ponto-result.dto';
import { ClienteInfo } from '../../core/common/cliente-info';
import { momentoEmSaoPaulo } from '../../shared/util/janela-horario';
import { avaliarRestricoes, ehMedidor, sujeitoPermissaoPorUnidade } from './restricoes-comando';
import { avaliarIntertravamento, BloqueioIntertravamento, ehFechar, ehReset, fecharComProtecaoLiberado, resetRemotoLiberado } from './intertravamento-rele';
import { capacidades, MSG_SOMENTE_LEITURA, papelCanonico } from '../../core/modules/auth/papeis';

/**
 * lora_no_ack não é recusa: a TON satélite não respondeu pelo rádio (pode até ter aplicado).
 * O código cru fica entre parênteses para quem casa a mensagem por regex.
 */
export function txtRecusaTon(msg: unknown, completo = false): string {
  const m = String(msg ?? '');
  if (m === 'lora_no_ack') return 'TON não respondeu pelo rádio LoRa (lora_no_ack)';
  return completo ? `TON recusou o comando: ${m}` : `TON recusou (${m})`;
}

/** Linha da trilha de comando (logs_mqtt tipo='comando'). */
interface RegistroComando {
  equipamentoId: string;
  mensagem: string;
  status: string;
  severidade: 'INFO' | 'WARN' | 'ERROR';
  cmdId?: string | null;
  latencyMs?: number | null;
  tonId?: string | null;
  tonBoId?: string | null;
  comandoTecnico?: string | null;
  comandoSemantico?: string | null;
}

type Autor = ScopedUser & { nome?: string };

/**
 * Service para envio de comandos MQTT a equipamentos.
 *
 * Wrapper sobre MqttService.publishCommand que:
 *  - resolve equipamento via FK e valida pre-requisitos (mqtt_habilitado, topico_mqtt)
 *  - mapeia status do ack do TON para HTTP semantico (200/502/504)
 *  - mede e injeta latency_ms na resposta
 *  - loga cada tentativa com nivel apropriado para observabilidade
 *
 * Escalabilidade futura (sem mudanca de contrato):
 *  - validacao de cmd contra tipos_equipamentos.mqtt_schema (quando popular)
 *  - audit trail em tabela equipamento_comandos_log
 *  - throttling por equipamento (ex: max N comandos/min)
 *  - autorizacao granular por tipo (ex: so admin pode comandar disjuntor)
 */
@Injectable()
export class EquipamentosCmdService {
  private readonly logger = new Logger(EquipamentosCmdService.name);

  /**
   * Quem precisa saber de um comando EXTERNO num ponto (rota equipamentos/:id/pontos/:pid/acionar,
   * a que os apps usam) — 'antes' e 'depois' do pulso. O pivô usa para interromper a sequência
   * em andamento quando alguém manda Desligar direto no ponto (NEXON-98). Comandos que o
   * próprio serviço de sequência manda não passam por aqui.
   */
  private readonly observadoresPonto: Array<(fase: 'antes' | 'depois', equipamentoId: string, pontoId: string, user?: any, cliente?: ClienteInfo) => Promise<void>> = [];
  observarPontoExterno(fn: (fase: 'antes' | 'depois', equipamentoId: string, pontoId: string, user?: any, cliente?: ClienteInfo) => Promise<void>) {
    this.observadoresPonto.push(fn);
  }
  /**
   * Falha de observador só vai para o log e nunca derruba o comando — com uma exceção: no
   * 'antes', o observador pode RECUSAR o comando lançando uma HttpException (ex.: 409 do pivô
   * com sequência em andamento), que sobe para quem chamou.
   */
  async avisarPontoExterno(fase: 'antes' | 'depois', equipamentoId: string, pontoId: string, user?: any, cliente?: ClienteInfo) {
    for (const fn of this.observadoresPonto) {
      try {
        await fn(fase, equipamentoId, pontoId, user, cliente);
      } catch (e) {
        if (fase === 'antes' && e instanceof HttpException) throw e;
        this.logger.warn(`[ponto-externo] ${equipamentoId}/${pontoId} (${fase}): ${(e as Error)?.message}`);
      }
    }
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly mqtt: MqttService,
    private readonly scopeService: PermissionScopeService,
    private readonly mirror: VinculosMirrorService,
  ) {}

  /**
   * Configura redes WiFi de um TON EM RUNTIME (sem reflash) publicando em
   * <topico_mqtt>/cmd/wifi. O firmware multi-WiFi mantem ate 4 redes no NVS e
   * cicla entre elas quando a atual cai. Fire-and-forget (o firmware nao envia
   * ack neste topico) — o TON precisa estar ONLINE (ainda na WiFi/Ethernet
   * atual) quando o comando chega. NAO retido de proposito: um comando retido
   * re-aplicaria 'remove' a cada boot. Nunca loga a senha.
   */
  async configurarWifi(
    equipamentoId: string,
    action: 'add' | 'remove' | 'list',
    ssid: string | undefined,
    pass: string | undefined,
    user?: ScopedUser,
  ): Promise<{ ok: boolean; topico: string; action: string; ssid?: string }> {
    const trimmedId = equipamentoId.trim();
    if (user) await this.scopeService.assertEntityInScope('equipamento', trimmedId, user);
    // Rede do TON é configuração técnica (PER-33a), não comando de operação.
    this.exigirConfigTecnica(user);

    const eqp = await this.prisma.equipamentos.findFirst({
      where: { id: trimmedId, deleted_at: null },
      select: { id: true, nome: true, topico_mqtt: true, mqtt_habilitado: true },
    });
    if (!eqp) throw new NotFoundException(`Equipamento ${trimmedId} nao encontrado`);
    if (!eqp.mqtt_habilitado) {
      throw new BadRequestException(
        `Equipamento ${eqp.nome} esta com mqtt_habilitado=false`,
      );
    }
    const baseTopico = eqp.topico_mqtt?.trim();
    if (!baseTopico) {
      throw new BadRequestException(
        `Equipamento ${eqp.nome} nao tem topico_mqtt configurado`,
      );
    }
    const ssidTrim = (ssid ?? '').trim();
    if ((action === 'add' || action === 'remove') && !ssidTrim) {
      throw new BadRequestException(`ssid e obrigatorio para action=${action}`);
    }
    if (!this.mqtt.isConnected()) {
      throw new ServiceUnavailableException('Broker MQTT desconectado');
    }

    const topico = `${baseTopico}/cmd/wifi`;
    const payload = JSON.stringify(
      action === 'list'
        ? { action }
        : action === 'remove'
          ? { action, ssid: ssidTrim }
          : { action, ssid: ssidTrim, pass: pass ?? '' },
    );
    await this.mqtt.publish(topico, payload, { qos: 1, retain: false });
    this.logger.log(
      `[wifi-cfg] ${eqp.nome} <- ${action}${ssidTrim ? ' ssid=' + ssidTrim : ''} (topico ${topico})`,
    );
    return { ok: true, topico, action, ssid: ssidTrim || undefined };
  }

  async sendCommand(
    equipamentoId: string,
    dto: SendCommandDto,
    user?: Autor,
    cliente?: ClienteInfo,
  ): Promise<CommandResultDto> {
    const trimmedId = equipamentoId.trim();
    if (user) await this.scopeService.assertEntityInScope('equipamento', trimmedId, user);
    // Texto livre/Modbus direto na TON passa por cima das restrições do ponto
    // (janela, permissão por unidade, setpoint): só a equipe técnica (PER-33a).
    // Proprietário e operador comandam pelos pontos (acionar-ponto).
    if (user && !capacidades(papelCanonico(user.role)).configTecnica) {
      throw new ForbiddenException('Comando bruto é só para a equipe técnica');
    }

    const equipamento = await this.prisma.equipamentos.findFirst({
      where: { id: trimmedId, deleted_at: null },
      select: {
        id: true,
        nome: true,
        topico_mqtt: true,
        mqtt_habilitado: true,
      },
    });

    if (!equipamento) {
      throw new NotFoundException(`Equipamento ${trimmedId} nao encontrado`);
    }
    if (!equipamento.mqtt_habilitado) {
      throw new BadRequestException(
        `Equipamento ${equipamento.nome} esta com mqtt_habilitado=false`,
      );
    }
    const baseTopico = equipamento.topico_mqtt?.trim();
    if (!baseTopico) {
      throw new BadRequestException(
        `Equipamento ${equipamento.nome} nao tem topico_mqtt configurado`,
      );
    }
    // Modo SIMULACAO/LAB: publica em TESTE/<topico>/cmd (onde o firmware de
    // simulacao escuta) em vez do topico real. Testa o pipeline de comando ponta
    // a ponta (backend -> MQTT -> TON-sim -> aciona rele -> ack) sem tocar o
    // equipamento de producao. Ack volta em TESTE/<topico>/cmd/ack.
    // Com dto.testMac (remap de bancada), reescreve .../satellite/<MAC> pro MAC do
    // board de bancada — roteia pro board físico de teste sem tocar no cadastro.
    const topico = dto.sim
      ? `TESTE/${this.remapSatelliteMac(baseTopico, dto.testMac)}`
      : baseTopico;

    if (!this.mqtt.isConnected()) {
      throw new ServiceUnavailableException(
        'Broker MQTT nao conectado no momento',
      );
    }

    const cmdTexto = (typeof dto.cmd === 'string' ? dto.cmd : JSON.stringify(dto.cmd)).slice(0, 200);
    const trilha = {
      equipamentoId: trimmedId,
      comandoTecnico: `${dto.sim ? 'SIM ' : ''}${cmdTexto}`,
      comandoSemantico: `${equipamento.nome} · ${cmdTexto}`,
    };
    const startedAt = Date.now();
    let ack;
    try {
      ack = await this.mqtt.publishCommand(topico, dto.cmd);
    } catch (err) {
      // publishCommand rejeita apos esgotar maxAttempts (default 3 x 5s = 15s).
      // Este eh o caminho de timeout — TON offline ou MQTT engasgado.
      const message = err instanceof Error ? err.message : 'Erro desconhecido';
      this.logger.warn(
        `[cmd] timeout/erro publish para equipamento ${equipamento.nome} (${trimmedId}): ${message}`,
      );
      await this.registrarComando(
        { ...trilha, mensagem: `${trilha.comandoSemantico}: sem resposta da TON (${message})`, status: 'timeout', severidade: 'ERROR', latencyMs: Date.now() - startedAt },
        user,
        cliente,
      );
      throw new GatewayTimeoutException(
        `TON nao respondeu ao comando dentro do timeout (${message})`,
      );
    }

    const latency_ms = Date.now() - startedAt;

    if (ack.status === 'error') {
      // TON respondeu com erro semantico (comando invalido, recusado, etc).
      // 502 sinaliza que o gateway downstream (TON) recusou.
      this.logger.warn(
        `[cmd] equipamento ${equipamento.nome} (${trimmedId}) recusou comando: ${ack.msg} (latency=${latency_ms}ms)`,
      );
      await this.registrarComando(
        { ...trilha, mensagem: `${trilha.comandoSemantico}: ${txtRecusaTon(ack.msg)}`, status: 'error', severidade: 'ERROR', cmdId: ack.cmd_id, latencyMs: latency_ms },
        user,
        cliente,
      );
      throw new BadGatewayException({
        message: `${txtRecusaTon(ack.msg, true)}`,
        cmd_id: ack.cmd_id,
        latency_ms,
      });
    }

    // status 'ok' ou 'duplicate' — tratamos ambos como sucesso.
    this.logger.log(
      `[cmd] equipamento ${equipamento.nome} (${trimmedId}) ack=${ack.status} (latency=${latency_ms}ms)`,
    );
    await this.registrarComando(
      { ...trilha, mensagem: trilha.comandoSemantico, status: ack.status, severidade: ack.status === 'ok' ? 'INFO' : 'WARN', cmdId: ack.cmd_id, latencyMs: latency_ms },
      user,
      cliente,
    );

    return {
      cmd_id: ack.cmd_id,
      status: ack.status,
      msg: ack.msg,
      ts: ack.ts,
      latency_ms,
    };
  }

  // ============================================================================
  // ACIONAR PONTO — resolve mapeamento ton_bo e executa pulso
  // ============================================================================

  /**
   * Aciona um ponto de tipo `comando` de um equipamento alvo.
   *
   * Resolve via `ton_bo`: qual TON controla aquele ponto, em qual BO (rele),
   * com qual `pulso_ms`. Publica:
   *   `r{N} on`  (com ack via publishCommand — confirma TON online)
   *   wait pulso_ms
   *   `r{N} off` (fire-and-forget via mqtt.publish — pulso deterministico)
   *
   * Erros mapeados para HTTP:
   *   - 404: equipamento ou ponto nao encontrado
   *   - 400: equipamento sem automacao, ponto nao eh comando/inativo, sem mapeamento ton_bo, TON sem topico_mqtt
   *   - 503: broker MQTT desconectado
   *   - 502: TON respondeu erro
   *   - 504: TON nao respondeu (timeout)
   */
  async acionarPonto(
    equipamentoId: string,
    pontoId: string,
    user?: Autor,
    sim = false,
    testMac?: string,
    cliente?: ClienteInfo,
    ligar?: boolean,
    /** Chamado pela sequência do pivô já autorizada (travaLigar): a chave Remoto não interrompe o que está em curso. */
    daSequenciaPivo = false,
  ): Promise<AcionarPontoResultDto> {
    const eqId = equipamentoId.trim();
    const pId = pontoId.trim();
    if (user) await this.scopeService.assertEntityInScope('equipamento', eqId, user);

    // 1. Equipamento + ponto
    const equipamento = await this.prisma.equipamentos.findFirst({
      where: { id: eqId, deleted_at: null },
      select: {
        id: true,
        nome: true,
        automacao: true,
        tipo_equipamento: true,
        tipo_equipamento_rel: { select: { codigo: true } },
      },
    });
    if (!equipamento) {
      throw new NotFoundException(`Equipamento ${eqId} nao encontrado`);
    }
    if (!equipamento.automacao) {
      throw new BadRequestException(
        `Equipamento "${equipamento.nome}" nao tem automacao habilitada.`,
      );
    }

    // Bomba de combustível é AUTÔNOMA: seus BO/BI são mapeados (Configurar BOs) só
    // pra o firmware saber a FIAÇÃO (relé X = Ligar) — NÃO são botões manuais. O
    // acionamento real é da máquina de estados (RFID/regras/nível). Bloqueia o
    // disparo manual na OPERAÇÃO; o painel de bancada (sim=true) pode, pra testar o
    // relé sem a lógica. Detecta por código do tipo OU pela string (nasce das duas
    // formas: /rapido não seta a string; ensureBombaEquipamentos seta).
    const codigoTipo = String(
      equipamento.tipo_equipamento_rel?.codigo ??
        equipamento.tipo_equipamento ??
        '',
    ).toUpperCase();
    // Só a bomba de COMBUSTÍVEL: a motobomba do pivô (bombeamento) é comandável.
    // Medidor (inclusive o da concessionária) não recebe comando de ninguém (6.2).
    if (ehMedidor(codigoTipo) && !sim) {
      throw new BadRequestException(`"${equipamento.nome}" é um medidor: não recebe comando.`);
    }
    if (/BOMBA_?COMBUST/.test(codigoTipo) && !sim) {
      throw new BadRequestException(
        `"${equipamento.nome}" é uma bomba autônoma — o relé é acionado pela lógica (RFID/regras/nível), não por comando manual. Use o painel de bancada (🧪) para testar o relé.`,
      );
    }

    const ponto = await this.prisma.equipamento_pontos.findFirst({
      where: { id: pId, equipamento_id: eqId, deleted_at: null },
      select: { id: true, tipo: true, nome: true, ativo: true },
    });
    if (!ponto) {
      throw new NotFoundException(
        `Ponto ${pId} nao encontrado no equipamento ${equipamento.nome}`,
      );
    }
    if (ponto.tipo !== 'comando') {
      throw new BadRequestException(
        `Ponto "${ponto.nome}" eh tipo "${ponto.tipo}" — apenas pontos de tipo 'comando' podem ser acionados.`,
      );
    }
    if (!ponto.ativo) {
      throw new BadRequestException(`Ponto "${ponto.nome}" esta inativo.`);
    }

    // 1b. Restrições do app NexON v2: permissão por instalação, janela do
    // operador e bloqueio de ponta do pivô. Bancada (sim) não passa por aqui.
    // Bloqueio → 403 com error.code e linha 'bloqueado' na trilha.
    if (!sim) {
      const bloqueio = await this.verificarRestricoes(eqId, ponto.nome, user, !daSequenciaPivo);
      if (bloqueio) {
        await this.registrarComando(
          {
            equipamentoId: eqId,
            mensagem: bloqueio.message,
            status: 'bloqueado',
            severidade: 'WARN',
            comandoTecnico: bloqueio.code,
            comandoSemantico: `${equipamento.nome} · ${ponto.nome}`,
          },
          user,
          cliente,
        );
        throw new ForbiddenException({ message: bloqueio.message, code: bloqueio.code });
      }
    }

    const rele = await this.resolveReleBo(pId);

    // 1c. Intertravamento do disjuntor/relé de proteção (NEXON-217): Reset remoto bloqueado até a
    // validação, reset nunca em saída de fechamento e Fechar só com o relé normal. Na bancada (sim)
    // só vale o mapeamento suspeito: é lá que o reset é validado com o relé em trip.
    const trava = await this.verificarIntertravamento(eqId, codigoTipo, pId, ponto.nome, !!rele, rele?.relayEquipId ?? null);
    if (trava && (!sim || trava.code === 'RELE_MAPEAMENTO_SUSPEITO')) {
      this.logger.warn(`[acionar-ponto] ${equipamento.nome} · ${ponto.nome} BLOQUEADO ${trava.code} user=${user?.id ?? '-'}`);
      await this.registrarComando(
        {
          equipamentoId: eqId,
          mensagem: `${equipamento.nome} · ${ponto.nome}: ${trava.message}`,
          status: 'bloqueado',
          severidade: 'WARN',
          comandoTecnico: trava.code,
          comandoSemantico: `${equipamento.nome} · ${ponto.nome}`,
        },
        user,
        cliente,
      );
      throw new ForbiddenException({ message: trava.message, code: trava.code });
    }

    // 2-relé. Se o ponto está mapeado como BO de um RELÉ (io_config nos props do
    // componente IoT), o comando vai por MODBUS: a TON gateway recebe
    // {"device":relé,"cmd":X} e escreve o coil (func 0x05, do catálogo). Write único
    // (sem pulso ON/OFF). Se não houver mapeamento de relé, cai no fluxo ton_bo abaixo.
    if (rele) {
      if (!this.mqtt.isConnected()) {
        throw new ServiceUnavailableException('Broker MQTT nao conectado no momento.');
      }
      const topicoRele = sim
        ? `TESTE/${this.remapSatelliteMac(rele.tonTopico, testMac)}`
        : rele.tonTopico;
      const comandoSemanticoR = `${equipamento.nome} · ${ponto.nome}`;
      const cmdTecnicoR = `modbus ${rele.relayName}${rele.relayAddr ? `@${rele.relayAddr}` : ""}/${rele.cmdId}`;
      const startedAtR = Date.now();
      // addr: endereço Modbus do device — o firmware novo casa nome+endereço (dois "Inversor"
      // no mesmo barramento); o firmware antigo ignora o campo e segue casando só o nome.
      const payload = JSON.stringify({
        device: rele.relayName,
        ...(rele.relayAddr ? { addr: rele.relayAddr } : {}),
        cmd: rele.cmdId,
      });
      let ackR;
      try {
        ackR = await this.mqtt.publishCommand(topicoRele, payload);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Erro desconhecido';
        this.logger.warn(
          `[acionar-ponto] timeout TON ${rele.tonNome} rele cmd=${cmdTecnicoR}: ${message}`,
        );
        await this.registrarComando(
          { equipamentoId: eqId, mensagem: `${comandoSemanticoR}: sem resposta da TON (${message})`, status: 'timeout', severidade: 'ERROR', latencyMs: Date.now() - startedAtR, comandoTecnico: cmdTecnicoR, comandoSemantico: comandoSemanticoR },
          user,
          cliente,
        );
        throw new GatewayTimeoutException(
          `TON "${rele.tonNome}" nao respondeu ao comando ${cmdTecnicoR} dentro do timeout.`,
        );
      }
      const latencyR = Date.now() - startedAtR;
      if (ackR.status === 'error') {
        await this.registrarComando(
          { equipamentoId: eqId, mensagem: `${comandoSemanticoR}: relé recusou (${ackR.msg})`, status: 'error', severidade: 'ERROR', cmdId: ackR.cmd_id, latencyMs: latencyR, comandoTecnico: cmdTecnicoR, comandoSemantico: comandoSemanticoR },
          user,
          cliente,
        );
        throw new BadGatewayException({
          message: `Relé recusou o comando: ${ackR.msg}`,
          cmd_id: ackR.cmd_id,
          latency_ms: latencyR,
        });
      }
      this.logger.log(
        `[acionar-ponto] ${comandoSemanticoR} -> RELÉ ${rele.relayName}/${rele.cmdId} via TON ${rele.tonNome} status=${ackR.status} latency=${latencyR}ms`,
      );
      await this.registrarComando(
        {
          equipamentoId: eqId,
          mensagem: `${comandoSemanticoR} (${cmdTecnicoR})`,
          severidade: ackR.status === 'ok' ? 'INFO' : 'WARN',
          cmdId: ackR.cmd_id,
          status: ackR.status,
          latencyMs: latencyR,
          comandoTecnico: cmdTecnicoR,
          comandoSemantico: comandoSemanticoR,
        },
        user,
        cliente,
      );
      return {
        cmd_id: ackR.cmd_id,
        status: ackR.status,
        msg: ackR.msg,
        latency_ms: latencyR,
        pulso_ms: 0,
        comando_tecnico: cmdTecnicoR,
        comando_semantico: comandoSemanticoR,
        bo_numero: 0,
      };
    }

    // 2. Mapeamento ton_bo ativo
    // Fase 5 (FLIP): iot_vinculos é a fonte primária do vínculo ponto→BO. O ton_bo
    // vira FALLBACK (se o espelho estiver vazio) + fonte do id pro audit. Loga
    // divergência. Reversível: preferir `boOld` a `vin` volta ao comportamento antigo.
    const boOld = await this.prisma.ton_bo.findFirst({
      where: { equipamento_ponto_id: pId, ativo: true, deleted_at: null },
      select: { id: true, ton_id: true, bo_numero: true, pulso_ms: true },
    });
    const vin = await this.mirror.lookupTonBo(pId);
    if (vin && boOld && (vin.ton_id !== boOld.ton_id.trim() || vin.canal !== boOld.bo_numero)) {
      this.mirror.divergiu('flip/ton_bo', { ton: boOld.ton_id.trim(), canal: boOld.bo_numero }, vin);
    }
    const bo = vin
      ? { id: boOld?.id ?? null, ton_id: vin.ton_id, bo_numero: vin.canal, pulso_ms: vin.pulso_ms ?? boOld?.pulso_ms ?? 500 }
      : boOld
        ? { id: boOld.id, ton_id: boOld.ton_id.trim(), bo_numero: boOld.bo_numero, pulso_ms: boOld.pulso_ms }
        : null;
    if (!bo) {
      throw new BadRequestException(
        `Ponto "${ponto.nome}" nao esta mapeado em nenhum BO ativo de TON. ` +
          `Configure na Topologia (modal da TON -> Configurar BOs).`,
      );
    }

    // 3. TON (equipamento controlador)
    const ton = await this.prisma.equipamentos.findFirst({
      where: { id: bo.ton_id, deleted_at: null },
      select: {
        id: true,
        nome: true,
        topico_mqtt: true,
        mqtt_habilitado: true,
      },
    });
    if (!ton) {
      throw new BadRequestException(
        `TON do mapeamento (${bo.ton_id}) nao encontrada ou foi removida.`,
      );
    }
    // SIM/bancada NÃO depende do tópico de PRODUÇÃO nem de mqtt_habilitado — o pulso vai
    // pra TESTE/<base>/cmd (firmware de simulação). Esse flag/tópico de produção é resquício
    // de quando criar TON no unifilar exigia tópico; ele só faz sentido pro comando REAL.
    if (!sim && !ton.mqtt_habilitado) {
      throw new BadRequestException(
        `A TON "${ton.nome}" ainda não tem Tópico Base: na Topologia, abra a ${ton.nome}, preencha o "Tópico Base", salve o diagrama e grave o firmware nela.`,
      );
    }
    // Base do tópico: em produção usa o topico_mqtt; em SIM, se não houver tópico, usa o
    // NOME da TON — que é o que o firmware 🧪 escuta (gerador: `TESTE/${topicBase||name}`).
    const baseTopico = ton.topico_mqtt?.trim() || (sim ? ton.nome?.trim() : '');
    if (!baseTopico) {
      throw new BadRequestException(
        `A TON "${ton.nome}" ainda não tem Tópico Base: na Topologia, abra a ${ton.nome}, preencha o "Tópico Base", salve o diagrama e grave o firmware nela.`,
      );
    }
    // Modo SIMULAÇÃO/LAB: o pulso ON->OFF vai pra TESTE/<base>/cmd (firmware de
    // simulação), não pro tópico real — testa o pipeline sem tocar produção.
    // Com testMac (remap de bancada), reescreve o segmento .../satellite/<MAC> pro
    // MAC do board de bancada antes do prefixo TESTE/ — roteia pro board físico de
    // teste sem tocar no cadastro. MAC distinto do de campo => nunca aciona o real.
    const topico = sim
      ? `TESTE/${this.remapSatelliteMac(baseTopico, testMac)}`
      : baseTopico;

    // 4. Broker MQTT online
    if (!this.mqtt.isConnected()) {
      throw new ServiceUnavailableException('Broker MQTT nao conectado no momento.');
    }

    // pulso_ms = 0: saída ON/OFF (alto permanente) — liga ou desliga, sem pulso.
    const onOff = bo.pulso_ms === 0;
    if (onOff && typeof ligar !== 'boolean') {
      throw new BadRequestException(`"${ponto.nome}" é uma saída ON/OFF: escolha Ligar ou Desligar.`);
    }
    const cmdOn = onOff ? `r${bo.bo_numero} ${ligar ? 'on' : 'off'}` : `r${bo.bo_numero} pulse ${bo.pulso_ms}`;
    const comandoSemantico = `${equipamento.nome} · ${ponto.nome}${onOff ? (ligar ? ' ON' : ' OFF') : ''}`;
    const startedAt = Date.now();

    // 5. Pulso com ack — na TON (rN pulse) ou, firmware antigo, on/off pelo backend.
    //    ON/OFF: um comando só (rN on | rN off), com ack.
    let ack;
    let tecnico = cmdOn;
    try {
      const pr = onOff
        ? { ack: await this.publicarOnOff(topico, cmdOn), tecnico: cmdOn }
        : await this.pulsoRele(topico, bo.bo_numero, bo.pulso_ms);
      ack = pr.ack;
      tecnico = pr.tecnico;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro desconhecido';
      this.logger.warn(
        `[acionar-ponto] timeout TON ${ton.nome} (${ton.id}) cmd=${cmdOn}: ${message}`,
      );
      await this.registrarComando(
        { equipamentoId: eqId, mensagem: `${comandoSemantico}: sem resposta da TON (${message})`, status: 'timeout', severidade: 'ERROR', latencyMs: Date.now() - startedAt, tonId: ton.id, tonBoId: bo.id, comandoTecnico: cmdOn, comandoSemantico },
        user,
        cliente,
      );
      throw new GatewayTimeoutException(
        `TON "${ton.nome}" nao respondeu ao comando ${cmdOn} dentro do timeout.`,
      );
    }

    const latency_ms = Date.now() - startedAt;

    if (ack.status === 'error') {
      this.logger.warn(
        `[acionar-ponto] TON ${ton.nome} recusou cmd=${cmdOn}: ${ack.msg} (latency=${latency_ms}ms)`,
      );
      await this.registrarComando(
        { equipamentoId: eqId, mensagem: `${comandoSemantico}: ${txtRecusaTon(ack.msg)}`, status: 'error', severidade: 'ERROR', cmdId: ack.cmd_id, latencyMs: latency_ms, tonId: ton.id, tonBoId: bo.id, comandoTecnico: tecnico, comandoSemantico },
        user,
        cliente,
      );
      throw new BadGatewayException({
        message: `${txtRecusaTon(ack.msg, true)}`,
        cmd_id: ack.cmd_id,
        latency_ms,
      });
    }

    this.logger.log(
      `[acionar-ponto] ${comandoSemantico} -> TON ${ton.nome} ${tecnico} status=${ack.status} latency=${latency_ms}ms`,
    );

    // Audit log polivalente em logs_mqtt (tipo='comando').
    // Falha de log nao impacta o retorno — operacao ja foi executada.
    await this.registrarComando(
      {
        equipamentoId: eqId,
        mensagem: `${comandoSemantico} (${tecnico})`,
        severidade: ack.status === 'ok' ? 'INFO' : 'WARN',
        cmdId: ack.cmd_id,
        status: ack.status,
        latencyMs: latency_ms,
        tonId: ton.id,
        tonBoId: bo.id,
        comandoTecnico: tecnico,
        comandoSemantico,
      },
      user,
      cliente,
    );

    return {
      cmd_id: ack.cmd_id,
      status: ack.status,
      msg: ack.msg,
      latency_ms,
      pulso_ms: bo.pulso_ms,
      comando_tecnico: tecnico,
      comando_semantico: comandoSemantico,
      bo_numero: bo.bo_numero,
    };
  }

  /**
   * Aciona uma BO de TON SEM ponto de comando — usado pelo bombeamento do pivô, que é
   * configuração do pivô (pivo_config.bombeamento), não ponto em ton_bo (ton_bo é
   * UNIQUE por BO e uma bomba pode servir vários pivôs).
   *   modo 'pulso'  → r{N} on (ack) → pulsoMs → r{N} off
   *   modo 'liga'   → r{N} on (ack) e fica (bomba em contato mantido)
   *   modo 'desliga'→ r{N} off (ack)
   * Passa pelas mesmas restrições do acionar (permissão na instalação, janela do
   * operador, bloqueio de ponta do pivô — "Ligar bomba" conta como partida) e grava
   * a trilha no equipamento do pivô.
   */
  async acionarBoDireto(
    p: { equipamentoId: string; tonId: string; bo: number; modo: 'pulso' | 'liga' | 'desliga'; pulsoMs?: number; rotulo: string },
    user?: Autor,
    cliente?: ClienteInfo,
  ): Promise<{ status: string; latency_ms: number }> {
    const eqId = p.equipamentoId.trim();
    const bo = Math.trunc(Number(p.bo));
    if (!(bo >= 1 && bo <= 16)) throw new BadRequestException(`BO inválida: ${p.bo}`);
    const eq = await this.prisma.equipamentos.findFirst({ where: { id: eqId, deleted_at: null }, select: { nome: true } });
    if (!eq) throw new NotFoundException(`Equipamento ${eqId} nao encontrado`);
    const semantico = `${eq.nome} · ${p.rotulo}`;

    const bloqueio = await this.verificarRestricoes(eqId, p.rotulo, user);
    if (bloqueio) {
      await this.registrarComando(
        { equipamentoId: eqId, mensagem: bloqueio.message, status: 'bloqueado', severidade: 'WARN', comandoTecnico: bloqueio.code, comandoSemantico: semantico },
        user, cliente,
      );
      throw new ForbiddenException({ message: bloqueio.message, code: bloqueio.code });
    }

    const ton = await this.prisma.equipamentos.findFirst({
      where: { id: p.tonId.trim(), deleted_at: null },
      select: { id: true, nome: true, topico_mqtt: true },
    });
    if (!ton) throw new BadRequestException(`TON do bombeamento (${p.tonId}) não encontrada ou removida.`);
    const topico = ton.topico_mqtt?.trim();
    if (!topico) throw new BadRequestException(`A TON "${ton.nome}" não tem Tópico Base.`);
    if (!this.mqtt.isConnected()) throw new ServiceUnavailableException('Broker MQTT nao conectado no momento.');

    const pulsoMs = Math.max(100, Math.min(10000, Number(p.pulsoMs) || 1000));
    const cmd = p.modo === 'desliga' ? `r${bo} off` : p.modo === 'pulso' ? `r${bo} pulse ${pulsoMs}` : `r${bo} on`;
    const t0 = Date.now();
    let ack;
    let tecnico = cmd;
    try {
      if (p.modo === 'pulso') {
        const pr = await this.pulsoRele(topico, bo, pulsoMs);
        ack = pr.ack;
        tecnico = pr.tecnico;
      } else {
        ack = await this.publicarOnOff(topico, cmd);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro desconhecido';
      await this.registrarComando(
        { equipamentoId: eqId, mensagem: `${semantico}: sem resposta da TON ${ton.nome} (${msg})`, status: 'timeout', severidade: 'ERROR', latencyMs: Date.now() - t0, tonId: ton.id, comandoTecnico: cmd, comandoSemantico: semantico },
        user, cliente,
      );
      throw new GatewayTimeoutException(`TON "${ton.nome}" nao respondeu ao comando ${cmd} dentro do timeout.`);
    }
    const latency_ms = Date.now() - t0;
    if (ack.status === 'error') {
      await this.registrarComando(
        { equipamentoId: eqId, mensagem: `${semantico}: ${txtRecusaTon(ack.msg)}`, status: 'error', severidade: 'ERROR', cmdId: ack.cmd_id, latencyMs: latency_ms, tonId: ton.id, comandoTecnico: tecnico, comandoSemantico: semantico },
        user, cliente,
      );
      throw new BadGatewayException({ message: `${txtRecusaTon(ack.msg, true)}`, cmd_id: ack.cmd_id, latency_ms });
    }
    await this.registrarComando(
      { equipamentoId: eqId, mensagem: `${semantico} (${tecnico} @ ${ton.nome})`, status: ack.status, severidade: ack.status === 'ok' ? 'INFO' : 'WARN', cmdId: ack.cmd_id, latencyMs: latency_ms, tonId: ton.id, comandoTecnico: tecnico, comandoSemantico: semantico },
      user, cliente,
    );
    return { status: ack.status, latency_ms };
  }

  /**
   * ON/OFF (rN on|off — idempotente). Satélite LoRa: o ack às vezes colide no rádio com o repasse das
   * outras TONs (a TON aplicou, a mestre não ouviu) → lora_no_ack; repetir é seguro (10/12/2026, Pivô 11).
   * Pulso NÃO passa aqui: repetir um pulso que a TON já aplicou alternaria de novo (ex.: canhão).
   */
  private async publicarOnOff(topico: string, cmd: string): Promise<CmdAckResult> {
    const sat = topico.includes('/satellite/');
    const opcoes = sat ? { timeoutMs: 15000, maxAttempts: 2 } : {};
    let ack = await this.mqtt.publishCommand(topico, cmd, opcoes);
    if (sat && ack.status === 'error' && String(ack.msg ?? '') === 'lora_no_ack') {
      this.logger.warn(`[cmd] ${cmd} @ ${topico}: lora_no_ack, repetindo (ON/OFF é idempotente)`);
      ack = await this.mqtt.publishCommand(topico, cmd, opcoes);
    }
    return ack;
  }

  /**
   * Comando de texto para uma TON (ex.: percentímetro "perc 4 597 60 3"), com ack e trilha no
   * equipamento. `ackOk` confere a mensagem do ack: firmware antigo responde "unknown_cmd"
   * (erro) ou algo diferente — sem casar, é falha (não segue achando que a TON aplicou).
   */
  async comandoTon(
    p: {
      equipamentoId: string; tonId: string; cmd: string; rotulo: string; ackOk?: RegExp; silencioso?: boolean;
      /** Satélite LoRa: `tentativas` envios a cada `intervaloMs` + `esperaFinalMs` antes de dar "sem resposta"; e
       *  aceita o estado publicado pela TON (`confirmar`) como confirmação mesmo sem o ack (16/12, Pivô 11). */
      janela?: { tentativas?: number; intervaloMs?: number; esperaFinalMs?: number; confirmar?: () => boolean };
    },
    user?: Autor,
    cliente?: ClienteInfo,
  ): Promise<{ status: string; msg: string; latency_ms: number }> {
    const eqId = p.equipamentoId.trim();
    const eq = await this.prisma.equipamentos.findFirst({ where: { id: eqId, deleted_at: null }, select: { nome: true } });
    if (!eq) throw new NotFoundException(`Equipamento ${eqId} nao encontrado`);
    const semantico = `${eq.nome} · ${p.rotulo}`;
    const ton = await this.prisma.equipamentos.findFirst({
      where: { id: p.tonId.trim(), deleted_at: null },
      select: { id: true, nome: true, topico_mqtt: true },
    });
    if (!ton) throw new BadRequestException(`TON (${p.tonId}) não encontrada ou removida.`);
    const topico = ton.topico_mqtt?.trim();
    if (!topico) throw new BadRequestException(`A TON "${ton.nome}" não tem Tópico Base.`);
    if (!this.mqtt.isConnected()) throw new ServiceUnavailableException('Broker MQTT nao conectado no momento.');

    // Satélite LoRa: o comando passa pelo gateway, que já repete 3x no rádio (~12 s até dar
    // lora_no_ack). Reenviar pelo MQTT a cada 5 s fazia a satélite receber CÓPIAS e responder
    // "already_seen" no lugar do resultado (ex.: "pivo encler", 5 leituras seguidas).
    const opcoes = topico.includes('/satellite/') ? { timeoutMs: 15000, maxAttempts: 2 } : {};
    let t0 = Date.now();
    let ack: CmdAckResult;
    try {
      ack = await this.mqtt.publishCommand(topico, p.cmd, opcoes);
      const semAck = (a: CmdAckResult) => a.status === 'error' && String(a.msg ?? '') === 'lora_no_ack';
      if (p.janela && topico.includes('/satellite/') && semAck(ack)) {
        // Janela longa (16/12, pedido do dono): reenvia a cada 30 s até 3 envios (1 min 30) e depois espera
        // mais 1 min olhando o estado publicado pela TON. Só então "sem resposta" (~2 min 30).
        const inicio = t0;
        const tentativas = p.janela.tentativas ?? 3;
        const intervaloMs = p.janela.intervaloMs ?? 30_000;
        const fimMs = inicio + tentativas * intervaloMs + (p.janela.esperaFinalMs ?? 60_000);
        let tentativa = 1;
        let envioEm = inicio;
        while (semAck(ack)) {
          const ultima = tentativa >= tentativas;
          const limite = ultima ? fimMs : envioEm + intervaloMs;
          if (!p.silencioso) await this.registrarComando(
            { equipamentoId: eqId, mensagem: `${semantico}: sem ack pelo LoRa (${tentativa}ª tentativa)${ultima ? ', aguardando o estado da TON' : ', reenviando'}`, status: 'error', severidade: 'WARN', cmdId: ack.cmd_id, latencyMs: Date.now() - inicio, tonId: ton.id, comandoTecnico: p.cmd, comandoSemantico: semantico },
            user, cliente,
          );
          let confirmado = false;
          while (Date.now() < limite) {
            if (p.janela.confirmar?.()) { confirmado = true; break; }
            await new Promise((r) => setTimeout(r, 2000));
          }
          if (confirmado || p.janela.confirmar?.()) {
            ack = { ...ack, status: 'ok', msg: 'confirmado_pelo_estado' } as CmdAckResult;
            break;
          }
          if (ultima) break;
          tentativa += 1;
          envioEm = Date.now();
          // Sem resposta nenhuma do gateway também é "sem ack": segue a janela em vez de abortar.
          ack = await this.mqtt.publishCommand(topico, p.cmd, opcoes)
            .catch(() => ({ ...ack, status: 'error', msg: 'lora_no_ack' }) as CmdAckResult);
        }
        t0 = inicio;
      } else if (ack.status === 'error' && String(ack.msg ?? '') === 'lora_no_ack') {
        // Satélite LoRa: o ack não voltou (rádio ocupado com o relatório das entradas).
        // Comandos de texto (perc) são idempotentes — repetir uma vez é seguro.
        if (!p.silencioso) await this.registrarComando(
          { equipamentoId: eqId, mensagem: `${semantico}: sem ack pelo LoRa, repetindo`, status: 'error', severidade: 'WARN', cmdId: ack.cmd_id, latencyMs: Date.now() - t0, tonId: ton.id, comandoTecnico: p.cmd, comandoSemantico: semantico },
          user, cliente,
        );
        t0 = Date.now();
        ack = await this.mqtt.publishCommand(topico, p.cmd, opcoes);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro desconhecido';
      if (!p.silencioso) await this.registrarComando(
        { equipamentoId: eqId, mensagem: `${semantico}: sem resposta da TON ${ton.nome} (${msg})`, status: 'timeout', severidade: 'ERROR', latencyMs: Date.now() - t0, tonId: ton.id, comandoTecnico: p.cmd, comandoSemantico: semantico },
        user, cliente,
      );
      throw new GatewayTimeoutException(`TON "${ton.nome}" nao respondeu ao comando ${p.cmd} dentro do timeout.`);
    }
    const latency_ms = Date.now() - t0;
    const casou = ack.status === 'duplicate' || String(ack.msg ?? '') === 'confirmado_pelo_estado'
      || (ack.status !== 'error' && (!p.ackOk || p.ackOk.test(String(ack.msg ?? ''))));
    if (!casou) {
      if (!p.silencioso) await this.registrarComando(
        { equipamentoId: eqId, mensagem: `${semantico}: TON não aplicou (${ack.msg || ack.status})`, status: 'error', severidade: 'ERROR', cmdId: ack.cmd_id, latencyMs: latency_ms, tonId: ton.id, comandoTecnico: p.cmd, comandoSemantico: semantico },
        user, cliente,
      );
      // lora_no_ack = rádio, não firmware: não manda regravar a TON à toa.
      const motivo = String(ack.msg ?? '') === 'lora_no_ack'
        ? `lora_no_ack (a TON satélite não respondeu pelo rádio LoRa${p.janela ? ` em ${Math.round((Date.now() - t0) / 1000)} s de tentativas` : ', nem na 2ª tentativa'})`
        : `${ack.msg || ack.status} (firmware sem suporte? regrave a TON)`;
      throw new BadGatewayException({ message: `TON não aplicou "${p.cmd}": ${motivo}`, cmd_id: ack.cmd_id, latency_ms });
    }
    // silencioso: consulta de estado (ex.: "pivo status" a cada poucos segundos) não vai pro registro.
    if (!p.silencioso) await this.registrarComando(
      { equipamentoId: eqId, mensagem: `${semantico} (${p.cmd} @ ${ton.nome})`, status: ack.status, severidade: 'INFO', cmdId: ack.cmd_id, latencyMs: latency_ms, tonId: ton.id, comandoTecnico: p.cmd, comandoSemantico: semantico },
      user, cliente,
    );
    return { status: ack.status, msg: String(ack.msg ?? ''), latency_ms };
  }

  /** Estado de uma entrada (BI, 1-based) de uma TON, como chegou em <base>/inputs. null = sem leitura. */
  async lerEntradaTon(tonId: string, bi: number): Promise<{ valor: 0 | 1 | null; updated_at: Date | null }> {
    const rows = await this.prisma.$queryRaw<Array<{ inputs: any; updated_at: Date }>>`
      SELECT inputs, updated_at FROM equipamento_io_estado WHERE equipamento_id = ${tonId.trim()}::bpchar LIMIT 1`;
    const r = rows[0];
    const v = r?.inputs?.[`d${Math.trunc(bi)}`];
    return { valor: v === undefined || v === null ? null : v ? 1 : 0, updated_at: r?.updated_at ?? null };
  }

  /**
   * Grava a linha da trilha de comando (logs_mqtt tipo='comando') com autor
   * (usuario_id) e aparelho (dispositivo, headers X-Client-*). dispositivo fica
   * fora do schema Prisma → UPDATE raw à parte, tolerante à coluna ausente.
   * Nunca lança: o comando já foi (ou não) executado.
   */
  private async registrarComando(r: RegistroComando, user?: Autor, cliente?: ClienteInfo): Promise<void> {
    try {
      const log = await this.prisma.logs_mqtt.create({
        data: {
          tipo: 'comando',
          equipamento_id: r.equipamentoId,
          mensagem: r.mensagem.slice(0, 500),
          severidade: r.severidade,
          status: r.status.slice(0, 20),
          cmd_id: r.cmdId ?? null,
          latency_ms: r.latencyMs ?? null,
          usuario_id: user?.id?.trim() || null,
          ton_id: r.tonId ?? null,
          ton_bo_id: r.tonBoId ?? null,
          comando_tecnico: r.comandoTecnico?.slice(0, 255) ?? null,
          comando_semantico: r.comandoSemantico?.slice(0, 255) ?? null,
        },
        select: { id: true },
      });
      if (cliente?.dispositivo) {
        await this.prisma.$executeRaw`
          UPDATE logs_mqtt SET dispositivo = ${cliente.dispositivo} WHERE id = ${log.id}::bpchar`.catch((e) =>
          this.logger.warn(`[trilha] dispositivo não gravado (SQL da trilha aplicado?): ${(e as Error).message}`),
        );
      }
    } catch (logErr) {
      this.logger.warn(`[trilha] falha ao persistir comando em logs_mqtt: ${(logErr as Error).message}`);
    }
  }

  /**
   * Intertravamento do disjuntor/relé (NEXON-217, regra em intertravamento-rele.ts): carrega o
   * mapeamento dos pontos do equipamento (modbus_bo/ton_bo), a última leitura do relé e a liberação
   * do reset remoto (env RELE_RESET_REMOTO_BLOQUEADO). Falha ao ler = trava (o lado seguro).
   */
  private async verificarIntertravamento(
    eqId: string,
    codigoTipo: string,
    pontoId: string,
    nomePonto: string,
    /** Ponto mapeado num relé (resolveReleBo), mesmo sem o equipamento do relé identificado. */
    pontoNoRele: boolean,
    relayEquipIdDoPonto: string | null,
  ): Promise<BloqueioIntertravamento | null> {
    const ehDj = /DISJUNTOR/.test(codigoTipo);
    if (!ehDj && !pontoNoRele) return null;
    // Só reset e fechar passam pelas travas (Abrir e outros só pelo mapeamento suspeito).
    let saidas: Array<{ ponto_id: string; nome: string; fonte_tipo: string; fonte: string; saida: string | null; bo_id: string | null }> = [];
    try {
      saidas = await this.prisma.$queryRaw<typeof saidas>`
        SELECT TRIM(p.id) AS ponto_id, p.nome, v.fonte_tipo, TRIM(v.fonte_equipamento_id) AS fonte,
               COALESCE(v.canal::text, v.params->>'coil') AS saida, v.params->>'bo_id' AS bo_id
        FROM iot_vinculos v JOIN equipamento_pontos p ON p.id = v.equipamento_ponto_id
        WHERE p.equipamento_id = ${eqId}::bpchar AND p.deleted_at IS NULL AND v.deleted_at IS NULL
          AND v.fonte_tipo IN ('modbus_bo', 'ton_bo', 'modbus_bi', 'modbus_ai')
        UNION ALL
        SELECT TRIM(p.id), p.nome, 'ton_bo', TRIM(b.ton_id), b.bo_numero::text, NULL
        FROM ton_bo b JOIN equipamento_pontos p ON p.id = b.equipamento_ponto_id
        WHERE p.equipamento_id = ${eqId}::bpchar AND p.deleted_at IS NULL AND b.deleted_at IS NULL AND b.ativo`;
    } catch (e) {
      this.logger.error(`[intertravamento] mapeamento não lido (${eqId}): ${(e as Error).message}`);
      if (ehReset(nomePonto) || ehFechar(nomePonto)) {
        return { code: 'FECHAR_SEM_LEITURA_RELE', message: 'Não foi possível conferir o intertravamento do disjuntor. Comando bloqueado; tente de novo.' };
      }
      return null;
    }
    const saidaDe = (r: (typeof saidas)[number]) => (r.saida != null && /_bo$/.test(r.fonte_tipo) ? `${r.fonte_tipo}:${r.fonte}:${r.saida}` : null);
    const meus = saidas.filter((r) => r.ponto_id === pontoId && /_bo$/.test(r.fonte_tipo));
    const meu = meus.find((r) => r.fonte_tipo === 'modbus_bo') ?? meus[0];
    const coilsFechar = saidas
      .filter((r) => r.ponto_id !== pontoId && (ehFechar(r.nome) || ehFechar(r.bo_id)))
      .map(saidaDe)
      .filter((x): x is string => !!x);
    // Relé do próprio ponto; senão o único relé ligado ao DJ. Mais de um candidato = não sabe qual ler.
    const candidatos = [...new Set(saidas.filter((r) => r.fonte_tipo.startsWith('modbus_')).map((r) => r.fonte))];
    const relayEquipId =
      relayEquipIdDoPonto ?? (meu?.fonte_tipo === 'modbus_bo' ? meu.fonte : candidatos.length === 1 ? candidatos[0] : null);
    const temRele = pontoNoRele || candidatos.length > 0;

    // undefined = DJ sem relé nenhum (segue as travas de antes); null = tem relé mas não deu para ler → trava.
    let leitura: { dados: Record<string, unknown>; em: Date } | null | undefined = temRele ? null : undefined;
    if (relayEquipId && ehFechar(nomePonto)) {
      const mem = this.mqtt.ultimaLeitura(relayEquipId);
      const rows = await this.prisma.$queryRaw<Array<{ dados: Record<string, unknown>; em: Date }>>`
        SELECT dados, timestamp_dados AS em FROM equipamentos_dados
        WHERE equipamento_id = ${relayEquipId}::bpchar ORDER BY timestamp_dados DESC LIMIT 1`.catch(() => []);
      const db = rows[0] ?? null;
      leitura = mem && (!db || mem.em >= db.em) ? mem : db;
    }

    return avaliarIntertravamento({
      nomePonto,
      boId: meu?.bo_id ?? null,
      coil: meu ? saidaDe(meu) : null,
      coilsFechar,
      ehDisjuntorOuRele: true,
      resetLiberado: resetRemotoLiberado(eqId, [relayEquipId]),
      protecaoLiberada: fecharComProtecaoLiberado(eqId),
      leitura,
      agora: new Date(),
    });
  }

  /**
   * Carrega o contexto e avalia as restrições do acionar. Tabelas/colunas do SQL
   * v2 ausentes → sem restrição (comportamento v1).
   */
  private async verificarRestricoes(equipamentoId: string, nomePonto: string, user?: Autor, checarRemoto = false) {
    const userId = user?.id?.trim();
    let comandarNaUnidade: boolean | null = null;
    let janelaOperador: unknown = null;
    let bloqueioPonta: any = null;

    // Admin, analistas e proprietário não passam pela permissão por instalação
    // (legado; a tabela nem existe em produção). Operador: recorte por equipamento
    // liberado, já checado no assertEntityInScope (NEXON-20, 6.2).
    if (userId && sujeitoPermissaoPorUnidade(papelCanonico(user?.role))) {
      try {
        const rows = await this.prisma.$queryRaw<Array<{ linhas: number; comandar: boolean | null }>>`
          SELECT
            (SELECT COUNT(*) FROM usuario_unidade_permissoes WHERE usuario_id = ${userId}::bpchar)::int AS linhas,
            (SELECT up.comandar FROM usuario_unidade_permissoes up
               JOIN equipamentos e ON e.id = ${equipamentoId}::bpchar
               LEFT JOIN equipamentos pai ON pai.id = e.equipamento_pai_id
              WHERE up.usuario_id = ${userId}::bpchar
                AND up.unidade_id = COALESCE(e.unidade_id, pai.unidade_id)
              LIMIT 1) AS comandar`;
        const r = rows[0];
        if (r && Number(r.linhas) > 0) comandarNaUnidade = r.comandar === true;
      } catch (e) {
        this.logger.debug?.(`[restricoes] permissão por instalação indisponível: ${(e as Error).message}`);
      }
    }
    if (userId) {
      try {
        const rows = await this.prisma.$queryRaw<Array<{ cmd_janela: unknown }>>`
          SELECT cmd_janela FROM usuarios WHERE id = ${userId}::bpchar LIMIT 1`;
        janelaOperador = rows[0]?.cmd_janela ?? null;
      } catch (e) {
        this.logger.debug?.(`[restricoes] janela indisponível: ${(e as Error).message}`);
      }
    }
    try {
      const rows = await this.prisma.$queryRaw<Array<{ bloqueio_ponta: unknown }>>`
        SELECT bloqueio_ponta FROM pivo_config WHERE equipamento_id = ${equipamentoId}::bpchar LIMIT 1`;
      bloqueioPonta = rows[0]?.bloqueio_ponta ?? null;
    } catch (e) {
      this.logger.debug?.(`[restricoes] pivo_config indisponível: ${(e as Error).message}`);
    }

    // Chave Local/Remoto do pivô (ponto "Remoto" numa BI, 17/11): 1 = remoto (TON comanda); em LOCAL (0) a TON não dá partida.
    let remoto: 0 | 1 | null | undefined;
    if (checarRemoto) try {
      const rows = await this.prisma.$queryRaw<Array<{ ton_id: string; bi: number; inv: boolean }>>`
        SELECT TRIM(b.ton_id) AS ton_id, b.bi_numero AS bi, b.invertido AS inv
        FROM equipamento_pontos p JOIN ton_bi b ON b.equipamento_ponto_id = p.id AND b.deleted_at IS NULL AND b.ativo
        WHERE p.equipamento_id = ${equipamentoId}::bpchar AND p.tipo = 'status' AND p.deleted_at IS NULL AND p.ativo
          AND lower(p.nome) LIKE '%remot%'
        ORDER BY b.updated_at DESC NULLS LAST LIMIT 1`;
      if (rows[0]) {
        const v = (await this.lerEntradaTon(rows[0].ton_id, rows[0].bi).catch(() => ({ valor: null }))).valor;
        remoto = v === null ? null : ((rows[0].inv ? 1 - v : v) as 0 | 1);
      }
    } catch (e) {
      this.logger.debug?.(`[restricoes] chave remoto indisponível: ${(e as Error).message}`);
    }

    return avaliarRestricoes({
      comandarNaUnidade,
      janelaOperador,
      bloqueioPonta,
      remoto,
      nomePonto,
      agora: momentoEmSaoPaulo(),
    });
  }

  /** Configuração técnica (PER-33a): só Admin e analistas; demais → 403 "Somente leitura". */
  private exigirConfigTecnica(user?: ScopedUser) {
    if (user && !capacidades(papelCanonico(user.role)).configTecnica) {
      throw new ForbiddenException(MSG_SOMENTE_LEITURA);
    }
  }

  /** Promisified sleep — usado pelo pulso. */
  /** Tópicos de TON cujo firmware não conhece "rN pulse" (respondeu como "off"). Vale até o restart. */
  private readonly semPulsoLocal = new Set<string>();

  /**
   * Pulso de relé. Preferência: UM comando "rN pulse <ms>" — a própria TON desliga o relé
   * no tempo exato. O "on" + espera + "off" pelo backend mandava o "off" pelo rádio (LoRa):
   * o relé ficava 3-7 s ligado e o "off" colidia com o retorno das entradas.
   * Firmware antigo NÃO devolve erro: casa "on" por substring, entende "off" e responde
   * "rele_N_off" — por isso só vale como pulso local o ack "rele_N_pulse_*" (ou "duplicate",
   * reenvio do mesmo cmd_id). Senão marca a TON e faz o on/off antigo. Timeout propaga.
   */
  private async pulsoRele(topico: string, n: number, ms: number): Promise<{ ack: CmdAckResult; tecnico: string }> {
    const dur = Math.max(50, Math.min(10000, Math.round(Number(ms) || 500)));
    if (!this.semPulsoLocal.has(topico)) {
      const cmd = `r${n} pulse ${dur}`;
      const ack = await this.mqtt.publishCommand(topico, cmd);
      if (ack.status === 'error' || ack.status === 'duplicate' || new RegExp(`^rele_${n}_pulse_`).test(String(ack.msg ?? ''))) {
        return { ack, tecnico: cmd };
      }
      this.semPulsoLocal.add(topico);
      this.logger.warn(`[pulso] ${topico}: firmware sem "rN pulse" (respondeu "${ack.msg}") — usando on/off pelo backend até regravar`);
    }
    const on = `r${n} on`, off = `r${n} off`;
    const ack = await this.mqtt.publishCommand(topico, on);
    if (ack.status === 'error') return { ack, tecnico: on };
    await this.sleep(dur);
    try {
      await this.mqtt.publish(`${topico}/cmd`, JSON.stringify({ cmd_id: randomUUID(), cmd: off }), { qos: 1, retain: false });
    } catch (err) {
      this.logger.error(`[pulso] CRITICO: falha ao publicar ${off} apos ON em ${topico}: ${(err as Error).message}`);
    }
    return { ack, tecnico: `${on} -> ${dur}ms -> ${off}` };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Se o ponto está mapeado como BO de um RELÉ (io_config nos props do componente IoT),
   * resolve: nome do relé (device_name do firmware) + cmd_id do catálogo + a TON gateway
   * (BFS nas conexões do projeto) que lê o relé. Retorna null se não for mapeamento de relé.
   */
  private async resolveReleBo(pontoId: string): Promise<{
    relayName: string;
    /** Endereço Modbus do device; null = firmware casa só pelo nome (comportamento antigo). */
    relayAddr: number | null;
    cmdId: string;
    tonTopico: string;
    tonNome: string;
    /** Equipamento do relé (onde a leitura dele é gravada) — intertravamento do Fechar. */
    relayEquipId: string | null;
  } | null> {
    // 1. Componente de relé cujo mapa ponto→(relé, coil) atende este ponto.
    // FASE 5.5 FLIP: `iot_vinculos` (modbus_bo) é a fonte PRIMÁRIA do mapeamento;
    // o `io_config.bo` do componente fica de FALLBACK se o espelho vier vazio.
    // Reversível (preferir o antigo volta atrás). Divergência é logada, nunca altera
    // o comando. O NOME do relé e a TOPOLOGIA seguem lidos do diagrama.
    const vin = await this.mirror.lookupModbusBo(pontoId);

    // Fonte antiga (io_config.bo direto no componente) — fallback + testemunha.
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; projeto_id: string; nome: string | null; cmd_id: string; addr: string | null; equip: string | null }>
    >`
      SELECT c.id, c.projeto_id, c.props->>'name' AS nome, k.key AS cmd_id, c.props->>'modbus_address' AS addr,
             TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id')) AS equip
      FROM iot_componentes c
      CROSS JOIN LATERAL jsonb_each(COALESCE(c.props->'io_config'->'bo', '{}'::jsonb)) k
      WHERE TRIM(k.value->>'ponto_id') = ${pontoId}
      LIMIT 1
    `;
    const old = rows?.[0] ?? null;

    // Escolhe a fonte: vínculo primeiro, antigo como fallback.
    let relayName: string;
    let relayAddr: number | null;
    let cmdId: string;
    let compId: string;
    let projetoId: string;
    let relayEquipId: string | null;
    if (vin) {
      relayEquipId = vin.relay_equip_id || null;
      relayName = vin.relay_name;
      relayAddr = vin.relay_addr;
      cmdId = vin.sinal;
      compId = vin.comp_id;
      projetoId = vin.projeto_id;
      if (old && ((old.nome ?? '').trim() !== relayName || old.cmd_id !== cmdId)) {
        this.mirror.divergiu(
          'flip/resolveReleBo',
          { relayName: (old.nome ?? '').trim(), cmdId: old.cmd_id, comp: old.id, proj: old.projeto_id },
          vin,
        );
      }
    } else if (old) {
      relayEquipId = old.equip || null;
      relayName = (old.nome ?? '').trim();
      relayAddr = Number(old.addr) > 0 ? Number(old.addr) : null;
      cmdId = old.cmd_id;
      compId = old.id;
      projetoId = old.projeto_id;
    } else {
      return null;
    }
    if (!relayName) return null;

    // 2. TON gateway: BFS nas conexões do projeto até a TON (com equipamento) mais próxima.
    const [comps, conns] = await Promise.all([
      this.prisma.iot_componentes.findMany({
        where: { projeto_id: projetoId },
        select: { id: true, tipo: true, equipamento_id: true },
      }),
      this.prisma.iot_conexoes.findMany({
        where: { projeto_id: projetoId },
        select: { from_comp_id: true, to_comp_id: true },
      }),
    ]);
    const adj = new Map<string, string[]>();
    for (const cn of conns) {
      const a = cn.from_comp_id;
      const b = cn.to_comp_id;
      if (!a || !b) continue;
      if (!adj.has(a)) adj.set(a, []);
      if (!adj.has(b)) adj.set(b, []);
      adj.get(a)!.push(b);
      adj.get(b)!.push(a);
    }
    const byId = new Map(comps.map((c) => [c.id, c]));
    const isTon = (t?: string | null) => String(t ?? '').toLowerCase().startsWith('ton');
    const visited = new Set<string>([compId]);
    const queue: string[] = [compId];
    let tonEquipId: string | null = null;
    while (queue.length) {
      const id = queue.shift() as string;
      const comp = byId.get(id);
      if (id !== compId && comp && isTon(comp.tipo) && comp.equipamento_id) {
        tonEquipId = comp.equipamento_id.trim();
        break;
      }
      for (const nb of adj.get(id) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    if (!tonEquipId) return null;

    const ton = await this.prisma.equipamentos.findFirst({
      where: { id: tonEquipId, deleted_at: null },
      select: { nome: true, topico_mqtt: true, mqtt_habilitado: true },
    });
    const topico = ton?.topico_mqtt?.trim();
    if (!topico || !ton?.mqtt_habilitado) return null;

    return { relayName, relayAddr, cmdId, tonTopico: topico, tonNome: ton.nome, relayEquipId };
  }

  /**
   * Remap de bancada (só no modo simulação): se `testMac` vier e o tópico tiver um
   * segmento `.../satellite/<algo>`, troca `<algo>` (MAC cadastrado OU o placeholder
   * "MAC") pelo MAC do board de bancada. Sem testMac, devolve o tópico inalterado.
   * Não persiste nada — só afeta o tópico TESTE/ desta publicação.
   */
  private remapSatelliteMac(baseTopico: string, testMac?: string): string {
    const mac = testMac?.trim();
    if (!mac) return baseTopico;
    if (!/\/satellite\/[^/]+/.test(baseTopico)) return baseTopico;
    return baseTopico.replace(/(\/satellite\/)[^/]+/, `$1${mac.toUpperCase()}`);
  }

  // ===================================================================== SETPOINTS
  // Comando com VALOR (limite de potência, FP, reativo, endereço Modbus). O catálogo do
  // modelo traz `setpoints` (o que a tela mostra, em unidade de engenharia → registrador:
  // × escala) e o `bo_map` correspondente (o que o firmware escreve; value "$valor").
  // Payload p/ a TON: {"device":nome,"addr":N,"cmd":setpoint_id,"valor":bruto}.

  /** Device IoT (nó do diagrama) ligado a este equipamento + modelo do catálogo. */
  private async deviceDoEquipamento(eqId: string) {
    const rows = await this.prisma.$queryRaw<Array<{
      id: string; projeto_id: string; nome: string | null; addr: string | null; cat: string | null;
    }>>`
      SELECT c.id, TRIM(c.projeto_id) AS projeto_id, c.props->>'name' AS nome,
             c.props->>'modbus_address' AS addr, c.props->>'catalog_id' AS cat
      FROM iot_componentes c
      WHERE TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id')) = ${eqId}
        AND c.tipo IN ('inversor', 'power_meter', 'medidor_comum', 'rele_protecao')
      LIMIT 1`;
    const d = rows[0];
    if (!d || !d.cat) return null;
    const mod = await this.prisma.$queryRaw<Array<{ fabricante: string; modelo: string; mapeamento: any }>>`
      SELECT fabricante, modelo, mapeamento FROM iot_device_modelos
      WHERE mapeamento->>'catalog_id' = ${d.cat} LIMIT 1`;
    const m = mod[0];
    return {
      compId: d.id,
      projetoId: d.projeto_id,
      nome: (d.nome ?? '').trim(),
      addr: Number(d.addr) > 0 ? Number(d.addr) : null,
      modelo: m ? `${m.fabricante} ${m.modelo}` : d.cat,
      setpoints: (Array.isArray(m?.mapeamento?.setpoints) ? m.mapeamento.setpoints : []) as Array<Record<string, any>>,
      boMap: ((m?.mapeamento?.bo_map ?? {}) as Record<string, any>),
    };
  }

  /** TON gateway do componente (BFS nas conexões do projeto) → tópico/nome. */
  private async tonDoComponente(compId: string, projetoId: string) {
    const [comps, conns] = await Promise.all([
      this.prisma.iot_componentes.findMany({ where: { projeto_id: projetoId }, select: { id: true, tipo: true, equipamento_id: true } }),
      this.prisma.iot_conexoes.findMany({ where: { projeto_id: projetoId }, select: { from_comp_id: true, to_comp_id: true } }),
    ]);
    const adj = new Map<string, string[]>();
    for (const cn of conns) {
      if (!cn.from_comp_id || !cn.to_comp_id) continue;
      (adj.get(cn.from_comp_id) ?? adj.set(cn.from_comp_id, []).get(cn.from_comp_id)!).push(cn.to_comp_id);
      (adj.get(cn.to_comp_id) ?? adj.set(cn.to_comp_id, []).get(cn.to_comp_id)!).push(cn.from_comp_id);
    }
    const byId = new Map(comps.map((c) => [c.id, c]));
    const visto = new Set<string>([compId]);
    const fila = [compId];
    while (fila.length) {
      const id = fila.shift() as string;
      const c = byId.get(id);
      if (id !== compId && c && String(c.tipo ?? '').toLowerCase().startsWith('ton') && c.equipamento_id) {
        const ton = await this.prisma.equipamentos.findFirst({
          where: { id: c.equipamento_id.trim(), deleted_at: null },
          select: { nome: true, topico_mqtt: true, mqtt_habilitado: true },
        });
        const topico = ton?.topico_mqtt?.trim();
        return topico && ton?.mqtt_habilitado ? { topico, nome: ton.nome, id: c.equipamento_id.trim() } : null;
      }
      for (const nb of adj.get(id) ?? []) if (!visto.has(nb)) { visto.add(nb); fila.push(nb); }
    }
    return null;
  }

  /**
   * Controle pelo MED (Fase B): como a TON escreve o limite de P / Q deste inversor — device e endereço
   * no diagrama IoT, TON que o lê e escala/faixa de cada setpoint. null = sem device/TON.
   */
  async alvoControle(equipamentoId: string): Promise<{
    dev: string; addr: number; tonId: string; tonNome: string;
    p: { escala: number; min: number | null; max: number | null } | null;
    q: { escala: number; min: number | null; max: number | null } | null;
  } | null> {
    const dev = await this.deviceDoEquipamento(equipamentoId.trim());
    if (!dev || !dev.nome) return null;
    const ton = await this.tonDoComponente(dev.compId, dev.projetoId);
    if (!ton) return null;
    const faixa = (id: string) => {
      const sp = dev.setpoints.find((x) => x?.id === id);
      const bo = dev.boMap[id];
      if (!sp || !bo) return null;
      const num = (v: unknown) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
      return { escala: Number(sp.escala) || 1, min: num(bo.min), max: num(bo.max) };
    };
    return { dev: dev.nome, addr: dev.addr ?? 0, tonId: ton.id, tonNome: ton.nome, p: faixa('sp_limite_pct'), q: faixa('sp_q_pct') };
  }

  /**
   * Comando de texto para a TON SEM trilha nem interpretação do ack (quem chama lê o msg — ex.: o
   * controle pelo MED, uma vez por minuto). Só lança sem resposta da TON.
   */
  async comandoTonCru(tonId: string, cmd: string): Promise<{ status: string; msg: string; latency_ms: number }> {
    const ton = await this.prisma.equipamentos.findFirst({ where: { id: tonId.trim(), deleted_at: null }, select: { nome: true, topico_mqtt: true } });
    const topico = ton?.topico_mqtt?.trim();
    if (!topico) throw new BadRequestException(`TON (${tonId}) sem Tópico Base.`);
    if (!this.mqtt.isConnected()) throw new ServiceUnavailableException('Broker MQTT nao conectado no momento.');
    const opcoes = topico.includes('/satellite/') ? { timeoutMs: 15000, maxAttempts: 2 } : {};
    const t0 = Date.now();
    let ack = await this.mqtt.publishCommand(topico, cmd, opcoes);
    if (ack.status === 'error' && String(ack.msg ?? '') === 'lora_no_ack') ack = await this.mqtt.publishCommand(topico, cmd, opcoes);
    return { status: String(ack.status), msg: String(ack.msg ?? ''), latency_ms: Date.now() - t0 };
  }

  /** Ajustes (setpoints) disponíveis p/ o equipamento — só os que o firmware sabe escrever. */
  async listarSetpoints(equipamentoId: string, user?: Autor) {
    const eqId = equipamentoId.trim();
    if (user) await this.scopeService.assertEntityInScope('equipamento', eqId, user);
    const dev = await this.deviceDoEquipamento(eqId);
    if (!dev) return { modelo: null, setpoints: [], ultimos: {} };
    const setpoints = dev.setpoints.filter((sp) => sp?.id && dev.boMap[sp.id]);
    return {
      modelo: dev.modelo,
      device: dev.nome,
      addr: dev.addr,
      setpoints,
      ultimos: await this.ultimosSetpoints(eqId, setpoints),
    };
  }

  /**
   * Último valor APLICADO pelo NexON em cada ajuste (comando confirmado pela TON), lido da trilha
   * de comandos (logs_mqtt: comando_tecnico "setpoint <dev>@<addr>/<sp>=<bruto>"). O inversor não
   * informa esses parâmetros na telemetria; isto é o que o NexON gravou por último — um ajuste
   * feito direto no inversor (display/app) não aparece aqui.
   */
  private async ultimosSetpoints(eqId: string, setpoints: Array<Record<string, any>>) {
    const out: Record<string, { valor: number; em: Date; por: string | null }> = {};
    if (!setpoints.length) return out;
    const rows = await this.prisma.$queryRaw<Array<{ tec: string; em: Date; por: string | null }>>`
      SELECT DISTINCT ON (substring(l.comando_tecnico from '/([a-z0-9_]+)='))
             l.comando_tecnico AS tec, l.created_at AS em, u.nome AS por
      FROM logs_mqtt l
      LEFT JOIN usuarios u ON u.id = l.usuario_id
      WHERE l.equipamento_id = ${eqId}::bpchar AND l.tipo = 'comando' AND l.status = 'ok'
        AND l.comando_tecnico LIKE 'setpoint %'
      ORDER BY substring(l.comando_tecnico from '/([a-z0-9_]+)='), l.created_at DESC`;
    for (const r of rows) {
      const m = /\/([a-z0-9_]+)=(-?\d+)$/.exec(r.tec ?? '');
      if (!m) continue;
      const sp = setpoints.find((x) => x.id === m[1]);
      if (!sp) continue;
      const escala = Number(sp.escala) || 1;
      out[m[1]] = { valor: Math.round((Number(m[2]) / escala) * 1000) / 1000, em: r.em, por: r.por?.trim() || null };
    }
    return out;
  }

  /** Envia um setpoint (valor em unidade de engenharia, ex.: 0.95 ou 80 %). */
  async enviarSetpoint(equipamentoId: string, setpointId: string, valor: number, user?: Autor, cliente?: ClienteInfo) {
    const eqId = equipamentoId.trim();
    if (user) await this.scopeService.assertEntityInScope('equipamento', eqId, user);
    // Setpoint grava PARÂMETRO (limite de potência, FP, reativo, endereço Modbus,
    // constante/TC/TP): configuração técnica (PER-33a). Ligar/desligar segue no acionar.
    this.exigirConfigTecnica(user);
    const equipamento = await this.prisma.equipamentos.findFirst({ where: { id: eqId, deleted_at: null }, select: { nome: true } });
    if (!equipamento) throw new NotFoundException(`Equipamento ${eqId} nao encontrado`);
    const dev = await this.deviceDoEquipamento(eqId);
    if (!dev) throw new BadRequestException(`"${equipamento.nome}" não está ligado a um dispositivo do IoT com modelo do catálogo.`);
    const sp = dev.setpoints.find((x) => x?.id === setpointId);
    const bo = dev.boMap[setpointId];
    if (!sp || !bo) throw new BadRequestException(`O modelo ${dev.modelo} não suporta o ajuste "${setpointId}".`);
    if (!dev.nome) throw new BadRequestException('Dispositivo do IoT sem nome (props.name).');

    // Validação em UNIDADE DE ENGENHARIA (faixas do catálogo) e depois no BRUTO (bo_map).
    const v = Number(valor);
    if (!Number.isFinite(v)) throw new BadRequestException('Valor inválido.');
    const faixas: Array<[number, number]> = Array.isArray(sp.faixas) ? sp.faixas : [[Number(sp.min), Number(sp.max)]];
    const dentro = faixas.some(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && v >= Math.min(a, b) && v <= Math.max(a, b));
    if (!dentro) {
      throw new BadRequestException(`${sp.label}: valor ${v} fora da faixa permitida (${faixas.map(([a, b]) => `${a} a ${b}`).join(' ou ')}).`);
    }
    const bruto = Math.round(v * (Number(sp.escala) || 1));
    if ((Number.isFinite(Number(bo.min)) && bruto < Number(bo.min)) || (Number.isFinite(Number(bo.max)) && bruto > Number(bo.max))) {
      throw new BadRequestException(`${sp.label}: valor convertido ${bruto} fora da faixa do registrador.`);
    }

    const rotulo = `${sp.label} = ${v}${sp.unidade ? ` ${sp.unidade}` : ''}`;
    const bloqueio = await this.verificarRestricoes(eqId, sp.label, user);
    if (bloqueio) {
      await this.registrarComando({ equipamentoId: eqId, mensagem: bloqueio.message, status: 'bloqueado', severidade: 'WARN', comandoTecnico: bloqueio.code, comandoSemantico: `${equipamento.nome} · ${rotulo}` }, user, cliente);
      throw new ForbiddenException({ message: bloqueio.message, code: bloqueio.code });
    }
    const ton = await this.tonDoComponente(dev.compId, dev.projetoId);
    if (!ton) throw new BadRequestException('Nenhuma TON com MQTT ligada a este dispositivo no diagrama IoT.');
    if (!this.mqtt.isConnected()) throw new ServiceUnavailableException('Broker MQTT nao conectado no momento.');

    const semantico = `${equipamento.nome} · ${rotulo}`;
    const tecnico = `setpoint ${dev.nome}${dev.addr ? `@${dev.addr}` : ''}/${setpointId}=${bruto}`;
    const payload = JSON.stringify({ device: dev.nome, ...(dev.addr ? { addr: dev.addr } : {}), cmd: setpointId, valor: bruto });
    const t0 = Date.now();
    let ack;
    try {
      ack = await this.mqtt.publishCommand(ton.topico, payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro desconhecido';
      await this.registrarComando({ equipamentoId: eqId, mensagem: `${semantico}: sem resposta da TON (${message})`, status: 'timeout', severidade: 'ERROR', latencyMs: Date.now() - t0, comandoTecnico: tecnico, comandoSemantico: semantico }, user, cliente);
      throw new GatewayTimeoutException(`TON "${ton.nome}" nao respondeu ao ajuste dentro do timeout.`);
    }
    const latency = Date.now() - t0;
    if (ack.status === 'error') {
      await this.registrarComando({ equipamentoId: eqId, mensagem: `${semantico}: recusado (${ack.msg})`, status: 'error', severidade: 'ERROR', cmdId: ack.cmd_id, latencyMs: latency, comandoTecnico: tecnico, comandoSemantico: semantico }, user, cliente);
      throw new BadGatewayException({ message: `Inversor/TON recusou o ajuste: ${ack.msg}`, cmd_id: ack.cmd_id, latency_ms: latency });
    }
    await this.registrarComando({ equipamentoId: eqId, mensagem: `${semantico} (${tecnico})`, status: ack.status, severidade: ack.status === 'ok' ? 'INFO' : 'WARN', cmdId: ack.cmd_id, latencyMs: latency, comandoTecnico: tecnico, comandoSemantico: semantico }, user, cliente);
    this.logger.log(`[setpoint] ${semantico} -> ${tecnico} via TON ${ton.nome} status=${ack.status} ${latency}ms`);
    return { cmd_id: ack.cmd_id, status: ack.status, msg: ack.msg, latency_ms: latency, comando_tecnico: tecnico, comando_semantico: semantico, valor_bruto: bruto };
  }
}
