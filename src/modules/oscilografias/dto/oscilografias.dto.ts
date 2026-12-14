import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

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
}

export class BaixarOscilografiaDto {
  @ApiProperty({ description: 'Disjuntor (DJ) cujo relé gravou a oscilografia' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(26)
  equipamento_id!: string;
}
