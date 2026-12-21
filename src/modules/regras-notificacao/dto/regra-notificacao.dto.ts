import { PartialType } from '@nestjs/mapped-types';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { papelCanonico } from '@/core/modules/auth/papeis';
import { ORIGENS_OPERACAO } from '../../historico-eventos/historico-eventos.types';
import { CANAIS_NOTIFICACAO, EVENTOS_NOTIFICACAO, PAPEIS_NOTIFICACAO } from '../regras-notificacao.constants';

export class ItemNotificacaoDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  equipamento_id: string;

  /** Códigos do catálogo de pontos de alarme do equipamento. */
  @IsArray()
  @ArrayMinSize(1, { message: 'Marque ao menos um ponto em cada equipamento' })
  @ArrayMaxSize(100)
  @Matches(/^[a-z0-9_]{1,80}$/, { each: true, message: 'Ponto inválido' })
  pontos: string[];
}

export class CreateRegraNotificacaoDto {
  @IsString()
  @IsNotEmpty({ message: 'Dê um nome para a notificação' })
  @MaxLength(100)
  nome: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'Escolha ao menos um equipamento' })
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ItemNotificacaoDto)
  itens: ItemNotificacaoDto[];

  @IsArray()
  @ArrayMinSize(1, { message: 'Escolha ao menos um canal' })
  @IsIn([...CANAIS_NOTIFICACAO], { each: true })
  canais: string[];

  /** Operação: de onde vem o comando ou estado que avisa. Ausente = todas. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1, { message: 'Escolha ao menos uma origem' })
  @IsIn([...ORIGENS_OPERACAO], { each: true })
  origens?: string[];

  /** Papel canônico; nome legado (super_admin, analista, gerente) vira o canônico. */
  @IsOptional()
  @IsArray()
  @Transform(({ value }) => (Array.isArray(value) ? value.map((p) => papelCanonico(p)) : value))
  @IsIn([...PAPEIS_NOTIFICACAO], { each: true })
  papeis?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  usuario_ids?: string[];

  @IsOptional()
  @IsBoolean()
  ativo?: boolean;
}

export class UpdateRegraNotificacaoDto extends PartialType(CreateRegraNotificacaoDto) {}

export class DestinatariosPossiveisDto {
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  equipamento_ids: string[];
}

export class QueryRegrasNotificacaoDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  page?: number = 1;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  limit?: number = 20;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  @IsIn([...EVENTOS_NOTIFICACAO, 'all'])
  evento?: string;

  @IsOptional()
  @IsString()
  @IsIn([...CANAIS_NOTIFICACAO, 'all'])
  canal?: string;

  @IsOptional()
  @IsString()
  plantaId?: string;

  @IsOptional()
  @IsString()
  @IsIn(['true', 'false', 'all'])
  ativo?: string = 'all';
}
