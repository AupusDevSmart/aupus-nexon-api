import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/** Pontos da detecção de falta de energia de uma unidade (Configurações › Notificações). */
export class PontosDeteccaoDto {
  /** false = desliga a detecção da unidade. */
  @IsOptional() @IsBoolean()
  ativo?: boolean;

  @IsOptional() @IsString() @MaxLength(30)
  ton_id?: string;

  /** Entrada da TON com o contato do relé de subtensão (d1…d8). */
  @IsOptional() @IsString() @Matches(/^d[1-9]$/)
  bi?: string;

  /** Valor da entrada com tensão OK. */
  @IsOptional() @IsIn([0, 1])
  bi_ok_valor?: number;

  /** Inversores para a tensão; vazio/nulo = todos da unidade. */
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsString({ each: true })
  inversor_ids?: string[] | null;

  @IsOptional() @IsBoolean()
  reclamar_concessionaria?: boolean;
}
