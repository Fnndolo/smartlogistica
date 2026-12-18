import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type {
  CreateWarehouseInput,
  PackagePreset,
  UpdateWarehouseInput,
  WarehouseSummary,
} from '@smartlogistica/shared';
import type { Prisma } from '.prisma/tenant-client';

import type { AuthContext } from '../../common/types/authenticated-request';
import { canSeeAllWarehouses, isAdmin } from '../../common/rbac';
import { getTenantContext } from '../../infrastructure/tenant-context';
import { actorOf, AuditService } from '../audit/audit.service';

// Eventos que FINALIZAN un pedido (mismo criterio que OrdersService): cerrado
// en VTEX (marketplace) o completado a mano (pedido montado).
const FINALIZED_EVENTS = ['vtex_invoiced', 'manual_completed'];

function slugify(input: string): string {
  return (
    input
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'sede'
  );
}

@Injectable()
export class WarehousesService {
  constructor(private readonly audit: AuditService) {}

  async create(input: CreateWarehouseInput, auth: AuthContext): Promise<WarehouseSummary> {
    if (!isAdmin(auth)) throw new ForbiddenException('Solo administradores pueden crear sedes');
    const { prisma } = getTenantContext();

    // slug unico: base + sufijo si colisiona
    let slug = slugify(input.name);
    if (await prisma.warehouse.findUnique({ where: { slug } })) {
      slug = `${slug}-${randomBytes(2).toString('hex')}`;
    }

    const w = await prisma.warehouse.create({
      data: { name: input.name, slug, invoicePrefix: input.invoicePrefix || null },
    });
    await this.audit.log(actorOf(auth), {
      action: 'warehouse.created',
      resource: `warehouse:${w.id}`,
      summary: `Creó la sede ${w.name}`,
      detail: w.invoicePrefix ? `Prefijo de factura: ${w.invoicePrefix}` : null,
      data: { warehouseId: w.id },
    });
    return this.toSummary(w, 0);
  }

  async list(auth: AuthContext): Promise<WarehouseSummary[]> {
    const { prisma } = getTenantContext();
    const allowed = await this.accessibleWarehouseIds(auth);

    const warehouses = await prisma.warehouse.findMany({
      where: {
        archived: false,
        ...(allowed ? { id: { in: allowed } } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
    if (warehouses.length === 0) return [];

    // El contador de la sede = pedidos por PREPARAR (sin finalizar: ni cerrados
    // en VTEX ni completados a mano). Los finalizados viven en "Facturados".
    const counts = await prisma.order.groupBy({
      by: ['warehouseId'],
      where: {
        warehouseId: { in: warehouses.map((w) => w.id) },
        events: { none: { type: { in: FINALIZED_EVENTS } } },
        // Los marcados como ANULADOS viven en Anulados, no en la sede.
        voidRequestedAt: null,
      },
      _count: { _all: true },
    });
    const countById = new Map(counts.map((c) => [c.warehouseId, c._count._all]));

    return warehouses.map((w) => this.toSummary(w, countById.get(w.id) ?? 0));
  }

  async update(id: string, input: UpdateWarehouseInput, auth: AuthContext): Promise<WarehouseSummary> {
    if (!isAdmin(auth)) throw new ForbiddenException('Solo administradores pueden editar sedes');
    const { prisma } = getTenantContext();
    const existing = await prisma.warehouse.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Sede no encontrada');
    const w = await prisma.warehouse.update({
      where: { id },
      data: { name: input.name, invoicePrefix: input.invoicePrefix || null },
    });
    const changes = [
      existing.name !== w.name ? `Nombre: ${existing.name} → ${w.name}` : null,
      existing.invoicePrefix !== w.invoicePrefix
        ? `Prefijo de factura: ${existing.invoicePrefix ?? '—'} → ${w.invoicePrefix ?? '—'}`
        : null,
    ].filter((c): c is string => c !== null);
    if (changes.length > 0) {
      await this.audit.log(actorOf(auth), {
        action: 'warehouse.updated',
        resource: `warehouse:${id}`,
        summary: `Editó la sede ${w.name}`,
        detail: changes.join('\n'),
        data: { warehouseId: id },
      });
    }
    const count = await prisma.order.count({
      where: {
        warehouseId: id,
        events: { none: { type: { in: FINALIZED_EVENTS } } },
        voidRequestedAt: null,
      },
    });
    return this.toSummary(w, count);
  }

  /** Paquetes de guia GLOBALES (aplican a todas las sedes). */
  async getGlobalPackagePresets(): Promise<PackagePreset[]> {
    const { prisma } = getTenantContext();
    const row = await prisma.appSetting.findUnique({ where: { key: 'packagePresets' } });
    return parsePackagePresets(row?.value);
  }

  /** Reemplaza los paquetes de guia GLOBALES. */
  async saveGlobalPackagePresets(
    presets: PackagePreset[],
    auth: AuthContext,
  ): Promise<PackagePreset[]> {
    if (!isAdmin(auth)) throw new ForbiddenException('Solo administradores pueden editar los paquetes');
    const { prisma } = getTenantContext();
    await prisma.appSetting.upsert({
      where: { key: 'packagePresets' },
      create: { key: 'packagePresets', value: presets as unknown as Prisma.InputJsonValue },
      update: { value: presets as unknown as Prisma.InputJsonValue },
    });
    return presets;
  }

  async archive(id: string, auth: AuthContext): Promise<void> {
    if (!isAdmin(auth)) throw new ForbiddenException('Solo administradores pueden archivar sedes');
    const { prisma } = getTenantContext();
    const existing = await prisma.warehouse.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Sede no encontrada');
    const pending = await prisma.order.count({ where: { warehouseId: id } });
    if (pending > 0) {
      throw new BadRequestException(
        `La sede tiene ${pending} pedido(s) asignados. Transfierelos o devuelvelos antes de archivar.`,
      );
    }
    await prisma.warehouse.update({ where: { id }, data: { archived: true } });
    await this.audit.log(actorOf(auth), {
      action: 'warehouse.archived',
      resource: `warehouse:${id}`,
      summary: `Archivó la sede ${existing.name}`,
      data: { warehouseId: id },
    });
  }

  /**
   * IDs de sedes que el usuario puede ver. null = todas (OWNER/ADMIN/GESTOR:
   * el gestor entra a todas las sedes igual que un admin). Para operadores,
   * solo las sedes de las que es miembro (WarehouseMember).
   */
  async accessibleWarehouseIds(auth: AuthContext): Promise<string[] | null> {
    if (canSeeAllWarehouses(auth)) return null;
    const { prisma } = getTenantContext();
    const memberships = await prisma.warehouseMember.findMany({
      where: { userId: auth.userId },
      select: { warehouseId: true },
    });
    return memberships.map((m) => m.warehouseId);
  }

  private toSummary(
    w: {
      id: string;
      name: string;
      slug: string;
      archived: boolean;
      invoicePrefix: string | null;
      createdAt: Date;
    },
    orderCount: number,
  ): WarehouseSummary {
    return {
      id: w.id,
      name: w.name,
      slug: w.slug,
      archived: w.archived,
      invoicePrefix: w.invoicePrefix,
      orderCount,
      createdAt: w.createdAt.toISOString(),
    };
  }
}

/** JSON de la DB -> lista tipada (tolerante: entradas invalidas se descartan). */
export function parsePackagePresets(raw: unknown): PackagePreset[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (p): p is PackagePreset =>
      !!p &&
      typeof p === 'object' &&
      typeof (p as PackagePreset).name === 'string' &&
      typeof (p as PackagePreset).weight === 'number' &&
      typeof (p as PackagePreset).height === 'number' &&
      typeof (p as PackagePreset).width === 'number' &&
      typeof (p as PackagePreset).length === 'number',
  );
}
