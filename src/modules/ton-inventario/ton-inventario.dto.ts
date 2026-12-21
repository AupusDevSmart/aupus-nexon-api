import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

const MAC = /^([0-9A-Fa-f]{2}[:-]?){5}[0-9A-Fa-f]{2}$/;

export class CriarTonDto {
  @Type(() => Number) @IsInt() @Min(1) @Max(4)
  tipo!: number;

  @IsIn(['V1', 'V2'])
  versao!: 'V1' | 'V2';

  @IsString() @Matches(MAC, { message: 'MAC inválido (ex.: 28:37:2F:9D:8E:08)' })
  mac!: string;

  /** Só para registrar um SN que já está na placa; omitido = próximo da sequência. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(999999)
  seq?: number;

  @IsOptional() @IsString() @MaxLength(200)
  observacao?: string;

  @IsOptional() @IsBoolean()
  defeito?: boolean;

  @IsOptional() @IsString() @MaxLength(300)
  defeito_obs?: string;
}

export class DefeitoTonDto {
  @IsBoolean()
  defeito!: boolean;

  @IsOptional() @IsString() @MaxLength(300)
  defeito_obs?: string;
}

export class ImportarTonsDto {
  @IsString() @MaxLength(500_000)
  texto!: string;
}

export class EtiquetasDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(600) @Type(() => Number) @IsInt({ each: true })
  seqs!: number[];

  @IsOptional() @Type(() => Number) @IsIn([9, 12])
  por_folha?: 9 | 12;

  /** Texto da tarja "DEFEITO:" por SN (chave = seq). Ausente: usa o defeito do cadastro. Vazio: sem tarja. */
  @IsOptional() @IsObject()
  defeitos?: Record<string, string>;
}
