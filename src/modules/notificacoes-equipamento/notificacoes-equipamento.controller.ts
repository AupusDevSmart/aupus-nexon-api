import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@/core';
import { EquipeTecnicaGuard } from '@/core/modules/auth/guards/equipe-tecnica.guard';
import { Cliente, type ClienteInfo } from '@/core/common/cliente-info';
import { NotificacoesEquipamentoService } from './notificacoes-equipamento.service';
import { CopiarNotificacoesDto, ListarEquipamentosDto, NobreakDto, SalvarNotificacoesDto } from './dto/notificacoes-equipamento.dto';

/** NEXON-213 — Relatórios › Notificações. Só admin e analistas (equipe técnica). */
@ApiTags('Notificações por equipamento')
@UseGuards(EquipeTecnicaGuard)
@Controller('notificacoes-equipamento')
export class NotificacoesEquipamentoController {
  constructor(private readonly service: NotificacoesEquipamentoService) {}

  @Get('equipamentos')
  @ApiOperation({ summary: 'Equipamentos da instalação, com o tipo (para o seletor)' })
  equipamentos(@Query() q: ListarEquipamentosDto, @CurrentUser() user: any) {
    return this.service.listarEquipamentos(q.unidade_id, user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Eventos do equipamento, configuração de cada um e quem tem acesso' })
  obter(@Param('id') id: string, @CurrentUser() user: any) {
    return this.service.obter(id, user);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Grava a configuração dos eventos do equipamento' })
  salvar(@Param('id') id: string, @Body() dto: SalvarNotificacoesDto, @CurrentUser() user: any, @Cliente() cliente?: ClienteInfo) {
    return this.service.salvar(id, dto.eventos, user, cliente);
  }

  @Post(':id/copiar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Repetir configuração: copia para outros equipamentos' })
  copiar(@Param('id') id: string, @Body() dto: CopiarNotificacoesDto, @CurrentUser() user: any, @Cliente() cliente?: ClienteInfo) {
    return this.service.copiar(id, dto.destino_ids, user, cliente);
  }

  @Put(':id/nobreak')
  @ApiOperation({ summary: 'TON com nobreak (habilita falta de energia)' })
  nobreak(@Param('id') id: string, @Body() dto: NobreakDto, @CurrentUser() user: any, @Cliente() cliente?: ClienteInfo) {
    return this.service.definirNobreak(id, dto.tem_nobreak, user, cliente);
  }
}
