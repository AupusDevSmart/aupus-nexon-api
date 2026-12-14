import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';
import { MqttModule } from '../../shared/mqtt/mqtt.module';
import { EquipamentosCmdModule } from '../equipamentos-cmd/equipamentos-cmd.module';
import { ReleOscilografiaController } from './rele-oscilografia.controller';
import { ReleOscilografiaService } from './rele-oscilografia.service';

/** Oscilografia de relé: recebe <base>/osc (hook do mqtt.service), guarda o bruto, decodifica e exporta COMTRADE. */
@Module({
  imports: [PrismaModule, MqttModule, EquipamentosCmdModule],
  controllers: [ReleOscilografiaController],
  providers: [ReleOscilografiaService],
  exports: [ReleOscilografiaService],
})
export class ReleOscilografiaModule {}
