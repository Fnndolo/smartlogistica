import { Module } from '@nestjs/common';

import { AlegraModule } from '../marketplaces/alegra/alegra.module';
import { WarrantiesController } from './warranties.controller';
import { WarrantiesService } from './warranties.service';
import { WarrantyLookupService } from './warranty-lookup.service';

/**
 * GARANTIAS (reemplazan la hoja de calculo). Almacenamiento y tiempo real son
 * globales; de Alegra salen el cliente, sus facturas y los proveedores.
 */
@Module({
  imports: [AlegraModule],
  controllers: [WarrantiesController],
  providers: [WarrantiesService, WarrantyLookupService],
})
export class WarrantiesModule {}
