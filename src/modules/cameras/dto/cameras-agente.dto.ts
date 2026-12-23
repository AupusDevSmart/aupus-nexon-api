import { Type } from 'class-transformer';
import {
  Allow,
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { DESCOBERTAS_MAX, TIPOS_CLASSE, TIPOS_EVENTO, type TipoClasse, type TipoEvento } from '../cameras-regras';

/**
 * Câmera encontrada na rede pelo agente (Dahua/Intelbras UDP 37810, ONVIF WS-Discovery).
 * Só `ip` é exigido aqui; o resto é saneado por normalizarDescobertas (item ruim é ignorado,
 * não derruba o heartbeat).
 */
export class HeartbeatDescobertaDto {
  @IsString()
  @MaxLength(64)
  ip!: string;

  @Allow()
  mac?: string;

  @Allow()
  fabricante?: string;

  @Allow()
  modelo?: string;

  @Allow()
  serial?: string;

  @Allow()
  porta_http?: number;

  @Allow()
  porta_rtsp?: number;

  @Allow()
  inicializada?: boolean;
}

/** NEXON-108: estado da gravação contínua no disco do aparelho. */
export class HeartbeatGravacaoDto {
  @IsBoolean()
  ativa!: boolean;

  /** Gravação mais antiga ainda no disco. */
  @IsOptional()
  @IsISO8601()
  de?: string;

  /** Gravação mais recente. */
  @IsOptional()
  @IsISO8601()
  ate?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  uso_gb?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  livre_gb?: number;
}

export class HeartbeatCameraDto {
  @IsString()
  @IsNotEmpty()
  id!: string;

  @IsBoolean()
  online!: boolean;

  @IsOptional()
  @IsNumber()
  fps?: number;

  @IsOptional()
  @IsBoolean()
  publicando?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  erro?: string;

  /** NEXON-108: ausente = não mexe no último estado gravado. */
  @IsOptional()
  @ValidateNested()
  @Type(() => HeartbeatGravacaoDto)
  gravacao?: HeartbeatGravacaoDto;
}

export class HeartbeatDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  versao?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  host?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => HeartbeatCameraDto)
  cameras!: HeartbeatCameraDto[];

  /** NEXON-108: câmeras encontradas na rede (a cada varredura, ~5 min). Ausente = não mexe. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(DESCOBERTAS_MAX)
  @ValidateNested({ each: true })
  @Type(() => HeartbeatDescobertaDto)
  descobertas?: HeartbeatDescobertaDto[];

  /**
   * NEXON-179: memória e armazenamento do aparelho
   * ({ memoria: { total_mb, usada_mb, disponivel_mb }, armazenamento|hd: { total_gb, usado_gb, livre_gb } }).
   * Saneado por normalizarSistemaAgente (valor ruim vira null, não derruba o heartbeat). Ausente = não mexe.
   */
  @IsOptional()
  @IsObject()
  sistema?: Record<string, unknown>;
}

/** multipart: campo camera_id + arquivo `arquivo` (JPEG). */
export class MiniaturaDto {
  @IsString()
  @IsNotEmpty()
  camera_id!: string;
}

/** multipart: campos texto + arquivo `snapshot` (JPEG, opcional). */
export class EventoAgenteDto {
  @IsString()
  @IsNotEmpty()
  camera_id!: string;

  @IsIn(TIPOS_EVENTO)
  tipo!: TipoEvento;

  @IsISO8601()
  inicio_em!: string;

  @IsOptional()
  @IsISO8601()
  fim_em?: string;

  /** No multipart chega como texto decimal ("0.8700"). */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(1)
  confianca?: number;

  /** No multipart chega como string JSON; objeto no JSON. Interpretado no service. */
  @IsOptional()
  @Allow()
  dados?: unknown;
}

/**
 * NEXON-108: classe que o agente reconheceu depois de abrir o evento como `movimento`.
 * multipart (com arquivo `snapshot`, JPEG ≤ 3 MB, opcional) ou JSON. No multipart `confianca`
 * chega como texto e `caixas` como texto JSON; caixas são interpretadas no service.
 */
export class ClassificacaoEventoDto {
  @IsIn(TIPOS_CLASSE)
  tipo!: TipoClasse;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(1)
  confianca!: number;

  /** Mesmo formato de dados.caixas do evento (x, y, w, h normalizados, classe, confianca). */
  @IsOptional()
  @Allow()
  caixas?: unknown;
}

export class FimEventoDto {
  @IsISO8601()
  fim_em!: string;

  /** Merge raso no jsonb `dados` do evento (duracao_s, quadros...). */
  @IsOptional()
  @IsObject()
  dados?: Record<string, unknown>;

  /** Opcional: mesma reclassificação da rota /classificacao (agente que só avisa no fim). */
  @IsOptional()
  @IsIn(TIPOS_EVENTO)
  tipo?: TipoEvento;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(1)
  confianca?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  caixas?: Record<string, unknown>[];
}

export class ResultadoComandoDto {
  @IsBoolean()
  ok!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  erro?: string;

  @IsOptional()
  @IsString()
  evento_id?: string;

  /** Resposta do aparelho (ex.: { versao, linhas } no comando logs). */
  @IsOptional()
  @IsObject()
  dados?: Record<string, unknown>;
}

export class SenhaConhecidaDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  ip!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(26)
  camera_id!: string;
}

/** NEXON-255: o aparelho acertou o relógio da câmera. Horas locais da câmera, sem fuso. */
export class RelogioCameraDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(26)
  camera_id!: string;

  @IsISO8601()
  @MaxLength(40)
  de!: string;

  @IsISO8601()
  @MaxLength(40)
  para!: string;

  /** Configuração de hora automática que mudou: { campo: [antes, depois] }. */
  @IsOptional()
  @IsObject()
  ntp?: Record<string, unknown>;
}
