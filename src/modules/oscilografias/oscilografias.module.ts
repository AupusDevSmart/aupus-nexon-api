import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';
import { MqttModule } from '../../shared/mqtt/mqtt.module';
import { ReleOscilografiaModule } from '../rele-oscilografia/rele-oscilografia.module';
import { OscilografiaAquisicaoService } from './aquisicao/aquisicao.service';
import { OscilografiasController, ReleOscilografiaComtradeController } from './oscilografias.controller';
import { OscilografiasService } from './oscilografias.service';

/**
 * Oscilografias do relé (NEXON-219), contrato em docs/OSCILOGRAFIAS.md. Guarda e transporte são os
 * do relé (`ReleOscilografiaModule`: tabela rele_oscilografias, comandos `osc` da TON); aqui ficam
 * as rotas /oscilografias, o driver que normaliza o bruto, o COMTRADE e o gatilho do trip.
 * PermissionScopeService e AuditoriaAcessosService vêm do PermissionScopeModule (global).
 */
@Module({
  imports: [PrismaModule, MqttModule, ReleOscilografiaModule],
  controllers: [OscilografiasController, ReleOscilografiaComtradeController],
  providers: [OscilografiasService, OscilografiaAquisicaoService],
  exports: [OscilografiasService, OscilografiaAquisicaoService],
})
export class OscilografiasModule {}
