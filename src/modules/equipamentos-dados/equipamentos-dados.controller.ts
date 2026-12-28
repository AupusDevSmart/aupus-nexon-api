import { BadRequestException, Controller, ForbiddenException, Get, Param, Query, Logger, Post, Put, Body } from '@nestjs/common';
import { capacidades, MSG_SOMENTE_LEITURA, papelCanonico } from '@/core/modules/auth/papeis';
import { CurrentUser, PermissionScopeService } from '@/core';
import { EquipamentosDadosService, EquipamentoAgregacaoConfig } from './equipamentos-dados.service';

interface GraficoMultiplosBody {
  equipamentos?: Array<{ id: string; sinal?: 1 | -1; multiplicador?: number }>;
  equipamentosIds?: string[];
  fatorPerdas?: number;
}
import { CalculoCustosService } from './services/calculo-custos.service';
import { ConfiguracaoCustoService } from './services/configuracao-custo.service';
import { GatewayGraficosService } from './services/gateway-graficos.service';
import { GatewayDashboardService } from './services/gateway-dashboard.service';
import { MedidorResumoService } from './services/medidor-resumo.service';
import { AgregadoDiarioService } from './services/agregado-diario.service';
import { SsuMedidorService, type PeriodoSsu } from './services/ssu-medidor.service';
import { FluxoEnergiaService } from './services/fluxo-energia.service';
import type { PeriodoFluxo } from './services/fluxo-energia';
import { diaLocal, diasEntre, meiaNoiteLocal, somarDias } from './services/agregado-diario';
import { INTERVALO_MAX_DIAS, intervaloDoCusto, janelaIso, type PeriodoCusto } from './services/custos-horario';
import { EquipamentoDadosQueryDto } from './dto/equipamento-dados-query.dto';
import { CustosEnergiaQueryDto, PeriodoTipo } from './dto/custos-energia-query.dto';
import { UpsertConfiguracaoCustoDto } from './dto/configuracao-custo.dto';

@Controller('equipamentos-dados')
export class EquipamentosDadosController {
  private readonly logger = new Logger(EquipamentosDadosController.name);
  // Controller de dados de equipamentos com endpoint de custos de energia

  constructor(
    private readonly service: EquipamentosDadosService,
    private readonly custosService: CalculoCustosService,
    private readonly configuracaoCustoService: ConfiguracaoCustoService,
    private readonly gatewayGraficosService: GatewayGraficosService,
    private readonly gatewayDashboardService: GatewayDashboardService,
    private readonly medidorResumoService: MedidorResumoService,
    private readonly scopeService: PermissionScopeService,
    private readonly agregadoDiario: AgregadoDiarioService,
    private readonly fluxoEnergia: FluxoEnergiaService,
    private readonly ssuMedidor: SsuMedidorService,
  ) {}

  /** Helper: garante que o equipamento (single id) esta no escopo do user. */
  private async assertEqInScope(id: string, user?: any): Promise<void> {
    if (!user) return;
    await this.scopeService.assertEntityInScope('equipamento', id.trim(), user);
  }

  /** Valores em R$ (seção 6.4): operador só com "Ver valores em R$" no equipamento; 403 sem pista. */
  private async assertVerValores(id: string, user?: any): Promise<void> {
    await this.assertEqInScope(id, user);
    if (user && !(await this.scopeService.podeVerValores(id.trim(), user))) {
      throw new ForbiddenException('Recurso fora do escopo do usuario');
    }
  }

  /**
   * GET /equipamentos-dados/:id/latest
   * Retorna o dado mais recente de um equipamento
   */
  @Get(':id/latest')
  async getLatest(@Param('id') id: string, @CurrentUser() user?: any) {
    this.logger.log(`GET /equipamentos-dados/${id}/latest`);
    return this.service.findLatest(id, user);
  }

  /**
   * GET /equipamentos-dados/:id/history
   * Retorna o histórico de dados de um equipamento
   */
  @Get(':id/history')
  async getHistory(
    @Param('id') id: string,
    @Query() query: EquipamentoDadosQueryDto,
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`GET /equipamentos-dados/${id}/history`);
    return this.service.findHistory(id, query, user);
  }

  /**
   * GET /equipamentos-dados/:id/stats
   * Retorna estatísticas de dados de um equipamento
   */
  @Get(':id/stats')
  async getStats(@Param('id') id: string, @CurrentUser() user?: any) {
    this.logger.log(`GET /equipamentos-dados/${id}/stats`);
    return this.service.getStats(id, user);
  }

  /**
   * GET /equipamentos-dados/:id/grafico-dia
   * Retorna dados para gráfico do dia (curva de potência)
   */
  @Get(':id/grafico-dia')
  async getGraficoDia(
    @Param('id') id: string,
    @Query('data') data?: string,       // formato: YYYY-MM-DD (opcional, default: hoje)
    @Query('intervalo') intervalo?: string, // '1' | '5' | '15' | '30' (minutos, default: 30)
    @Query('inicio') inicio?: string,   // ISO datetime - janela específica (zoom)
    @Query('fim') fim?: string,         // ISO datetime - janela específica (zoom)
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`GET /equipamentos-dados/${id}/grafico-dia?intervalo=${intervalo || '30'}`);
    return this.service.getGraficoDia(id, data, intervalo, inicio, fim, user);
  }

  /**
   * GET /equipamentos-dados/:id/energia-dia?data=YYYY-MM-DD (default: hoje em Brasília)
   * Energia de um dia de UM equipamento (campo Energia do card expandido nos apps, NEXON-189).
   * `energia_kwh` = gerada (inversor) ou importada (disjuntor/medidor); `exportado_kwh` = devolvida à rede;
   * `estimado` = integral da potência, sem registrador de energia; `energia_kwh` null = sem leitura no dia.
   */
  @Get(':id/energia-dia')
  async getEnergiaDia(@Param('id') id: string, @Query('data') data?: string, @CurrentUser() user?: any) {
    const hoje = diaLocal(new Date());
    const dia = data?.slice(0, 10) || hoje;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia < '2020-01-01' || dia > hoje) {
      throw new BadRequestException(`Data inválida: ${data}`);
    }
    await this.assertEqInScope(id, user);
    return this.agregadoDiario.energiaDoDia(id.trim(), dia);
  }

  /**
   * GET /equipamentos-dados/:id/energia-periodo?inicio=YYYY-MM-DD&fim=YYYY-MM-DD (fim incluso, até 62 dias)
   * Energia de cada dia do período de UM equipamento (barras de Semana/Mês do modal nos apps, NEXON-190), com a
   * mesma regra do `energia-dia`. `fluxo` = fluxo da categoria (CONSUMO = carga, não injeta; BIDIRECIONAL).
   */
  @Get(':id/energia-periodo')
  async getEnergiaPeriodo(
    @Param('id') id: string,
    @Query('inicio') inicio?: string,
    @Query('fim') fim?: string,
    @CurrentUser() user?: any,
  ) {
    const hoje = diaLocal(new Date());
    const ini = inicio?.slice(0, 10) ?? '';
    const ult = fim?.slice(0, 10) || hoje;
    const valida = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= '2020-01-01';
    if (!valida(ini) || !valida(ult) || ini > ult) {
      throw new BadRequestException(`Período inválido: ${inicio}..${fim}`);
    }
    const ate = (ult > hoje ? hoje : ult);
    if (diasEntre(ini, somarDias(ate, 1)).length > 62) throw new BadRequestException('Período acima de 62 dias');
    await this.assertEqInScope(id, user);
    const eqId = id.trim();
    const [dias, fluxo] = await Promise.all([
      ini > ate ? Promise.resolve([]) : this.agregadoDiario.energiaPorPeriodo(eqId, ini, somarDias(ate, 1)),
      this.agregadoDiario.fluxoDe(eqId),
    ]);
    return { equipamento_id: eqId, inicio: ini, fim: ult, fluxo, dias };
  }

  /**
   * GET /equipamentos-dados/:id/fluxo?periodo=dia|semana|mes&data=YYYY-MM-DD (default: hoje em Brasília)
   * Gráfico do disjuntor (NEXON-219, docs/OSCILOGRAFIAS.md): consumida × injetada. `:id` = medidor do DJ ou o relé.
   * dia → pontos de 5 min (kW); semana (segunda a domingo) / mês → kWh por dia. Futuro e sem leitura = null.
   */
  @Get(':id/fluxo')
  async getFluxo(
    @Param('id') id: string,
    @Query('periodo') periodo?: string,
    @Query('data') data?: string,
    @CurrentUser() user?: any,
  ) {
    const p = (periodo || 'dia') as PeriodoFluxo;
    if (!['dia', 'semana', 'mes'].includes(p)) throw new BadRequestException(`Período inválido: ${periodo}`);
    const hoje = diaLocal(new Date());
    const dia = data?.slice(0, 10) || hoje;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia < '2020-01-01' || dia > hoje || Number.isNaN(Date.parse(`${dia}T00:00:00Z`))) {
      throw new BadRequestException(`Data inválida: ${data}`);
    }
    await this.assertEqInScope(id, user);
    return this.fluxoEnergia.fluxo(id.trim(), p, dia);
  }

  /**
   * GET /equipamentos-dados/:id/grafico-mes
   * Retorna dados para gráfico do mês (energia por dia)
   */
  @Get(':id/grafico-mes')
  async getGraficoMes(
    @Param('id') id: string,
    @Query('mes') mes?: string, // formato: YYYY-MM (opcional, default: mês atual)
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`GET /equipamentos-dados/${id}/grafico-mes?mes=${mes || 'atual'}`);
    return this.service.getGraficoMes(id, mes, user);
  }

  /**
   * GET /equipamentos-dados/:id/grafico-ano
   * Retorna dados para gráfico do ano (energia por mês)
   */
  @Get(':id/grafico-ano')
  async getGraficoAno(
    @Param('id') id: string,
    @Query('ano') ano?: string, // formato: YYYY (opcional, default: ano atual)
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`GET /equipamentos-dados/${id}/grafico-ano?ano=${ano || 'atual'}`);
    return this.service.getGraficoAno(id, ano, user);
  }

  // ============================================================================
  // GATEWAY (A966 / categoria Gateway) - phf/phr direto do payload MQTT
  // ============================================================================

  @Get(':id/gateway/grafico-dia')
  async getGatewayGraficoDia(
    @Param('id') id: string,
    @Query('data') data?: string,
    @Query('intervalo') intervalo?: string,
    @Query('inicio') inicio?: string,
    @Query('fim') fim?: string,
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`GET /equipamentos-dados/${id}/gateway/grafico-dia`);
    await this.assertEqInScope(id, user);
    return this.gatewayGraficosService.getGraficoDia(id, data, intervalo, inicio, fim);
  }

  @Get(':id/gateway/grafico-mes')
  async getGatewayGraficoMes(
    @Param('id') id: string,
    @Query('mes') mes?: string,
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`GET /equipamentos-dados/${id}/gateway/grafico-mes`);
    await this.assertEqInScope(id, user);
    return this.gatewayGraficosService.getGraficoMes(id, mes);
  }

  // GATEWAY V2 — endpoints novos que substituirao grafico-dia/grafico-mes
  // quando o modal A966 migrar pro layout novo (cards demanda, fluxo,
  // resumo dia, ultimas leituras, tendencia com seletor de periodo).

  @Get(':id/gateway/dashboard')
  async getGatewayDashboard(
    @Param('id') id: string,
    @Query('n') n?: string,
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`GET /equipamentos-dados/${id}/gateway/dashboard`);
    await this.assertEqInScope(id, user);
    const nNum = n ? Math.max(1, Math.min(50, Number(n))) : 5;
    return this.gatewayDashboardService.getDashboard(id, nNum);
  }

  /** Resumo do ciclo do medidor: geração da instalação, FP, reativo e excedente (modal web). */
  @Get(':id/medidor/resumo')
  async getMedidorResumo(@Param('id') id: string, @CurrentUser() user?: any) {
    await this.assertEqInScope(id, user);
    return this.medidorResumoService.resumo(id, user);
  }

  // Modal do Medidor da Concessionária (SSU), NEXON-246 — contrato em docs/MEDIDOR-SSU.md.

  /** Intervalo de 15 min, demanda contratada, grandezas ao vivo e avisos. */
  @Get(':id/ssu')
  async getSsu(@Param('id') id: string, @CurrentUser() user?: any) {
    await this.assertEqInScope(id, user);
    return this.ssuMedidor.aoVivo(id);
  }

  /** Energia do ciclo por posto e máximos do mês. */
  @Get(':id/ssu/mes')
  async getSsuMes(@Param('id') id: string, @CurrentUser() user?: any) {
    await this.assertEqInScope(id, user);
    return this.ssuMedidor.mes(id);
  }

  /** Análise de Energia: `periodo` = hoje | semana | mes | ano. */
  @Get(':id/ssu/analise')
  async getSsuAnalise(@Param('id') id: string, @Query('periodo') periodo?: string, @CurrentUser() user?: any) {
    const p = (periodo || 'hoje') as PeriodoSsu;
    if (!['hoje', 'semana', 'mes', 'ano'].includes(p)) throw new BadRequestException('Período inválido. Use hoje, semana, mes ou ano');
    await this.assertEqInScope(id, user);
    return this.ssuMedidor.analise(id, p);
  }

  @Get(':id/gateway/tendencia')
  async getGatewayTendencia(
    @Param('id') id: string,
    @Query('periodo') periodo: string,
    @Query('inicio') inicio?: string,
    @Query('fim') fim?: string,
    @CurrentUser() user?: any,
    @Query('intervalo') intervalo?: string,
  ) {
    this.logger.log(`GET /equipamentos-dados/${id}/gateway/tendencia?periodo=${periodo}`);
    await this.assertEqInScope(id, user);
    return this.gatewayDashboardService.getTendencia(id, periodo, inicio, fim, intervalo);
  }

  // ============================================================================
  // ✅ ENDPOINTS COM ALIASES - Para Compatibilidade com Frontend Existente
  // ============================================================================

  /**
   * Normaliza body de múltiplos equipamentos aceitando dois formatos:
   *  - `equipamentos: [{id, sinal?, multiplicador?}]` (formato rico, recomendado)
   *  - `equipamentosIds: string[]` (legado, assume sinal=+1, multiplicador=1)
   */
  private normalizarEquipamentos(body: GraficoMultiplosBody): EquipamentoAgregacaoConfig[] {
    if (body.equipamentos && body.equipamentos.length > 0) {
      return body.equipamentos.map(e => ({
        id: e.id,
        sinal: e.sinal === -1 ? -1 : 1,
        multiplicador: typeof e.multiplicador === 'number' && e.multiplicador > 0 ? e.multiplicador : 1,
      }));
    }
    if (body.equipamentosIds && body.equipamentosIds.length > 0) {
      return body.equipamentosIds.map(id => ({ id, sinal: 1 as const, multiplicador: 1 }));
    }
    return [];
  }

  /**
   * POST /equipamentos-dados/multiplos-inversores/grafico-dia
   * Agregação otimizada com sinal/multiplicador/perdas por equipamento.
   * Aceita range customizado via query inicio/fim (ISO datetime, máx 31 dias).
   */
  @Post('multiplos-inversores/grafico-dia')
  async getGraficoDiaMultiplosInversoresAlias(
    @Body() body: GraficoMultiplosBody,
    @Query('data') data?: string,
    @Query('inicio') inicio?: string,
    @Query('fim') fim?: string,
    @CurrentUser() user?: any,
  ) {
    const equipamentos = this.normalizarEquipamentos(body);
    this.logger.log(`⚡ POST /multiplos-inversores/grafico-dia → V2 (${equipamentos.length} equipamentos)`);
    return this.service.getGraficoDiaAgregado(
      equipamentos,
      { data, inicio, fim, fatorPerdas: body.fatorPerdas },
      user,
    );
  }

  /**
   * POST /equipamentos-dados/multiplos-inversores/grafico-mes
   */
  @Post('multiplos-inversores/grafico-mes')
  async getGraficoMesMultiplosInversoresAlias(
    @Body() body: GraficoMultiplosBody,
    @Query('mes') mes?: string,
    @CurrentUser() user?: any,
  ) {
    const equipamentos = this.normalizarEquipamentos(body);
    this.logger.log(`⚡ POST /multiplos-inversores/grafico-mes → V2 (${equipamentos.length} equipamentos)`);
    return this.service.getGraficoMesAgregado(
      equipamentos,
      { mes, fatorPerdas: body.fatorPerdas },
      user,
    );
  }

  /**
   * POST /equipamentos-dados/multiplos-inversores/grafico-ano
   */
  @Post('multiplos-inversores/grafico-ano')
  async getGraficoAnoMultiplosInversoresAlias(
    @Body() body: GraficoMultiplosBody,
    @Query('ano') ano?: string,
    @CurrentUser() user?: any,
  ) {
    const equipamentos = this.normalizarEquipamentos(body);
    this.logger.log(`⚡ POST /multiplos-inversores/grafico-ano → V2 (${equipamentos.length} equipamentos)`);
    return this.service.getGraficoAnoAgregado(
      equipamentos,
      { ano, fatorPerdas: body.fatorPerdas },
      user,
    );
  }

  // ============================================================================
  // ✅ ENDPOINTS OTIMIZADOS V2 - Agregação no Banco (Múltiplos Equipamentos)
  // ============================================================================

  @Post('grafico-dia-multiplos-v2')
  async getGraficoDiaMultiplosV2(
    @Body() body: GraficoMultiplosBody,
    @Query('data') data?: string,
    @Query('inicio') inicio?: string,
    @Query('fim') fim?: string,
    @CurrentUser() user?: any,
  ) {
    const equipamentos = this.normalizarEquipamentos(body);
    this.logger.log(`⚡ POST /grafico-dia-multiplos-v2 (${equipamentos.length} equipamentos)`);
    return this.service.getGraficoDiaAgregado(
      equipamentos,
      { data, inicio, fim, fatorPerdas: body.fatorPerdas },
      user,
    );
  }

  @Post('grafico-mes-multiplos-v2')
  async getGraficoMesMultiplosV2(
    @Body() body: GraficoMultiplosBody,
    @Query('mes') mes?: string,
    @CurrentUser() user?: any,
  ) {
    const equipamentos = this.normalizarEquipamentos(body);
    this.logger.log(`⚡ POST /grafico-mes-multiplos-v2 (${equipamentos.length} equipamentos)`);
    return this.service.getGraficoMesAgregado(
      equipamentos,
      { mes, fatorPerdas: body.fatorPerdas },
      user,
    );
  }

  @Post('grafico-ano-multiplos-v2')
  async getGraficoAnoMultiplosV2(
    @Body() body: GraficoMultiplosBody,
    @Query('ano') ano?: string,
    @CurrentUser() user?: any,
  ) {
    const equipamentos = this.normalizarEquipamentos(body);
    this.logger.log(`⚡ POST /grafico-ano-multiplos-v2 (${equipamentos.length} equipamentos)`);
    return this.service.getGraficoAnoAgregado(
      equipamentos,
      { ano, fatorPerdas: body.fatorPerdas },
      user,
    );
  }

  // ============================================================================
  // 📊 ENDPOINTS ANTIGOS (manter para compatibilidade)
  // ============================================================================

  /**
   * POST /equipamentos-dados/grafico-dia-multiplos
   * ⚠️ DEPRECATED: Use grafico-dia-multiplos-v2 para melhor performance
   */
  @Post('grafico-dia-multiplos')
  async getGraficoDiaMultiplos(
    @Body('equipamentosIds') equipamentosIds: string[],
    @Body('data') data?: string,
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`POST /grafico-dia-multiplos (${equipamentosIds.length} equipamentos) [DEPRECATED]`);
    return this.service.getGraficoDiaMultiplosInversores(equipamentosIds, data, user);
  }

  /**
   * POST /equipamentos-dados/grafico-mes-multiplos
   * ⚠️ DEPRECATED: Use grafico-mes-multiplos-v2 para melhor performance
   */
  @Post('grafico-mes-multiplos')
  async getGraficoMesMultiplos(
    @Body('equipamentosIds') equipamentosIds: string[],
    @Body('mes') mes?: string,
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`POST /grafico-mes-multiplos (${equipamentosIds.length} equipamentos) [DEPRECATED]`);
    return this.service.getGraficoMesMultiplosInversores(equipamentosIds, mes, user);
  }

  /**
   * POST /equipamentos-dados/grafico-ano-multiplos
   * ⚠️ DEPRECATED: Use grafico-ano-multiplos-v2 para melhor performance
   */
  @Post('grafico-ano-multiplos')
  async getGraficoAnoMultiplos(
    @Body('equipamentosIds') equipamentosIds: string[],
    @Body('ano') ano?: string,
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`POST /grafico-ano-multiplos (${equipamentosIds.length} equipamentos) [DEPRECATED]`);
    return this.service.getGraficoAnoMultiplosInversores(equipamentosIds, ano, user);
  }

  /**
   * GET /equipamentos-dados/:id/configuracao-custo
   * Retorna configuracao de tributos e tarifas personalizadas do equipamento
   */
  @Get(':id/configuracao-custo')
  async getConfiguracaoCusto(@Param('id') id: string, @CurrentUser() user?: any) {
    this.logger.log(`GET /equipamentos-dados/${id}/configuracao-custo`);
    await this.assertVerValores(id, user);
    return this.configuracaoCustoService.buscarOuDefault(id);
  }

  /**
   * PUT /equipamentos-dados/:id/configuracao-custo
   * Cria ou atualiza configuracao de tributos e tarifas personalizadas
   */
  @Put(':id/configuracao-custo')
  async upsertConfiguracaoCusto(
    @Param('id') id: string,
    @Body() dto: UpsertConfiguracaoCustoDto,
    @CurrentUser() user?: any,
  ) {
    this.logger.log(`PUT /equipamentos-dados/${id}/configuracao-custo`);
    await this.assertEqInScope(id, user);
    // Tributos/tarifas são da equipe Aupus (seção 6, "tarifas"): proprietário e operador só leem.
    if (user && !capacidades(papelCanonico(user.role)).tarifas) {
      throw new ForbiddenException(MSG_SOMENTE_LEITURA);
    }
    return this.configuracaoCustoService.upsert(id, dto);
  }

  /**
   * GET /equipamentos-dados/:id/custos-energia
   * Retorna calculo de custos de energia com tributos aplicados
   */
  @Get(':id/custos-energia')
  async getCustosEnergia(
    @Param('id') id: string,
    @Query() query: CustosEnergiaQueryDto,
    @CurrentUser() user?: any,
  ) {
    this.logger.log(
      `GET /equipamentos-dados/${id}/custos-energia?periodo=${query.periodo || 'custom'}&data=${query.data || ''}&timestamp_inicio=${query.timestamp_inicio || ''}&timestamp_fim=${query.timestamp_fim || ''}`,
    );
    await this.assertVerValores(id, user);

    // Determinar range de datas com base no período
    const { dataInicio, dataFim } = this.calcularRangeDatas(query);

    this.logger.log(
      `📊 [CUSTOS] Calculando custos para equipamento ${id} de ${dataInicio.toISOString()} até ${dataFim.toISOString()}`,
    );

    // Chamar serviço de cálculo (✅ passar tipo de período)
    // Sem leitura própria, o custo é o do device vinculado, como no web.
    // O device vinculado passa pela mesma permissão de valores (R$) que o equipamento pedido.
    const idCusto = await this.service.idDaLeitura(id, (f) => this.assertVerValores(f, user).then(() => true, () => false));
    const resultado = await this.custosService.calcularCustos(idCusto, dataInicio, dataFim, query.periodo);

    // Montar response DTO
    return this.montarResponseCustos(resultado, query, dataInicio, dataFim);
  }

  /**
   * GET /equipamentos-dados/:id/custos-horario?periodo=dia|mes|ano&data=YYYY-MM-DD (default: hoje em Brasília)
   * «Custos por horário» do disjuntor só com medição (NEXON-256): kWh, tarifa com impostos e R$ por posto,
   * do consumo integrado da potência (a mesma base de `/fluxo`). Mês e ano vão até hoje.
   * `periodo=intervalo&inicio=ISO&fim=ISO` (UTC): uma irrigação do pivô (NEXON-257), até 31 dias.
   * `detalhe=1` (dia, mes, intervalo): + consumo e custo a cada 15 min, para a planilha.
   */
  @Get(':id/custos-horario')
  async getCustosHorario(
    @Param('id') id: string,
    @Query('periodo') periodo?: string,
    @Query('data') data?: string,
    @Query('inicio') de?: string,
    @Query('fim') ate?: string,
    @Query('detalhe') detalhe?: string,
    @CurrentUser() user?: any,
  ) {
    const comDetalhe = detalhe === '1';
    if (periodo === 'intervalo') {
      const j = janelaIso(de, ate);
      if (!j) throw new BadRequestException(`Intervalo inválido: use inicio e fim em UTC (ISO), até ${INTERVALO_MAX_DIAS} dias`);
      const eq = await this.medidorDosCustos(id, user);
      const dias = await this.agregadoDiario.consumoQuartoHora(eq, j.inicio, j.fim);
      return { equipamento_id: eq, periodo, inicio: j.inicio.toISOString(), fim: j.fim.toISOString(), ...(await this.custosService.custosPorHorario(eq, dias, comDetalhe)) };
    }
    const p = (periodo || 'dia') as PeriodoCusto;
    if (!['dia', 'mes', 'ano'].includes(p)) throw new BadRequestException('Período inválido: use dia, mes ou ano');
    const hoje = diaLocal(new Date());
    const dia = data || hoje;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia < '2020-01-01' || dia > hoje || Number.isNaN(Date.parse(`${dia}T00:00:00Z`))) {
      throw new BadRequestException('Data inválida: use AAAA-MM-DD, até hoje');
    }
    if (comDetalhe && p === 'ano') throw new BadRequestException('Detalhe de 15 min só para dia, mes ou intervalo');
    const eqId = await this.medidorDosCustos(id, user);
    const { inicio, fim } = intervaloDoCusto(p, dia, hoje);
    const dias = comDetalhe
      ? await this.agregadoDiario.consumoQuartoHora(eqId, meiaNoiteLocal(inicio), meiaNoiteLocal(fim))
      : await this.agregadoDiario.consumoMeiaHora(eqId, inicio, fim);
    return { equipamento_id: eqId, periodo: p, inicio, fim: somarDias(fim, -1), ...(await this.custosService.custosPorHorario(eqId, dias, comDetalhe)) };
  }

  /** Quem pede pode ver R$ deste medidor, e ele não é o da concessionária. */
  private async medidorDosCustos(id: string, user?: any): Promise<string> {
    await this.assertVerValores(id, user);
    const eqId = id.trim();
    if (await this.agregadoDiario.lePulsosSsu(eqId)) {
      throw new BadRequestException('Medidor da concessionária: use a ficha do medidor para os custos.');
    }
    return eqId;
  }

  /**
   * Calcula range de datas com base no período solicitado
   * ✅ CORRIGIDO: Usa conversão de timezone dinâmica (America/Sao_Paulo)
   */
  private calcularRangeDatas(query: CustosEnergiaQueryDto): {
    dataInicio: Date;
    dataFim: Date;
  } {
    // MODO 1: Período customizado com timestamps
    if (query.periodo === PeriodoTipo.CUSTOM || (query.timestamp_inicio && query.timestamp_fim)) {
      if (!query.timestamp_inicio || !query.timestamp_fim) {
        throw new Error(
          'Para período customizado, timestamp_inicio e timestamp_fim são obrigatórios',
        );
      }

      const dataInicio = new Date(query.timestamp_inicio);
      const dataFim = new Date(query.timestamp_fim);

      // Validar que início é antes do fim
      if (dataInicio >= dataFim) {
        throw new Error('timestamp_inicio deve ser anterior a timestamp_fim');
      }

      // Validar que não é um período muito longo (máximo 1 ano)
      const diffDias = (dataFim.getTime() - dataInicio.getTime()) / (1000 * 60 * 60 * 24);
      if (diffDias > 366) {
        throw new Error('Período máximo permitido: 1 ano (366 dias)');
      }

      return { dataInicio, dataFim };
    }

    // MODO 2 e 3: Dia ou Mês com data de referência
    // O banco armazena timestamps em BRT sem timezone (Prisma trata como UTC)
    // Então criamos datas UTC com os valores de BRT para comparação direta
    let ano: number, mes: number, dia: number;

    if (query.data) {
      // query.data vem como "YYYY-MM-DD" — parsear diretamente os componentes
      const parts = query.data.split('-');
      ano = parseInt(parts[0]);
      mes = parseInt(parts[1]);
      dia = parseInt(parts[2]) || 1; // Para periodo=mes, data pode ser "YYYY-MM"
    } else {
      // Sem data informada: pegar data atual em Brasília
      const { ano: a, mes: m, dia: d } = this.obterDataAtualBrasilia();
      ano = a;
      mes = m;
      dia = d;
    }

    if (query.periodo === PeriodoTipo.DIA) {
      // Dia completo: enviar BRT como UTC literal (banco armazena BRT sem tz)
      const dataInicio = new Date(Date.UTC(ano, mes - 1, dia, 0, 0, 0, 0));
      const dataFim = new Date(Date.UTC(ano, mes - 1, dia, 23, 59, 59, 999));

      return { dataInicio, dataFim };
    } else if (query.periodo === PeriodoTipo.MES) {
      const ultimoDia = new Date(ano, mes, 0).getDate();

      const dataInicio = new Date(Date.UTC(ano, mes - 1, 1, 0, 0, 0, 0));
      const dataFim = new Date(Date.UTC(ano, mes - 1, ultimoDia, 23, 59, 59, 999));

      return { dataInicio, dataFim };
    }

    // Default: mês atual em Brasília (backward compatibility)
    const agora = this.obterDataAtualBrasilia();
    const ultimoDiaDefault = new Date(agora.ano, agora.mes, 0).getDate();
    const dataInicio = new Date(Date.UTC(agora.ano, agora.mes - 1, 1, 0, 0, 0, 0));
    const dataFim = new Date(Date.UTC(agora.ano, agora.mes - 1, ultimoDiaDefault, 23, 59, 59, 999));

    return { dataInicio, dataFim };
  }

  /**
   * Retorna ano, mês e dia atuais no fuso de Brasília (America/Sao_Paulo)
   */
  private obterDataAtualBrasilia(): { ano: number; mes: number; dia: number } {
    const now = new Date();
    const brasilStr = now.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }); // formato YYYY-MM-DD
    const [ano, mes, dia] = brasilStr.split('-').map(Number);
    return { ano, mes, dia };
  }

  /**
   * Cria uma data interpretando os componentes como timezone de Brasília
   * ✅ NOVO: Método auxiliar para conversão dinâmica de timezone
   *
   * Exemplo:
   * Input: criarDataBrasilia(2026, 3, 6, 0, 0, 0, 0)
   * Output: Date em UTC que representa 06/03/2026 00:00:00 em Brasília
   *         Se BRT = UTC-3 → retorna 06/03/2026 03:00:00 UTC
   */
  private criarDataBrasilia(
    ano: number,
    mes: number,
    dia: number,
    hora: number,
    minuto: number,
    segundo: number,
    ms: number,
  ): Date {
    // Criar string ISO da data/hora em Brasília
    const mesStr = String(mes).padStart(2, '0');
    const diaStr = String(dia).padStart(2, '0');
    const horaStr = String(hora).padStart(2, '0');
    const minutoStr = String(minuto).padStart(2, '0');
    const segundoStr = String(segundo).padStart(2, '0');

    const isoStringBrasilia = `${ano}-${mesStr}-${diaStr}T${horaStr}:${minutoStr}:${segundoStr}`;

    // Criar Date assumindo que é UTC (vai estar errado)
    const dateUTC = new Date(isoStringBrasilia + 'Z');

    // Obter como seria essa data em Brasília
    const dataBrasiliaStr = dateUTC.toLocaleString('en-US', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });

    // Parsear o resultado
    const [datePart, timePart] = dataBrasiliaStr.split(', ');
    const [monthBrt, dayBrt, yearBrt] = datePart.split('/');
    const [hourBrt, minuteBrt, secondBrt] = timePart.split(':');

    // Calcular diferença (offset) entre UTC e Brasília para esta data
    const dateBrasiliaLocal = new Date(
      `${yearBrt}-${monthBrt}-${dayBrt}T${hourBrt}:${minuteBrt}:${secondBrt}`,
    );

    // Offset em milissegundos
    const offset = dateUTC.getTime() - dateBrasiliaLocal.getTime();

    // Criar data original em UTC
    const dateOriginalUTC = new Date(isoStringBrasilia);

    // Aplicar offset para converter de Brasília para UTC
    return new Date(dateOriginalUTC.getTime() + offset + ms);
  }

  /**
   * Monta o response DTO com os dados calculados
   */
  private montarResponseCustos(
    resultado: any,
    query: CustosEnergiaQueryDto,
    dataInicio: Date,
    dataFim: Date,
  ) {
    const { unidade, tarifas, agregacao, custos, tributos, tarifa_fonte, aviso } = resultado;

    return {
      ...(aviso ? { aviso } : {}),
      periodo: {
        tipo: query.periodo,
        data_inicio: dataInicio.toISOString(),
        data_fim: dataFim.toISOString(),
      },
      unidade: {
        id: unidade.id,
        nome: unidade.nome,
        grupo: unidade.grupo,
        subgrupo: unidade.subgrupo,
        irrigante: unidade.irrigante,
      },
      concessionaria: {
        id: unidade.concessionaria_id,
      },
      tarifas_aplicadas: this.montarTarifasAplicadas(unidade, tarifas),
      tarifa_fonte: tarifa_fonte || 'CONCESSIONARIA',
      consumo: {
        energia_ponta_kwh: agregacao.energia_ponta_kwh,
        energia_fora_ponta_kwh: agregacao.energia_fora_ponta_kwh,
        energia_reservado_kwh: agregacao.energia_reservado_kwh,
        energia_irrigante_kwh: agregacao.energia_irrigante_kwh,
        energia_total_kwh: agregacao.energia_total_kwh,
        demanda_maxima_kw: agregacao.demanda_maxima_kw,
        demanda_contratada_kw: unidade.demanda_contratada,
      },
      custos: {
        custo_ponta: custos.custo_ponta,
        custo_fora_ponta: custos.custo_fora_ponta,
        custo_reservado: custos.custo_reservado,
        custo_irrigante: custos.custo_irrigante,
        custo_demanda: custos.custo_demanda,
        custo_total: custos.custo_total,
        custo_medio_kwh: custos.custo_medio_kwh,
        custo_total_sem_tributos: custos.custo_total_sem_tributos,
        fator_tributos: custos.fator_tributos,
        fator_perdas: custos.fator_perdas,
      },
      tributos: tributos
        ? {
            icms: tributos.icms,
            pis: tributos.pis,
            cofins: tributos.cofins,
            perdas: tributos.perdas,
            fator_multiplicador: custos.fator_tributos,
          }
        : { icms: 0, pis: 0, cofins: 0, perdas: 0, fator_multiplicador: 1 },
      irrigante: unidade.irrigante
        ? {
            energia_periodo_kwh: agregacao.energia_irrigante_kwh,
            economia_total: custos.economia_irrigante,
            percentual_desconto: 80,
            horario_inicio: '21:30',
            horario_fim: '06:00',
          }
        : undefined,
    };
  }

  /**
   * Monta array de tarifas aplicadas com base no grupo da unidade
   */
  private montarTarifasAplicadas(unidade: any, tarifas: any) {
    if (unidade.grupo === 'A') {
      return [
        {
          tipo_horario: 'PONTA',
          tarifa_tusd: tarifas.tusd_p,
          tarifa_te: tarifas.te_p,
          tarifa_total: tarifas.tusd_p + tarifas.te_p,
          horario_inicio: '18:00', // ✅ ATUALIZADO de 17:00 para 18:00
          horario_fim: '21:00',    // ✅ ATUALIZADO de 20:00 para 21:00
          dias_aplicacao: 'Dias úteis (exceto sábado, domingo e feriados nacionais)',
        },
        {
          tipo_horario: 'FORA_PONTA',
          tarifa_tusd: tarifas.tusd_fp,
          tarifa_te: tarifas.te_fp,
          tarifa_total: tarifas.tusd_fp + tarifas.te_fp,
          horario_inicio: '06:00', // ✅ ATUALIZADO: FP tem 2 períodos: 06:00-18:00 e 21:00-21:30
          horario_fim: '18:00',
          dias_aplicacao: 'Todos',
        },
        {
          tipo_horario: 'RESERVADO',
          tarifa_tusd: tarifas.tusd_fp,
          tarifa_te: tarifas.te_fp,
          tarifa_total: tarifas.tusd_fp + tarifas.te_fp,
          horario_inicio: '21:30', // ✅ ATUALIZADO: HR inicia às 21:30
          horario_fim: '06:00',
          dias_aplicacao: 'Todos',
          observacao: 'Na tarifa Verde: HR = FP',
        },
        {
          tipo_horario: 'DEMANDA',
          tarifa_tusd: tarifas.tusd_d,
          tarifa_te: tarifas.te_d,
          tarifa_total: tarifas.tusd_d + (tarifas.te_d || 0),
        },
      ];
    } else {
      // Grupo B
      return [
        {
          tipo_horario: 'FORA_PONTA',
          tarifa_tusd: tarifas.tusd_b,
          tarifa_te: tarifas.te_b,
          tarifa_total: tarifas.tusd_b + tarifas.te_b,
          horario_inicio: null,
          horario_fim: null,
          dias_aplicacao: 'Todos',
        },
      ];
    }
  }
}
