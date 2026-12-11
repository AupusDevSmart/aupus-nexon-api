import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { AuditoriaAcessosService } from '../../usuarios/auditoria-acessos.service';
import { registrarAcessoNegado } from '../acesso-negado';
import { capacidades, papelCanonico } from '../papeis';

/**
 * Rota só da equipe técnica (papéis globais com `configTecnica`): firmware da TON
 * (OTA, compilação) e diagnóstico do MQTT, que lista tópicos de todos os clientes
 * (NEXON-204). A TON grava o firmware que receber sem conferir assinatura, então
 * quem dispara OTA tem de ser da equipe técnica, nunca o cliente.
 * Usar depois do JwtAuthGuard: `@UseGuards(JwtAuthGuard, EquipeTecnicaGuard)`.
 */
@Injectable()
export class EquipeTecnicaGuard implements CanActivate {
  constructor(@Optional() private readonly auditoria?: AuditoriaAcessosService) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const user = req?.user;
    if (!user || !capacidades(papelCanonico(user.role)).configTecnica) {
      void registrarAcessoNegado(this.auditoria, req, 'rota só da equipe técnica').catch(() => undefined);
      throw new ForbiddenException('Recurso só da equipe técnica');
    }
    return true;
  }
}
