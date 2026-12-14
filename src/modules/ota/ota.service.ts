import { createHash, randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import {
  Injectable,
  Logger,
  OnModuleInit,
  NotFoundException,
  BadRequestException,
  ServiceUnavailableException,
  InternalServerErrorException,
  ConflictException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@/core';
import type { ClienteInfo } from '@/core';
import { AuditoriaAcessosService } from '@/core/modules/usuarios/auditoria-acessos.service';
import { papelCanonico } from '@/core/modules/auth/papeis';
import { MqttService } from '../../shared/mqtt/mqtt.service';
import { MqttCredenciaisService, ResultadoCredencial } from './mqtt-credenciais.service';
import {
  CompilarFirmwareDto,
  TriggerOtaDto,
  CompilePublishOtaDto,
  OtaStatusResponseDto,
} from './dto/trigger-ota.dto';

interface CompileArtifactResponse {
  name: string;
  version: string;
  filename: string;
  path: string;
  size: number;
  md5: string;
  sha256: string;
  build_time_ms: number;
  ram_usage?: string;
  flash_usage?: string;
}

/** Estados do acompanhamento (tabela ota_execucoes). */
export type EstadoOta = 'publicado' | 'baixando' | 'reiniciando' | 'confirmado' | 'falhou' | 'sem_resposta';
const ESTADOS_ABERTOS: EstadoOta[] = ['publicado', 'baixando', 'reiniciando'];
/** Sem confirmação em 15 min (download + reboot + reconexão com folga) → sem_resposta. */
const TIMEOUT_OTA_MS = 15 * 60_000;

/**
 * Firmwares de teste de bancada (pré-compilados em firmware-compiler/prebuilt). Com ota_safety v3 (11/12/2026)
 * eles escutam AUPUS_TESTE/ota/cmd pelo cabo (W5500) ou WiFi — TON de campo no cabo vai e VOLTA por OTA.
 */
const TESTES_BANCADA: Record<'ton-v1' | 'ton-v2', { arquivo: string; nome: string }> = {
  'ton-v1': { arquivo: 'ton-teste-v2.bin', nome: 'TON-TESTE' },
  'ton-v2': { arquivo: 'ton-teste-ton-v2.bin', nome: 'TON-V2-TESTE' },
};
const MARCA_TESTE = '(teste de bancada)';
const TOPICO_TESTE = 'AUPUS_TESTE';

/** `#define FIRMWARE_VERSION "1.8.0-build202610261530"` dos arquivos gerados — é o que a TON anuncia. */
export function versaoDoFirmware(files: Record<string, string> | undefined): string | null {
  for (const conteudo of Object.values(files ?? {})) {
    const m = typeof conteudo === 'string' ? /#define\s+FIRMWARE_VERSION\s+"([^"]+)"/.exec(conteudo) : null;
    if (m) return m[1];
  }
  return null;
}

/** Nome dado pelo compilador desde o NEXON-208: <nome>-<versão>-<ms>-<24 hex>.bin. */
const ARTEFATO_COM_SENHA_RE = /-\d{13}-[0-9a-f]{24}\.bin$/;
const ARTEFATO_TTL_MS = 6 * 3_600_000;

export type QuemCompila = { user?: { id?: string; nome?: string; role?: string } | null; cliente?: ClienteInfo };

@Injectable()
export class OtaService implements OnModuleInit {
  private readonly logger = new Logger(OtaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mqtt: MqttService,
    private readonly config: ConfigService,
    private readonly auditoria: AuditoriaAcessosService,
    private readonly credenciais: MqttCredenciaisService,
  ) {}

  /**
   * Auditoria (auditoria_acessos) de tudo que troca ou gera firmware de TON: quem, qual TON,
   * planta/unidade, versão, md5 e resultado. Nunca lança — a trilha não desfaz a ação.
   */
  async auditar(r: {
    acao: 'ton_ota' | 'firmware_compilado' | 'mqtt_credencial';
    equipamentoId: string | null;
    operacao: string;
    user?: { id?: string; nome?: string; role?: string } | null;
    cliente?: ClienteInfo;
    resultado: 'ok' | 'erro';
    detalhes?: Record<string, unknown>;
    rota: string;
  }): Promise<void> {
    try {
      const id = r.equipamentoId?.trim() || null;
      const ctx = id
        ? await this.prisma.$queryRaw<Array<{ nome: string; topico: string | null; unidade_id: string | null; unidade_nome: string | null; planta_id: string | null; planta_nome: string | null }>>`
            SELECT e.nome, e.topico_mqtt AS topico, TRIM(un.id) AS unidade_id, un.nome AS unidade_nome,
                   TRIM(pl.id) AS planta_id, pl.nome AS planta_nome
            FROM equipamentos e
            LEFT JOIN equipamentos pai ON pai.id = e.equipamento_pai_id
            LEFT JOIN unidades un ON un.id = COALESCE(e.unidade_id, pai.unidade_id)
            LEFT JOIN plantas pl ON pl.id = un.planta_id
            WHERE e.id = ${id}::bpchar LIMIT 1`.catch(() => [])
        : [];
      const c = ctx[0];
      const autor = r.user?.id
        ? await this.prisma.usuarios.findFirst({ where: { id: r.user.id.trim() }, select: { nome: true } }).catch(() => null)
        : null;
      const nome = c?.nome?.trim() ?? id ?? 'sem TON';
      await this.auditoria.registrar({
        autorId: r.user?.id ?? null,
        alvoUsuarioId: null,
        acao: r.acao,
        mensagem: `${r.operacao}${r.resultado === 'erro' ? ' (falhou)' : ''} — ${nome}${c?.unidade_nome ? ` (${c.unidade_nome.trim()})` : ''}`,
        plantaIds: c?.planta_id ? [c.planta_id] : [],
        unidadeIds: c?.unidade_id ? [c.unidade_id] : [],
        dispositivo: r.cliente?.dispositivo ?? null,
        objetoTipo: 'equipamento',
        objetoId: id,
        resultado: r.resultado,
        autorNome: autor?.nome?.trim() ?? r.user?.nome ?? null,
        rota: r.rota,
        detalhes: {
          usuario: r.user ? { id: r.user.id?.trim() ?? null, nome: autor?.nome?.trim() ?? null, papel: papelCanonico(r.user.role ?? '') } : null,
          ton: id ? { id, nome, topico: c?.topico ?? null, unidade: c?.unidade_nome?.trim() ?? null, planta: c?.planta_nome?.trim() ?? null } : null,
          operacao: r.operacao,
          ...(r.cliente ? { cliente: r.cliente } : {}),
          ...r.detalhes,
        },
      });
    } catch (e) {
      this.logger.warn(`[ota] auditoria não registrada: ${(e as Error).message}`);
    }
  }

  onModuleInit(): void {
    this.mqtt.setOtaHooks({
      otaStatus: (topic, dados) => void this.aoStatusOta(topic, dados).catch((e) => this.logger.warn(`ota/status: ${(e as Error).message}`)),
      tonStatus: (eqId, dados) => void this.aoAnuncioTon(eqId, dados).catch((e) => this.logger.warn(`status TON: ${(e as Error).message}`)),
    });
    // O .bin compilado carrega a senha MQTT da TON e a pasta é pública (a TON baixa sem login):
    // some depois de ARTEFATO_TTL_MS. Reenviar firmware antigo = compilar de novo.
    const limpar = () => void this.limparArtefatosAntigos().catch((e) => this.logger.warn(`limpeza de artefatos: ${(e as Error).message}`));
    limpar();
    setInterval(limpar, 30 * 60_000).unref();
  }

  /** Apaga .bin compilados (nome com sufixo aleatório, NEXON-208) mais velhos que o prazo. Não toca nos de teste de bancada. */
  async limparArtefatosAntigos(agora = Date.now()): Promise<number> {
    const dir = path.resolve(process.cwd(), 'firmware-compiler', 'artifacts');
    const nomes = await fs.readdir(dir).catch(() => [] as string[]);
    let apagados = 0;
    for (const nome of nomes) {
      if (!ARTEFATO_COM_SENHA_RE.test(nome)) continue;
      const arq = path.join(dir, nome);
      const st = await fs.stat(arq).catch(() => null);
      if (st && agora - st.mtimeMs > ARTEFATO_TTL_MS) {
        await fs.unlink(arq).catch(() => undefined);
        apagados++;
      }
    }
    if (apagados) this.logger.log(`[ota] ${apagados} artefato(s) de firmware apagado(s) (passaram de ${ARTEFATO_TTL_MS / 3_600_000} h)`);
    return apagados;
  }

  private novoId(): string {
    return (Date.now().toString(36) + randomBytes(12).toString('hex')).slice(0, 26).padEnd(26, '0');
  }

  /** Registra o OTA disparado (estado 'publicado'). Falha aqui não impede o OTA. */
  private async registrarExecucao(eqId: string, topicoBase: string, dados: {
    versaoFirmware: string | null; versaoComando: string; url: string; md5?: string; tamanho?: number;
    estado?: EstadoOta;
  }): Promise<string | null> {
    try {
      const id = this.novoId();
      const ant = await this.prisma.$queryRaw<Array<{ v: string | null }>>`
        SELECT firmware_versao AS v FROM iot_dispositivos_online WHERE topico_mqtt = ${topicoBase} LIMIT 1`;
      // Um OTA por TON: o anterior que ainda estiver aberto é encerrado como substituído.
      await this.prisma.$executeRaw`
        UPDATE ota_execucoes SET estado = 'falhou', detalhe = 'substituído por nova gravação', concluido_em = now(), atualizado_em = now()
        WHERE equipamento_id = ${eqId}::bpchar AND estado IN ('publicado', 'baixando', 'reiniciando')`;
      await this.prisma.$executeRaw`
        INSERT INTO ota_execucoes (id, equipamento_id, topico, versao_firmware, versao_comando, versao_anterior, url, md5, tamanho, estado)
        VALUES (${id}, ${eqId}::bpchar, ${topicoBase}, ${dados.versaoFirmware}, ${dados.versaoComando}, ${ant[0]?.v ?? null},
                ${dados.url}, ${dados.md5 ?? null}, ${dados.tamanho ?? null}, ${dados.estado ?? 'publicado'})`;
      return id;
    } catch (e) {
      this.logger.warn(`Não registrou acompanhamento do OTA: ${(e as Error).message}`);
      return null;
    }
  }

  /** <base>/ota/status: downloading (progress) / success / error / refused / skipped. */
  private async aoStatusOta(topic: string, dados: any): Promise<void> {
    const base = topic.replace(/\/ota\/status$/, '');
    const state = String(dados?.state ?? '');
    const pct = Number.isFinite(Number(dados?.progress)) ? Math.max(0, Math.min(100, Math.round(Number(dados.progress)))) : null;
    const msg = dados?.msg != null ? String(dados.msg).slice(0, 300) : null;
    let estado: EstadoOta | null = null;
    if (state === 'downloading') estado = 'baixando';
    else if (state === 'success') estado = 'reiniciando';
    else if (state === 'error' || state === 'refused') estado = 'falhou';
    else if (state === 'skipped') estado = 'confirmado'; // já estava nesta versão
    if (!estado) return;
    const terminal = estado === 'falhou' || estado === 'confirmado';
    await this.prisma.$executeRaw`
      UPDATE ota_execucoes SET estado = ${estado},
        progresso = COALESCE(${estado === 'reiniciando' ? 100 : pct}, progresso),
        detalhe = CASE WHEN ${estado} = 'baixando' THEN detalhe ELSE COALESCE(${msg}, detalhe) END,
        concluido_em = CASE WHEN ${terminal} THEN now() ELSE concluido_em END,
        atualizado_em = now()
      WHERE id = (SELECT id FROM ota_execucoes WHERE topico = ${base} AND estado IN ('publicado', 'baixando', 'reiniciando')
                  ORDER BY criado_em DESC LIMIT 1)`;
  }

  /**
   * Anúncio AO VIVO de <base>/status: a TON voltou. Versão igual à do binário → confirmado.
   * Versão diferente depois de 'reiniciando' → falhou (rollback do bootloader ou gravação não pegou).
   * Antes do download (publicado/baixando) uma reconexão com a versão antiga é normal: ignora.
   */
  private async aoAnuncioTon(eqId: string, dados: any): Promise<void> {
    const versao = dados?.version != null ? String(dados.version) : null;
    if (!versao) return;
    const abertos = await this.prisma.$queryRaw<Array<{ id: string; estado: string; versao_firmware: string | null; criado_em: Date }>>`
      SELECT id, estado, versao_firmware, criado_em FROM ota_execucoes
      WHERE equipamento_id = ${eqId.trim()}::bpchar AND estado IN ('publicado', 'baixando', 'reiniciando')
      ORDER BY criado_em DESC LIMIT 1`;
    const ex = abertos[0];
    if (!ex) return;
    if (ex.versao_firmware && versao === ex.versao_firmware) {
      await this.prisma.$executeRaw`
        UPDATE ota_execucoes SET estado = 'confirmado', progresso = 100, detalhe = ${`rodando ${versao}`},
          concluido_em = now(), atualizado_em = now() WHERE id = ${ex.id.trim()}::bpchar`;
      this.logger.log(`OTA confirmado: ${eqId.trim()} rodando ${versao}`);
      await this.trocaDeSenhaConfirmada(eqId, ex.criado_em, versao);
    } else if (!ex.versao_firmware && ex.estado === 'reiniciando') {
      // OTA sem a versão do binário (rota "publicar" com .bin pronto): voltou depois de gravar.
      await this.prisma.$executeRaw`
        UPDATE ota_execucoes SET estado = 'confirmado', progresso = 100,
          detalhe = ${`voltou rodando ${versao} (versão esperada desconhecida)`},
          concluido_em = now(), atualizado_em = now() WHERE id = ${ex.id.trim()}::bpchar`;
      await this.trocaDeSenhaConfirmada(eqId, ex.criado_em, versao);
    } else if (ex.estado === 'reiniciando') {
      await this.prisma.$executeRaw`
        UPDATE ota_execucoes SET estado = 'falhou', detalhe = ${`voltou com a versão ${versao} (esperada ${ex.versao_firmware ?? '?'}) — rollback?`},
          concluido_em = now(), atualizado_em = now() WHERE id = ${ex.id.trim()}::bpchar`;
    }
  }

  /** NEXON-222: marca a TON para trocar a senha MQTT no próximo firmware compilado. */
  async pedirTrocaDeSenhaMqtt(equipamentoId: string): Promise<{ usuario: string; mensagem: string }> {
    const [r] = await this.credenciais.pedirTrocaDeSenha([equipamentoId]);
    if (!r) throw new NotFoundException('Esta TON ainda não tem usuário MQTT: ele nasce na primeira compilação do firmware.');
    return { usuario: r.usuario, mensagem: 'Troca pedida: o próximo firmware enviado a esta TON sai com usuário e senha novos.' };
  }

  /**
   * NEXON-222: a TON voltou com o firmware novo. Se ele levava a credencial pendente (troca de
   * senha), ela vira a atual e a antiga sai do broker. Falha aqui não desfaz a confirmação: a
   * pendente continua aceita no broker e a próxima confirmação tenta de novo.
   */
  private async trocaDeSenhaConfirmada(eqId: string, compiladoEm: Date, versao: string): Promise<void> {
    try {
      const t = await this.credenciais.confirmarFirmware(eqId, compiladoEm);
      if (!t) return;
      this.logger.log(`[mqtt-cred] ${eqId.trim()}: senha trocada (${t.usuarioAnterior} → ${t.usuario})`);
      await this.auditar({
        acao: 'mqtt_credencial', equipamentoId: eqId.trim(), operacao: 'Senha MQTT da TON trocada (firmware novo confirmado)',
        rota: 'mqtt <base>/status', resultado: 'ok', user: null,
        detalhes: { mudanca: 'senha_trocada', mqtt_usuario: t.usuario, mqtt_usuario_anterior: t.usuarioAnterior, versao },
      });
    } catch (e) {
      this.logger.warn(`[mqtt-cred] ${eqId.trim()}: troca de senha não confirmada: ${(e as Error).message}`);
    }
  }

  /**
   * Gravação LOCAL pela USB (Web Serial): mesmo acompanhamento do OTA. A gravação já
   * terminou e a placa reinicia → entra direto em 'reiniciando'; o anúncio da TON com a
   * versão gravada confirma (aoAnuncioTon), outra versão = falhou, nada em 15 min =
   * sem_resposta. Marcada com url 'usb' (canal na consulta). Satélite LoRa também
   * confirma: o gateway repassa o status dele com a versão.
   */
  async registrarGravacaoUsb(equipamentoId: string, versaoFirmware: string) {
    const eqId = equipamentoId.trim();
    const eq = await this.prisma.equipamentos.findFirst({
      where: { id: eqId, deleted_at: null },
      select: { id: true, topico_mqtt: true },
    });
    if (!eq) throw new NotFoundException(`Equipamento ${eqId} não encontrado`);
    const topico = eq.topico_mqtt?.trim().replace(/\/+$/, '');
    if (!topico) throw new BadRequestException('A TON não tem Tópico Base: o NexON não tem como ouvir o anúncio dela.');
    const id = await this.registrarExecucao(eqId, topico, {
      versaoFirmware, versaoComando: 'usb', url: 'usb', estado: 'reiniciando',
    });
    if (!id) throw new InternalServerErrorException('Não foi possível registrar a gravação.');
    return { execucao_id: id, versao_firmware: versaoFirmware };
  }

  /**
   * MAC lido pela USB logo após gravar (tela de gravação). É a placa que acabou de
   * receber o firmware desta TON, então é ela que vale: MAC diferente do cadastrado =
   * troca de placa (substitui, como o auto-discovery do MQTT). MAC que já é de OUTRA
   * TON ativa NÃO é tomado — volta 409 com o nome dela, para liberar de lá conscientemente.
   */
  async registrarMacUsb(equipamentoId: string, macBruto: string) {
    const eqId = equipamentoId.trim();
    const mac = macBruto.trim().toUpperCase();
    if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) || mac === '00:00:00:00:00:00' || mac === 'FF:FF:FF:FF:FF:FF') {
      throw new BadRequestException(`MAC inválido: ${macBruto}`);
    }
    const eq = await this.prisma.equipamentos.findFirst({
      where: { id: eqId, deleted_at: null },
      select: { id: true, nome: true, mac_address: true, tipo_equipamento: true },
    });
    if (!eq) throw new NotFoundException(`Equipamento ${eqId} não encontrado`);
    if (!String(eq.tipo_equipamento ?? '').trim().toUpperCase().startsWith('TON')) {
      throw new BadRequestException(`${eq.nome} não é uma TON.`);
    }
    const anterior = (eq.mac_address ?? '').trim().toUpperCase() || null;
    if (anterior === mac) return { mac_address: mac, anterior, alterado: false };

    const outro = await this.prisma.equipamentos.findFirst({
      where: { mac_address: { equals: mac, mode: 'insensitive' }, NOT: { id: eqId } },
      select: { id: true, nome: true, deleted_at: true },
    });
    if (outro) {
      throw new ConflictException(
        `O MAC ${mac} já está cadastrado em "${outro.nome}"${outro.deleted_at ? ' (equipamento excluído)' : ''}. ` +
          'Libere o MAC lá antes (ou confira se gravou a placa certa).',
      );
    }
    try {
      await this.prisma.equipamentos.update({ where: { id: eq.id }, data: { mac_address: mac } });
    } catch (e: unknown) {
      if ((e as { code?: string })?.code === 'P2002') {
        throw new ConflictException(`O MAC ${mac} já está cadastrado em outro equipamento.`);
      }
      throw e;
    }
    this.logger.log(`MAC pela USB: ${eq.nome} (${eq.id}) ${anterior ?? '—'} → ${mac}`);
    return { mac_address: mac, anterior, alterado: true };
  }

  /** Último OTA da TON (para a tela acompanhar). Aberto há mais de 15 min → sem_resposta. */
  async ultimaExecucao(equipamentoId: string) {
    const eqId = equipamentoId.trim();
    await this.prisma.$executeRaw`
      UPDATE ota_execucoes SET estado = 'sem_resposta', detalhe = COALESCE(detalhe, 'TON não confirmou em 15 min'),
        concluido_em = now(), atualizado_em = now()
      WHERE equipamento_id = ${eqId}::bpchar AND estado IN ('publicado', 'baixando', 'reiniciando')
        AND criado_em < now() - make_interval(secs => ${TIMEOUT_OTA_MS / 1000}::int)`;
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT id, estado, progresso, detalhe, versao_firmware, versao_anterior, md5, tamanho,
             CASE WHEN url = 'usb' THEN 'usb' ELSE 'ota' END AS canal,
             criado_em, atualizado_em, concluido_em
      FROM ota_execucoes WHERE equipamento_id = ${eqId}::bpchar ORDER BY criado_em DESC LIMIT 1`;
    return { execucao: rows[0] ?? null, abertos: ESTADOS_ABERTOS };
  }

  /**
   * Publica um comando OTA para um equipamento específico.
   * Requer que o equipamento tenha topico_mqtt configurado.
   */
  async triggerOta(
    equipamentoId: string,
    dto: TriggerOtaDto,
    acompanhamento?: { versaoFirmware: string | null; tamanho?: number },
  ): Promise<OtaStatusResponseDto & { execucao_id?: string | null; versao_firmware?: string | null }> {
    const equipamento = await this.prisma.equipamentos.findUnique({
      where: { id: equipamentoId },
      select: { id: true, nome: true, topico_mqtt: true, mqtt_habilitado: true },
    });

    if (!equipamento) {
      throw new NotFoundException(`Equipamento ${equipamentoId} não encontrado`);
    }
    // A TON grava o que baixar sem conferir assinatura: só aceita firmware dos nossos artefatos (NEXON-204).
    const artefatos = `${this.getPublicBaseUrl()}/iot-compile/artifacts/`;
    if (!dto.url.startsWith(artefatos) || dto.url.includes('..')) {
      throw new BadRequestException(`URL do firmware precisa estar em ${artefatos}`);
    }
    if (!dto.md5) {
      throw new BadRequestException('md5 do firmware é obrigatório (a TON recusa OTA sem md5).');
    }
    if (!equipamento.mqtt_habilitado || !equipamento.topico_mqtt) {
      throw new BadRequestException(
        'Equipamento não tem MQTT habilitado ou topico_mqtt vazio',
      );
    }

    const topicBase = equipamento.topico_mqtt.replace(/\/+$/, '');
    const topic = `${topicBase}/ota/cmd`;
    const otaStatusTopic = `${topicBase}/ota/status`;
    const payload = {
      url: dto.url,
      version: dto.version,
      ...(dto.md5 ? { md5: dto.md5 } : {}),
      ...(dto.target_mac ? { target_mac: dto.target_mac } : {}),
    };

    if (!this.mqtt.isConnected()) {
      throw new ServiceUnavailableException('MQTT broker não conectado no momento');
    }

    try {
      // Publica com retain=true para que TON receba o cmd assim que conectar
      // (mesmo se estava offline no momento do publish). MQTT broker guarda
      // a ultima mensagem retida por topico — ao reconectar, cliente recebe.
      await this.mqtt.publish(topic, JSON.stringify(payload), {
        qos: 1,
        retain: true,
      });

      // Auto-clear do retained: caminho normal e' via `ota/status` (TON
      // confirma success/rebooting). Fallback de 60s evita retained ficar
      // preso se TON nunca confirmar (ex: download falhou e nao chegou a publicar).
      //
      // Sem isso, ao reboot o TON re-aplica o cmd retido em loop.
      let cleared = false;
      let fallbackTimer: NodeJS.Timeout | null = null;

      const clearRetained = async (reason: string): Promise<void> => {
        if (cleared) return;
        cleared = true;
        if (fallbackTimer) clearTimeout(fallbackTimer);
        this.mqtt.removeOtaStatusListener(otaStatusTopic);
        try {
          await this.mqtt.publish(topic, '', { qos: 1, retain: true });
          this.logger.log(`OTA retained limpo em ${topic} (motivo: ${reason})`);
        } catch (err) {
          this.logger.warn(
            `Falha limpando OTA retained em ${topic}: ${(err as Error).message}`,
          );
        }
      };

      this.mqtt.addOtaStatusListener(otaStatusTopic, (data: any) => {
        const state = data?.state;
        if (state === 'success' || state === 'rebooting' || state === 'failed') {
          void clearRetained(`state=${state}`);
        }
      });

      // 180s: download (~35s) + reboot (~35s) + folga. Antes era 60s, mas
      // disparava durante downloads grandes — TON respondia "already_in_progress"
      // ao cmd vazio publicado pelo clear. Caminho normal continua via state=success
      // (chega bem antes do timeout).
      fallbackTimer = setTimeout(() => {
        void clearRetained('timeout 180s');
      }, 180000);
    } catch (err) {
      this.logger.error(
        `Falha publicando OTA em ${topic}: ${(err as Error).message}`,
      );
      throw new InternalServerErrorException('Falha ao publicar comando OTA');
    }

    const execucaoId = await this.registrarExecucao(equipamento.id.trim(), topicBase, {
      versaoFirmware: acompanhamento?.versaoFirmware ?? null,
      versaoComando: dto.version,
      url: dto.url,
      md5: dto.md5,
      tamanho: acompanhamento?.tamanho,
    });

    this.logger.log(
      `OTA disparado para ${equipamento.nome} (${equipamentoId}) ` +
        `-> ${topic} version=${dto.version} (retained=true, ` +
        `auto-clear via ota/status ou fallback 60s)`,
    );

    return {
      published: true,
      topic,
      url: dto.url,
      version: dto.version,
      md5: dto.md5 ?? '',
      size: 0,
      execucao_id: execucaoId,
      versao_firmware: acompanhamento?.versaoFirmware ?? null,
    };
  }

  /**
   * Teste de bancada por OTA: copia o .bin pré-compilado para os artefatos (servidos pelo nginx) e publica no
   * tópico normal da TON, com target_mac (obrigatório — o teste não pode cair em outra TON).
   */
  async enviarTesteBancada(equipamentoId: string, modelo: 'ton-v1' | 'ton-v2') {
    const t = TESTES_BANCADA[modelo];
    if (!t) throw new BadRequestException('Modelo de teste desconhecido');
    const mac = await this.macDaTon(equipamentoId);
    if (!mac) throw new BadRequestException('TON sem MAC cadastrado: sem ele o teste não volta por OTA (o canal de teste confere o MAC).');
    const base = path.resolve(process.cwd(), 'firmware-compiler');
    let buf: Buffer;
    try { buf = await fs.readFile(path.join(base, 'prebuilt', t.arquivo)); } catch {
      throw new ServiceUnavailableException(`Firmware de teste ${t.arquivo} não encontrado no servidor`);
    }
    const md5 = createHash('md5').update(buf).digest('hex');
    const filename = `${t.nome}-${md5.slice(0, 10)}.bin`;
    const destino = path.join(base, 'artifacts', filename);
    await fs.access(destino).catch(() => fs.writeFile(destino, buf));
    const url = `${this.getPublicBaseUrl()}/iot-compile/artifacts/${filename}`;
    const r = await this.triggerOta(equipamentoId, { url, version: `TESTE-${md5.slice(0, 8)}`, md5, target_mac: mac },
      { versaoFirmware: `${t.nome} ${MARCA_TESTE}`, tamanho: buf.length });
    return { ...r, size: buf.length, md5 };
  }

  private async macDaTon(equipamentoId: string): Promise<string | null> {
    const r = await this.prisma.$queryRaw<Array<{ mac: string | null }>>`
      SELECT UPPER(TRIM(mac_address)) AS mac FROM equipamentos WHERE id = ${equipamentoId}::bpchar LIMIT 1`.catch(() => []);
    const m = r[0]?.mac ?? null;
    return m && /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(m) ? m : null;
  }

  /** O último OTA desta TON foi o teste de bancada? Então ela escuta o canal de teste (AUPUS_TESTE). */
  private async estaNoTeste(equipamentoId: string): Promise<boolean> {
    const r = await this.prisma.$queryRaw<Array<{ v: string | null }>>`
      SELECT versao_firmware AS v FROM ota_execucoes WHERE equipamento_id = ${equipamentoId}::bpchar
      ORDER BY criado_em DESC LIMIT 1`.catch(() => []);
    return !!r[0]?.v?.includes(MARCA_TESTE);
  }

  /**
   * Volta do teste: o mesmo comando também em AUPUS_TESTE/ota/cmd (com target_mac — só esta TON aplica).
   * Retido até o teste dizer success, ou 180 s (mesma regra do tópico normal).
   */
  private async publicarNoCanalTeste(payload: { url: string; version: string; md5?: string; target_mac: string }) {
    const topic = `${TOPICO_TESTE}/ota/cmd`;
    const statusTopic = `${TOPICO_TESTE}/ota/status`;
    await this.mqtt.publish(topic, JSON.stringify(payload), { qos: 1, retain: true });
    let limpo = false;
    const limpar = async (motivo: string) => {
      if (limpo) return;
      limpo = true;
      this.mqtt.removeOtaStatusListener(statusTopic);
      await this.mqtt.publish(topic, '', { qos: 1, retain: true }).catch(() => undefined);
      this.logger.log(`OTA retido limpo em ${topic} (${motivo})`);
    };
    this.mqtt.addOtaStatusListener(statusTopic, (d: any) => {
      if (d?.state === 'success' || d?.state === 'rebooting') void limpar(`state=${d.state}`);
    });
    setTimeout(() => void limpar('timeout 180s'), 180000);
    this.logger.log(`OTA de volta do teste publicado em ${topic} (target_mac=${payload.target_mac})`);
  }

  /**
   * Fluxo completo: compila o projeto, salva artefato, publica OTA.
   * Usado quando o NexOn gera o firmware direto e quer atualizar o device.
   */
  async compileAndPublish(
    equipamentoId: string,
    dto: CompilePublishOtaDto,
    quem?: QuemCompila,
  ): Promise<OtaStatusResponseDto> {
    const equipamento = await this.prisma.equipamentos.findUnique({
      where: { id: equipamentoId },
      select: { id: true, nome: true, topico_mqtt: true, mqtt_habilitado: true },
    });

    if (!equipamento) {
      throw new NotFoundException(`Equipamento ${equipamentoId} não encontrado`);
    }
    if (!equipamento.mqtt_habilitado || !equipamento.topico_mqtt) {
      throw new BadRequestException(
        'Equipamento não tem MQTT habilitado ou topico_mqtt vazio',
      );
    }

    // Antes do triggerOta (que registra a execução nova): o último OTA foi o teste de bancada?
    const noTeste = await this.estaNoTeste(equipamentoId);
    // NEXON-208: usuário/senha MQTT próprios da TON no config.h.
    const { files, credencial } = await this.credenciais.injetar(equipamentoId, dto.files as Record<string, string>);
    await this.auditarCredencial(equipamentoId, credencial, quem, `/equipamentos/${equipamentoId}/ota/compilar-e-publicar`);
    this.exigirCredencial(credencial);
    const artifact = await this.compileArtifact({ ...dto, files });
    // Firmware com senha só sai depois que o broker aceita essa senha (ele sincroniza a cada minuto):
    // TON que reinicia com senha que o broker não conhece ficaria fora do ar.
    if (credencial.status === 'ok' && !(await this.credenciais.aguardarNoBroker(credencial.usuario!, credencial.senha!, credencial.topicoBase!))) {
      throw new ServiceUnavailableException(
        'O broker MQTT ainda não reconhece o usuário desta TON. O firmware não foi enviado; tente de novo em 2 minutos.',
      );
    }
    const publicBase = this.getPublicBaseUrl();
    const url = `${publicBase}${artifact.path}`;

    const result = await this.triggerOta(equipamentoId, {
      url,
      version: artifact.version,
      md5: artifact.md5,
      ...(dto.target_mac ? { target_mac: dto.target_mac } : {}),
    }, { versaoFirmware: versaoDoFirmware(dto.files as Record<string, string>), tamanho: artifact.size });

    // TON no firmware de teste de bancada: ele não ouve o tópico normal — manda também pelo canal de teste.
    const mac = await this.macDaTon(equipamentoId);
    let viaTeste = false;
    if (mac && noTeste) {
      await this.publicarNoCanalTeste({ url, version: artifact.version, md5: artifact.md5, target_mac: dto.target_mac || mac });
      viaTeste = true;
    }

    return {
      ...result, size: artifact.size, md5: artifact.md5, ...(viaTeste ? { via_teste: true } : {}),
      mqtt_credencial: credencial.status, ...(credencial.usuario ? { mqtt_usuario: credencial.usuario } : {}),
    } as OtaStatusResponseDto;
  }

  /**
   * Chama o firmware-compiler (localhost:3210) para compilar + salvar o artefato.
   */
  private async compileArtifact(
    dto: CompilePublishOtaDto,
  ): Promise<CompileArtifactResponse> {
    const endpoint = this.compilerEndpoint('/publish-artifact');

    let resp: Response;
    try {
      resp = await fetch(endpoint, {
        method: 'POST',
        headers: this.compilerHeaders(),
        body: JSON.stringify({
          files: dto.files,
          name: dto.name,
          version: dto.version,
        }),
      });
    } catch (err) {
      this.logger.error(
        `firmware-compiler inacessível em ${endpoint}: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(
        'Serviço de compilação indisponível',
      );
    }

    const data = (await resp.json().catch(() => ({}))) as
      | CompileArtifactResponse
      | { error: string; details?: string };

    if (!resp.ok) {
      const err = data as { error?: string; details?: string };
      throw new BadRequestException({
        message: err.error || 'Compilação falhou',
        details: err.details,
      });
    }

    return data as CompileArtifactResponse;
  }

  /** Só compila (gravação pela USB). Devolve o mesmo JSON do compilador (firmware em base64). */
  async compilar(dto: CompilarFirmwareDto, quem?: QuemCompila): Promise<Record<string, unknown>> {
    const endpoint = this.compilerEndpoint('/compile');
    // NEXON-208: com a TON informada, o firmware da USB já sai com o usuário/senha MQTT dela.
    // Sem conferir o broker aqui: se ele ainda não tiver a senha, a TON entra anônima e tenta de novo.
    const { files, credencial } = await this.credenciais.injetar(dto.equipamento_id, dto.files);
    await this.auditarCredencial(dto.equipamento_id ?? null, credencial, quem, '/firmware/compilar');
    this.exigirCredencial(credencial);
    let resp: Response;
    try {
      resp = await fetch(endpoint, {
        method: 'POST',
        headers: this.compilerHeaders(),
        body: JSON.stringify({ files, name: dto.name }),
      });
    } catch (err) {
      this.logger.error(`firmware-compiler inacessível em ${endpoint}: ${(err as Error).message}`);
      throw new ServiceUnavailableException('Serviço de compilação indisponível');
    }
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown> & { error?: string; details?: string };
    if (!resp.ok) {
      throw new BadRequestException({ message: data.error || 'Compilação falhou', details: data.details });
    }
    return { ...data, mqtt_credencial: credencial.status, ...(credencial.usuario ? { mqtt_usuario: credencial.usuario } : {}) };
  }

  /**
   * Com o broker fechado para anônimo (MQTT_EXIGE_CREDENCIAL=true), firmware sem usuário/senha
   * deixaria a TON fora do ar depois de gravado: recusa a compilação e diz por quê.
   */
  private exigirCredencial(c: ResultadoCredencial): void {
    if (c.status === 'ok' || this.config.get<string>('MQTT_EXIGE_CREDENCIAL') !== 'true') return;
    const motivo: Record<string, string> = {
      sem_equipamento: 'informe a TON (equipamento) para gerar o usuário MQTT dela',
      desligado: 'MQTT_CRED_SECRET não está configurado na API',
      sem_config: 'o projeto não tem os #define MQTT_USER/MQTT_PASS do gerador',
      topico_divergente: 'o tópico base do firmware é diferente do tópico cadastrado na TON',
      topico_invalido: 'o tópico base tem caractere que a ACL do broker não aceita',
      topico_sobreposto: 'o tópico base cobre (ou fica dentro do) tópico de outro equipamento',
      revogado: 'o usuário MQTT desta TON foi revogado',
      chave_trocada: 'a senha guardada não abre com o MQTT_CRED_SECRET atual',
      erro: 'falha ao gravar o usuário MQTT',
    };
    throw new BadRequestException(`Broker fechado para anônimo e o firmware sairia sem usuário MQTT: ${motivo[c.status] ?? c.status}.`);
  }

  /** Auditoria da credencial MQTT da TON quando ela nasce, é regerada ou muda de tópico. Nunca grava a senha. */
  private async auditarCredencial(
    equipamentoId: string | null, c: ResultadoCredencial, quem: QuemCompila | undefined, rota: string,
  ): Promise<void> {
    if (!c.mudanca) return;
    const texto = {
      criada: 'Usuário MQTT da TON criado',
      topico_alterado: 'Tópico do usuário MQTT da TON alterado',
      senha_pendente: 'Senha MQTT nova da TON gerada (troca em andamento)',
    }[c.mudanca];
    await this.auditar({
      acao: 'mqtt_credencial', equipamentoId, operacao: texto, rota, resultado: 'ok',
      user: quem?.user ?? null, cliente: quem?.cliente,
      detalhes: {
        mqtt_usuario: c.usuario, mudanca: c.mudanca, topico_base: c.topicoBase, topico_anterior: c.topicoAnterior ?? null,
        ...(c.pendente ? { troca_de_senha: true } : {}),
      },
    });
  }

  private compilerEndpoint(rota: string): string {
    const base = this.config.get<string>('IOT_COMPILER_URL') || 'http://127.0.0.1:3211';
    return `${base.replace(/\/+$/, '')}${rota}`;
  }

  /** O compilador exige o token compartilhado (IOT_COMPILER_TOKEN) nas rotas que compilam. */
  private compilerHeaders(): Record<string, string> {
    const token = this.config.get<string>('IOT_COMPILER_TOKEN');
    return { 'Content-Type': 'application/json', ...(token ? { 'X-Compiler-Token': token } : {}) };
  }

  private getPublicBaseUrl(): string {
    const base = this.config.get<string>('IOT_ARTIFACTS_PUBLIC_BASE_URL');
    if (!base) {
      // Sem fallback hardcoded — URL de artefatos eh especifica do ambiente.
      // Configurar no .env (vide .env.example) antes de usar OTA.
      throw new InternalServerErrorException(
        'IOT_ARTIFACTS_PUBLIC_BASE_URL nao configurada no ambiente',
      );
    }
    return base.replace(/\/+$/, '');
  }
}
