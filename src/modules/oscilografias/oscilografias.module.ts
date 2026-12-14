import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';
import { OscilografiaAquisicaoService } from './aquisicao/aquisicao.service';
import { OscilografiasStorageService } from './oscilografias-storage.service';
import { OscilografiasController } from './oscilografias.controller';
import { OscilografiasService } from './oscilografias.service';

/**
 * Oscilografias do relé (NEXON-219): tabela `oscilografias` (db/manual-migrations/2026-12-14b),
 * JSON normalizado em OSCILOGRAFIAS_STORAGE_DIR, COMTRADE na exportação e aquisição pela TON
 * (`aquisicao/` + `drivers/`). Contrato em docs/OSCILOGRAFIAS.md.
 * PermissionScopeService e AuditoriaAcessosService vêm do PermissionScopeModule (global).
 */
@Module({
  imports: [PrismaModule],
  controllers: [OscilografiasController],
  providers: [OscilografiasService, OscilografiasStorageService, OscilografiaAquisicaoService],
  exports: [OscilografiasService, OscilografiaAquisicaoService],
})
export class OscilografiasModule {}
