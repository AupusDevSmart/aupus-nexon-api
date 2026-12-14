import { PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  DISPOSITIVOS,
  GRAVACAO_DIAS_MAX,
  GRAVACAO_DIAS_MIN,
  MODOS_ARMAMENTO,
  STREAMS_GRAVACAO,
  TIPOS_DETECCAO,
  TRECHO_DURACAO_MAX_S,
  TRECHO_DURACAO_MIN_S,
  type Dispositivo,
  type ModoArmamento,
  type StreamGravacao,
} from '../cameras-regras';

/**
 * Flag de query (`?somente_nao_lidos=1`). Lê o valor cru: com enableImplicitConversion o
 * class-transformer faria Boolean('0') === true.
 */
const Flag = () =>
  Transform(({ obj, key }) => {
    const v = obj?.[key];
    return v === true || v === 1 || v === '1' || v === 'true';
  });

export class ListarCamerasDto {
  @IsString()
  @IsNotEmpty()
  unidade_id!: string;
}

export class AnaliseDto {
  @IsOptional()
  @IsBoolean()
  ativa?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  sensibilidade?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  area_minima_pct?: number;

  @IsOptional()
  @IsNumber()
  @Min(0.1)
  @Max(30)
  fps_analise?: number;

  @IsOptional()
  @IsBoolean()
  classificar?: boolean;

  @IsOptional()
  @IsArray()
  @IsIn(TIPOS_DETECCAO, { each: true })
  classes_alerta?: string[];

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(120)
  clipe_s?: number;

  /** Segundos antes do movimento no clipe (0–30). */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(30)
  pre_s?: number;

  /** Polígonos normalizados (0–1); o agente interpreta. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  zonas?: unknown[];
}

export class StreamDto {
  @IsOptional()
  @IsBoolean()
  continuo?: boolean;

  @IsOptional()
  @IsBoolean()
  transcodificar?: boolean;

  @IsOptional()
  @IsInt()
  @Min(100)
  @Max(8000)
  bitrate_kbps?: number;
}

/** NEXON-108: gravação contínua no aparelho (vai ao agente em GET config → `gravacao`). */
export class GravacaoDto {
  @IsOptional()
  @IsBoolean()
  ativa?: boolean;

  @IsOptional()
  @IsInt()
  @Min(GRAVACAO_DIAS_MIN)
  @Max(GRAVACAO_DIAS_MAX)
  dias?: number;

  /** secundario = leve (sub-stream); principal = alta. */
  @IsOptional()
  @IsIn(STREAMS_GRAVACAO)
  stream?: StreamGravacao;
}

/** NEXON-108: POST /cameras/:id/trechos — pedaço do histórico gravado no aparelho. */
export class PedirTrechoDto {
  @IsISO8601()
  inicio!: string;

  @IsInt()
  @Min(TRECHO_DURACAO_MIN_S)
  @Max(TRECHO_DURACAO_MAX_S)
  duracao_s!: number;
}

export class CriarCameraDto {
  @IsString()
  @IsNotEmpty()
  unidade_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  nome!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  ip!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  usuario!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  senha!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  porta_rtsp?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  porta_http?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(64)
  canal?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  fabricante?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  modelo?: string;

  /** null desvincula. */
  @IsOptional()
  @IsString()
  @MaxLength(26)
  agente_id?: string | null;

  /** Equipamento CFTV (abre chamado e cai na tela de alarmes). null desvincula. */
  @IsOptional()
  @IsString()
  @MaxLength(26)
  equipamento_id?: string | null;

  /**
   * NEXON-219: equipamentos que a câmera mostra (ex.: o disjuntor da cabine). Lista completa: substitui a
   * anterior; [] desvincula todos. Cada um precisa ser da mesma unidade (ou planta) da câmera.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(26, { each: true })
  equipamentos_vigiados?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => StreamDto)
  stream?: StreamDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => AnaliseDto)
  analise?: AnaliseDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => GravacaoDto)
  gravacao?: GravacaoDto;

  @IsOptional()
  @IsInt()
  @Min(0)
  ordem?: number;

  @IsOptional()
  @IsBoolean()
  ativa?: boolean;
}

export class EditarCameraDto extends PartialType(CriarCameraDto) {}

export class ArmarDto {
  @IsBoolean()
  armado!: boolean;

  /** Até quando vale o armamento manual (ISO). Sem valor: ver cameras-regras.decidirArmar. */
  @IsOptional()
  @IsISO8601()
  ate?: string;
}

export class AcionarDto {
  @IsIn(DISPOSITIVOS)
  dispositivo!: Dispositivo;
}

export class AgendaDto {
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'inicio deve ser HH:MM' })
  inicio!: string;

  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'fim deve ser HH:MM' })
  fim!: string;
}

export class ArmamentoDto {
  @IsIn(MODOS_ARMAMENTO)
  modo!: ModoArmamento;

  @IsOptional()
  @IsBoolean()
  armado_manual?: boolean;

  @IsOptional()
  @IsISO8601()
  armado_manual_ate?: string | null;

  /** null = sem agenda (volta ao padrão 18:00–06:30 quando o modo é agenda). */
  @IsOptional()
  @ValidateNested()
  @Type(() => AgendaDto)
  agenda?: AgendaDto | null;
}

export class PontoComandoDto {
  @IsString()
  @IsNotEmpty()
  equipamento_id!: string;

  @IsString()
  @IsNotEmpty()
  ponto_id!: string;
}

export class ConfigUnidadeDto {
  @ValidateNested()
  @Type(() => ArmamentoDto)
  armamento!: ArmamentoDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PontoComandoDto)
  refletor?: PontoComandoDto | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => PontoComandoDto)
  sirene?: PontoComandoDto | null;

  @IsOptional()
  @IsBoolean()
  abrir_chamado?: boolean;

  /** Câmera de fábrica achada pelo aparelho entra sozinha (padrão: sim). */
  @IsOptional()
  @IsBoolean()
  auto_cadastrar?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsEmail({}, { each: true })
  notificar_emails?: string[];
}

export class ListarEventosDto {
  @IsOptional()
  @IsString()
  unidade_id?: string;

  @IsOptional()
  @IsString()
  camera_id?: string;

  /** AAAA-MM-DD em America/Sao_Paulo. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'dia deve ser AAAA-MM-DD' })
  dia?: string;

  /** Período (inclusive, AAAA-MM-DD, até 92 dias); sem `ate` = só o dia `de`. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'de deve ser AAAA-MM-DD' })
  de?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'ate deve ser AAAA-MM-DD' })
  ate?: string;

  /** Faixa de hora de cada dia (HH:MM); 18:00 → 06:00 atravessa a meia-noite. */
  @IsOptional()
  @Matches(/^\d{2}:\d{2}$/, { message: 'hora_de deve ser HH:MM' })
  hora_de?: string;

  @IsOptional()
  @Matches(/^\d{2}:\d{2}$/, { message: 'hora_ate deve ser HH:MM' })
  hora_ate?: string;

  /** Lista separada por vírgula; `sistema` = sem_sinal,sinal_restabelecido. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  tipo?: string;

  @IsOptional()
  @Flag()
  @IsBoolean()
  somente_nao_lidos?: boolean;

  @IsOptional()
  @Flag()
  @IsBoolean()
  incluir_descartados?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class ComandoAparelhoDto {
  @IsIn(['atualizar', 'reiniciar', 'logs'])
  tipo!: 'atualizar' | 'reiniciar' | 'logs';
}

export class ExcluirEventosDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsString({ each: true })
  ids!: string[];
}

export class MarcarLidosDto {
  @IsString()
  @IsNotEmpty()
  unidade_id!: string;

  @IsOptional()
  @IsString()
  camera_id?: string;
}

/** NEXON-179: apagar a instalação inteira de um aparelho exige digitar o nome dele. */
export class ApagarInstalacaoDto {
  @IsString()
  @MaxLength(120)
  confirmar_nome!: string;
}

export class ListarAgentesDto {
  @IsString()
  @IsNotEmpty()
  unidade_id!: string;
}

export class CriarAgenteDto {
  @IsString()
  @IsNotEmpty()
  unidade_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  nome!: string;
}

/** NEXON-108: relato do instalador do computador (POST /cameras/instalador/relato?token=). */
export class RelatoInstalacaoDto {
  @IsString()
  @MaxLength(40)
  sessao!: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  estado?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  passo?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  mensagem?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200000)
  registro?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  sistema?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  versao?: string;

  @IsOptional()
  @IsString()
  @MaxLength(600)
  vinculo?: string;
}

/** NEXON-108: andamento do primeiro boot mandado pelo próprio Raspberry (autenticado pela chave de vínculo). */
export class RelatoAparelhoDto {
  @IsString()
  @MaxLength(600)
  vinculo!: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  estado?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  passo?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  mensagem?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200000)
  registro?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  host?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  ip_local?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  versao?: string;
}
