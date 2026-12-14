import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, JwtAuthGuard, ScopedUser } from '@/core';
import { ReleOscilografiaService } from './rele-oscilografia.service';

/**
 * Oscilografia de relé de proteção (URP6000). `:equipamentoId` aceita o DJ (o que a ficha do DJ tem)
 * ou o próprio relé. Escopo por dono em todas as rotas (assertEntityInScope no serviço).
 * `GET :id/comtrade` mora no OscilografiasModule (ReleOscilografiaComtradeController): um escritor só.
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

  @Post('equipamento/:equipamentoId/relogio')
  @ApiOperation({ summary: 'Acerta o relógio do relé com a hora de Brasília (só equipe Aupus; com download em curso, agenda para o fim)' })
  async relogio(@Param('equipamentoId') equipamentoId: string, @CurrentUser() user?: ScopedUser) {
    return { data: await this.service.acertarRelogio(equipamentoId, user) };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Oscilografia decodificada: formas de onda, sinais digitais, fasores' })
  async detalhe(@Param('id') id: string, @CurrentUser() user?: ScopedUser) {
    return { data: await this.service.detalhe(id, user) };
  }

  @Patch(':id/analise')
  @ApiOperation({ summary: 'Salva o texto da análise e/ou marca como analisada' })
  async analise(@Param('id') id: string, @Body() body: { analise?: string; analisada?: boolean }, @CurrentUser() user?: ScopedUser) {
    return { data: await this.service.salvarAnalise(id, body ?? {}, user) };
  }
}
