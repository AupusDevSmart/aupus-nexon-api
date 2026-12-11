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
} from './dto/trigger-ota.dto';
import { JwtAuthGuard, Permissions } from '@/core';
import { PlantaScopeGuard } from '@/core/modules/auth/guards/planta-scope.guard';
import { UsePlantaScope } from '@/core/modules/auth/decorators/planta-scope.decorator';

@ApiTags('OTA')
@ApiBearerAuth()
@Controller('equipamentos/:id/ota')
@UseGuards(JwtAuthGuard)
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
  ): Promise<OtaStatusResponseDto> {
    return this.otaService.triggerOta(id, dto);
  }

  @Post('teste-bancada')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Grava o firmware de TESTE DE BANCADA por OTA (volta ao normal pelo compilar-e-publicar)',
    description: 'Publica em {topico_mqtt}/ota/cmd o .bin pré-compilado do teste, com target_mac. O teste (ota_safety v3) '
      + 'escuta AUPUS_TESTE/ota/cmd pelo cabo ou WiFi; o próximo compilar-e-publicar desta TON vai também por lá.',
  })
  @ApiParam({ name: 'id', description: 'ID do equipamento da TON (CUID)' })
  async testeBancada(@Param('id') id: string, @Body() dto: TesteBancadaOtaDto) {
    return this.otaService.enviarTesteBancada(id, dto.modelo);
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
  @UseGuards(PlantaScopeGuard)
  @UsePlantaScope({ entity: 'equipamento' })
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
  ): Promise<OtaStatusResponseDto> {
    return this.otaService.compileAndPublish(id, dto);
  }
}
