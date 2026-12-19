import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { CANAIS, EVENTOS } from '../notificacoes-equipamento.regras';

export class ConfigEventoDto {
  @IsIn(EVENTOS as unknown as string[])
  evento!: string;

  @IsBoolean()
  ativo!: boolean;

  @IsArray()
  @ArrayMaxSize(3)
  @IsIn(CANAIS as unknown as string[], { each: true })
  canais!: string[];

  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(26, { each: true })
  usuario_ids!: string[];

  @IsBoolean()
  lembrete!: boolean;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(1440)
  lembrete_min?: number;
}

export class SalvarNotificacoesDto {
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => ConfigEventoDto)
  eventos!: ConfigEventoDto[];
}

export class CopiarNotificacoesDto {
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(26, { each: true })
  destino_ids!: string[];
}

export class NobreakDto {
  @IsBoolean()
  tem_nobreak!: boolean;
}

export class ListarEquipamentosDto {
  @IsString()
  @MaxLength(26)
  unidade_id!: string;
}
