import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';

import { EquipamentoPontosController } from './equipamento-pontos.controller';
import { EquipamentoPontosService } from './equipamento-pontos.service';
import { EquipamentosDadosModule } from '../equipamentos-dados/equipamentos-dados.module';
import { GeracaoAnaliseModule } from '../geracao-analise/geracao-analise.module';
import { GeracaoEsperadaService } from './geracao-esperada.service';
import { PontosAlarmeService } from './pontos-alarme.service';
import { PontosAlarmeDeteccaoService } from './pontos-alarme-deteccao.service';

/**
 * Modulo de CRUD de pontos logicos por equipamento.
 *
 * Roteado sob /equipamentos/:id/pontos.
 */
@Module({
  imports: [PrismaModule, EquipamentosDadosModule, GeracaoAnaliseModule],
  controllers: [EquipamentoPontosController],
  providers: [EquipamentoPontosService, PontosAlarmeService, PontosAlarmeDeteccaoService, GeracaoEsperadaService],
  exports: [EquipamentoPontosService, PontosAlarmeService],
})
export class EquipamentoPontosModule {}
