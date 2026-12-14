import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CurrentUser, Public } from '@/core';
import { Cliente, type ClienteInfo } from '@/core/common/cliente-info';
import { CamerasAgenteService } from './cameras-agente.service';
import { CamerasEventosService } from './cameras-eventos.service';
import { CamerasAparelhoService } from './cameras-aparelho.service';
import { CamerasInstaladorService } from './cameras-instalador.service';
import { CamerasInstalacoesService } from './cameras-instalacoes.service';
import { CamerasTrechosService } from './cameras-trechos.service';
import { CamerasService } from './cameras.service';
import type { Usuario } from './cameras.tipos';
import {
  AcionarDto,
  ArmarDto,
  ConfigUnidadeDto,
  ApagarInstalacaoDto,
  CriarAgenteDto,
  CriarCameraDto,
  EditarCameraDto,
  ListarAgentesDto,
  ListarCamerasDto,
  ComandoAparelhoDto,
  ExcluirEventosDto,
  ListarEventosDto,
  MarcarLidosDto,
  PedirTrechoDto,
  RelatoAparelhoDto,
  RelatoInstalacaoDto,
} from './dto/cameras.dto';
import { UsuarioOuTokenMidiaGuard } from './guards/usuario-ou-token-midia.guard';

/**
 * Câmeras (NEXON-88) — rotas de usuário. Contrato: NexON/docs/cameras/API-CAMERAS.md.
 * Rotas com caminho fixo (eventos, agentes, unidades) vêm antes de `:id`.
 * Miniatura, snapshot e clipe aceitam JWT ou `?token=` (UsuarioOuTokenMidiaGuard) e ignoram
 * `?v=` (cache do navegador); por isso não têm DTO de query.
 */
@ApiTags('Câmeras')
@ApiBearerAuth()
@Controller('cameras')
export class CamerasController {
  constructor(
    private readonly cameras: CamerasService,
    private readonly eventos: CamerasEventosService,
    private readonly agentes: CamerasAgenteService,
    private readonly trechos: CamerasTrechosService,
    private readonly aparelho: CamerasAparelhoService,
    private readonly instaladorSvc: CamerasInstaladorService,
    private readonly instalacoes: CamerasInstalacoesService,
  ) {}

  // ---------------------------------------------------------------------------
  // Eventos
  // ---------------------------------------------------------------------------

  @Get('eventos')
  @ApiOperation({ summary: 'Eventos (mais recentes primeiro); tipo aceita lista e `sistema`; dia em America/Sao_Paulo' })
  listarEventos(@Query() q: ListarEventosDto, @CurrentUser() user?: Usuario) {
    return this.eventos.listar(q, user);
  }

  @Post('eventos/lidos')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Marca todos os alertas da unidade (ou de uma câmera) como lidos' })
  marcarLidos(@Body() dto: MarcarLidosDto, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.eventos.marcarLidos(dto, user, cliente);
  }

  @Post('eventos/excluir')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Admin apaga eventos (ids, até 500): registro, foto e clipe; audit log por câmera' })
  excluirEventos(@Body() dto: ExcluirEventosDto, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.eventos.excluir(dto, user, cliente);
  }

  @Delete('eventos/:id')
  @ApiOperation({ summary: 'Admin apaga um evento (registro, foto e clipe)' })
  excluirEvento(@Param('id') id: string, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.eventos.excluir({ ids: [id] }, user, cliente);
  }

  @Get('eventos/:id')
  detalheEvento(@Param('id') id: string, @CurrentUser() user?: Usuario) {
    return this.eventos.detalhe(id, user);
  }

  @Public()
  @UseGuards(UsuarioOuTokenMidiaGuard)
  @Get('eventos/:id/snapshot')
  @ApiOperation({ summary: 'JPEG do evento (JWT ou ?token=)' })
  snapshot(
    @Param('id') id: string,
    @CurrentUser() user: Usuario,
    @Req() req: Request,
    @Res() res: Response,
    @Query('baixar') baixar?: string,
    @Cliente() cliente?: ClienteInfo,
  ) {
    return this.eventos.arquivo(id, 'snapshot', user, req, res, baixar === '1', cliente);
  }

  @Public()
  @UseGuards(UsuarioOuTokenMidiaGuard)
  @Get('eventos/:id/clipe')
  @ApiOperation({ summary: 'MP4 do evento com Range (JWT ou ?token=); ?baixar=1 = anexo com nome legível (audit log)' })
  clipe(
    @Param('id') id: string,
    @CurrentUser() user: Usuario,
    @Req() req: Request,
    @Res() res: Response,
    @Query('baixar') baixar?: string,
    @Cliente() cliente?: ClienteInfo,
  ) {
    return this.eventos.arquivo(id, 'clipe', user, req, res, baixar === '1', cliente);
  }

  @Post('eventos/:id/lido')
  @HttpCode(HttpStatus.OK)
  marcarLido(@Param('id') id: string, @CurrentUser() user?: Usuario) {
    return this.eventos.marcarLido(id, user);
  }

  // ---------------------------------------------------------------------------
  // Histórico gravado no aparelho (NEXON-108)
  // ---------------------------------------------------------------------------

  @Get('trechos/:comandoId')
  @ApiOperation({ summary: 'Estado do trecho pedido: pendente | pronto (url com ?token=) | erro | expirado (3 min sem resposta)' })
  estadoTrecho(@Param('comandoId') comandoId: string, @CurrentUser() user?: Usuario) {
    return this.trechos.estado(comandoId, user);
  }

  @Public()
  @UseGuards(UsuarioOuTokenMidiaGuard)
  @Get('trechos/:comandoId/arquivo')
  @ApiOperation({ summary: 'MP4 do trecho com Range (JWT ou ?token=); apagado 24 h depois' })
  arquivoTrecho(
    @Param('comandoId') comandoId: string,
    @CurrentUser() user: Usuario,
    @Req() req: Request,
    @Res() res: Response,
    @Query('baixar') baixar?: string,
    @Cliente() cliente?: ClienteInfo,
  ) {
    return this.trechos.arquivo(comandoId, user, req, res, baixar === '1', cliente);
  }

  // ---------------------------------------------------------------------------
  // Agentes (cadastroTecnico)
  // ---------------------------------------------------------------------------

  @Get('instalador')
  @ApiOperation({ summary: 'Instalador do Raspberry novo: versão, link da imagem e comando do Terminal (token 2 h). Audit camera_instalador' })
  instalador(@CurrentUser() user: Usuario, @Req() req: Request, @Cliente() cliente?: ClienteInfo, @Query('unidade_id') unidadeId?: string) {
    return this.instaladorSvc.info(user, req, cliente, unidadeId);
  }

  @Public()
  @UseGuards(UsuarioOuTokenMidiaGuard)
  @Get('instalador/imagem')
  @ApiOperation({ summary: 'Imagem do NexON para Raspberry (.img.gz; JWT ou ?token=)' })
  instaladorImagem(@CurrentUser() user: Usuario, @Req() req: Request, @Res() res: Response) {
    return this.instaladorSvc.imagem(user, req, res);
  }

  @Public()
  @UseGuards(UsuarioOuTokenMidiaGuard)
  @Get('instalador/script')
  @ApiOperation({ summary: 'Script do PC que grava o SD do Raspberry pelo cabo USB-C (JWT ou ?token=)' })
  instaladorScript(@CurrentUser() user: Usuario, @Req() req: Request, @Res() res: Response) {
    return this.instaladorSvc.script(user, req, res);
  }

  @Public()
  @UseGuards(UsuarioOuTokenMidiaGuard)
  @Post('instalador/relato')
  @ApiOperation({ summary: 'Andamento e erros do instalador do computador (JWT ou ?token=). Audit camera_instalacao no erro e no fim' })
  relatoInstalacao(@CurrentUser() user: Usuario, @Body() dto: RelatoInstalacaoDto, @Cliente() cliente?: ClienteInfo) {
    return this.instalacoes.relatar(user, dto, cliente);
  }

  @Public()
  @Post('instalador/relato-aparelho')
  @ApiOperation({ summary: 'Andamento do primeiro boot mandado pelo Raspberry (chave de vínculo). Audit camera_instalacao no erro e no fim' })
  relatoAparelho(@Body() dto: RelatoAparelhoDto, @Cliente() cliente?: ClienteInfo) {
    return this.instalacoes.relatarAparelho(dto, cliente);
  }

  @Public()
  @UseGuards(UsuarioOuTokenMidiaGuard)
  @Get('instalador/fonte5')
  @ApiOperation({ summary: 'Pacote de recuperação do Raspberry 5 que libera o boot por pendrive com carregador comum (JWT ou ?token=)' })
  instaladorFonte5(@CurrentUser() user: Usuario, @Req() req: Request, @Res() res: Response) {
    return this.instaladorSvc.fonte5(user, req, res);
  }

  @Public()
  @UseGuards(UsuarioOuTokenMidiaGuard)
  @Get('instalador/primeiro-boot')
  @ApiOperation({ summary: 'primeiro-boot.sh atualizado que o instalador do PC grava no cartão/pendrive (JWT ou ?token=)' })
  instaladorPrimeiroBoot(@CurrentUser() user: Usuario, @Req() req: Request, @Res() res: Response) {
    return this.instaladorSvc.primeiroBoot(user, req, res);
  }

  @Get('instalacoes')
  @ApiOperation({ summary: 'Instalações feitas pelo computador (só administrador): passo, estado e mensagem' })
  listarInstalacoes(@CurrentUser() user?: Usuario) {
    return this.instalacoes.listar(user);
  }

  @Get('instalacoes/:id')
  @ApiOperation({ summary: 'Registro completo do Terminal de uma instalação (só administrador)' })
  registroInstalacao(@Param('id') id: string, @CurrentUser() user?: Usuario) {
    return this.instalacoes.registro(id, user);
  }

  @Get('atualizacao')
  @ApiOperation({ summary: 'Versão do programa do aparelho publicada (para atualizar pela web)' })
  atualizacaoDisponivel() {
    return this.aparelho.disponivel();
  }

  @Post('agentes/:id/comandos')
  @ApiOperation({ summary: 'Aparelho pela web: { tipo: atualizar | reiniciar (admin) | logs }. Audit camera_agente_comando' })
  comandoAparelho(@Param('id') id: string, @Body() dto: ComandoAparelhoDto, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.aparelho.pedir(id, dto.tipo, user, cliente);
  }

  @Get('agentes/:id/comandos/:comandoId')
  @ApiOperation({ summary: 'Estado do comando do aparelho (logs: resultado.linhas)' })
  estadoComandoAparelho(@Param('id') id: string, @Param('comandoId') comandoId: string, @CurrentUser() user?: Usuario) {
    return this.aparelho.estado(id, comandoId, user);
  }

  @Get('agentes/todos')
  @ApiOperation({ summary: 'Todos os aparelhos de todas as usinas (só administrador): versão, contato, câmeras' })
  listarTodosAgentes(@CurrentUser() user?: Usuario) {
    return this.agentes.listarTodos(user);
  }

  @Get('agentes')
  listarAgentes(@Query() q: ListarAgentesDto, @CurrentUser() user?: Usuario) {
    return this.agentes.listar(q, user);
  }

  @Post('agentes')
  @ApiOperation({ summary: 'Cria o agente; o token só aparece nesta resposta' })
  criarAgente(@Body() dto: CriarAgenteDto, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.agentes.criar(dto, user, cliente);
  }

  @Get('agentes/:id/descobertas')
  @ApiOperation({ summary: 'Câmeras encontradas na rede pelo agente (24 h) que ainda não estão cadastradas na unidade' })
  descobertasAgente(@Param('id') id: string, @CurrentUser() user?: Usuario) {
    return this.agentes.descobertas(id, user);
  }

  @Post('agentes/:id/token')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Gera token novo (o antigo deixa de valer)' })
  novoTokenAgente(@Param('id') id: string, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.agentes.novoToken(id, user, cliente);
  }

  @Delete('agentes/:id')
  removerAgente(@Param('id') id: string, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.agentes.remover(id, user, cliente);
  }

  @Post('agentes/:id/apagar-instalacao')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Só admin: apaga a instalação inteira do aparelho (aparelho, câmeras, eventos, fotos, clipes, trechos e câmeras encontradas). O Raspberry volta a mostrar o código de pareamento.',
  })
  apagarInstalacao(
    @Param('id') id: string,
    @Body() dto: ApagarInstalacaoDto,
    @CurrentUser() user?: Usuario,
    @Cliente() cliente?: ClienteInfo,
  ) {
    return this.agentes.apagarInstalacao(id, dto, user, cliente);
  }

  // ---------------------------------------------------------------------------
  // Unidade: resumo, config, armar, acionar
  // ---------------------------------------------------------------------------

  @Get('unidades/:unidadeId/resumo')
  resumo(@Param('unidadeId') unidadeId: string, @CurrentUser() user?: Usuario) {
    return this.cameras.resumo(unidadeId, user);
  }

  @Get('unidades/:unidadeId/config')
  config(@Param('unidadeId') unidadeId: string, @CurrentUser() user?: Usuario) {
    return this.cameras.obterConfig(unidadeId, user);
  }

  @Put('unidades/:unidadeId/config')
  salvarConfig(
    @Param('unidadeId') unidadeId: string,
    @Body() dto: ConfigUnidadeDto,
    @CurrentUser() user?: Usuario,
    @Cliente() cliente?: ClienteInfo,
  ) {
    return this.cameras.salvarConfig(unidadeId, dto, user, cliente);
  }

  @Post('unidades/:unidadeId/armar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Armamento manual { armado, ate? }; responde o resumo' })
  armar(@Param('unidadeId') unidadeId: string, @Body() dto: ArmarDto, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.cameras.armar(unidadeId, dto, user, cliente);
  }

  @Post('unidades/:unidadeId/acionar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Pulsa o refletor ou a sirene configurados' })
  acionar(@Param('unidadeId') unidadeId: string, @Body() dto: AcionarDto, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.cameras.acionar(unidadeId, dto, user, cliente);
  }

  // ---------------------------------------------------------------------------
  // Câmeras
  // ---------------------------------------------------------------------------

  @Get()
  @ApiOperation({ summary: 'Câmeras da unidade (?unidade_id=) com status, não lidos e miniatura' })
  listar(@Query() q: ListarCamerasDto, @CurrentUser() user?: Usuario) {
    return this.cameras.listar(q, user);
  }

  @Post()
  criar(@Body() dto: CriarCameraDto, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.cameras.criar(dto, user, cliente);
  }

  @Get('do-equipamento/:equipamentoId')
  @ApiOperation({ summary: 'NEXON-219: câmeras que mostram o equipamento [{ id, nome, online }] (escopo do equipamento)' })
  doEquipamento(@Param('equipamentoId') equipamentoId: string, @CurrentUser() user?: Usuario) {
    return this.cameras.doEquipamento(equipamentoId, user);
  }

  @Get(':id/senha')
  @ApiOperation({ summary: 'Só admin: senha da câmera (para entrar na página dela na rede local). Audit camera_senha_vista' })
  senha(@Param('id') id: string, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.cameras.senha(id, user, cliente);
  }

  @Get(':id')
  detalhe(@Param('id') id: string, @CurrentUser() user?: Usuario) {
    return this.cameras.detalhe(id, user);
  }

  @Patch(':id')
  editar(@Param('id') id: string, @Body() dto: EditarCameraDto, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.cameras.editar(id, dto, user, cliente);
  }

  @Delete(':id')
  excluir(@Param('id') id: string, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.cameras.excluir(id, user, cliente);
  }

  @Public()
  @UseGuards(UsuarioOuTokenMidiaGuard)
  @Get(':id/miniatura')
  @ApiOperation({ summary: 'Última miniatura JPEG (JWT ou ?token=); 404 se não há' })
  miniatura(@Param('id') id: string, @CurrentUser() user: Usuario, @Req() req: Request, @Res() res: Response) {
    return this.cameras.miniatura(id, user, req, res);
  }

  @Get(':id/stream')
  @ApiOperation({ summary: 'Pede o vídeo ao vivo (HLS com ?token=; webrtc_url com CAMERAS_WEBRTC=1); repetir a cada 60 s enquanto assiste' })
  stream(@Param('id') id: string, @CurrentUser() user?: Usuario) {
    return this.cameras.stream(id, user);
  }

  @Post(':id/foto')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Pede uma foto agora ao agente; 409 CAMERA_SEM_AGENTE' })
  foto(@Param('id') id: string, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.cameras.foto(id, user, cliente);
  }

  @Post(':id/trechos')
  @ApiOperation({ summary: 'Pede ao aparelho um trecho do histórico { inicio, duracao_s 10..300 }; 409 CAMERA_SEM_AGENTE, 429 TRECHOS_DEMAIS' })
  pedirTrecho(@Param('id') id: string, @Body() dto: PedirTrechoDto, @CurrentUser() user?: Usuario, @Cliente() cliente?: ClienteInfo) {
    return this.trechos.pedir(id, dto, user, cliente);
  }
}
