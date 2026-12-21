import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';
import { ChamadosModule } from '../chamados/chamados.module';
import { MqttModule } from '../../shared/mqtt/mqtt.module';
import { RegrasNotificacaoModule } from '../regras-notificacao/regras-notificacao.module';
import { NotificacoesPushService } from '@/core/modules/usuarios/notificacoes-push.service';
import { WhatsappService } from '../monitoramento-fv/notificacao/whatsapp.service';
import { FaltaEnergiaController } from './falta-energia.controller';
import { FaltaEnergiaService } from './falta-energia.service';
import { FaltaEnergiaDeteccaoService } from './falta-energia-deteccao.service';

@Module({
  imports: [PrismaModule, ChamadosModule, MqttModule, RegrasNotificacaoModule],
  controllers: [FaltaEnergiaController],
  providers: [FaltaEnergiaService, FaltaEnergiaDeteccaoService, WhatsappService, NotificacoesPushService],
  exports: [FaltaEnergiaService],
})
export class FaltaEnergiaModule {}
