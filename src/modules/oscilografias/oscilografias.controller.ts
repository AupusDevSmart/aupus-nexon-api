import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser, JwtAuthGuard, Permissions } from '@/core';
import { Cliente, type ClienteInfo } from '@/core/common/cliente-info';
import { OscilografiaAquisicaoService } from './aquisicao/aquisicao.service';
import {
  AtualizarOscilografiaDto,
  BaixarOscilografiaDto,
  ComtradeQueryDto,
  ConfigReleQueryDto,
  ListarOscilografiasDto,
  SalvarConfigReleDto,
} from './dto/oscilografias.dto';
import { OscilografiasService, type UsuarioOscilografia } from './oscilografias.service';

/**
 * Oscilografias do relé (NEXON-219) — contrato em docs/OSCILOGRAFIAS.md. JWT global; escopo do
 * equipamento (DJ) checado no service. `baixar` (caminho fixo) vem antes de `:id`.
 */
@ApiTags('Oscilografias')
@ApiBearerAuth()
@Controller('oscilografias')
export class OscilografiasController {
  constructor(
    private readonly oscilografias: OscilografiasService,
    private readonly aquisicao: OscilografiaAquisicaoService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Oscilografias do DJ, mais nova primeiro, + quantas faltam analisar' })
  listar(@Query() q: ListarOscilografiasDto, @CurrentUser() user?: UsuarioOscilografia) {
    return this.oscilografias.listar(q.equipamento_id, user);
  }

  @Post('baixar')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions('equipamentos.acionar_ponto')
  @ApiOperation({ summary: '«Baixar nova do relé»: lista a memória do relé e baixa a mais nova; devolve { id, status }' })
  baixar(@Body() dto: BaixarOscilografiaDto, @CurrentUser() user?: UsuarioOscilografia, @Cliente() cliente?: ClienteInfo) {
    return this.oscilografias.baixarManual(dto.equipamento_id, user, cliente, (eq) =>
      this.aquisicao.solicitar(eq, 'manual', user ?? null),
    );
  }

  @Get('rele-config')
  @ApiOperation({ summary: 'NEXON-230: cadastro do relé para a oscilografia (mapa de canais digitais, RTP/RTC real, tensão nominal, ajuste 78)' })
  configRele(@Query() q: ConfigReleQueryDto, @CurrentUser() user?: UsuarioOscilografia) {
    return this.oscilografias.obterConfigRele(q.equipamento_id, q.oscilografia_id, user);
  }

  @Put('rele-config')
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'NEXON-230: salva o cadastro do relé para a oscilografia (auditado)' })
  salvarConfigRele(@Body() dto: SalvarConfigReleDto, @CurrentUser() user?: UsuarioOscilografia, @Cliente() cliente?: ClienteInfo) {
    return this.oscilografias.salvarConfigRele(dto, user, cliente);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Metadados, comentário, equipamento e rótulo («Sobretensão (59)»)' })
  obter(@Param('id') id: string, @CurrentUser() user?: UsuarioOscilografia) {
    return this.oscilografias.obter(id, user);
  }

  @Get(':id/dados')
  @ApiOperation({ summary: 'Formato normalizado (amostras); a primeira abertura passa nova → pendente' })
  dados(@Param('id') id: string, @CurrentUser() user?: UsuarioOscilografia, @Cliente() cliente?: ClienteInfo) {
    return this.oscilografias.dados(id, user, cliente);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Comentário e/ou marcar como analisada (false volta para pendente)' })
  atualizar(
    @Param('id') id: string,
    @Body() dto: AtualizarOscilografiaDto,
    @CurrentUser() user?: UsuarioOscilografia,
    @Cliente() cliente?: ClienteInfo,
  ) {
    return this.oscilografias.atualizar(id, dto, user, cliente);
  }

  @Get(':id/comtrade')
  @ApiOperation({ summary: '.zip com .cfg + .dat (COMTRADE IEEE C37.111-1999, ASCII); ?ajustado=1 com zero e reescala da análise' })
  async comtrade(
    @Param('id') id: string,
    @Query() q: ComtradeQueryDto,
    @Res() res: Response,
    @CurrentUser() user?: UsuarioOscilografia,
    @Cliente() cliente?: ClienteInfo,
  ): Promise<void> {
    enviarZip(res, await this.oscilografias.comtrade(id, user, cliente, q.ajustado === true));
  }
}

function enviarZip(res: Response, { nome, zip }: { nome: string; zip: Buffer }): void {
  res.status(200);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Length', String(zip.length));
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="${nome.replace(/[^\w.-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nome)}`);
  res.end(zip);
}

/**
 * GET /rele-oscilografia/:id/comtrade — rota antiga (tela do relé), mesma guarda e escopo de antes
 * (JWT + escopo do relé), agora com o arquivo de /oscilografias/:id/comtrade: um escritor só.
 * As demais rotas /rele-oscilografia ficam no ReleOscilografiaController.
 */
@ApiTags('Relé — Oscilografia')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('rele-oscilografia')
export class ReleOscilografiaComtradeController {
  constructor(private readonly oscilografias: OscilografiasService) {}

  @Get(':id/comtrade')
  @ApiOperation({ summary: 'Arquivo COMTRADE (.cfg + .dat em .zip) — o mesmo de /oscilografias/:id/comtrade' })
  async comtrade(
    @Param('id') id: string,
    @Res() res: Response,
    @CurrentUser() user?: UsuarioOscilografia,
    @Cliente() cliente?: ClienteInfo,
  ): Promise<void> {
    enviarZip(res, await this.oscilografias.comtradeDoRele(id, user, cliente));
  }
}
