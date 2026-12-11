import {
  ForbiddenException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpStatus,
  Logger,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard, Public, CurrentUser, ScopedUser } from '@/core';
import { capacidades, papelCanonico } from '@/core/modules/auth/papeis';
import { IotCatalogService } from './iot-catalog.service';
import { CreateIotDeviceModeloDto } from './dto/create-iot-device-modelo.dto';
import { CreateIotDeviceTipoDto } from './dto/create-iot-device-tipo.dto';
import { IotCatalogResponseDto } from './dto/iot-catalog-response.dto';
import { UpdateIotDeviceModeloDto } from './dto/update-iot-device-modelo.dto';
import { UpdateIotDeviceTipoDto } from './dto/update-iot-device-tipo.dto';

@ApiTags('iot-catalog')
@Controller('iot-catalog')
export class IotCatalogController {
  private readonly logger = new Logger(IotCatalogController.name);

  constructor(private readonly service: IotCatalogService) {}

  /** Catálogo IoT é cadastro técnico: operador nem lista (PER-22). */
  private semOperador(user?: ScopedUser): void {
    if (user && papelCanonico(user.role) === 'operador') {
      throw new ForbiddenException('Recurso fora do escopo do usuario');
    }
  }

  /** Editar o catálogo vale para todas as usinas: só admin e analista de automação. */
  private exigirCadastroTecnico(user?: ScopedUser): void {
    if (!capacidades(papelCanonico(user?.role)).cadastroTecnico) {
      throw new ForbiddenException('Recurso fora do escopo do usuario');
    }
  }

  /**
   * Endpoint REST JSON do catalogo.
   *
   * Usado por:
   *  - UI admin (Fase 3) para edicao de tipos/modelos.
   *  - Hook React (useIotCatalog) — caminho limpo de longo prazo.
   *
   * Protegido por JWT pra alinhar com o restante das rotas. Editar = autenticado.
   * Se isso virar problema pro frontend, pode-se afrouxar pra "Public" pra leitura.
   */
  @Get()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Catalogo IoT completo (tipos + modelos)' })
  @ApiResponse({ status: HttpStatus.OK })
  async getCatalog(@CurrentUser() user?: ScopedUser): Promise<IotCatalogResponseDto> {
    this.semOperador(user);
    return this.service.getCatalog();
  }

  /**
   * Endpoint de compatibilidade com `iot-firmware-generator.v2.js`.
   *
   * Serve um arquivo JS que popula `window.DEVICE_POINTS`, `window.DEVICE_MODELS`
   * e os helpers (`getCatalogByType`, etc.). Substituicao direta do antigo
   * `/iot-device-catalog.v2.js` estatico.
   *
   * PUBLICO (sem auth) — carregado via <script> tag, browsers nao mandam
   * Authorization automaticamente. Nao tem dado confidencial no catalogo.
   *
   * Cache: Cache-Control max-age=60 + ETag.  ETag deriva do MAX(updated_at) das
   * tabelas. Quando admin salva mudanca, o version muda e o browser revalida.
   */
  @Get('device-catalog.js')
  @Public()
  @Header('Content-Type', 'application/javascript; charset=utf-8')
  // no-cache: browser DEVE revalidar a cada navegacao (HEAD/304 via ETag).
  // max-age=0 sozinho deixa o browser usar cache stale entre navegacoes da
  // mesma aba; no-cache forca o revalidate. Round-trip e cheap (304 sem body)
  // e garante que mudancas via UI admin propagam imediatamente sem F5 manual.
  @Header('Cache-Control', 'no-cache, must-revalidate')
  @ApiOperation({
    summary: 'Catalogo IoT em formato JS legado (compat com firmware-generator)',
    description: 'Gera o equivalente do antigo /iot-device-catalog.v2.js a partir do DB.',
  })
  @ApiResponse({ status: HttpStatus.OK })
  async getLegacyJs(
    @Headers('if-none-match') etag: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const { content, version } = await this.service.getLegacyJs();
    if (etag && etag === version) {
      res.status(HttpStatus.NOT_MODIFIED).end();
      return;
    }
    res.setHeader('ETag', version);
    res.status(HttpStatus.OK).send(content);
  }

  /**
   * Paleta do diagrama IoT (component_types + ton_caps + categories) reconstruida
   * do DB. Base pra Fase 2 (editor IoT ler a paleta do banco em vez do
   * iot-diagram.v2.js estatico). Publico — o editor carrega sem auth.
   */
  @Get('palette')
  @Public()
  @ApiOperation({ summary: 'Paleta do diagrama IoT (component types + ton_caps + categorias) do DB' })
  @ApiResponse({ status: HttpStatus.OK })
  async getPalette() {
    return this.service.getPalette();
  }

  // ==========================================================================
  // CRUD de tipos (autenticado)
  // ==========================================================================

  @Get('tipos')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Lista tipos IoT' })
  listTipos(@CurrentUser() user?: ScopedUser) {
    this.semOperador(user);
    return this.service.listTipos();
  }

  @Get('tipos/:id')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Detalhe de tipo IoT' })
  findTipo(@Param('id') id: string, @CurrentUser() user?: ScopedUser) {
    this.semOperador(user);
    return this.service.findTipo(id);
  }

  @Post('tipos')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Cria tipo IoT' })
  createTipo(@Body() dto: CreateIotDeviceTipoDto, @CurrentUser() user?: ScopedUser) {
    this.exigirCadastroTecnico(user);
    return this.service.createTipo(dto);
  }

  @Patch('tipos/:id')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Atualiza tipo IoT' })
  updateTipo(@Param('id') id: string, @Body() dto: UpdateIotDeviceTipoDto, @CurrentUser() user?: ScopedUser) {
    this.exigirCadastroTecnico(user);
    return this.service.updateTipo(id, dto);
  }

  @Delete('tipos/:id')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Remove tipo IoT (cascade nos modelos linkados)',
  })
  removeTipo(@Param('id') id: string, @CurrentUser() user?: ScopedUser) {
    this.exigirCadastroTecnico(user);
    return this.service.removeTipo(id);
  }

  // ==========================================================================
  // CRUD de modelos (autenticado)
  // ==========================================================================

  @Get('modelos')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Lista modelos IoT (filtra por ?tipo=codigo)' })
  listModelos(@Query('tipo') tipo?: string, @CurrentUser() user?: ScopedUser) {
    this.semOperador(user);
    return this.service.listModelos(tipo);
  }

  @Get('modelos/:id')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Detalhe de modelo IoT' })
  findModelo(@Param('id') id: string, @CurrentUser() user?: ScopedUser) {
    this.semOperador(user);
    return this.service.findModelo(id);
  }

  @Post('modelos')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Cria modelo IoT' })
  createModelo(@Body() dto: CreateIotDeviceModeloDto, @CurrentUser() user?: ScopedUser) {
    this.exigirCadastroTecnico(user);
    return this.service.createModelo(dto);
  }

  @Patch('modelos/:id')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Atualiza modelo IoT' })
  updateModelo(@Param('id') id: string, @Body() dto: UpdateIotDeviceModeloDto, @CurrentUser() user?: ScopedUser) {
    this.exigirCadastroTecnico(user);
    return this.service.updateModelo(id, dto, user as any);
  }

  @Delete('modelos/:id')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Remove modelo IoT' })
  removeModelo(@Param('id') id: string, @CurrentUser() user?: ScopedUser) {
    this.exigirCadastroTecnico(user);
    return this.service.removeModelo(id);
  }

  @Post('modelos/:id/duplicate')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Duplica modelo existente (mesmo tipo + mapeamento)',
    description: 'Util pra criar variantes (ex: SG250CX -> SG110CX so mudando num_mppts).',
  })
  duplicateModelo(@Param('id') id: string, @CurrentUser() user?: ScopedUser) {
    this.exigirCadastroTecnico(user);
    return this.service.duplicateModelo(id);
  }
}
