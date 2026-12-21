import {
  Optional,
  Logger,
  Controller,
  Get,
  Post,
  Put,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  HttpStatus,
  HttpCode,
  UseInterceptors,
  UseGuards,
  UploadedFile,
  BadRequestException,
  Res,
  StreamableFile,
} from '@nestjs/common';
import type { Response } from 'express';
import * as fs from 'fs';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery, ApiConsumes, ApiParam } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { EquipamentosService } from './equipamentos.service';
import { EquipamentosDataService } from './services/equipamentos-data.service';
import { AnexosEquipamentosService } from './anexos-equipamentos.service';
import { CreateEquipamentoDto } from './dto/create-equipamento.dto';
import { UpdateEquipamentoDto } from './dto/update-equipamento.dto';
import { EquipamentoQueryDto } from './dto/equipamento-query.dto';
import { CreateComponenteUARDto } from './dto/componente-uar.dto';
import { ConfigurarMqttDto } from './dto/configurar-mqtt.dto';
import { CreateEquipamentoRapidoDto } from './dto/create-equipamento-rapido.dto';
import { CreateEquipamentosLoteDto } from './dto/create-equipamentos-lote.dto';
import { ProximoSequencialDto } from './dto/proximo-sequencial.dto';
import { ReplicarAnexosDto } from './dto/replicar-anexos.dto';
import { UserProprietarioId } from '../auth/decorators/user-proprietario.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PermissionScopeService } from '../auth/permission-scope.service';
import { PlantaScopeGuard } from '../auth/guards/planta-scope.guard';
import { UsePlantaScope } from '../auth/decorators/planta-scope.decorator';
import { ExportacaoAuditoriaService } from '../usuarios/exportacao-auditoria.service';
import { AuditoriaAcessosService } from '../usuarios/auditoria-acessos.service';
import { normalizarPapel } from '../auth/permission-scope.service';
import { Cliente, type ClienteInfo } from '../../common/cliente-info';

/**
 * Escopo por planta: TODA rota que recebe id de equipamento, anexo ou unidade
 * declara @UsePlantaScope e o PlantaScopeGuard valida ANTES de pipes,
 * interceptors (multer grava upload no disco) e do handler. As rotas de export
 * auditadas (anexo download, dados atual/histórico, lista de anexos) checam
 * dentro do handler, primeiro passo, para gravar também a recusa na trilha.
 */
@ApiTags('Equipamentos')
@Controller('equipamentos')
@UseGuards(PlantaScopeGuard)
export class EquipamentosController {
  constructor(
    private readonly equipamentosService: EquipamentosService,
    private readonly equipamentosDataService: EquipamentosDataService,
    private readonly anexosService: AnexosEquipamentosService,
    private readonly scope: PermissionScopeService,
    private readonly exportacoes: ExportacaoAuditoriaService,
    @Optional() private readonly auditoria?: AuditoriaAcessosService,
  ) {}

  @Post()
  @UsePlantaScope(
    { entity: 'unidade', from: 'body', name: 'unidade_id', optional: true },
    { entity: 'equipamento', from: 'body', name: 'equipamento_pai_id', optional: true },
  )
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Criar novo equipamento/componente' })
  @ApiResponse({ status: 201, description: 'Equipamento criado com sucesso' })
  @ApiResponse({ status: 400, description: 'Dados inválidos' })
  create(@Body() createDto: CreateEquipamentoDto) {
    return this.equipamentosService.create(createDto);
  }

  @Post('lote')
  @UsePlantaScope(
    { entity: 'unidade', from: 'body', name: 'unidade_id', optional: true },
    { entity: 'equipamento', from: 'body', name: 'equipamento_pai_id', optional: true },
  )
  @Permissions('equipamentos.manage')
  @ApiOperation({
    summary: 'Cadastrar vários equipamentos iguais de uma vez',
    description:
      'O bloco comum vale para todos; o array de itens traz o que muda entre eles ' +
      '(nome, TAG, número de série e localização específica). Ou entram todos, ou ' +
      'não entra nenhum. O plano de manutenção não faz parte do lote: ele é ' +
      'vinculado por equipamento depois.',
  })
  @ApiResponse({ status: 201, description: 'Equipamentos criados' })
  @ApiResponse({ status: 400, description: 'Lote recusado — a mensagem lista o que corrigir' })
  criarEmLote(@Body() dto: CreateEquipamentosLoteDto) {
    return this.equipamentosService.criarEmLote(dto);
  }

  @Post('rapido')
  @UsePlantaScope({ entity: 'unidade', from: 'body', name: 'unidade_id' })
  @Permissions('equipamentos.manage')
  @ApiOperation({
    summary: 'Criar equipamento rapidamente com dados mínimos',
    description: 'Cria equipamento para uso imediato no diagrama. Apenas tipo e unidade são obrigatórios. O nome é gerado automaticamente se não fornecido. Dados completos podem ser preenchidos depois na página de cadastro.'
  })
  @ApiResponse({
    status: 201,
    description: 'Equipamento criado rapidamente. Complete os dados depois.',
    schema: {
      example: {
        success: true,
        message: 'Equipamento criado rapidamente. Complete os dados depois na página de cadastro.',
        data: {
          id: 'cmhcg1w27000ejqo84gbjeyty',
          nome: 'Medidor 1',
          tag: 'MED-001',
          classificacao: 'UC',
          criticidade: '3',
          em_operacao: 'sim',
          tipoEquipamento: {
            id: '01JAQTE1MOTOR000000000017',
            codigo: 'MEDIDOR',
            nome: 'Medidor de Energia'
          }
        }
      }
    }
  })
  @ApiResponse({ status: 400, description: 'Dados inválidos' })
  @ApiResponse({ status: 404, description: 'Unidade ou tipo de equipamento não encontrado' })
  async criarEquipamentoRapido(
    @Body() createDto: CreateEquipamentoRapidoDto,
    @CurrentUser() user?: any,
    @Cliente() cliente?: ClienteInfo,
  ) {
    const resultado = await this.equipamentosService.criarEquipamentoRapido(createDto);
    const id = String(resultado?.data?.id ?? '').trim();
    if (id) await this.auditarEdicao(id, { linha: {}, dadosTecnicos: {}, plantaId: null, unidadeId: null }, user, cliente, 'criacao');
    return resultado;
  }

  @Get()
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Listar equipamentos com filtros e paginação. Usuários não-admin veem apenas seus equipamentos.' })
  @ApiResponse({ status: 200, description: 'Lista de equipamentos' })
  findAll(
    @Query() query: EquipamentoQueryDto,
    @UserProprietarioId() autoProprietarioId: string | null,
    @CurrentUser() user: any
  ) {
    return this.equipamentosService.findAll({
      ...query,
      proprietario_id: autoProprietarioId || query.proprietario_id
    }, user);
  }

  @Get('proximo-sequencial')
  @UsePlantaScope({ entity: 'unidade', from: 'query', name: 'unidade_id', optional: true })
  @Permissions('equipamentos.view')
  @ApiOperation({
    summary: 'De onde continuar a numeração de nomes e TAGs',
    description:
      'Devolve o próximo número livre para um prefixo. Nome conta por unidade; TAG conta ' +
      'global. Usado pelo cadastro em lote e pelo duplicar para que o novo equipamento ' +
      'siga o que já existe, e não o que foi copiado.',
  })
  @ApiResponse({ status: 200, description: '{ proximo_nome, proximo_tag }' })
  proximoSequencial(@Query() dto: ProximoSequencialDto) {
    return this.equipamentosService.proximoSequencial(dto);
  }

  @Get('tipos-unifilar')
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Tipos disponíveis no cadastro do unifilar (disp_unifilar), com sigla' })
  tiposUnifilar() {
    return this.equipamentosService.tiposUnifilar();
  }

  @Get('proxima-tag')
  @UsePlantaScope({ entity: 'unidade', from: 'query', name: 'unidade_id', optional: true })
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Prévia da próxima TAG (sigla do tipo + sequencial por unidade)' })
  proximaTag(
    @Query('tipo_equipamento_id') tipoEquipamentoId: string,
    @Query('unidade_id') unidadeId: string,
  ) {
    return this.equipamentosService.proximaTag(tipoEquipamentoId, unidadeId);
  }

  @Get('ucs-disponiveis')
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Listar equipamentos UC disponíveis para serem pais de UAR' })
  @ApiResponse({ status: 200, description: 'Lista de equipamentos UC' })
  findEquipamentosUC(@CurrentUser() user?: any) {
    return this.equipamentosService.findEquipamentosUC(user);
  }

  // ==================== ANEXOS ====================
  // ATENÇÃO à ordem: estas rotas precisam vir ANTES de @Get(':id') e
  // @Delete(':id'). O Nest casa na ordem de declaração, e depois de :id um
  // GET /equipamentos/anexos/xxx/download entraria em findOne com id='anexos'.

  @Get('anexos/:anexoId/download')
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Baixar um anexo do equipamento' })
  @ApiResponse({ status: 200, description: 'Download iniciado' })
  @ApiResponse({ status: 404, description: 'Anexo não encontrado' })
  async downloadAnexo(
    @Param('anexoId') anexoId: string,
    @Res({ passthrough: true }) res: Response,
    @CurrentUser() user?: any,
    @Cliente() cliente?: ClienteInfo,
  ) {
    // 1º escopo (dono resolvido pelo anexo no banco), depois metadados e arquivo.
    const { anexo, caminho } = await this.exportacoes.executar(
      { user, cliente, tipo: 'anexo_equipamento', anexo: { tipo: 'equipamento', id: anexoId }, linhas: 1 },
      async () => {
        await this.scope.assertEntityInScope('anexo_equipamento', anexoId, user);
        const anexo = await this.anexosService.buscarAnexo(anexoId);
        return { anexo, caminho: await this.anexosService.obterCaminhoArquivo(anexoId) };
      },
      { resumo: ({ anexo }) => ({ formato: anexo.mime_type, extra: { tamanho: Number(anexo.tamanho) } }) },
    );

    res.set({
      'Content-Type': anexo.mime_type,
      'Content-Disposition': `attachment; filename="${encodeURIComponent(anexo.nome_original)}"`,
      'Content-Length': anexo.tamanho.toString(),
    });

    return new StreamableFile(fs.createReadStream(caminho));
  }

  @Delete('anexos/:anexoId')
  @UsePlantaScope({ entity: 'anexo_equipamento', name: 'anexoId' })
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Remover anexo do equipamento' })
  @ApiResponse({ status: 200, description: 'Anexo removido' })
  async removerAnexo(@Param('anexoId') anexoId: string, @CurrentUser() user?: any) {
    await this.scope.assertEntityInScope('anexo_equipamento', anexoId, user); // redundante com o guard, de propósito
    return this.anexosService.removerAnexo(anexoId);
  }

  @Post('anexos/replicar')
  @UsePlantaScope(
    { entity: 'equipamento', from: 'body', name: 'origem_equipamento_id' },
    { entity: 'equipamento', from: 'body', name: 'destino_equipamento_ids' },
  )
  @Permissions('equipamentos.manage')
  @ApiOperation({
    summary: 'Copiar os anexos de um equipamento para outros',
    description:
      'Cria registros próprios para cada destino apontando para os mesmos arquivos ' +
      'em disco. Cada equipamento passa a gerenciar a sua lista de forma ' +
      'independente, sem multiplicar o arquivo no servidor.',
  })
  @ApiResponse({ status: 201, description: 'Anexos replicados' })
  async replicarAnexos(@Body() dto: ReplicarAnexosDto, @CurrentUser() user?: any) {
    for (const id of [dto.origem_equipamento_id, ...(dto.destino_equipamento_ids ?? [])]) {
      await this.scope.assertEntityInScope('equipamento', id, user);
    }
    return this.anexosService.replicarAnexos(dto.origem_equipamento_id, dto.destino_equipamento_ids);
  }

  @Post(':id/anexos')
  @UsePlantaScope({ entity: 'equipamento' })
  @Permissions('equipamentos.manage')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({ summary: 'Enviar anexo (manual, datasheet, documento) do equipamento' })
  @ApiConsumes('multipart/form-data')
  @ApiResponse({ status: 201, description: 'Anexo enviado' })
  async uploadAnexo(
    @Param('id') id: string,
    @UploadedFile() file: any,
    @Body('descricao') descricao?: string,
    @CurrentUser() user?: any,
  ) {
    await this.scope.assertEntityInScope('equipamento', id, user);
    return this.anexosService.uploadAnexo(id, file, descricao);
  }

  @Get(':id/anexos')
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Listar anexos do equipamento' })
  @ApiResponse({ status: 200, description: 'Lista de anexos' })
  listarAnexos(@Param('id') id: string, @CurrentUser() user?: any, @Cliente() cliente?: ClienteInfo) {
    return this.exportacoes.executar(
      { user, cliente, tipo: 'lista_anexos', equipamentoIds: [id] },
      async () => {
        await this.scope.assertEntityInScope('equipamento', id, user);
        return this.anexosService.listarAnexos(id);
      },
      { registrarSucesso: false },
    );
  }

  @Get(':id')
  @UsePlantaScope({ entity: 'equipamento' })
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Buscar equipamento por ID' })
  @ApiResponse({ status: 200, description: 'Equipamento encontrado' })
  @ApiResponse({ status: 404, description: 'Equipamento não encontrado' })
  findOne(@Param('id') id: string, @CurrentUser() user: any) {
    return this.equipamentosService.findOne(id, user);
  }

  @Get(':id/componentes')
  @UsePlantaScope({ entity: 'equipamento' })
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Listar componentes UAR de um equipamento UC' })
  @ApiResponse({ status: 200, description: 'Lista de componentes' })
  @ApiResponse({ status: 404, description: 'Equipamento não encontrado' })
  findComponentes(@Param('id') id: string) {
    return this.equipamentosService.findComponentesByEquipamento(id);
  }

  @Get(':id/cadastro-unifilar')
  @UsePlantaScope({ entity: 'equipamento' })
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Valores atuais do cadastro simplificado do unifilar (pra edição)' })
  getCadastroUnifilar(@Param('id') id: string) {
    return this.equipamentosService.getCadastroUnifilar(id);
  }

  @Patch(':id/cadastro-unifilar')
  @UsePlantaScope({ entity: 'equipamento' })
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Editar cadastro simplificado do unifilar (tag, localização, tipo, checks SCS)' })
  async editarCadastroUnifilar(
    @Param('id') id: string,
    @Body() dto: {
      tag?: string; localizacao_especifica?: string; tipo_equipamento_id?: string;
      possui_medicao?: boolean; possui_scs?: boolean; scs_comando?: boolean; scs_status?: boolean;
      pontos_medicao?: string[]; pontos_comando?: string[]; pontos_status?: string[]; prazo_retorno_s?: number;
      pontos_alarme?: Array<{ nome: string; evento?: string; parametro?: number | null }>; isolamento?: string | null;
    },
    @CurrentUser() user?: any,
    @Cliente() cliente?: ClienteInfo,
  ) {
    const antes = await this.equipamentosService.retratoParaAuditoria(id).catch(() => null);
    const resultado = await this.equipamentosService.editarCadastroUnifilar(id, dto ?? {});
    await this.auditarEdicao(id, antes, user, cliente, 'cadastro-unifilar');
    return resultado;
  }

  @Patch(':id')
  @UsePlantaScope(
    { entity: 'equipamento' },
    // mover para unidade/pai de outra planta também é barrado
    { entity: 'unidade', from: 'body', name: 'unidade_id', optional: true },
    { entity: 'equipamento', from: 'body', name: 'equipamento_pai_id', optional: true },
  )
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Atualizar equipamento' })
  @ApiResponse({ status: 200, description: 'Equipamento atualizado' })
  @ApiResponse({ status: 404, description: 'Equipamento não encontrado' })
  async update(
    @Param('id') id: string,
    @Body() updateDto: UpdateEquipamentoDto,
    @CurrentUser() user?: any,
    @Cliente() cliente?: ClienteInfo,
  ) {
    const antes = await this.equipamentosService.retratoParaAuditoria(id).catch(() => null);
    const resultado = await this.equipamentosService.update(id, updateDto);
    await this.auditarEdicao(id, antes, user, cliente);
    return resultado;
  }

  /**
   * NEXON-191: trilha da edição do cadastro (acao 'equipamento_cadastro', objeto 'equipamento').
   * Grava só o que mudou (campos da linha e dados técnicos, ex.: "alimenta" do disjuntor), com
   * nome/tag, planta e unidade para a busca. Falha na trilha só loga: a edição já foi feita.
   */
  private async auditarEdicao(id: string, antes: Awaited<ReturnType<EquipamentosService['retratoParaAuditoria']>>, user: any, cliente?: ClienteInfo, sub: '' | 'cadastro-unifilar' | 'criacao' = '') {
    if (!this.auditoria || !antes) return;
    try {
      const depois = await this.equipamentosService.retratoParaAuditoria(id);
      if (!depois) return;
      const ignorar = new Set(['updated_at', 'created_at']);
      const txt = (v: unknown) => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v).trim());
      const alteracoes: Array<{ campo: string; antes: string | null; depois: string | null }> = [];
      for (const campo of Object.keys(depois.linha)) {
        if (ignorar.has(campo)) continue;
        const a = txt(antes.linha[campo]);
        const d = txt(depois.linha[campo]);
        if (a !== d) alteracoes.push({ campo, antes: a, depois: d });
      }
      const tecnicos = new Set([...Object.keys(antes.dadosTecnicos), ...Object.keys(depois.dadosTecnicos)]);
      for (const campo of tecnicos) {
        const a = antes.dadosTecnicos[campo]?.trim() || null;
        const d = depois.dadosTecnicos[campo]?.trim() || null;
        if (a !== d) alteracoes.push({ campo: `dados_tecnicos.${campo}`, antes: a, depois: d });
      }
      if (!alteracoes.length) return;
      const eqId = id.trim();
      const nome = String(depois.linha.nome ?? '').trim();
      const tag = String(depois.linha.tag ?? '').trim() || null;
      const plantaIds = [...new Set([antes.plantaId, depois.plantaId].filter((x): x is string => !!x))];
      const unidadeIds = [...new Set([antes.unidadeId, depois.unidadeId].filter((x): x is string => !!x))];
      await this.auditoria.registrar({
        autorId: user?.id ?? null,
        alvoUsuarioId: null,
        autorNome: user?.nome ?? null,
        acao: 'equipamento_cadastro',
        mensagem: sub === 'criacao' ? `Equipamento ${tag ?? nome} criado no unifilar` : `Cadastro do equipamento ${tag ?? nome} alterado: ${alteracoes.map((x) => x.campo.replace('dados_tecnicos.', '')).join(', ')}`,
        plantaIds,
        unidadeIds,
        objetoTipo: 'equipamento',
        objetoId: eqId,
        dispositivo: cliente?.dispositivo ?? null,
        rota: sub === 'criacao' ? 'POST /equipamentos/rapido' : `PATCH /equipamentos/${eqId}${sub ? `/${sub}` : ''}`,
        resultado: 'ok',
        detalhes: {
          usuario: user
            ? { id: user.id?.trim?.() ?? null, nome: user.nome ?? null, email: user.email ?? null, papel: user.role ? normalizarPapel(user.role) : null }
            : null,
          equipamento: { id: eqId, nome, tag, unidade_id: depois.unidadeId, planta_id: depois.plantaId },
          campos_alterados: alteracoes.map((x) => x.campo),
          alteracoes,
          ip: cliente?.ip ?? null,
        },
      });
    } catch (e) {
      new Logger(EquipamentosController.name).warn(`[auditoria] edição do equipamento ${id}: ${(e as Error).message}`);
    }
  }

  @Delete(':id')
  @UsePlantaScope({ entity: 'equipamento' })
  @Permissions('equipamentos.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remover equipamento (soft delete)' })
  @ApiResponse({ status: 204, description: 'Equipamento removido' })
  @ApiResponse({ status: 404, description: 'Equipamento não encontrado' })
  remove(@Param('id') id: string) {
    return this.equipamentosService.remove(id);
  }

  @Get('uar/:id/detalhes')
  @UsePlantaScope({ entity: 'equipamento' })
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Buscar detalhes completos de um componente UAR' })
  @ApiResponse({ status: 200, description: 'Detalhes do componente UAR' })
  @ApiResponse({ status: 404, description: 'Componente UAR não encontrado' })
  findUARDetalhes(@Param('id') uarId: string) {
    return this.equipamentosService.findUARDetalhes(uarId);
  }

  @Get(':ucId/componentes/gerenciar')
  @UsePlantaScope({ entity: 'equipamento', name: 'ucId' })
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Listar componentes UAR para gerenciamento de uma UC' })
  @ApiResponse({ status: 200, description: 'Lista de componentes com dados completos' })
  @ApiResponse({ status: 404, description: 'Equipamento UC não encontrado' })
  findComponentesParaGerenciar(@Param('ucId') ucId: string) {
    return this.equipamentosService.findComponentesParaGerenciar(ucId);
  }

  @Put(':ucId/componentes/batch')
  @UsePlantaScope({ entity: 'equipamento', name: 'ucId' })
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Salvar múltiplos componentes UAR de uma vez' })
  @ApiResponse({ status: 200, description: 'Componentes salvos com sucesso' })
  async salvarComponentesUAR(
    @Param('ucId') ucId: string,
    @Body() componentesDto: { componentes: CreateComponenteUARDto[] },
    @CurrentUser() user?: any,
  ) {
    for (const c of componentesDto?.componentes ?? []) {
      if (c?.unidade_id) await this.scope.assertEntityInScope('unidade', c.unidade_id, user);
      if (c?.equipamento_pai_id) await this.scope.assertEntityInScope('equipamento', c.equipamento_pai_id, user);
    }
    return this.equipamentosService.salvarComponentesUARLote(ucId, componentesDto.componentes);
  }

  @Get('unidade/:unidadeId/equipamentos')
  @UsePlantaScope({ entity: 'unidade', name: 'unidadeId' })
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Listar equipamentos de uma unidade específica' })
  @ApiResponse({ status: 200, description: 'Lista de equipamentos da unidade' })
  findByUnidade(
    @Param('unidadeId') unidadeId: string,
    @Query() query: EquipamentoQueryDto,
    @CurrentUser() user: any
  ) {
    return this.equipamentosService.findByUnidade(unidadeId, query, user);
  }

  @Get('unidades/:unidadeId/estatisticas')
  @UsePlantaScope({ entity: 'unidade', name: 'unidadeId' })
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Estatísticas dos equipamentos de uma unidade' })
  @ApiResponse({ status: 200, description: 'Estatísticas da unidade' })
  getEstatisticasUnidade(@Param('unidadeId') unidadeId: string, @CurrentUser() user: any) {
    return this.equipamentosService.getEstatisticasUnidade(unidadeId, user);
  }

  // ==========================================
  // Rotas de MQTT e Dados em Tempo Real
  // ==========================================

  @Post('virtual/:unidadeId/:tipo')
  @UsePlantaScope({ entity: 'unidade', name: 'unidadeId' })
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Criar componente visual (BARRAMENTO ou PONTO) para diagramas' })
  @ApiResponse({ status: 201, description: 'Componente visual criado' })
  @ApiResponse({ status: 404, description: 'Unidade não encontrada' })
  criarComponenteVisual(
    @Param('unidadeId') unidadeId: string,
    @Param('tipo') tipo: 'BARRAMENTO' | 'PONTO',
    @Body() body?: { nome?: string },
  ) {
    return this.equipamentosService.criarComponenteVisual(unidadeId, tipo, body?.nome);
  }

  @Patch(':id/mqtt')
  @UsePlantaScope({ entity: 'equipamento' })
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Configurar tópico MQTT de um equipamento' })
  @ApiResponse({ status: 200, description: 'Configuração MQTT atualizada' })
  @ApiResponse({ status: 404, description: 'Equipamento não encontrado' })
  async configurarMqtt(
    @Param('id') id: string,
    @Body() dto: ConfigurarMqttDto,
    @CurrentUser() user?: any,
    @Cliente() cliente?: ClienteInfo,
  ) {
    // NEXON-204: trocar o tópico redireciona leitura e comando da TON — entra na trilha (antes → depois).
    const antes = await this.equipamentosService.retratoParaAuditoria(id).catch(() => null);
    const resultado = await this.equipamentosService.configurarMqtt(id, dto);
    await this.auditarEdicao(id, antes, user, cliente);
    return resultado;
  }

  /** Device vinculado só é seguido se o usuário tiver escopo nele (operador: equipamentos liberados). */
  private podeLer(user: any) {
    return (fonte: string) => this.scope.assertEntityInScope('equipamento', fonte, user).then(() => true, () => false);
  }

  @Get(':id/dados/atual')
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Obter último dado recebido do equipamento' })
  @ApiResponse({ status: 200, description: 'Dado atual do equipamento' })
  @ApiResponse({ status: 404, description: 'Equipamento ou dado não encontrado' })
  obterDadoAtual(@Param('id') id: string, @CurrentUser() user?: any, @Cliente() cliente?: ClienteInfo) {
    // Tela (polling do supervisório): audita só a recusa.
    return this.exportacoes.executar(
      { user, cliente, tipo: 'telemetria_atual', equipamentoIds: [id] },
      async () => {
        await this.scope.assertEntityInScope('equipamento', id, user);
        return this.equipamentosDataService.obterDadoAtual(id, this.podeLer(user));
      },
      { registrarSucesso: false },
    );
  }

  @Get(':id/dados/historico')
  @Permissions('equipamentos.view')
  @ApiOperation({ summary: 'Obter histórico de dados do equipamento' })
  @ApiQuery({ name: 'inicio', required: false, description: 'Data/hora inicial (ISO 8601)' })
  @ApiQuery({ name: 'fim', required: false, description: 'Data/hora final (ISO 8601)' })
  @ApiQuery({ name: 'limite', required: false, description: 'Máximo de registros', type: Number })
  @ApiQuery({ name: 'intervalo', required: false, description: 'Agrupamento: raw, 1min, 5min, 1hour, 1day' })
  @ApiResponse({ status: 200, description: 'Histórico de dados' })
  @ApiResponse({ status: 404, description: 'Equipamento não encontrado' })
  obterHistorico(
    @Param('id') id: string,
    @Query('inicio') inicio?: string,
    @Query('fim') fim?: string,
    @Query('limite') limite?: string,
    @Query('intervalo') intervalo?: 'raw' | '1min' | '5min' | '1hour' | '1day',
    @CurrentUser() user?: any,
    @Cliente() cliente?: ClienteInfo,
  ) {
    return this.exportacoes.executar(
      {
        user,
        cliente,
        tipo: 'leituras',
        equipamentoIds: [id],
        periodo: { inicio: inicio ?? null, fim: fim ?? null },
        formato: 'json',
        extra: { limite: limite ? parseInt(limite, 10) : null, intervalo: intervalo || 'raw' },
      },
      async () => {
        await this.scope.assertEntityInScope('equipamento', id, user);
        return this.equipamentosDataService.obterHistorico(id, {
          inicio: inicio ? new Date(inicio) : undefined,
          fim: fim ? new Date(fim) : undefined,
          limite: limite ? parseInt(limite, 10) : undefined,
          intervalo: intervalo || 'raw',
        }, this.podeLer(user));
      },
      { resumo: (r) => ({ linhas: r?.data?.length ?? 0 }) },
    );
  }

  @Post(':id/upload-foto')
  @UsePlantaScope({ entity: 'equipamento' })
  @Permissions('equipamentos.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Upload de foto do equipamento' })
  @ApiConsumes('multipart/form-data')
  @ApiParam({ name: 'id', description: 'ID do equipamento' })
  @ApiResponse({
    status: 200,
    description: 'Foto atualizada com sucesso',
    schema: { type: 'object', properties: { fotoUrl: { type: 'string' } } },
  })
  @ApiResponse({ status: 400, description: 'Arquivo invalido' })
  @ApiResponse({ status: 404, description: 'Equipamento nao encontrado' })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: './uploads/equipamentos',
        filename: (_req, file, cb) => {
          const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
          cb(null, `foto-${uniqueSuffix}${extname(file.originalname)}`);
        },
      }),
      fileFilter: (_req, file, cb) => {
        if (!file.mimetype.match(/\/(jpg|jpeg|png|webp)$/)) {
          return cb(new BadRequestException('Apenas imagens jpg, jpeg, png ou webp sao permitidas'), false);
        }
        cb(null, true);
      },
      limits: { fileSize: 2 * 1024 * 1024 }, // 2MB
    }),
  )
  uploadFoto(@Param('id') id: string, @UploadedFile() file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('Arquivo nao enviado');
    }
    return this.equipamentosService.updateFoto(id, file.filename);
  }

  @Delete(':id/foto')
  @UsePlantaScope({ entity: 'equipamento' })
  @Permissions('equipamentos.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remover foto do equipamento' })
  @ApiParam({ name: 'id', description: 'ID do equipamento' })
  @ApiResponse({ status: 200, description: 'Foto removida com sucesso' })
  @ApiResponse({ status: 404, description: 'Equipamento nao encontrado' })
  removerFoto(@Param('id') id: string) {
    return this.equipamentosService.removeFoto(id);
  }
}