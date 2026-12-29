import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Permissions } from '@/core';
import { LoraBinarioService } from './lora-binario.service';

/** Protocolo LoRa binário (rev 16) — docs/IOT-LORA-PROTOCOLO-BINARIO.md. :tmId = TON gateway (TM). */
@ApiTags('IoT — LoRa binário')
@ApiBearerAuth()
@Controller('iot/lora')
export class LoraBinarioController {
  constructor(private readonly svc: LoraBinarioService) {}

  @Get(':tmId')
  @ApiOperation({ summary: 'Rede LoRa binária da TM: rede local, chave enviada?, SLs cadastradas, últimos eventos (sem a chave)' })
  situacao(@Param('tmId') tmId: string, @CurrentUser() user?: any) {
    return this.svc.situacao(tmId, user);
  }

  @Post(':tmId/configurar')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Gera a chave da instalação (se não existe) e manda à TM com a rede local {rede?: 0-3}. A TM reinicia para valer.' })
  configurar(@Param('tmId') tmId: string, @Body() body: { rede?: number }, @CurrentUser() user?: any) {
    return this.svc.configurarTm(tmId, body?.rede, user);
  }

  @Post(':tmId/reiniciar')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Reinicia a TM (a chave nova só vale depois do boot)' })
  reiniciar(@Param('tmId') tmId: string, @CurrentUser() user?: any) {
    return this.svc.reiniciarTm(tmId, user);
  }

  @Get(':tmId/chave')
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Comandos Serial para gravar a chave e o endereço nas SLs (só administradores; fica registrado no log)' })
  chave(@Param('tmId') tmId: string, @CurrentUser() user: any) {
    return this.svc.revelarChave(tmId, user);
  }

  @Post(':tmId/tons')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Cadastra a SL na TM {ton_id, endereco 1-30, driver 0|1|2, par_endereco?, rota?}' })
  cadastrar(@Param('tmId') tmId: string, @Body() body: any, @CurrentUser() user?: any) {
    return this.svc.cadastrarTon(tmId, body, user);
  }

  @Delete(':tmId/tons/:tonId')
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Tira a SL da TM (volta a ser tratada pelo JSON)' })
  remover(@Param('tmId') tmId: string, @Param('tonId') tonId: string, @CurrentUser() user?: any) {
    return this.svc.removerTon(tmId, tonId, user);
  }

  @Post('ton/:tonId/:acao')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.manage', 'equipamentos.comandar')
  @ApiOperation({ summary: 'Diagnóstico pela TM: parar | consulta | ident | leituras0 | leituras1' })
  diagnostico(@Param('tonId') tonId: string, @Param('acao') acao: string, @CurrentUser() user?: any) {
    return this.svc.comandoDiagnostico(tonId, acao, user);
  }
}
