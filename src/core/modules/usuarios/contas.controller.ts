import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { Cliente, ClienteInfo } from '../../common/cliente-info';
import { ContasClienteService, NovoMembroDto } from './contas-cliente.service';

/**
 * Contas de cliente (ADR 0008): web `Configurações → Usuários e Permissões`.
 * A regra de quem vê e cria o quê fica no ContasClienteService.
 */
@ApiTags('Contas')
@ApiBearerAuth()
@Controller('contas')
export class ContasController {
  constructor(private readonly contas: ContasClienteService) {}

  @Get()
  @Permissions('usuarios.view', 'usuarios.create_operador', 'usuarios.manage')
  @ApiOperation({ summary: 'Contas visíveis (equipe Aupus: todas; titular e administrador: a dele)' })
  listar(@CurrentUser() user: any) {
    return this.contas.listar(user);
  }

  @Get(':id')
  @Permissions('usuarios.view', 'usuarios.create_operador', 'usuarios.manage')
  @ApiOperation({ summary: 'Conta com plantas, instalações e membros' })
  detalhe(@Param('id') id: string, @CurrentUser() user: any) {
    return this.contas.detalhe(id, user);
  }

  @Patch(':id')
  @Permissions('usuarios.create_operador', 'usuarios.manage')
  @ApiOperation({ summary: 'Nome e documento da conta (super usuário ou equipe Aupus)' })
  atualizar(@Param('id') id: string, @Body() body: { nome?: string; documento?: string | null }, @CurrentUser() user: any) {
    return this.contas.atualizar(id, body ?? {}, user);
  }

  @Get(':id/usuarios/por-email')
  @Permissions('usuarios.create_operador', 'usuarios.manage')
  @ApiOperation({ summary: 'Usuário já cadastrado com este e-mail (para adicionar neste proprietário)' })
  porEmail(@Param('id') id: string, @Query('email') email: string, @CurrentUser() user: any) {
    return this.contas.buscarPorEmail(id, email, user);
  }

  @Post(':id/usuarios')
  @Permissions('usuarios.create_operador', 'usuarios.manage')
  @ApiOperation({ summary: 'Cria Administrador, Operador ou Morador na conta' })
  criar(@Param('id') id: string, @Body() body: NovoMembroDto, @CurrentUser() user: any) {
    return this.contas.criarMembro(id, body, user);
  }

  @Put(':id/usuarios/:usuarioId/plantas')
  @Permissions('usuarios.create_operador', 'usuarios.manage')
  @ApiOperation({ summary: 'Plantas em que o Administrador da conta atua (lista final)' })
  plantas(
    @Param('id') id: string,
    @Param('usuarioId') usuarioId: string,
    @Body() body: { plantaIds?: string[] },
    @CurrentUser() user: any,
  ) {
    return this.contas.definirPlantasAdmin(id, usuarioId, body?.plantaIds ?? [], user);
  }

  @Delete(':id/usuarios/:usuarioId')
  @Permissions('usuarios.create_operador', 'usuarios.manage')
  @ApiOperation({ summary: 'Tira o usuário da conta (sem outra conta, fica Inativo)' })
  remover(@Param('id') id: string, @Param('usuarioId') usuarioId: string, @CurrentUser() user: any, @Cliente() cliente: ClienteInfo) {
    return this.contas.removerMembro(id, usuarioId, user, cliente?.dispositivo);
  }
}
