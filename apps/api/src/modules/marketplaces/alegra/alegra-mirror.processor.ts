import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';

import { ControlPlaneService } from '../../../infrastructure/prisma/control-plane.service';
import { TenantConnectionService } from '../../../infrastructure/prisma/tenant-connection.service';
import { QUEUE_ALEGRA_MIRROR } from '../../../infrastructure/queue/queue.module';
import { tenantContext } from '../../../infrastructure/tenant-context';
import { AlegraMirrorService } from './alegra-mirror.service';

/**
 * Pasada del ESPEJO de Alegra por cada tenant ACTIVE: indice IMEI -> compra
 * (lo nuevo + un tramo del historial) y proveedores. Solo LEE de Alegra.
 */
@Processor(QUEUE_ALEGRA_MIRROR)
export class AlegraMirrorProcessor extends WorkerHost {
  private readonly logger = new Logger(AlegraMirrorProcessor.name);

  constructor(
    private readonly control: ControlPlaneService,
    private readonly tenants: TenantConnectionService,
    private readonly mirror: AlegraMirrorService,
  ) {
    super();
  }

  async process(): Promise<{ tenants: number; bills: number; imeis: number }> {
    const activeTenants = await this.control.tenant.findMany({
      where: { status: 'ACTIVE' },
      select: { id: true, slug: true },
    });
    let bills = 0;
    let imeis = 0;
    for (const tenant of activeTenants) {
      try {
        const { client: prisma, slug } = await this.tenants.getForTenant(tenant.id);
        const r = await tenantContext.run({ tenantId: tenant.id, tenantSlug: slug, prisma }, () =>
          this.mirror.runOnce(),
        );
        bills += r.bills;
        imeis += r.imeis;
      } catch (err) {
        this.logger.warn({ err, tenant: tenant.slug }, 'Espejo de Alegra: tenant saltado');
      }
    }
    if (imeis > 0) this.logger.log(`Espejo de Alegra: ${bills} compras leidas, ${imeis} IMEI al dia`);
    return { tenants: activeTenants.length, bills, imeis };
  }
}
