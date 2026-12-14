import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';

import { MqttModule } from '../../shared/mqtt/mqtt.module';
import { FirmwareController, OtaController } from './ota.controller';
import { OtaService } from './ota.service';
import { MqttCredenciaisService } from './mqtt-credenciais.service';
import { MqttBrokerController } from './mqtt-broker.controller';

/**
 * Modulo OTA — disparo de atualizacao de firmware via MQTT.
 * Importa explicitamente MqttModule porque OtaService injeta MqttService;
 * isso evita depender de MqttModule estar marcado como global no app.
 */
@Module({
  imports: [PrismaModule, MqttModule],
  controllers: [OtaController, FirmwareController, MqttBrokerController],
  providers: [OtaService, MqttCredenciaisService],
  exports: [OtaService, MqttCredenciaisService],
})
export class OtaModule {}
