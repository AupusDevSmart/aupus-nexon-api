import { Body, Controller, ForbiddenException, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public } from '@/core';
import { Cliente, type ClienteInfo } from '@/core/common/cliente-info';
import { FaltaEnergiaService } from './falta-energia.service';
import { FaltaEnergiaDeteccaoService } from './falta-energia-deteccao.service';
import { PermissionScopeService } from '@/core/modules/auth/permission-scope.service';
import { isGlobal, papelCanonico } from '@/core/modules/auth/papeis';
import { PontosDeteccaoDto } from './dto/pontos-deteccao.dto';
import { AvisarFaltaEnergiaDto, ListarFaltaEnergiaDto } from './dto/falta-energia.dto';

/**
 * Falta de energia (NEXON-145): TON avisa → chamado na concessionária pelo robô de WhatsApp do
 * WhatsAupus → protocolo de volta. Toda ação grava em auditoria_acessos (objeto_tipo 'falta_energia').
 */
@ApiTags('Falta de energia')
@Controller('falta-energia')
export class FaltaEnergiaController {
  constructor(
    private readonly faltaEnergia: FaltaEnergiaService,
    private readonly deteccao: FaltaEnergiaDeteccaoService,
    private readonly scope: PermissionScopeService,
  ) {}

  private assertConfig(user?: any) {
    if (!isGlobal(papelCanonico(user?.role))) throw new ForbiddenException('Só admin e analistas configuram os pontos da falta de energia');
  }

  @Get('deteccao/opcoes')
  @ApiOperation({ summary: 'Pontos que disparam a falta de energia / DJ caído, por unidade das plantas' })
  async opcoesDeteccao(@Query('planta_ids') plantaIds: string, @CurrentUser() user?: any) {
    this.assertConfig(user);
    const ids = String(plantaIds ?? '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 200);
    for (const id of ids) await this.scope.assertEntityInScope('planta', id, user);
    return { unidades: await this.deteccao.opcoes(ids) };
  }

  @Put('deteccao/unidade/:unidadeId')
  @ApiOperation({ summary: 'Salva (ou desliga) os pontos da detecção de uma unidade' })
  async salvarDeteccao(@Param('unidadeId') unidadeId: string, @Body() dto: PontosDeteccaoDto, @CurrentUser() user?: any) {
    this.assertConfig(user);
    await this.scope.assertEntityInScope('unidade', unidadeId.trim(), user);
    return this.deteccao.salvar(
      unidadeId.trim(),
      dto.ativo === false || !dto.ton_id
        ? null
        : {
            ton_id: dto.ton_id.trim(),
            bi: dto.bi ?? 'd1',
            bi_ok_valor: dto.bi_ok_valor ?? 1,
            inversor_ids: dto.inversor_ids?.map((x) => x.trim()) ?? null,
            reclamar_concessionaria: !!dto.reclamar_concessionaria,
          },
    );
  }

  @Get()
  @ApiOperation({ summary: 'Avisos de falta de energia (por chamado ou planta), no escopo do usuário' })
  listar(@Query() q: ListarFaltaEnergiaDto, @CurrentUser() user?: any) {
    return this.faltaEnergia.listar(q, user);
  }

  @Post('avisar')
  @ApiOperation({ summary: 'Avisar falta de energia à mão (admin e analistas): abre o chamado e manda ao robô na hora' })
  avisar(@Body() dto: AvisarFaltaEnergiaDto, @CurrentUser() user: any, @Cliente() cliente?: ClienteInfo) {
    return this.faltaEnergia.avisarManual(dto, user, cliente);
  }

  @Post(':id/reenviar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reenviar ao robô um aviso que falhou ou estava sem dados' })
  reenviar(@Param('id') id: string, @CurrentUser() user: any, @Cliente() cliente?: ClienteInfo) {
    return this.faltaEnergia.reenviar(id, user, cliente);
  }

  /**
   * Retorno do WhatsAupus (equatorial-bot dispatchCallback). Sem JWT: o token aleatório da URL é a
   * credencial (só o hash fica no banco) e vale para um único aviso.
   */
  @Public()
  @Post('whatsaupus/:token')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Callback do WhatsAupus com o protocolo da concessionária' })
  retorno(@Param('token') token: string, @Body() body: unknown) {
    return this.faltaEnergia.retornoWhatsaupus(token, body);
  }
}
