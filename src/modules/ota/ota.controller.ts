import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiParam,
} from '@nestjs/swagger';
import { OtaService } from './ota.service';
import {
  TriggerOtaDto,
  CompilePublishOtaDto,
  OtaStatusResponseDto,
  GravacaoUsbDto,
  MacUsbDto,
  TesteBancadaOtaDto,
  CompilarFirmwareDto,
} from './dto/trigger-ota.dto';

type Autor = { id?: string; nome?: string; role?: string } | undefined;

/** Roda a ação e grava na auditoria o resultado (ok ou erro), com versão/md5 quando houver. */
async function comAuditoria<T>(
  ota: OtaService,
  base: { acao: 'ton_ota' | 'firmware_compilado'; equipamentoId: string | null; operacao: string; rota: string;
          user: Autor; cliente?: ClienteInfo; detalhes?: Record<string, unknown> },
  fn: () => Promise<T>,
  extrair?: (r: T) => Record<string, unknown>,
): Promise<T> {
  try {
    const r = await fn();
    await ota.auditar({ ...base, resultado: 'ok', detalhes: { ...base.detalhes, ...(extrair ? extrair(r) : {}) } });
    return r;
  } catch (e) {
    await ota.auditar({ ...base, resultado: 'erro', detalhes: { ...base.detalhes, erro: (e as Error)?.message?.slice(0, 300) } });
    throw e;
  }
}

const resumoOta = (r: any) => ({
  versao: r?.versao_firmware ?? r?.version ?? null, md5: r?.md5 ?? null, tamanho: r?.size ?? null,
  // Sem a URL do .bin: ele carrega a senha MQTT da TON (NEXON-208).
  execucao_id: r?.execucao_id ?? null,
  mqtt_credencial: r?.mqtt_credencial ?? null, mqtt_usuario: r?.mqtt_usuario ?? null,
});
import { JwtAuthGuard, Permissions, CurrentUser, Cliente, ClienteInfo } from '@/core';
import { PlantaScopeGuard } from '@/core/modules/auth/guards/planta-scope.guard';
import { EquipeTecnicaGuard } from '@/core/modules/auth/guards/equipe-tecnica.guard';
import { UsePlantaScope } from '@/core/modules/auth/decorators/planta-scope.decorator';

@ApiTags('OTA')
@ApiBearerAuth()
@Controller('equipamentos/:id/ota')
// Toda rota da TON passa pelo escopo da planta (NEXON-204): sem isso, quem tem
// equipamentos.manage numa planta gravava firmware na TON de outro cliente.
@UseGuards(JwtAuthGuard, EquipeTecnicaGuard, PlantaScopeGuard)
@UsePlantaScope({ entity: 'equipamento' })
@Permissions('equipamentos.manage')
export class OtaController {
  constructor(private readonly otaService: OtaService) {}

  @Post('publicar')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Dispara OTA para um equipamento com firmware já publicado',
    description:
      'Publica um comando MQTT em {topico_mqtt}/ota/cmd com a URL do firmware. ' +
      'A TON faz o download via HTTP(S), grava via Update.h, e reinicia.',
  })
  @ApiParam({ name: 'id', description: 'ID do equipamento (CUID)' })
  @ApiResponse({
    status: 202,
    description: 'Comando OTA publicado no broker',
    type: OtaStatusResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Equipamento sem MQTT / payload inválido' })
  @ApiResponse({ status: 404, description: 'Equipamento não encontrado' })
  @ApiResponse({ status: 503, description: 'MQTT broker ou compiler indisponível' })
  async publicarOta(
    @Param('id') id: string,
    @Body() dto: TriggerOtaDto,
    @CurrentUser() user?: Autor,
    @Cliente() cliente?: ClienteInfo,
  ): Promise<OtaStatusResponseDto> {
    return comAuditoria(this.otaService, {
      acao: 'ton_ota', equipamentoId: id, operacao: 'OTA disparado com firmware já publicado',
      rota: `/equipamentos/${id}/ota/publicar`, user, cliente,
      detalhes: { url: dto.url, md5: dto.md5 ?? null, versao: dto.version ?? null, target_mac: dto.target_mac ?? null },
    }, () => this.otaService.triggerOta(id, dto), resumoOta);
  }

  @Post('teste-bancada')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Grava o firmware de TESTE DE BANCADA por OTA (volta ao normal pelo compilar-e-publicar)',
    description: 'Publica em {topico_mqtt}/ota/cmd o .bin pré-compilado do teste, com target_mac. O teste (ota_safety v3) '
      + 'escuta AUPUS_TESTE/ota/cmd pelo cabo ou WiFi; o próximo compilar-e-publicar desta TON vai também por lá.',
  })
  @ApiParam({ name: 'id', description: 'ID do equipamento da TON (CUID)' })
  async testeBancada(@Param('id') id: string, @Body() dto: TesteBancadaOtaDto, @CurrentUser() user?: Autor, @Cliente() cliente?: ClienteInfo) {
    return comAuditoria(this.otaService, {
      acao: 'ton_ota', equipamentoId: id, operacao: `OTA de teste de bancada (${dto.modelo})`,
      rota: `/equipamentos/${id}/ota/teste-bancada`, user, cliente, detalhes: { modelo: dto.modelo },
    }, () => this.otaService.enviarTesteBancada(id, dto.modelo), resumoOta);
  }

  @Post('gravacao-usb')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Registra uma gravação local pela USB para confirmar quando a TON anunciar a versão gravada' })
  @ApiParam({ name: 'id', description: 'ID do equipamento da TON (CUID)' })
  async gravacaoUsb(@Param('id') id: string, @Body() dto: GravacaoUsbDto) {
    return this.otaService.registrarGravacaoUsb(id, dto.versao_firmware);
  }

  @Post('mac-usb')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Anota na TON o MAC lido pela USB logo após a gravação (recusa se o MAC já é de outra TON)' })
  @ApiParam({ name: 'id', description: 'ID do equipamento da TON (CUID)' })
  async macUsb(@Param('id') id: string, @Body() dto: MacUsbDto) {
    return this.otaService.registrarMacUsb(id, dto.mac_address);
  }

  @Get('ultima')
  @ApiOperation({ summary: 'Acompanhamento do último OTA da TON (publicado → baixando → reiniciando → confirmado/falhou)' })
  @ApiParam({ name: 'id', description: 'ID do equipamento (CUID)' })
  async ultima(@Param('id') id: string) {
    return this.otaService.ultimaExecucao(id);
  }

  @Post('trocar-senha-mqtt')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Pede a troca da senha MQTT da TON (NEXON-222)',
    description: 'Nada muda no broker agora: o próximo compilar-e-publicar (ou gravação USB) sai com usuário e senha novos, '
      + 'o broker aceita os dois até a TON voltar rodando o firmware novo, e aí o antigo sai.',
  })
  @ApiParam({ name: 'id', description: 'ID do equipamento da TON (CUID)' })
  async trocarSenhaMqtt(@Param('id') id: string, @CurrentUser() user?: Autor, @Cliente() cliente?: ClienteInfo) {
    try {
      const r = await this.otaService.pedirTrocaDeSenhaMqtt(id);
      await this.otaService.auditar({
        acao: 'mqtt_credencial', equipamentoId: id, operacao: 'Troca da senha MQTT da TON pedida',
        rota: `/equipamentos/${id}/ota/trocar-senha-mqtt`, user, cliente, resultado: 'ok',
        detalhes: { mudanca: 'troca_pedida', mqtt_usuario: r.usuario },
      });
      return r;
    } catch (e) {
      await this.otaService.auditar({
        acao: 'mqtt_credencial', equipamentoId: id, operacao: 'Troca da senha MQTT da TON pedida',
        rota: `/equipamentos/${id}/ota/trocar-senha-mqtt`, user, cliente, resultado: 'erro',
        detalhes: { mudanca: 'troca_pedida', erro: (e as Error)?.message?.slice(0, 300) },
      });
      throw e;
    }
  }

  @Post('compilar-e-publicar')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Compila o firmware e dispara OTA em uma única operação',
    description:
      'Envia os arquivos do projeto ao firmware-compiler, que compila com PlatformIO, ' +
      'salva o .bin em /iot-compile/artifacts/ e retorna URL + md5. ' +
      'Em seguida publica o comando OTA via MQTT.',
  })
  @ApiParam({ name: 'id', description: 'ID do equipamento (CUID)' })
  @ApiResponse({
    status: 202,
    description: 'Firmware compilado, artefato publicado e comando OTA enviado',
    type: OtaStatusResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Compilação falhou / equipamento sem MQTT' })
  @ApiResponse({ status: 404, description: 'Equipamento não encontrado' })
  @ApiResponse({ status: 503, description: 'Compiler ou MQTT indisponível' })
  async compilarEPublicar(
    @Param('id') id: string,
    @Body() dto: CompilePublishOtaDto,
    @CurrentUser() user?: Autor,
    @Cliente() cliente?: ClienteInfo,
  ): Promise<OtaStatusResponseDto> {
    return comAuditoria(this.otaService, {
      acao: 'ton_ota', equipamentoId: id, operacao: `Firmware ${dto.version} compilado e enviado por OTA`,
      rota: `/equipamentos/${id}/ota/compilar-e-publicar`, user, cliente,
      detalhes: { versao: dto.version, projeto: dto.name, target_mac: dto.target_mac ?? null, arquivos: Object.keys(dto.files ?? {}).length },
    }, () => this.otaService.compileAndPublish(id, dto, { user, cliente }), resumoOta);
  }
}

/**
 * Compilação para gravar pela USB (NEXON-204). Antes o navegador chamava o compilador direto em
 * /iot-compile/compile, sem login; agora só pela API, com permissão e auditoria.
 */
@ApiTags('OTA')
@ApiBearerAuth()
@Controller('firmware')
@UseGuards(JwtAuthGuard, EquipeTecnicaGuard, PlantaScopeGuard)
@Permissions('equipamentos.manage')
export class FirmwareController {
  constructor(private readonly otaService: OtaService) {}

  @Post('compilar')
  @HttpCode(HttpStatus.OK)
  @UsePlantaScope({ entity: 'equipamento', from: 'body', name: 'equipamento_id', optional: true })
  @ApiOperation({ summary: 'Compila o firmware da TON (para gravar pela USB); devolve o .bin em base64' })
  async compilar(@Body() dto: CompilarFirmwareDto, @CurrentUser() user?: Autor, @Cliente() cliente?: ClienteInfo) {
    return comAuditoria(this.otaService, {
      acao: 'firmware_compilado', equipamentoId: dto.equipamento_id ?? null,
      operacao: `Firmware compilado para gravação pela USB (${dto.name})`, rota: '/firmware/compilar', user, cliente,
      detalhes: { projeto: dto.name, arquivos: Object.keys(dto.files ?? {}).length },
    }, () => this.otaService.compilar(dto, { user, cliente }), (r) => ({
      tamanho: r?.firmware_size ?? null, mqtt_credencial: r?.mqtt_credencial ?? null, mqtt_usuario: r?.mqtt_usuario ?? null,
    }));
  }
}
