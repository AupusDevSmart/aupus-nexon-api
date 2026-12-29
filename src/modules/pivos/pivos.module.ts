import { PivoFeriadosService } from './pivo-feriados.service';
import { LoraBinarioService } from './lora-binario.service';
import { LoraBinarioController } from './lora-binario.controller';
import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';
import { PivosController } from './pivos.controller';
import { PivosService } from './pivos.service';
import { PivoSequenciaService } from './pivo-sequencia.service';
import { PivoAutomacaoService } from './pivo-automacao.service';
import { PivoTonService } from './pivo-ton.service';
import { PivoCalibracaoService } from './pivo-calibracao.service';
import { PivoAnguloAlarmeService } from './pivo-angulo-alarme.service';
import { MqttModule } from '../../shared/mqtt/mqtt.module';
import { EquipamentosCmdModule } from '../equipamentos-cmd/equipamentos-cmd.module';

@Module({
  imports: [PrismaModule, EquipamentosCmdModule, MqttModule],
  controllers: [PivosController, LoraBinarioController],
  providers: [PivosService, PivoSequenciaService, PivoAutomacaoService, PivoTonService, PivoCalibracaoService, PivoAnguloAlarmeService, PivoFeriadosService, LoraBinarioService],
})
export class PivosModule {}
