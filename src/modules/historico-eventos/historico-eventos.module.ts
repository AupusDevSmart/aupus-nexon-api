import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';
import { IoTModule } from '../iot/iot.module';
import { EquipamentosDadosModule } from '../equipamentos-dados/equipamentos-dados.module';
import { HistoricoEventosController } from './historico-eventos.controller';
import { HistoricoEventosService } from './historico-eventos.service';

@Module({
  imports: [PrismaModule, IoTModule, EquipamentosDadosModule],
  controllers: [HistoricoEventosController],
  providers: [HistoricoEventosService],
  exports: [HistoricoEventosService],
})
export class HistoricoEventosModule {}
