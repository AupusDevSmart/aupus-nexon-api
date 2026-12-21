import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';

import { EquipamentoPontosController } from './equipamento-pontos.controller';
import { EquipamentoPontosService } from './equipamento-pontos.service';
import { EquipamentosDadosModule } from '../equipamentos-dados/equipamentos-dados.module';
import { PontosAlarmeService } from './pontos-alarme.service';
import { PontosAlarmeDeteccaoService } from './pontos-alarme-deteccao.service';

/**
 * Modulo de CRUD de pontos logicos por equipamento.
 *
 * Roteado sob /equipamentos/:id/pontos.
 */
@Module({
  imports: [PrismaModule, EquipamentosDadosModule],
  controllers: [EquipamentoPontosController],
  providers: [EquipamentoPontosService, PontosAlarmeService, PontosAlarmeDeteccaoService],
  exports: [EquipamentoPontosService, PontosAlarmeService],
})
export class EquipamentoPontosModule {}
