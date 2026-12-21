import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard, CurrentUser, ScopedUser } from '@/core';
import { MANUAL_SMART_TON_URL, TonInventarioService } from './ton-inventario.service';
import { CriarTonDto, DefeitoTonDto, EtiquetasDto, ImportarTonsDto } from './ton-inventario.dto';

/**
 * Inventário das placas TON (SN físico da etiqueta A) + geração das etiquetas para a Elgin i8.
 * Ferramenta interna: admin e analista de automação (cadastroTecnico).
 */
@ApiTags('TON — Inventário e etiquetas')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('ton-inventario')
export class TonInventarioController {
  constructor(private readonly service: TonInventarioService) {}

  @Get()
  @ApiOperation({ summary: 'Lista as TONs cadastradas (SN, MAC, onde estão instaladas)' })
  async listar(@CurrentUser() user?: ScopedUser) {
    this.service.assertPode(user);
    return { data: { tons: await this.service.listar(), proximo_seq: await this.service.proximoSeq(), manual_url: MANUAL_SMART_TON_URL } };
  }

  @Post()
  @ApiOperation({ summary: 'Cadastra uma TON (SN = próximo da sequência, ou o informado)' })
  async criar(@Body() body: CriarTonDto, @CurrentUser() user?: ScopedUser) {
    this.service.assertPode(user);
    return { data: await this.service.criar(body, user) };
  }

  @Post('importar')
  @ApiOperation({ summary: 'Importa a tabela copiada do mac-scanner (só insere o que é novo)' })
  async importar(@Body() body: ImportarTonsDto, @CurrentUser() user?: ScopedUser) {
    this.service.assertPode(user);
    return { data: await this.service.importar(body.texto, user) };
  }

  @Patch(':seq/defeito')
  @ApiOperation({ summary: 'Marca ou desmarca a placa como com defeito' })
  async defeito(@Param('seq', ParseIntPipe) seq: number, @Body() body: DefeitoTonDto, @CurrentUser() user?: ScopedUser) {
    this.service.assertPode(user);
    return { data: await this.service.marcarDefeito(seq, body.defeito, body.defeito_obs) };
  }

  @Delete(':seq')
  @ApiOperation({ summary: 'Remove um cadastro (correção de erro)' })
  async remover(@Param('seq', ParseIntPipe) seq: number, @CurrentUser() user?: ScopedUser) {
    this.service.assertPode(user);
    return { data: await this.service.remover(seq) };
  }

  @Post('etiquetas')
  @ApiOperation({ summary: 'PDF das etiquetas A (1 bit, 203 dpi, folhas 72 x 210 mm, 9 ou 12 por folha)' })
  async etiquetas(@Body() body: EtiquetasDto, @Res() res: Response, @CurrentUser() user?: ScopedUser) {
    this.service.assertPode(user);
    const n = body.por_folha ?? 12;
    const pdf = await this.service.gerarEtiquetas(body.seqs, n, body.defeitos);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Etiquetas_TON_i8_${n}_por_folha_1bit.pdf"`);
    res.send(pdf);
  }
}
