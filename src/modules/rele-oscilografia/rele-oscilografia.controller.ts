import { Body, Controller, Get, Param, Patch, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser, JwtAuthGuard, ScopedUser } from '@/core';
import { ReleOscilografiaService } from './rele-oscilografia.service';

/**
 * Oscilografia de relé de proteção (URP6000). `:equipamentoId` aceita o DJ (o que a ficha do DJ tem)
 * ou o próprio relé. Escopo por dono em todas as rotas (assertEntityInScope no serviço).
 * Doc: docs/IOT-RELE-OSCILOGRAFIA.md
 */
@ApiTags('Relé — Oscilografia')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('rele-oscilografia')
export class ReleOscilografiaController {
  constructor(private readonly service: ReleOscilografiaService) {}

  @Get('equipamento/:equipamentoId')
  @ApiOperation({ summary: 'Oscilografias salvas no NexON do relé deste DJ/relé (mais nova primeiro)' })
  async listar(@Param('equipamentoId') equipamentoId: string, @CurrentUser() user?: ScopedUser) {
    return { data: await this.service.listarDoEquipamento(equipamentoId, user) };
  }

  @Post('equipamento/:equipamentoId/baixar')
  @ApiOperation({ summary: '"Baixar do relé": lê a memória do relé e baixa as gravações que o NexON ainda não tem' })
  async baixar(@Param('equipamentoId') equipamentoId: string, @CurrentUser() user?: ScopedUser) {
    return { data: await this.service.baixarDoRele(equipamentoId, user) };
  }

  @Post('equipamento/:equipamentoId/disparar')
  @ApiOperation({ summary: 'Dispara uma gravação de teste no relé (só equipe Aupus; não atua saída)' })
  async disparar(@Param('equipamentoId') equipamentoId: string, @CurrentUser() user?: ScopedUser) {
    return { data: await this.service.dispararNoRele(equipamentoId, user) };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Oscilografia decodificada: formas de onda, sinais digitais, fasores' })
  async detalhe(@Param('id') id: string, @CurrentUser() user?: ScopedUser) {
    return { data: await this.service.detalhe(id, user) };
  }

  @Get(':id/comtrade')
  @ApiOperation({ summary: 'Arquivo COMTRADE (.cfg + .dat em .zip)' })
  async comtrade(@Param('id') id: string, @Res() res: Response, @CurrentUser() user?: ScopedUser) {
    const { nome, zip } = await this.service.comtrade(id, user);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
    res.send(zip);
  }

  @Patch(':id/analise')
  @ApiOperation({ summary: 'Salva o texto da análise e/ou marca como analisada' })
  async analise(@Param('id') id: string, @Body() body: { analise?: string; analisada?: boolean }, @CurrentUser() user?: ScopedUser) {
    return { data: await this.service.salvarAnalise(id, body ?? {}, user) };
  }
}
