// aupus-nexon-api - modulo raiz
// Modulos do nucleo (src/core, antes o pacote @aupus/api-shared) + modulos do NexOn
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { SentryModule } from '@sentry/nestjs/setup';
import { SentryGlobalFilter } from '@sentry/nestjs/setup';
import { APP_FILTER } from '@nestjs/core';

import { AppController } from './app.controller';
import { AppService } from './app.service';
import { MqttModule } from './shared/mqtt/mqtt.module';
import { WebSocketModule } from './websocket/websocket.module';

// Modulos NexOn-only
import { HealthModule } from './modules/health/health.module';
import { AlarmesComunicacaoModule } from './modules/alarmes-comunicacao/alarmes-comunicacao.module';
import { DiagramasModule } from './modules/diagramas/diagramas.module';
import { EquipamentosDadosModule } from './modules/equipamentos-dados/equipamentos-dados.module';
import { ConfiguracaoDemandaModule } from './modules/configuracao-demanda/configuracao-demanda.module';
import { ChamadosModule } from './modules/chamados/chamados.module';
import { FaltaEnergiaModule } from './modules/falta-energia/falta-energia.module';
import { CoaModule } from './modules/coa/coa.module';
import { LogsMqttModule } from './modules/logs-mqtt/logs-mqtt.module';
import { HistoricoEventosModule } from './modules/historico-eventos/historico-eventos.module';
import { RegrasLogsMqttModule } from './modules/regras-logs-mqtt/regras-logs-mqtt.module';
import { RegrasNotificacaoModule } from './modules/regras-notificacao/regras-notificacao.module';
import { NotificacoesEquipamentoModule } from './modules/notificacoes-equipamento/notificacoes-equipamento.module';
import { RelatoriosModule } from './modules/relatorios/relatorios.module';
import { RelatoriosOperacaoModule } from './modules/relatorios-operacao/relatorios-operacao.module';
import { BombaCombustivelModule } from './modules/bomba-combustivel/bomba-combustivel.module';
import { CarregadorEletricoModule } from './modules/carregador-eletrico/carregador-eletrico.module';
import { ComissionamentoModule } from './modules/comissionamento/comissionamento.module';
import { OcppModule } from './modules/ocpp/ocpp.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { IoTModule } from './modules/iot/iot.module';
import { OtaModule } from './modules/ota/ota.module';
import { EquipamentosCmdModule } from './modules/equipamentos-cmd/equipamentos-cmd.module';
import { EquipamentoPontosModule } from './modules/equipamento-pontos/equipamento-pontos.module';
import { TonBoModule } from './modules/ton-bo/ton-bo.module';
import { VinculosMirrorModule } from './modules/iot-vinculos/vinculos-mirror.module';
import { SinopticoModule } from './modules/sinoptico/sinoptico.module';
import { PivosModule } from './modules/pivos/pivos.module';
import { ControleMedModule } from './modules/controle-med/controle-med.module';
import { InversorStringsModule } from './modules/inversor-strings/inversor-strings.module';
import { TonBiModule } from './modules/ton-bi/ton-bi.module';
import { TonInventarioModule } from './modules/ton-inventario/ton-inventario.module';
import { TonAiModule } from './modules/ton-ai/ton-ai.module';
import { MonitoramentoFvModule } from './modules/monitoramento-fv/monitoramento-fv.module';
import { ReleEventosModule } from './modules/rele-eventos/rele-eventos.module';
import { ReleOscilografiaModule } from './modules/rele-oscilografia/rele-oscilografia.module';
import { CamerasModule } from './modules/cameras/cameras.module';
import { OscilografiasModule } from './modules/oscilografias/oscilografias.module';

// Modulos do nucleo (src/core)
import {
  PrismaModule,
  MailModule,
  AuthModule,
  UsuariosModule,
  RolesModule,
  PermissionsModule,
  PlantasModule,
  PlantaOperadoresModule,
  UnidadesModule,
  EquipamentosModule,
  SincronizacaoModule,
  TiposEquipamentosModule,
  CategoriasEquipamentosModule,
  ConcessionariasModule,
} from '@/core';
import { IotCatalogModule } from './modules/iot-catalog/iot-catalog.module';

@Module({
  imports: [
    SentryModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),
    ScheduleModule.forRoot(),
    EventEmitterModule.forRoot(),

    PrismaModule,
    MailModule,
    MqttModule,
    WebSocketModule,

    HealthModule,
    AlarmesComunicacaoModule,
    AuthModule,

    // Compartilhados
    UsuariosModule,
    RolesModule,
    PermissionsModule,
    PlantasModule,
    PlantaOperadoresModule,
    UnidadesModule,
    EquipamentosModule,
    // Sincronizacao de cadastro com o AupusService. Saiu daqui por engano no b42774d
    // (16/09/2026) e a entrega ficou em 404 ate 06/11: sem o modulo nao ha rota /sincronizacao
    SincronizacaoModule,
    TiposEquipamentosModule,
    CategoriasEquipamentosModule,
    ConcessionariasModule,

    // NexOn-only
    IotCatalogModule,
    DiagramasModule,
    EquipamentosDadosModule,
    ConfiguracaoDemandaModule,
    ChamadosModule,
    FaltaEnergiaModule,
    CoaModule,
    LogsMqttModule,
    HistoricoEventosModule,
    RegrasLogsMqttModule,
    RegrasNotificacaoModule,
    NotificacoesEquipamentoModule,
    UploadsModule,
    IoTModule,
    OtaModule,
    EquipamentosCmdModule,
    EquipamentoPontosModule,
    VinculosMirrorModule,
    TonBoModule,
    SinopticoModule,
    PivosModule,
    ControleMedModule,
    InversorStringsModule,
    TonBiModule,
    TonInventarioModule,
    TonAiModule,
    MonitoramentoFvModule,
    ReleEventosModule,
    ReleOscilografiaModule,
    CamerasModule,
    OscilografiasModule,
    RelatoriosModule,
    RelatoriosOperacaoModule,
    BombaCombustivelModule,
    CarregadorEletricoModule,
    ComissionamentoModule,
    OcppModule,
  ],
  controllers: [AppController],
  providers: [
    {
      provide: APP_FILTER,
      useClass: SentryGlobalFilter,
    },
    AppService,
  ],
})
export class AppModule {}
