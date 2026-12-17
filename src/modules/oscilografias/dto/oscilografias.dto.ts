import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsNotEmpty, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class ListarOscilografiasDto {
  @ApiProperty({ description: 'Disjuntor (DJ)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(26)
  equipamento_id!: string;
}

export class AtualizarOscilografiaDto {
  @ApiPropertyOptional({ description: 'Comentário da análise; null ou vazio apaga', nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comentario?: string | null;

  @ApiPropertyOptional({ description: 'true marca como analisada; false volta para pendente' })
  @IsOptional()
  @IsBoolean()
  analisada?: boolean;

  @ApiPropertyOptional({ description: 'NEXON-230: true aplica a reescala pelo RTP/RTC real do cadastro do relé; false desfaz' })
  @IsOptional()
  @IsBoolean()
  reescalar?: boolean;
}

export class ConfigReleQueryDto {
  @ApiProperty({ description: 'DJ ou relé' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(26)
  equipamento_id!: string;

  @ApiPropertyOptional({ description: 'Oscilografia cujos canais aparecem no cadastro (padrão: a mais recente do relé)' })
  @IsOptional()
  @IsString()
  @MaxLength(26)
  oscilografia_id?: string;
}

export class SalvarConfigReleDto {
  @ApiProperty({ description: 'DJ ou relé' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(26)
  equipamento_id!: string;

  @ApiPropertyOptional({
    description: 'Mapa de canais digitais [{canal, ponto?, descricao, tipo, funcao, fase, contato?, nome_curto, cor}] (substitui o salvo)',
    type: 'array',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  mapa?: unknown[];

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(10000)
  rtp_real?: number | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(10000)
  rtc_real?: number | null;

  @ApiPropertyOptional({ description: 'Tensão nominal fase-fase (kV)', nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(0.1)
  @Max(800)
  tensao_nominal_kv?: number | null;

  @ApiPropertyOptional({ description: 'Ajuste do 78 no relé (graus)', nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(0.1)
  @Max(90)
  ajuste_78_graus?: number | null;
}

export class ComtradeQueryDto {
  @ApiPropertyOptional({ description: '1 = com a reescala aceita e o disparo no zero da análise' })
  @IsOptional()
  @Transform(({ value }) => value === true || value === '1' || value === 'true')
  @IsBoolean()
  ajustado?: boolean;
}

export class BaixarOscilografiaDto {
  @ApiProperty({ description: 'Disjuntor (DJ) cujo relé gravou a oscilografia' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(26)
  equipamento_id!: string;
}
