import { Module } from '@nestjs/common';

import { AiModule } from '../../ai/ai.module';
import { WarehousesModule } from '../../warehouses/warehouses.module';
import { AlegraAccountsService } from './alegra-accounts.service';
import { AlegraClient } from './alegra-client.service';
import { AlegraController } from './alegra.controller';
import { AlegraMirrorProcessor } from './alegra-mirror.processor';
import { AlegraMirrorScheduler } from './alegra-mirror.scheduler';
import { AlegraMirrorService } from './alegra-mirror.service';
import { AlegraService } from './alegra.service';
import { CertificateController } from './certificate.controller';
import { ExternalCertificateService } from './external-certificate.service';
import { WarrantyService } from './warranty.service';

@Module({
  imports: [WarehousesModule, AiModule],
  controllers: [AlegraController, CertificateController],
  providers: [
    AlegraClient,
    AlegraService,
    WarrantyService,
    ExternalCertificateService,
    AlegraAccountsService,
    AlegraMirrorService,
    AlegraMirrorScheduler,
    AlegraMirrorProcessor,
  ],
  exports: [
    AlegraClient,
    AlegraService,
    WarrantyService,
    ExternalCertificateService,
    AlegraAccountsService,
    AlegraMirrorService,
  ],
})
export class AlegraModule {}
