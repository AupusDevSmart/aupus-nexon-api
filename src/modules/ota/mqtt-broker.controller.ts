import { Controller, ForbiddenException, Get, Headers } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Public } from '@/core';
import { MqttCredenciaisService } from './mqtt-credenciais.service';

/**
 * Lido só pelo servidor do broker (deploy/mosquitto/sync.py, a cada minuto) para montar
 * passwd e ACL do Mosquitto (NEXON-208). Sem login de usuário: exige `X-Broker-Token`
 * igual a `MQTT_BROKER_SYNC_TOKEN`. Devolve só hash, nunca senha.
 */
@ApiExcludeController()
@Controller('mqtt/broker')
export class MqttBrokerController {
  constructor(private readonly credenciais: MqttCredenciaisService) {}

  @Public()
  @Get('credenciais')
  async credenciaisDoBroker(@Headers('x-broker-token') token?: string) {
    if (!this.credenciais.tokenDoBrokerValido(token)) throw new ForbiddenException();
    return { gerado_em: new Date().toISOString(), usuarios: await this.credenciais.listarParaBroker() };
  }
}
