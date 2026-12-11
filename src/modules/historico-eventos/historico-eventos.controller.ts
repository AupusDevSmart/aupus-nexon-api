import { Controller, Get, Query } from '@nestjs/common';
import { IsInt, IsISO8601, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { CurrentUser } from '@/core';
import { HistoricoEventosService } from './historico-eventos.service';

export class QueryHistoricoDto {
  /** Um equipamento (modal); sem ele, a tela geral com tudo que a pessoa pode ver. */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9 ]{1,40}$/)
  equipamentoId?: string;

  /** Cursor: eventos mais antigos que este instante (o `proximo` da página anterior). */
  @IsOptional()
  @IsISO8601()
  ate?: string;

  /** Tamanho da janela em dias (padrão: 30 no equipamento, 7 na tela geral). */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  @Type(() => Number)
  dias?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  limit?: number;
}

/**
 * Histórico de eventos (NEXON-203): substitui "Registros" dos modais e a tela
 * "Alarmes e eventos". Só leitura; a visibilidade é a da lista de equipamentos.
 */
@Controller('historico-eventos')
export class HistoricoEventosController {
  constructor(private readonly service: HistoricoEventosService) {}

  @Get()
  listar(@Query() q: QueryHistoricoDto, @CurrentUser() user?: any) {
    return this.service.listar(q, user);
  }

  @Get('resumo')
  resumo(@CurrentUser() user?: any) {
    return this.service.resumo(user);
  }
}
