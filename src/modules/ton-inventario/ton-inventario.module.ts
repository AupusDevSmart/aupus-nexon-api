import { Module } from '@nestjs/common';
import { PrismaModule } from '@/core';
import { TonInventarioController } from './ton-inventario.controller';
import { TonInventarioService } from './ton-inventario.service';

@Module({
  imports: [PrismaModule],
  controllers: [TonInventarioController],
  providers: [TonInventarioService],
})
export class TonInventarioModule {}
