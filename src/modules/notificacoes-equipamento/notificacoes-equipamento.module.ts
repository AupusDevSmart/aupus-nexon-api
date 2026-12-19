import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';
import { NotificacoesPushService } from '@/core/modules/usuarios/notificacoes-push.service';
import { WhatsappService } from '../monitoramento-fv/notificacao/whatsapp.service';
import { NotificacoesEquipamentoController } from './notificacoes-equipamento.controller';
import { NotificacoesEquipamentoService } from './notificacoes-equipamento.service';
import { NotificacoesDisparoService } from './notificacoes-disparo.service';

/** NEXON-213 — Relatórios › Notificações (configuração por equipamento e disparo). */
@Module({
  imports: [PrismaModule],
  controllers: [NotificacoesEquipamentoController],
  providers: [NotificacoesEquipamentoService, NotificacoesDisparoService, WhatsappService, NotificacoesPushService],
  exports: [NotificacoesEquipamentoService],
})
export class NotificacoesEquipamentoModule {}
