import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';
import { NotificacoesPushService } from '@/core/modules/usuarios/notificacoes-push.service';
import { WhatsappService } from '../monitoramento-fv/notificacao/whatsapp.service';
import { EquipamentoPontosModule } from '../equipamento-pontos/equipamento-pontos.module';
import { HistoricoEventosModule } from '../historico-eventos/historico-eventos.module';
import { AvisosService } from './avisos.service';
import { PessoasAcessoService } from './pessoas-acesso.service';
import { PontosNotificacaoService } from './pontos-notificacao.service';
import { RegrasNotificacaoController } from './regras-notificacao.controller';
import { RegrasNotificacaoService } from './regras-notificacao.service';

/** Configurações › Notificações (NEXON-247): cadastro e envio dos avisos. */
@Module({
  imports: [PrismaModule, EquipamentoPontosModule, HistoricoEventosModule],
  controllers: [RegrasNotificacaoController],
  providers: [RegrasNotificacaoService, PessoasAcessoService, PontosNotificacaoService, AvisosService, WhatsappService, NotificacoesPushService],
})
export class RegrasNotificacaoModule {}
