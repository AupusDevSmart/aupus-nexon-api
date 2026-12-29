import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Permissions, Cliente, ClienteInfo } from '@/core';
import { PivosService } from './pivos.service';
import { AcaoPivo, PivoSequenciaService } from './pivo-sequencia.service';
import { CalibracaoAnguloDto, PivoConfigDto, ProgramacaoPivoDto } from './dto/pivos.dto';
import { PivoCalibracaoService } from './pivo-calibracao.service';
import { PivoFeriadosService } from './pivo-feriados.service';

/**
 * Pivô (apps NexON v2). Leitura: escopo do equipamento/unidade (operador: só o
 * equipamento liberado). Escrita: quem comanda (equipamentos.acionar_ponto) ou
 * gerencia (equipamentos.manage). Config técnica × operacional (NEXON-20, PER-33a):
 * lâmina, ponta, reservado e programações são de todos com acesso; pressão, tempo
 * de volta, ângulo zero, válvula, motobomba e bombeamento só Admin/analistas.
 *
 * Programações, início agendado, paradas e bloqueio de ponta são executados pelo
 * servidor (PivoAutomacaoService).
 */
@ApiTags('Pivôs')
@ApiBearerAuth()
@Controller('pivos')
export class PivosController {
  constructor(
    private readonly service: PivosService,
    private readonly sequencia: PivoSequenciaService,
    private readonly calibracao: PivoCalibracaoService,
    private readonly feriados: PivoFeriadosService,
  ) {}

  // ------------------------------------------------ feriados sem ponta (NEXON-215)
  @Get(':id/feriados-ponta')
  @ApiOperation({ summary: 'Feriados sem horário de ponta do ano (ANEEL + cadastro). A ponta só bloqueia de segunda a sexta, fora deles.' })
  listarFeriados(@Param('id') id: string, @Query('ano') ano?: string, @CurrentUser() user?: any) {
    return this.feriados.listar(id, ano, user);
  }

  @Post(':id/feriados-ponta')
  @Permissions('equipamentos.manage', 'equipamentos.comandar')
  @ApiOperation({ summary: 'Inclui feriado sem ponta {data, nome, recorrente?} — vale para todos os pivôs; só Admin/analistas' })
  incluirFeriado(@Param('id') id: string, @Body() body: any, @CurrentUser() user?: any) {
    return this.feriados.incluir(id, body, user);
  }

  @Delete(':id/feriados-ponta/:feriadoId')
  @Permissions('equipamentos.manage', 'equipamentos.comandar')
  @ApiOperation({ summary: 'Remove feriado sem ponta do cadastro (os da ANEEL não saem) — só Admin/analistas' })
  removerFeriado(@Param('id') id: string, @Param('feriadoId') feriadoId: string, @CurrentUser() user?: any) {
    return this.feriados.remover(id, feriadoId, user);
  }

  // ---------------------------------------------------- gravação do firmware
  @Get('ton/:tonId/cfg-padrao')
  @Permissions('equipamentos.manage')
  @ApiOperation({ summary: 'Configuração do pivô ("pivo cfg") que a gravação embute na TON do pivô (LoRa binário). null = TON sem pivô' })
  cfgPadrao(@Param('tonId') tonId: string, @CurrentUser() user?: any) {
    return this.sequencia.cfgPadraoDaTon(tonId, user);
  }

  // ---------------------------------------------------- bombeamento + sequência
  @Get(':id/estado')
  @ApiOperation({ summary: 'Estado do pivô: status (BIs), bombeamento (BI da bomba, compartilhamento) e última sequência' })
  estado(@Param('id') id: string, @CurrentUser() user?: any) {
    return this.sequencia.estado(id, user);
  }

  @Post(':id/consultar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Pergunta o estado à TON na hora (ao abrir a ficha) e devolve o mesmo corpo de /estado + `consulta.respondeu`. Só leitura; até ~20 s pelo LoRa' })
  consultar(@Param('id') id: string, @CurrentUser() user?: any, @Cliente() cliente?: ClienteInfo) {
    return this.sequencia.consultar(id, user, cliente);
  }

  @Post(':id/acionar')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.acionar_ponto')
  @ApiOperation({ summary: 'Executa a sequência: girar_direita | girar_esquerda (liga bomba → pressão → gira) | desligar. `irrigacao` opcional: direção, %, sem água, canhão, parada e início (futuro = agenda). `reiniciar: true` com girar_*: pivô ligado desliga e liga de novo com a `irrigacao` nova; `manterParada: true` herda a parada automática em curso.' })
  acionar(
    @Param('id') id: string,
    @Body() body: { acao: AcaoPivo; irrigacao?: unknown; reiniciar?: boolean; manterParada?: boolean },
    @CurrentUser() user?: any,
    @Cliente() cliente?: ClienteInfo,
  ) {
    return this.sequencia.acionar(id, body?.acao, user, cliente, { irrigacao: body?.irrigacao, reiniciar: body?.reiniciar === true, manterParada: body?.manterParada === true });
  }

  @Post(':id/canhao')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.acionar_ponto')
  @ApiOperation({ summary: 'Ativa/desativa o canhão final (botão que alterna + status Canhao_ligado). Body: { ligar: boolean, faixasCanhao?: [{liga, desliga}] } — faixasCanhao troca os trechos sem irrigar com o pivô girando (TON)' })
  canhao(
    @Param('id') id: string,
    @Body() body: { ligar?: boolean; faixasCanhao?: unknown },
    @CurrentUser() user?: any,
    @Cliente() cliente?: ClienteInfo,
  ) {
    return this.sequencia.comandarCanhao(id, body?.ligar === true, user, cliente, body?.faixasCanhao);
  }

  @Post(':id/percentimetro')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.acionar_ponto')
  @ApiOperation({ summary: 'Muda o percentímetro com o pivô irrigando, sem desligar (vale no próximo ciclo da TON). Body: { percentual } ou { lamina }' })
  percentimetro(
    @Param('id') id: string,
    @Body() body: { percentual?: number; lamina?: number },
    @CurrentUser() user?: any,
    @Cliente() cliente?: ClienteInfo,
  ) {
    return this.sequencia.ajustarPercentimetro(id, body ?? {}, user, cliente);
  }

  @Get(':id/encoder/opcoes')
  @ApiOperation({ summary: 'Encoders da instalação do pivô (criados pelo diagrama IoT) com a última leitura' })
  opcoesEncoder(@Param('id') id: string, @CurrentUser() user?: any) {
    return this.service.opcoesEncoder(id, user);
  }

  // ---------------------------------------------------- calibração do ângulo (NEXON-103)
  // Ver: quem tem o pivô no escopo. Ler encoder, salvar e restaurar: só Admin e analistas
  // (config técnica — conferido no serviço, e o 403 vai sozinho para a auditoria).
  @Get(':id/calibracao')
  @ApiOperation({ summary: 'Calibração do ângulo: vigente, anterior, pré-condições (parado, modo TON) e a leitura do encoder' })
  verCalibracao(@Param('id') id: string, @CurrentUser() user?: any) {
    return this.calibracao.ver(id, user);
  }

  @Post(':id/calibracao/ler-encoder')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.acionar_ponto', 'equipamentos.manage')
  @ApiOperation({ summary: 'Ler encoder: 5 leituras Modbus seguidas na TON; válida se iguais ou variando no máximo ±1' })
  lerEncoder(@Param('id') id: string, @CurrentUser() user?: any, @Cliente() cliente?: ClienteInfo) {
    return this.calibracao.lerEncoder(id, user, cliente);
  }

  @Post(':id/calibracao/restaurar')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.acionar_ponto', 'equipamentos.manage')
  @ApiOperation({ summary: 'Restaurar calibração anterior: reativa a última inativa, na TON e no NexON' })
  restaurarCalibracao(@Param('id') id: string, @CurrentUser() user?: any, @Cliente() cliente?: ClienteInfo) {
    return this.calibracao.restaurar(id, user, cliente);
  }

  @Post(':id/calibracao')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.acionar_ponto', 'equipamentos.manage')
  @ApiOperation({ summary: 'Salvar calibração: envia para a TON, espera a confirmação da placa e desativa a anterior' })
  salvarCalibracao(@Param('id') id: string, @Body() dto: CalibracaoAnguloDto, @CurrentUser() user?: any, @Cliente() cliente?: ClienteInfo) {
    return this.calibracao.salvar(id, dto, user, cliente);
  }

  @Get(':id/bombeamento/opcoes')
  @ApiOperation({ summary: 'Pivôs da planta com a bomba ligada na Topologia (sistema conjugado)' })
  opcoesBombeamento(@Param('id') id: string, @CurrentUser() user?: any) {
    return this.sequencia.opcoes(id, user);
  }

  @Put(':id/bombeamento')
  // equipamentos.comandar deixa entrar o analista de operação; o service exige
  // configuração técnica (proprietário/operador → 403 "Somente leitura").
  @Permissions('equipamentos.manage', 'equipamentos.comandar')
  @ApiOperation({ summary: 'Grava o sistema conjugado (bomba_de) e os tempos da sequência; a bomba são os pontos do pivô na Topologia' })
  salvarBombeamento(@Param('id') id: string, @Body() body: any, @CurrentUser() user?: any) {
    return this.sequencia.salvarConfig(id, body ?? {}, user);
  }

  @Get('unidade/:unidadeId/conjugados')
  @ApiOperation({ summary: 'Sistemas conjugados da instalação (motobomba compartilhada por 2+ pivôs)' })
  conjugados(@Param('unidadeId') unidadeId: string, @CurrentUser() user?: any) {
    return this.service.conjugados(unidadeId, user);
  }

  @Get(':id/config')
  @ApiOperation({ summary: 'Configuração do pivô (bloqueio de ponta, horário reservado, origem da ponta)' })
  getConfig(@Param('id') id: string, @CurrentUser() user?: any) {
    return this.service.getConfig(id, user);
  }

  @Put(':id/config')
  @Permissions('equipamentos.acionar_ponto', 'equipamentos.manage')
  @ApiOperation({ summary: 'Grava a configuração do pivô (parcial)' })
  putConfig(@Param('id') id: string, @Body() dto: PivoConfigDto, @CurrentUser() user?: any) {
    return this.service.putConfig(id, dto, user);
  }

  @Get(':id/programacoes')
  @ApiOperation({ summary: 'Programações do pivô (o servidor liga no dia/hora e para pelo tempo ou percurso)' })
  listar(@Param('id') id: string, @CurrentUser() user?: any) {
    return this.service.listarProgramacoes(id, user);
  }

  @Post(':id/programacoes')
  @Permissions('equipamentos.acionar_ponto', 'equipamentos.manage')
  @ApiOperation({ summary: 'Cria programação' })
  criar(@Param('id') id: string, @Body() dto: ProgramacaoPivoDto, @CurrentUser() user?: any) {
    return this.service.criarProgramacao(id, dto, user);
  }

  @Put(':id/programacoes/:progId')
  @Permissions('equipamentos.acionar_ponto', 'equipamentos.manage')
  @ApiOperation({ summary: 'Atualiza programação' })
  atualizar(
    @Param('id') id: string,
    @Param('progId') progId: string,
    @Body() dto: ProgramacaoPivoDto,
    @CurrentUser() user?: any,
  ) {
    return this.service.atualizarProgramacao(id, progId, dto, user);
  }

  @Delete(':id/programacoes/:progId')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.acionar_ponto', 'equipamentos.manage')
  @ApiOperation({ summary: 'Remove programação (semanal ou uma linha da agenda por data)' })
  remover(@Param('id') id: string, @Param('progId') progId: string, @CurrentUser() user?: any) {
    return this.service.removerProgramacao(id, progId, user);
  }

  // ---- Agenda por data (planilha, NEXON-98)
  @Get(':id/agenda')
  @ApiOperation({ summary: 'Agenda por data do pivô, de hoje em diante (ou ?de=AAAA-MM-DD&ate=AAAA-MM-DD)' })
  agenda(@Param('id') id: string, @Query('de') de?: string, @Query('ate') ate?: string, @CurrentUser() user?: any) {
    return this.service.listarAgenda(id, { de, ate }, user);
  }

  @Post(':id/agenda/importar')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.acionar_ponto', 'equipamentos.manage')
  @ApiOperation({ summary: 'Sobe a agenda por planilha: `itens` [{data, hora_inicio, hora_fim | duracao_min, sentido, percentual, com_agua}] e `substituir`. Uma linha errada recusa o envio inteiro.' })
  importarAgenda(@Param('id') id: string, @Body() body: { itens?: unknown; substituir?: boolean }, @CurrentUser() user?: any) {
    return this.service.importarAgenda(id, body, user);
  }

  @Delete(':id/agenda')
  @HttpCode(HttpStatus.OK)
  @Permissions('equipamentos.acionar_ponto', 'equipamentos.manage')
  @ApiOperation({ summary: 'Apaga a agenda por data de hoje em diante (as programações semanais ficam)' })
  limparAgenda(@Param('id') id: string, @CurrentUser() user?: any) {
    return this.service.limparAgenda(id, user);
  }
}
