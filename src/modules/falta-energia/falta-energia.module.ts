import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';
import { ChamadosModule } from '../chamados/chamados.module';
import { MqttModule } from '../../shared/mqtt/mqtt.module';
import { FaltaEnergiaController } from './falta-energia.controller';
import { FaltaEnergiaService } from './falta-energia.service';
import { FaltaEnergiaDeteccaoService } from './falta-energia-deteccao.service';

@Module({
  imports: [PrismaModule, ChamadosModule, MqttModule],
  controllers: [FaltaEnergiaController],
  providers: [FaltaEnergiaService, FaltaEnergiaDeteccaoService],
  exports: [FaltaEnergiaService],
})
export class FaltaEnergiaModule {}
