// src/modules/plantas/plantas.controller.ts - CORRIGIDO
import {
  Controller,
  Post,
  Get,
  Put,
  Delete,
  Param,
  Body,
  Query,
  HttpStatus,
  Logger,
  ValidationPipe,
  UseGuards,
  ForbiddenException,
  Patch,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBody,
  ApiParam,
  ApiQuery
} from '@nestjs/swagger';
import { PlantasService, PaginatedResponse, STATUS_PLANTA, StatusPlanta } from './plantas.service';
import { capacidades, papelCanonico } from '../auth/papeis';
import { Cliente, type ClienteInfo } from '../../common/cliente-info';
import { CreatePlantaDto } from './dto/create-planta.dto';
import { UpdatePlantaDto } from './dto/update-planta.dto';
import { FindAllPlantasDto } from './dto/find-all-plantas.dto';
import { Planta, ProprietarioBasico } from './entities/planta.entity';
import { UserProprietarioId } from '../auth/decorators/user-proprietario.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PermissionScopeService } from '../auth/permission-scope.service';
import { PlantaScopeGuard } from '../auth/guards/planta-scope.guard';
import { UsePlantaScope } from '../auth/decorators/planta-scope.decorator';

@ApiTags('plantas')
/**
 * Escopo por planta: proprietário/operador só veem e mexem nas plantas deles.
 * Rotas com id levam `@UsePlantaScope` (PlantaScopeGuard, antes de ler/gravar);
 * dono informado no body é conferido no handler, antes do service.
 */
@Controller('plantas') // ✅ CORRIGIDO: Remover 'api/v1' - só deixar 'plantas'
@UseGuards(PlantaScopeGuard)
export class PlantasController {
  private readonly logger = new Logger(PlantasController.name);

  constructor(
    private readonly plantasService: PlantasService,
    private readonly scope: PermissionScopeService,
  ) {}

  /**
   * Usuário com escopo não escolhe dono alheio: cria planta só em nome próprio
   * e não transfere a planta (dono diferente do atual = 403).
   */
  private async assertDonoPermitido(proprietarioId: string | undefined, user: any, donoAtual?: string | null) {
    const novo = proprietarioId?.trim();
    if (!this.scope.isScoped(await this.scope.getScope(user))) return;
    if (donoAtual !== undefined) {
      if (novo && novo !== (donoAtual ?? '').trim()) {
        throw new ForbiddenException('Sem permissão para trocar o proprietário da planta');
      }
      return;
    }
    if (!novo || novo !== String(user?.id ?? '').trim()) {
      throw new ForbiddenException('Planta nova só pode ser criada em nome do próprio usuário');
    }
  }

  // ✅ IMPORTANTE: Rota específica ANTES da rota genérica com parâmetro
  @Get('proprietarios')
  @Permissions('plantas.view')
  @ApiOperation({
    summary: 'Listar proprietários disponíveis',
    description: 'Retorna lista de usuários que podem ser proprietários de plantas'
  })
  @ApiResponse({ 
    status: HttpStatus.OK, 
    description: 'Lista de proprietários retornada com sucesso',
    type: [ProprietarioBasico]
  })
  async findProprietarios(
    @Query('comUnidades') comUnidades?: string,
    @CurrentUser() user?: any,
  ): Promise<ProprietarioBasico[]> {
    this.logger.log(`👥 [LIST PROPRIETARIOS] Buscando proprietários disponíveis (comUnidades: ${comUnidades})`);

    try {
      const proprietarios = await this.plantasService.findProprietarios(comUnidades === 'true', user);
      
      this.logger.log(`✅ [LIST PROPRIETARIOS] Encontrados ${proprietarios.length} proprietários`);
      return proprietarios;
      
    } catch (error) {
      this.logger.error(`❌ [LIST PROPRIETARIOS] Erro ao buscar proprietários:`, error.message);
      throw error;
    }
  }

  // ✅ ROTA: POST /api/v1/plantas (Criar nova planta)
  @Post()
  @Permissions('plantas.manage')
  @ApiOperation({
    summary: 'Criar nova planta',
    description: 'Cadastra uma nova planta no sistema com todas as informações necessárias'
  })
  @ApiBody({ type: CreatePlantaDto })
  @ApiResponse({ 
    status: HttpStatus.CREATED, 
    description: 'Planta criada com sucesso',
    type: Planta 
  })
  @ApiResponse({ 
    status: HttpStatus.BAD_REQUEST, 
    description: 'Dados inválidos ou erro de validação' 
  })
  @ApiResponse({ 
    status: HttpStatus.NOT_FOUND, 
    description: 'Proprietário não encontrado' 
  })
  @ApiResponse({ 
    status: HttpStatus.CONFLICT, 
    description: 'CNPJ já cadastrado no sistema' 
  })
  async create(@Body() createPlantaDto: CreatePlantaDto, @CurrentUser() user?: any): Promise<Planta> {
    await this.assertDonoPermitido(createPlantaDto?.proprietarioId, user);
    this.logger.log(`🏭 [CREATE PLANTA] Iniciando criação de planta`);
    this.logger.log(`📝 [CREATE PLANTA] Dados recebidos:`, JSON.stringify(createPlantaDto, null, 2));

    try {
      const planta = await this.plantasService.create(createPlantaDto);
      
      this.logger.log(`✅ [CREATE PLANTA] Planta criada com sucesso - ID: ${planta.id}`);
      return planta;
      
    } catch (error) {
      this.logger.error(`❌ [CREATE PLANTA] Erro ao criar planta:`, error.message);
      throw error;
    }
  }

  // ✅ ROTA: GET /api/v1/plantas (Listar plantas com filtros e paginação)
  @Get()
  @Permissions('plantas.view')
  @ApiOperation({
    summary: 'Listar plantas',
    description: 'Retorna lista paginada de plantas com filtros opcionais. Usuários não-admin veem apenas suas plantas.'
  })
  @ApiQuery({ name: 'page', required: false, type: Number, description: 'Número da página', example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Itens por página', example: 10 })
  @ApiQuery({ name: 'search', required: false, type: String, description: 'Busca por nome, CNPJ, localização' })
  @ApiQuery({ name: 'proprietarioId', required: false, type: String, description: 'Filtrar por proprietário (admin only)' })
  @ApiQuery({ name: 'orderBy', required: false, enum: ['nome', 'cnpj', 'localizacao', 'cidade', 'criadoEm', 'proprietario'], description: 'Campo para ordenação' })
  @ApiQuery({ name: 'orderDirection', required: false, enum: ['asc', 'desc'], description: 'Direção da ordenação' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Lista de plantas retornada com sucesso'
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Parâmetros inválidos'
  })
  async findAll(
    @Query(new ValidationPipe({ transform: true })) queryDto: FindAllPlantasDto,
    @UserProprietarioId() autoProprietarioId: string | null,
    @CurrentUser() user: any
  ): Promise<PaginatedResponse<Planta>> {
    // Auto-injetar proprietarioId para usuários não-admin
    const effectiveProprietarioId = autoProprietarioId || queryDto.proprietarioId;

    this.logger.log(`📋 [LIST PLANTAS] Buscando plantas - autoProprietarioId: ${autoProprietarioId}, queryProprietarioId: ${queryDto.proprietarioId}, effective: ${effectiveProprietarioId}`);

    try {
      const result = await this.plantasService.findAll({
        ...queryDto,
        proprietarioId: effectiveProprietarioId
      }, user);

      this.logger.log(`✅ [LIST PLANTAS] Encontradas ${result.data.length} plantas de ${result.pagination.total} total`);
      return result;

    } catch (error) {
      this.logger.error(`❌ [LIST PLANTAS] Erro ao buscar plantas:`, error.message);
      throw error;
    }
  }

  // ✅ ROTA: GET /api/v1/plantas/:id (Buscar planta específica)
  @Get(':id')
  @Permissions('plantas.view')
  @ApiOperation({
    summary: 'Buscar planta por ID',
    description: 'Retorna os detalhes de uma planta específica'
  })
  @ApiParam({
    name: 'id',
    description: 'ID da planta',
    example: 'plt_01234567890123456789012345'
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Planta encontrada com sucesso',
    type: Planta
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Planta não encontrada'
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'ID inválido'
  })
  @UsePlantaScope({ entity: 'planta' })
  async findOne(
    @Param('id') id: string,
    @CurrentUser() user: any
  ): Promise<Planta> {
    this.logger.log(`🔍 [GET PLANTA] Buscando planta com ID: ${id}`);

    try {
      const planta = await this.plantasService.findOne(id, user);

      this.logger.log(`✅ [GET PLANTA] Planta encontrada: ${planta.nome}`);
      return planta;

    } catch (error) {
      this.logger.error(`❌ [GET PLANTA] Erro ao buscar planta ${id}:`, error.message);
      throw error;
    }
  }

  // ✅ ROTA: GET /api/v1/plantas/:plantaId/unidades (Listar unidades da planta)
  @Get(':plantaId/unidades')
  @Permissions('unidades.view')
  @ApiOperation({
    summary: 'Listar unidades de uma planta',
    description: 'Retorna lista de unidades de uma planta com informações de diagramas. Usuários não-admin só veem suas plantas.'
  })
  @ApiParam({
    name: 'plantaId',
    description: 'ID da planta',
    example: 'plt_01234567890123456789012345'
  })
  @ApiQuery({ name: 'tipo', required: false, type: String, description: 'Filtrar por tipo (UFV, SUBESTACAO, etc.)' })
  @ApiQuery({ name: 'status', required: false, type: String, description: 'Filtrar por status' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Lista de unidades retornada com sucesso'
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Planta não encontrada'
  })
  @UsePlantaScope({ entity: 'planta', name: 'plantaId' })
  async findUnidadesByPlanta(
    @Param('plantaId') plantaId: string,
    @UserProprietarioId() autoProprietarioId: string | null,
    @CurrentUser() user: any,
    @Query('tipo') tipo?: string,
    @Query('status') status?: string,
  ) {
    this.logger.log(`🏢 [GET UNIDADES] Buscando unidades da planta ${plantaId} - autoProprietarioId: ${autoProprietarioId}`);

    try {
      const result = await this.plantasService.findUnidadesByPlanta(
        plantaId,
        tipo,
        status,
        autoProprietarioId,
        user,
      );

      this.logger.log(`✅ [GET UNIDADES] Encontradas ${result.data.length} unidades`);
      return result;

    } catch (error) {
      this.logger.error(`❌ [GET UNIDADES] Erro ao buscar unidades da planta ${plantaId}:`, error.message);
      throw error;
    }
  }

  // ✅ ROTA: PUT /api/v1/plantas/:id (Atualizar planta)
  // NEXON-184: status da planta (ativa | prototipo | inativa). Só "ativa" aparece no Início dos apps.
  @Patch(':id/status')
  @Permissions('plantas.manage')
  @ApiOperation({
    summary: 'Alterar o status da planta',
    description: 'ativa | prototipo | inativa. Só admin e analista de automação (marcarPlantaTeste). Vai para a trilha de auditoria (planta_status).',
  })
  @ApiParam({ name: 'id', description: 'ID da planta' })
  @ApiBody({ schema: { type: 'object', properties: { status: { type: 'string', enum: [...STATUS_PLANTA] } }, required: ['status'] } })
  async alterarStatus(
    @Param('id') id: string,
    @Body('status') status: StatusPlanta,
    @CurrentUser() user?: any,
    @Cliente() cliente?: ClienteInfo,
  ) {
    if (!capacidades(papelCanonico(user?.role)).marcarPlantaTeste) {
      throw new ForbiddenException('Só administrador ou analista de automação altera o status da planta');
    }
    return this.plantasService.alterarStatus(id, status, user, cliente);
  }

  @Put(':id')
  @Permissions('plantas.manage')
  @ApiOperation({
    summary: 'Atualizar planta',
    description: 'Atualiza os dados de uma planta existente'
  })
  @ApiParam({ 
    name: 'id', 
    description: 'ID da planta', 
    example: 'plt_01234567890123456789012345'
  })
  @ApiBody({ type: UpdatePlantaDto })
  @ApiResponse({ 
    status: HttpStatus.OK, 
    description: 'Planta atualizada com sucesso',
    type: Planta 
  })
  @ApiResponse({ 
    status: HttpStatus.NOT_FOUND, 
    description: 'Planta não encontrada' 
  })
  @ApiResponse({ 
    status: HttpStatus.BAD_REQUEST, 
    description: 'Dados inválidos ou erro de validação' 
  })
  @ApiResponse({ 
    status: HttpStatus.CONFLICT, 
    description: 'CNPJ já cadastrado por outra planta' 
  })
  @UsePlantaScope({ entity: 'planta' })
  async update(
    @Param('id') id: string,
    @Body() updatePlantaDto: UpdatePlantaDto,
    @CurrentUser() user?: any,
  ): Promise<Planta> {
    if (updatePlantaDto?.proprietarioId) {
      const atual = await this.plantasService.findOne(id, user);
      await this.assertDonoPermitido(updatePlantaDto.proprietarioId, user, atual.proprietarioId ?? null);
    }
    this.logger.log(`🔄 [UPDATE PLANTA] Atualizando planta ${id}`);
    this.logger.log(`📝 [UPDATE PLANTA] Dados recebidos:`, JSON.stringify(updatePlantaDto, null, 2));

    try {
      const planta = await this.plantasService.update(id, updatePlantaDto);

      this.logger.log(`✅ [UPDATE PLANTA] Planta atualizada com sucesso: ${planta.nome}`);
      return planta;

    } catch (error) {
      this.logger.error(`❌ [UPDATE PLANTA] Erro ao atualizar planta ${id}:`, error.message);
      throw error;
    }
  }

  // ✅ ROTA: DELETE /api/v1/plantas/:id (Deletar planta)
  @Delete(':id')
  @Permissions('plantas.manage')
  @ApiOperation({
    summary: 'Deletar planta',
    description: 'Remove uma planta e todas as suas dependências do sistema'
  })
  @ApiParam({
    name: 'id',
    description: 'ID da planta',
    example: 'plt_01234567890123456789012345'
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Planta deletada com sucesso'
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Planta não encontrada'
  })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description: 'Planta possui dependências que impedem a exclusão'
  })
  @UsePlantaScope({ entity: 'planta' })
  async remove(
    @Param('id') id: string,
    // A planta compartilhada com o Service só sai com a confirmação da tela (409 sem ela, 10/11/2026)
    @Query('confirmarCompartilhado') confirmarCompartilhado?: string,
  ): Promise<{ message: string; deletedUnits?: number; deletedEquipments?: number }> {
    // Fazer trim do ID para garantir que não há espaços
    const plantaId = id.trim();
    this.logger.log(`🗑️ [DELETE PLANTA] Deletando planta ${plantaId}`);

    try {
      const result = await this.plantasService.remove(plantaId, String(confirmarCompartilhado) === 'true');

      this.logger.log(`✅ [DELETE PLANTA] Planta ${plantaId} deletada com sucesso`);
      if (result.deletedUnits) {
        this.logger.log(`   📦 ${result.deletedUnits} unidade(s) deletada(s)`);
      }
      if (result.deletedEquipments) {
        this.logger.log(`   ⚙️ ${result.deletedEquipments} equipamento(s) deletado(s)`);
      }
      return result;

    } catch (error) {
      this.logger.error(`❌ [DELETE PLANTA] Erro ao deletar planta ${id}:`, error.message);
      throw error;
    }
  }
}