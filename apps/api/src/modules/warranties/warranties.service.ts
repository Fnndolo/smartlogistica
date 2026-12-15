import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  WARRANTY_FILTER_NONE,
  WARRANTY_RESOLUTION_LABEL,
  WARRANTY_STATUS_FILTER_ALL,
  WARRANTY_STATUS_FILTER_OPEN,
  WARRANTY_STATUS_LABEL,
  isIntermediateStatus,
  warrantyBuiltinResolutionSchema,
  warrantyBuiltinStatusSchema,
  warrantyCanMove,
  warrantyFileTagSchema,
  warrantyResolutionLabel,
  warrantyStatusLabel,
  warrantyStatusSlug,
  type CreateWarrantyMessageInput,
  type ListWarrantiesQuery,
  type MentionItem,
  type WarrantyBuiltinResolution,
  type WarrantyBuiltinStatus,
  type WarrantyDetail,
  type WarrantyEvent as WarrantyEventDto,
  type WarrantyFacetOption,
  type WarrantyFacets,
  type WarrantyFileTag,
  type WarrantyInput,
  type WarrantyListResponse,
  type WarrantyMessage as WarrantyMessageDto,
  type WarrantyRef,
  type WarrantyResolutionOption,
  type WarrantySerialCheck,
  type WarrantyStageOption,
  type WarrantySuggestions,
  type WarrantySummary,
} from '@smartlogistica/shared';
import { Prisma } from '.prisma/tenant-client';

import { isAdmin } from '../../common/rbac';
import type { AuthContext } from '../../common/types/authenticated-request';
import { ControlPlaneService } from '../../infrastructure/prisma/control-plane.service';
import { PushService } from '../../infrastructure/push/push.service';
import { RealtimeService } from '../../infrastructure/realtime/realtime.service';
import { StorageService } from '../../infrastructure/storage/storage.service';
import { getTenantContext } from '../../infrastructure/tenant-context';
import { actorOf, AuditService } from '../audit/audit.service';

type WarrantyRow = Prisma.WarrantyGetPayload<Record<string, never>>;
type WarrantyMessageRow = Prisma.WarrantyMessageGetPayload<Record<string, never>>;
type WarrantyEventRow = Prisma.WarrantyEventGetPayload<Record<string, never>>;

/** Campos que se pueden editar despues de crear (los que vienen de la hoja). */
const EDITABLE_FIELDS = [
  'receivedAt',
  'store',
  'customerName',
  'customerDocument',
  'customerPhone',
  'customerEmail',
  'city',
  'deviceType',
  'brand',
  'model',
  'serial',
  'purchaseDate',
  'invoiceNumber',
  'physicalCondition',
  'reason',
  'accessories',
  'comments',
  'assigneeId',
  'supplier',
] as const;

const DATE_FIELDS = new Set(['receivedAt', 'purchaseDate']);

/** Radicado como se ve en la app: #0012. */
function radicadoLabel(n: number): string {
  return `#${String(n).padStart(4, '0')}`;
}

/** Nombre visible del usuario (cae al correo si no tiene nombre). */
function displayName(auth: AuthContext): string {
  return auth.name?.trim() || auth.email;
}

/**
 * Una fecha sin hora se guarda a MEDIODIA UTC: asi ninguna zona horaria la
 * corre al dia anterior al leerla (Colombia es UTC-5).
 */
function dateOnlyToDb(value: string): Date {
  return new Date(`${value}T12:00:00.000Z`);
}

function dateOnlyFromDb(value: Date | null): string | null {
  return value ? value.toISOString().slice(0, 10) : null;
}

function todayBogota(): string {
  return new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);
}

/** "26 nov" para los avisos de la conversacion. */
function shortDate(value: string): string {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('es-CO', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

function extFromNameOrMime(name: string, mime: string): string {
  const fromName = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1];
  if (fromName) return `.${fromName.toLowerCase()}`;
  const sub = mime.split('/')[1];
  return sub ? `.${sub.split(';')[0].trim()}` : '';
}

function slugForKey(fileName: string): string {
  return (
    fileName
      .replace(/\.[a-z0-9]+$/i, '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'archivo'
  );
}

/** Para comparar nombres sin mayusculas, tildes ni espacios de mas. */
function fold(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').toLowerCase().trim();
}

/**
 * Nombres que no pueden ser un estado agregado: chocan con los filtros de la
 * lista ("open", "En trámite"...) o con los pasos fijos del ciclo.
 */
const RESERVED_STAGE_NAMES = new Set(
  [
    'open',
    'all',
    'in_progress',
    'ready',
    'tramite',
    'en tramite',
    'todas',
    'en proceso',
    'recibida',
    'recibidas',
    'proveedor',
    'cerrada',
    'cerradas',
  ].map(fold),
);

/** Abiertas con mas de estos dias se cuentan como atrasadas (el semaforo rojo). */
const OVERDUE_DAYS = 15;

/** Donde mira la busqueda de la lista (cada palabra, en cualquiera de estos). */
const SEARCH_FIELDS = [
  'customerName',
  'customerDocument',
  'customerPhone',
  'customerEmail',
  'city',
  'store',
  'brand',
  'model',
  'serial',
  'invoiceNumber',
  'supplier',
  'reason',
  'physicalCondition',
  'comments',
  'assigneeName',
  'createdByName',
  'closureNote',
  'status',
  'resolution',
] as const;

/** Filtros de estado de antes (URLs guardadas): siguen sirviendo. */
const LEGACY_STATUS_FILTER: Record<string, string> = {
  open: WARRANTY_STATUS_FILTER_OPEN,
  all: WARRANTY_STATUS_FILTER_ALL,
  in_progress: 'en-proceso',
};

/** Fecha ISO de un filtro; invalida = sin filtro. */
function parseDate(value: string | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "#0198": el radicado con 4 digitos, como en la lista. */
function radicado(n: number): string {
  return `#${String(n).padStart(4, '0')}`;
}

/**
 * Un IMEI o serial de verdad (no "N/A" ni "000"): al menos 6 letras/numeros y
 * algun digito. Solo esos se cuidan de no quedar en dos garantias abiertas.
 */
export function looksLikeDeviceId(serial: string): boolean {
  const s = serial.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length >= 6 && /\d/.test(s) && !/^(\w)\1+$/.test(s);
}

/** Referencia corta a una garantia (para avisar que el equipo ya tiene una). */
export function toWarrantyRef(r: { id: string; number: number; status: string }): WarrantyRef {
  return { id: r.id, number: r.number, status: r.status, open: r.status !== 'closed' };
}

/**
 * El filtro de estado: "tramite" (por defecto, lo que no esta cerrado),
 * "todas", o estados puntuales por su slug. Un slug que ya no existe no trae
 * nada (mejor una lista vacia con el filtro a la vista que todo mezclado).
 */
export function warrantyStatusFilter(
  tokensRaw: string[],
  known: string[],
): { where: Prisma.WarrantyWhereInput; mode: 'open' | 'all' | 'closed' | 'some' } {
  const tokens = tokensRaw.map((t) => LEGACY_STATUS_FILTER[t] ?? t);
  if (tokens.includes(WARRANTY_STATUS_FILTER_ALL)) return { where: {}, mode: 'all' };
  const picked = new Set<string>();
  for (const s of known) {
    if (tokens.includes(warrantyStatusSlug(s)) || tokens.includes(s)) picked.add(s);
    if (tokens.includes('en-proceso') && isIntermediateStatus(s)) picked.add(s);
  }
  if (picked.size === 0) {
    const onlyOpen = tokens.every((t) => t === WARRANTY_STATUS_FILTER_OPEN);
    return onlyOpen
      ? { where: { status: { not: 'closed' } }, mode: 'open' }
      : { where: { status: { in: [] } }, mode: 'some' };
  }
  const list = [...picked];
  return {
    where: { status: { in: list } },
    mode: list.length === 1 && list[0] === 'closed' ? 'closed' : 'some',
  };
}

/** Content-Disposition `inline` con el nombre original (acentos incluidos). */
function contentDisposition(fileName: string): string {
  const ascii = fileName
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/"/g, '');
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * GARANTIAS: radicado, ciclo de estados, conversacion con archivos y linea de
 * tiempo. Todo el equipo las ve y las trabaja (no dependen de la sede de los
 * pedidos); solo reabrir una cerrada es de administradores.
 */
@Injectable()
export class WarrantiesService {
  private readonly logger = new Logger(WarrantiesService.name);

  constructor(
    private readonly storage: StorageService,
    private readonly realtime: RealtimeService,
    private readonly control: ControlPlaneService,
    private readonly push: PushService,
    private readonly audit: AuditService,
  ) {}

  // === Lista ===

  async list(query: ListWarrantiesQuery): Promise<WarrantyListResponse> {
    const { prisma } = getTenantContext();
    const base = this.filterWhere(query);

    // Los conteos por estado llevan los DEMAS filtros (no el de estado): asi el
    // filtro de estado dice cuantas hay en cada uno con lo que se esta viendo.
    const overdueCutoff = new Date(Date.now() - (OVERDUE_DAYS + 1) * 86_400_000);
    const [grouped, stageOptions, overdue] = await Promise.all([
      prisma.warranty.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
      prisma.warrantyStageOption.findMany({
        orderBy: { createdAt: 'asc' },
        select: { label: true },
      }),
      prisma.warranty.count({
        where: {
          AND: [base, { status: { not: 'closed' } }, { receivedAt: { lte: overdueCutoff } }],
        },
      }),
    ]);

    const byStatus = new Map<string, number>();
    for (const g of grouped) byStatus.set(g.status, g._count._all);
    // Recibida, "En proveedor", los agregados en su orden, los que ya no estan
    // en la lista (se quitaron pero alguna garantia sigue ahi) y Cerrada. Todos
    // salen aunque esten en 0: lo que el equipo crea se puede filtrar ya.
    const middle = ['at_supplier', ...stageOptions.map((o) => o.label)];
    const leftovers = [...byStatus.keys()]
      .filter((s) => s !== 'received' && s !== 'closed' && !middle.includes(s))
      .sort((a, b) => a.localeCompare(b, 'es'));
    const ordered = ['received', ...middle, ...leftovers, 'closed'];
    const statuses = ordered.map((s) => ({
      status: s,
      value: warrantyStatusSlug(s),
      label: warrantyStatusLabel(s),
      count: byStatus.get(s) ?? 0,
    }));

    const filter = warrantyStatusFilter(query.status, ordered);
    const where: Prisma.WarrantyWhereInput = { AND: [base, filter.where] };

    // Siempre por fecha de RECEPCION (la columna Fecha de la lista), en el
    // sentido que se elija: por defecto la mas reciente arriba. No por cierre:
    // las importadas de la hoja no traen fecha de cierre real.
    const orderBy: Prisma.WarrantyOrderByWithRelationInput[] = [
      { receivedAt: query.dir },
      { number: query.dir },
    ];

    const skip = (query.page - 1) * query.limit;
    const [rows, total] = await Promise.all([
      prisma.warranty.findMany({
        where,
        orderBy,
        skip,
        take: query.limit,
        include: { _count: { select: { messages: { where: { kind: 'file' } } } } },
      }),
      prisma.warranty.count({ where }),
    ]);

    let received = 0;
    let closed = 0;
    let inProgress = 0;
    for (const [s, n] of byStatus) {
      if (s === 'received') received += n;
      else if (s === 'closed') closed += n;
      else inProgress += n;
    }

    return {
      items: rows.map((r) => this.toSummary(r, r._count.messages)),
      total,
      page: query.page,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
      counts: { received, inProgress, closed, overdue, statuses },
    };
  }

  /**
   * Todos los filtros menos el de estado. La busqueda mira TODO (cliente,
   * cedula, telefono, correo, ciudad, tienda, equipo, IMEI, factura, proveedor,
   * motivo, responsable, quien radico...): cada palabra tiene que aparecer en
   * algun campo ("juan iphone" = de Juan y un iPhone).
   */
  private filterWhere(query: ListWarrantiesQuery): Prisma.WarrantyWhereInput {
    const and: Prisma.WarrantyWhereInput[] = [];

    const words = (query.q ?? '').split(/\s+/).filter(Boolean).slice(0, 6);
    for (const word of words) {
      const contains = { contains: word, mode: 'insensitive' as const };
      and.push({
        OR: [
          ...SEARCH_FIELDS.map((f) => ({ [f]: contains }) as Prisma.WarrantyWhereInput),
          // "#198" o "198" = el radicado.
          ...(/^#?\d{1,7}$/.test(word) ? [{ number: Number(word.replace('#', '')) }] : []),
        ],
      });
    }

    const from = parseDate(query.from);
    const to = parseDate(query.to);
    if (from || to) {
      and.push({ receivedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } });
    }

    const withNone = (field: 'assigneeId' | 'supplier', values: string[]) => {
      if (values.length === 0) return;
      const some = values.filter((v) => v !== WARRANTY_FILTER_NONE);
      const none = values.includes(WARRANTY_FILTER_NONE);
      and.push({
        OR: [
          ...(some.length > 0 ? [{ [field]: { in: some } } as Prisma.WarrantyWhereInput] : []),
          ...(none ? [{ [field]: null } as Prisma.WarrantyWhereInput] : []),
        ],
      });
    };
    withNone('assigneeId', query.assignee);
    withNone('supplier', query.supplier);
    if (query.store.length > 0) and.push({ store: { in: query.store } });
    if (query.brand.length > 0) and.push({ brand: { in: query.brand } });
    if (query.resolution.length > 0) and.push({ resolution: { in: query.resolution } });

    return and.length > 0 ? { AND: and } : {};
  }

  /**
   * Opciones de los filtros: los responsables, tiendas, proveedores, marcas y
   * motivos de cierre que de verdad hay en las garantias, con cuantas tiene cada
   * uno (los mas usados primero).
   */
  async facets(): Promise<WarrantyFacets> {
    const { prisma } = getTenantContext();
    const [assigneeRows, storeRows, supplierRows, brandRows, resolutionRows] = await Promise.all([
      prisma.warranty.groupBy({ by: ['assigneeId', 'assigneeName'], _count: { _all: true } }),
      prisma.warranty.groupBy({ by: ['store'], _count: { _all: true } }),
      prisma.warranty.groupBy({ by: ['supplier'], _count: { _all: true } }),
      prisma.warranty.groupBy({ by: ['brand'], _count: { _all: true } }),
      prisma.warranty.groupBy({
        by: ['resolution'],
        where: { status: 'closed' },
        _count: { _all: true },
      }),
    ]);
    const byCount = (a: WarrantyFacetOption, b: WarrantyFacetOption) =>
      b.count - a.count || a.label.localeCompare(b.label, 'es');

    // Un responsable puede salir con dos nombres (se lo cambio): se junta por id.
    const people = new Map<string, WarrantyFacetOption>();
    let unassigned = 0;
    for (const r of assigneeRows) {
      if (!r.assigneeId) {
        unassigned += r._count._all;
        continue;
      }
      const prev = people.get(r.assigneeId);
      people.set(r.assigneeId, {
        value: r.assigneeId,
        label: prev?.label || r.assigneeName?.trim() || 'Sin nombre',
        count: (prev?.count ?? 0) + r._count._all,
      });
    }
    const assignees = [...people.values()].sort(byCount);
    if (unassigned > 0) {
      assignees.push({ value: WARRANTY_FILTER_NONE, label: 'Sin responsable', count: unassigned });
    }

    const plain = (
      rows: Array<{ _count: { _all: number } } & Record<string, unknown>>,
      field: string,
    ) =>
      rows
        .map((r) => ({ value: r[field], count: r._count._all }))
        .filter(
          (r): r is { value: string; count: number } =>
            typeof r.value === 'string' && r.value.trim().length > 0,
        )
        .map((r) => ({ value: r.value, label: r.value, count: r.count }))
        .sort(byCount);

    const suppliers = plain(supplierRows, 'supplier');
    const noSupplier = supplierRows
      .filter((r) => !r.supplier?.trim())
      .reduce((n, r) => n + r._count._all, 0);
    if (noSupplier > 0) {
      suppliers.push({ value: WARRANTY_FILTER_NONE, label: 'Sin proveedor', count: noSupplier });
    }

    return {
      assignees,
      stores: plain(storeRows, 'store'),
      suppliers,
      brands: plain(brandRows, 'brand'),
      resolutions: plain(resolutionRows, 'resolution').map((o) => ({
        ...o,
        label: warrantyResolutionLabel(o.value) ?? o.value,
      })),
    };
  }

  /** Valores ya usados (los mas frecuentes primero) para sugerir al escribir. */
  async suggestions(): Promise<WarrantySuggestions> {
    const { prisma } = getTenantContext();
    const top = async (field: 'store' | 'brand' | 'supplier' | 'city'): Promise<string[]> => {
      const rows = await prisma.warranty.groupBy({
        by: [field],
        _count: { _all: true },
        orderBy: { _count: { [field]: 'desc' } },
        take: 60,
      });
      return rows
        .map((r) => (r as Record<string, unknown>)[field])
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    };
    const [stores, brands, suppliers, cities] = await Promise.all([
      top('store'),
      top('brand'),
      top('supplier'),
      top('city'),
    ]);
    return { stores, brands, suppliers, cities };
  }

  // === Una garantia ===

  async detail(id: string): Promise<WarrantyDetail> {
    const { prisma } = getTenantContext();
    const row = await prisma.warranty.findUnique({
      where: { id },
      include: {
        events: { orderBy: { createdAt: 'asc' } },
        _count: { select: { messages: { where: { kind: 'file' } } } },
      },
    });
    if (!row) throw new NotFoundException('Garantía no encontrada');
    return this.toDetail(row, row.events, row._count.messages);
  }

  async create(input: WarrantyInput, auth: AuthContext): Promise<WarrantyDetail> {
    const { prisma } = getTenantContext();
    await this.assertNoOpenWarranty(input.serial);
    const assignee = await this.resolveAssignee(input.assigneeId ?? auth.userId, auth);

    // RADICADO consecutivo a partir del MAYOR (no del conteo: si algun dia se
    // borra una, el conteo se queda atras y choca). Reintenta si dos personas
    // radican a la vez y chocan en el unique.
    let created: WarrantyRow | null = null;
    for (let attempt = 0; attempt < 5 && !created; attempt++) {
      const max = await prisma.warranty.aggregate({ _max: { number: true } });
      const number = (max._max.number ?? 0) + 1 + attempt;
      try {
        created = await prisma.warranty.create({
          data: {
            number,
            status: 'received',
            receivedAt: dateOnlyToDb(input.receivedAt),
            store: input.store.toUpperCase(),
            customerName: input.customerName.toUpperCase(),
            customerDocument: input.customerDocument,
            customerPhone: input.customerPhone,
            customerEmail: input.customerEmail?.toLowerCase() ?? null,
            city: input.city.toUpperCase(),
            deviceType: input.deviceType,
            brand: input.brand.toUpperCase(),
            model: input.model.toUpperCase(),
            serial: input.serial.toUpperCase(),
            purchaseDate: input.purchaseDate ? dateOnlyToDb(input.purchaseDate) : null,
            invoiceNumber: input.invoiceNumber?.toUpperCase() ?? null,
            physicalCondition: input.physicalCondition,
            reason: input.reason,
            accessories: input.accessories,
            comments: input.comments,
            assigneeId: assignee?.id ?? null,
            assigneeName: assignee?.name ?? null,
            supplier: input.supplier?.toUpperCase() ?? null,
            createdById: auth.userId,
            createdByName: displayName(auth),
          },
        });
      } catch (err) {
        const conflict =
          err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
        if (!conflict || attempt === 4) throw err;
      }
    }
    if (!created) throw new BadRequestException('No se pudo radicar la garantía, intenta de nuevo');

    await Promise.all([
      prisma.warrantyEvent.create({
        data: {
          warrantyId: created.id,
          type: 'created',
          toStatus: 'received',
          actorId: auth.userId,
          actorName: displayName(auth),
        },
      }),
      this.systemMessage(
        created.id,
        auth,
        `Garantía #${created.number} recibida en ${created.store}` +
          (assignee ? ` · seguimiento: ${assignee.name}` : '') +
          '.',
      ),
    ]);
    await this.announce(created.id);
    return this.detail(created.id);
  }

  async update(
    id: string,
    input: Partial<WarrantyInput>,
    auth: AuthContext,
  ): Promise<WarrantyDetail> {
    const { prisma } = getTenantContext();
    const current = await prisma.warranty.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Garantía no encontrada');
    if (input.serial && input.serial.trim().toUpperCase() !== current.serial) {
      await this.assertNoOpenWarranty(input.serial, id);
    }

    const data: Prisma.WarrantyUpdateInput = {};
    const changes: Record<string, [unknown, unknown]> = {};
    const upper = new Set([
      'store',
      'customerName',
      'city',
      'brand',
      'model',
      'serial',
      'invoiceNumber',
      'supplier',
    ]);

    for (const field of EDITABLE_FIELDS) {
      if (!(field in input) || field === 'assigneeId') continue;
      const raw = input[field];
      if (raw === undefined) continue;
      let next: unknown = raw;
      if (typeof next === 'string' && upper.has(field)) next = next.toUpperCase();
      if (field === 'customerEmail' && typeof next === 'string') next = next.toLowerCase();
      const before = (current as Record<string, unknown>)[field];
      const beforeCmp = DATE_FIELDS.has(field) ? dateOnlyFromDb(before as Date | null) : before;
      if (JSON.stringify(beforeCmp ?? null) === JSON.stringify(next ?? null)) continue;
      changes[field] = [beforeCmp ?? null, next ?? null];
      (data as Record<string, unknown>)[field] = DATE_FIELDS.has(field)
        ? next
          ? dateOnlyToDb(next as string)
          : null
        : next;
    }

    // Responsable: se guarda tambien su nombre (la lista no consulta usuarios).
    let assigneeNote: string | null = null;
    if ('assigneeId' in input && (input.assigneeId ?? null) !== current.assigneeId) {
      const assignee = input.assigneeId ? await this.resolveAssignee(input.assigneeId, auth) : null;
      data.assigneeId = assignee?.id ?? null;
      data.assigneeName = assignee?.name ?? null;
      changes.assigneeName = [current.assigneeName, assignee?.name ?? null];
      assigneeNote = assignee
        ? `${displayName(auth)} asignó el seguimiento a ${assignee.name}.`
        : `${displayName(auth)} quitó el responsable del seguimiento.`;
    }

    if (Object.keys(changes).length === 0) return this.detail(id);

    await prisma.warranty.update({ where: { id }, data });
    await prisma.warrantyEvent.create({
      data: {
        warrantyId: id,
        type: 'updated',
        data: changes as Prisma.InputJsonValue,
        actorId: auth.userId,
        actorName: displayName(auth),
      },
    });
    if (assigneeNote) await this.systemMessage(id, auth, assigneeNote);
    await this.announce(id);
    return this.detail(id);
  }

  /**
   * Mueve la garantia en su ciclo. Cada destino pide lo suyo: el proveedor al
   * enviarla, el motivo y la nota al cerrarla, el por que al volver a la
   * tienda o al reabrirla; a un estado agregado ("En reparación") la nota es
   * opcional.
   */
  async changeStatus(
    id: string,
    input: {
      to: string;
      supplier: string | null;
      supplierSentAt: string | null;
      resolution: string | null;
      note: string | null;
    },
    auth: AuthContext,
  ): Promise<WarrantyDetail> {
    const { prisma } = getTenantContext();
    const current = await prisma.warranty.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Garantía no encontrada');
    const from = current.status;
    const to = await this.resolveStatus(input.to);

    if (from === to) {
      throw new BadRequestException(`La garantía ya está en «${warrantyStatusLabel(to)}».`);
    }
    if (!warrantyCanMove(from, to)) {
      throw new BadRequestException(
        `No se puede pasar de «${warrantyStatusLabel(from)}» a «${warrantyStatusLabel(to)}».`,
      );
    }
    if (from === 'closed' && !isAdmin(auth)) {
      throw new ForbiddenException('Solo un administrador puede reabrir una garantía cerrada.');
    }
    // Reabrir: el equipo no puede quedar en dos garantias abiertas.
    if (from === 'closed') await this.assertNoOpenWarranty(current.serial, id);

    const data: Prisma.WarrantyUpdateInput = { status: to };
    let message: string;

    if (to === 'at_supplier') {
      const supplier = (input.supplier ?? current.supplier ?? '').trim().toUpperCase();
      if (!supplier) throw new BadRequestException('Elige a qué proveedor se envía.');
      const sentAt = input.supplierSentAt ?? todayBogota();
      data.supplier = supplier;
      data.supplierSentAt = dateOnlyToDb(sentAt);
      message = `Enviada al proveedor ${supplier} (${shortDate(sentAt)}).`;
    } else if (to === 'closed') {
      if (!input.resolution) throw new BadRequestException('Elige el motivo de cierre.');
      if (!input.note) throw new BadRequestException('Escribe la nota de cierre.');
      const resolution = await this.resolveResolution(input.resolution);
      data.resolution = resolution;
      data.closureNote = input.note;
      data.closedAt = new Date();
      message = `Cerrada · ${warrantyResolutionLabel(resolution)}.`;
    } else if (to === 'received') {
      // Volvio a la tienda sin resolver (o se reabre): el por que es obligatorio.
      if (!input.note) throw new BadRequestException('Escribe el motivo del cambio.');
      if (from === 'closed') {
        data.closedAt = null;
        data.closureNote = null;
        data.resolution = null;
      }
      message =
        from === 'closed'
          ? `Reabierta por ${displayName(auth)}.`
          : from === 'at_supplier'
            ? 'Regresó del proveedor sin resolver.'
            : `Volvió a Recibida (estaba en «${warrantyStatusLabel(from)}»).`;
    } else {
      // Un estado que agrego el equipo: la nota cuenta que se le esta haciendo.
      message = `Pasó a «${to}».`;
    }

    await prisma.warranty.update({ where: { id }, data });
    await prisma.warrantyEvent.create({
      data: {
        warrantyId: id,
        type: 'status',
        fromStatus: from,
        toStatus: to,
        note: input.note,
        data: {
          ...(data.resolution !== undefined ? { resolution: data.resolution } : {}),
          ...(to === 'at_supplier' ? { supplier: data.supplier } : {}),
        } as Prisma.InputJsonValue,
        actorId: auth.userId,
        actorName: displayName(auth),
      },
    });
    await this.systemMessage(id, auth, input.note ? `${message}\n${input.note}` : message);
    await this.announce(id);
    return this.detail(id);
  }

  /**
   * ELIMINAR una garantia (radicada por error, repetida, de prueba). Solo
   * administradores. La cascada se lleva la conversacion, la actividad, las
   * lecturas y las super menciones; lo unico que queda es una COPIA COMPLETA
   * en la bitacora (Registros, solo el propietario), con la que se puede
   * rehacer a mano.
   *
   * Los archivos NO se borran del storage: la copia los referencia por su
   * clave, asi que una garantia eliminada por error se recupera con fotos y
   * videos. (Las importadas de la hoja usan claves fijas que el script de
   * importacion vuelve a verificar.)
   */
  async remove(id: string, auth: AuthContext): Promise<void> {
    if (!isAdmin(auth)) {
      throw new ForbiddenException('Solo un administrador puede eliminar una garantía.');
    }
    const { tenantId, prisma } = getTenantContext();
    const row = await prisma.warranty.findUnique({
      where: { id },
      include: {
        messages: { orderBy: { createdAt: 'asc' } },
        events: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!row) throw new NotFoundException('La garantía ya fue eliminada');

    // P2025 = otra persona la elimino primero -> 404, no 500.
    try {
      await prisma.warranty.delete({ where: { id } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
        throw new NotFoundException('La garantía ya fue eliminada');
      }
      throw err;
    }

    // Las otras pestañas sueltan la lista, el panel abierto y las menciones.
    await this.realtime.publish(tenantId, {
      kind: 'warranty.changed',
      warrantyId: id,
      deleted: true,
      number: row.number,
      actorId: auth.userId,
      actorName: displayName(auth),
    });

    const { messages, events, ...warranty } = row;
    const files = messages.filter((m) => m.kind === 'file').length;
    const received = row.receivedAt.toLocaleDateString('es-CO', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
    await this.audit.log(actorOf(auth), {
      action: 'warranty.deleted',
      resource: `warranty:${id}`,
      summary: `Eliminó la garantía ${radicadoLabel(row.number)}`,
      detail: [
        `${row.customerName} · ${row.brand} ${row.model} · ${row.serial}`,
        `Recibida el ${received} en ${row.store} · ${warrantyStatusLabel(row.status)} · ` +
          (files === 1 ? '1 archivo' : `${files} archivos`),
      ].join('\n'),
      // Todo lo que tenia, tal cual estaba en la base (fechas en ISO).
      data: JSON.parse(JSON.stringify({ warranty, messages, events })) as Record<string, unknown>,
    });
  }

  // === Motivos de cierre ===

  /** Los fijos primero (en su orden) y despues los que agrego el equipo. */
  async listResolutions(): Promise<WarrantyResolutionOption[]> {
    const { prisma } = getTenantContext();
    const custom = await prisma.warrantyResolutionOption.findMany({
      orderBy: { createdAt: 'asc' },
    });
    return [
      ...warrantyBuiltinResolutionSchema.options.map((value) => ({
        value,
        label: WARRANTY_RESOLUTION_LABEL[value],
        id: null,
      })),
      ...custom.map((c) => ({ value: c.label, label: c.label, id: c.id })),
    ];
  }

  /**
   * Agrega un motivo de cierre para todos. Si ya existe (sin importar
   * mayusculas o tildes de mas), devuelve ese en vez de repetirlo.
   */
  async addResolution(labelRaw: string, auth: AuthContext): Promise<WarrantyResolutionOption> {
    const { prisma } = getTenantContext();
    const label = labelRaw.replace(/\s+/g, ' ').trim();
    const builtin = this.builtinFor(label);
    if (builtin) return { value: builtin, label: WARRANTY_RESOLUTION_LABEL[builtin], id: null };

    const existing = await prisma.warrantyResolutionOption.findFirst({
      where: { label: { equals: label, mode: 'insensitive' } },
    });
    if (existing) return { value: existing.label, label: existing.label, id: existing.id };
    try {
      const created = await prisma.warrantyResolutionOption.create({
        data: { label, createdById: auth.userId, createdByName: displayName(auth) },
      });
      return { value: created.label, label: created.label, id: created.id };
    } catch (err) {
      // Dos personas agregaron el mismo a la vez: gana el primero.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const row = await prisma.warrantyResolutionOption.findFirst({ where: { label } });
        if (row) return { value: row.label, label: row.label, id: row.id };
      }
      throw err;
    }
  }

  /** Quita un motivo agregado (las garantias ya cerradas conservan su texto). */
  async removeResolution(optionId: string, auth: AuthContext): Promise<void> {
    if (!isAdmin(auth)) {
      throw new ForbiddenException('Solo un administrador puede quitar motivos de cierre.');
    }
    const { prisma } = getTenantContext();
    await prisma.warrantyResolutionOption.deleteMany({ where: { id: optionId } });
  }

  /** El motivo a guardar: la clave de uno fijo o el texto exacto de uno agregado. */
  private async resolveResolution(value: string): Promise<string> {
    const v = value.replace(/\s+/g, ' ').trim();
    const builtin = this.builtinFor(v);
    if (builtin) return builtin;
    const { prisma } = getTenantContext();
    const option = await prisma.warrantyResolutionOption.findFirst({
      where: { label: { equals: v, mode: 'insensitive' } },
    });
    if (!option) {
      throw new BadRequestException(`El motivo «${v}» no existe: agrégalo primero.`);
    }
    return option.label;
  }

  /** Clave de un motivo fijo a partir de su clave o de su nombre ("Reparada"). */
  private builtinFor(value: string): WarrantyBuiltinResolution | null {
    const parsed = warrantyBuiltinResolutionSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    const target = fold(value);
    return (
      warrantyBuiltinResolutionSchema.options.find(
        (k) => fold(WARRANTY_RESOLUTION_LABEL[k]) === target,
      ) ?? null
    );
  }

  // === Estados del medio (ademas de "En proveedor") ===

  /** "En proveedor" primero y despues los que agrego el equipo, en su orden. */
  async listStages(): Promise<WarrantyStageOption[]> {
    const { prisma } = getTenantContext();
    const custom = await prisma.warrantyStageOption.findMany({ orderBy: { createdAt: 'asc' } });
    return [
      { value: 'at_supplier', label: WARRANTY_STATUS_LABEL.at_supplier, id: null },
      ...custom.map((c) => ({ value: c.label, label: c.label, id: c.id })),
    ];
  }

  /**
   * Agrega un estado para todos ("En reparación"). Si ya existe (sin importar
   * mayusculas o tildes), devuelve ese; los pasos fijos no se repiten.
   */
  async addStage(labelRaw: string, auth: AuthContext): Promise<WarrantyStageOption> {
    const { prisma } = getTenantContext();
    const label = labelRaw.replace(/\s+/g, ' ').trim();
    const builtin = this.builtinStatusFor(label);
    if (builtin === 'at_supplier') {
      return { value: 'at_supplier', label: WARRANTY_STATUS_LABEL.at_supplier, id: null };
    }
    if (builtin) {
      throw new BadRequestException(
        `«${WARRANTY_STATUS_LABEL[builtin]}» ya es un paso fijo del ciclo.`,
      );
    }
    if (RESERVED_STAGE_NAMES.has(fold(label))) {
      throw new BadRequestException(`«${label}» no se puede usar como estado: elige otro nombre.`);
    }

    const existing = await this.findStageOption(label);
    if (existing) return { value: existing.label, label: existing.label, id: existing.id };
    try {
      const created = await prisma.warrantyStageOption.create({
        data: { label, createdById: auth.userId, createdByName: displayName(auth) },
      });
      return { value: created.label, label: created.label, id: created.id };
    } catch (err) {
      // Dos personas lo agregaron a la vez: gana el primero.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const row = await this.findStageOption(label);
        if (row) return { value: row.label, label: row.label, id: row.id };
      }
      throw err;
    }
  }

  /** Quita un estado agregado (las garantias que estan ahi conservan su texto). */
  async removeStage(optionId: string, auth: AuthContext): Promise<void> {
    if (!isAdmin(auth)) {
      throw new ForbiddenException('Solo un administrador puede quitar estados.');
    }
    const { prisma } = getTenantContext();
    await prisma.warrantyStageOption.deleteMany({ where: { id: optionId } });
  }

  /** El estado a guardar: la clave de uno fijo o el nombre exacto de uno agregado. */
  private async resolveStatus(value: string): Promise<string> {
    const v = value.replace(/\s+/g, ' ').trim();
    const builtin = this.builtinStatusFor(v);
    if (builtin) return builtin;
    const option = await this.findStageOption(v);
    if (!option) throw new BadRequestException(`El estado «${v}» no existe: agrégalo primero.`);
    return option.label;
  }

  /** Clave de un estado fijo a partir de su clave o de su nombre ("En proveedor"). */
  private builtinStatusFor(value: string): WarrantyBuiltinStatus | null {
    const parsed = warrantyBuiltinStatusSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    const target = fold(value);
    return (
      warrantyBuiltinStatusSchema.options.find((k) => fold(WARRANTY_STATUS_LABEL[k]) === target) ??
      null
    );
  }

  /** El estado agregado con ese nombre, sin importar mayusculas ni tildes. */
  private async findStageOption(label: string) {
    const { prisma } = getTenantContext();
    const exact = await prisma.warrantyStageOption.findFirst({
      where: { label: { equals: label, mode: 'insensitive' } },
    });
    if (exact) return exact;
    const target = fold(label);
    const all = await prisma.warrantyStageOption.findMany();
    return all.find((o) => fold(o.label) === target) ?? null;
  }

  // === Garantias repetidas ===

  /**
   * ¿Ese IMEI/serial ya tiene garantia? La abierta si hay (no se puede radicar
   * otra); si no, la ultima cerrada (se puede, pero conviene saberlo).
   */
  async serialCheck(serialRaw: string, exceptId?: string): Promise<WarrantySerialCheck> {
    const serial = serialRaw.trim().toUpperCase();
    if (!looksLikeDeviceId(serial)) return { warranty: null };
    const { prisma } = getTenantContext();
    const rows = await prisma.warranty.findMany({
      where: { serial, ...(exceptId ? { id: { not: exceptId } } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, number: true, status: true },
    });
    const pick = rows.find((r) => r.status !== 'closed') ?? rows[0];
    return { warranty: pick ? toWarrantyRef(pick) : null };
  }

  /** Un equipo no puede estar en dos garantias abiertas a la vez. */
  private async assertNoOpenWarranty(serialRaw: string, exceptId?: string): Promise<void> {
    const serial = serialRaw.trim().toUpperCase();
    if (!looksLikeDeviceId(serial)) return;
    const { prisma } = getTenantContext();
    const open = await prisma.warranty.findFirst({
      where: {
        serial,
        status: { not: 'closed' },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { number: true, status: true },
    });
    if (open) {
      throw new ConflictException(
        `Ese equipo ya está en la garantía ${radicado(open.number)} (${warrantyStatusLabel(open.status)}), que sigue abierta.`,
      );
    }
  }

  // === Conversacion ===

  async listMessages(id: string): Promise<WarrantyMessageDto[]> {
    const { prisma } = getTenantContext();
    await this.assertExists(id);
    const rows = await prisma.warrantyMessage.findMany({
      where: { warrantyId: id },
      orderBy: { createdAt: 'asc' },
    });
    return Promise.all(rows.map((r) => this.toMessage(r)));
  }

  async postMessage(
    id: string,
    input: CreateWarrantyMessageInput,
    auth: AuthContext,
  ): Promise<WarrantyMessageDto> {
    const { prisma } = getTenantContext();
    const warranty = await this.messageTarget(id);
    const body = input.body.trim().slice(0, 4000);
    const resolved = await this.resolveMentions(
      input.mentions,
      input.mentionAll === true,
      input.superMentions,
      auth,
    );
    const msg = await prisma.warrantyMessage.create({
      data: {
        warrantyId: id,
        kind: 'text',
        body,
        mentions: resolved.mentions,
        authorId: auth.userId,
        authorName: displayName(auth),
      },
    });
    await prisma.warranty.update({ where: { id }, data: { updatedAt: new Date() } });
    await this.announce(id);
    await this.announceMessage(warranty, msg, { ...resolved, preview: body, auth });
    return this.toMessage(msg);
  }

  /** Hasta donde leyo el usuario la conversacion (sus menciones quedan leidas). */
  async markRead(id: string, auth: AuthContext): Promise<{ ok: true }> {
    await this.assertExists(id);
    await this.touchRead(id, auth.userId);
    return { ok: true };
  }

  /**
   * Menciones a mi en conversaciones de garantias (pagina "Menciones", junto
   * a las de los pedidos): mas reciente primero y si siguen sin leer.
   */
  async mentionsFeed(auth: AuthContext): Promise<MentionItem[]> {
    const { prisma } = getTenantContext();
    const messages = await prisma.warrantyMessage.findMany({
      where: { mentions: { has: auth.userId } },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        warrantyId: true,
        authorName: true,
        kind: true,
        body: true,
        attachmentName: true,
        createdAt: true,
        warranty: { select: { number: true, customerName: true, store: true } },
      },
    });
    if (messages.length === 0) return [];
    const reads = await prisma.warrantyRead.findMany({
      where: {
        userId: auth.userId,
        warrantyId: { in: [...new Set(messages.map((m) => m.warrantyId))] },
      },
      select: { warrantyId: true, lastReadAt: true },
    });
    const lastRead = new Map(reads.map((r) => [r.warrantyId, r.lastReadAt.getTime()]));
    return messages.map((m) => ({
      messageId: m.id,
      orderId: '',
      externalId: radicadoLabel(m.warranty.number),
      customerName: m.warranty.customerName,
      warehouseId: null,
      warehouseName: m.warranty.store,
      stage: 'general' as const,
      author: m.authorName,
      body: m.body ?? (m.kind === 'file' ? `📎 ${m.attachmentName ?? 'Archivo'}` : ''),
      createdAt: m.createdAt.toISOString(),
      unread: m.createdAt.getTime() > (lastRead.get(m.warrantyId) ?? 0),
      source: 'warranty' as const,
      warrantyId: m.warrantyId,
    }));
  }

  /**
   * Un archivo a la conversacion (foto, video, PDF...). `tag` dice para que es
   * (recepcion, entrega al proveedor, soporte de cierre): reemplaza las
   * columnas de archivos de la hoja, y aqui cada una admite VARIOS.
   */
  async addAttachment(
    id: string,
    file: { buffer: Buffer; mimetype: string; originalname?: string },
    tagRaw: string | undefined,
    caption: string | undefined,
    auth: AuthContext,
    extras: { mentions?: string[]; mentionAll?: boolean; superMentions?: string[] } = {},
  ): Promise<WarrantyMessageDto> {
    const { tenantId, prisma } = getTenantContext();
    const warranty = await this.messageTarget(id);
    if (!this.storage.isConfigured()) {
      throw new BadRequestException('El almacenamiento de archivos no está configurado.');
    }
    if (!file?.buffer?.length) throw new BadRequestException('El archivo llegó vacío.');
    const parsedTag = warrantyFileTagSchema.safeParse(tagRaw);
    const tag: WarrantyFileTag | null = parsedTag.success ? parsedTag.data : null;

    const mime = (file.mimetype || 'application/octet-stream').toLowerCase();
    const originalName = (file.originalname ?? '').trim() || `archivo-${Date.now()}`;
    const key = `tenants/${tenantId}/warranties/${id}/${slugForKey(originalName)}-${randomUUID()}${extFromNameOrMime(originalName, mime)}`;
    await this.storage.put(key, file.buffer, mime, contentDisposition(originalName));

    // El pie se trata como cualquier texto de la conversacion: sus @menciones
    // avisan y @todos / 📢@Nombre son super mencion (como en los pedidos).
    const text = caption?.trim().slice(0, 2000) || null;
    const resolved = text
      ? await this.resolveMentions(
          extras.mentions,
          extras.mentionAll === true,
          extras.superMentions,
          auth,
        )
      : { mentions: [], superRecipients: [], personalSupers: [] };
    const msg = await prisma.warrantyMessage.create({
      data: {
        warrantyId: id,
        kind: 'file',
        body: text,
        mentions: resolved.mentions,
        tag,
        attachmentKey: key,
        attachmentMime: mime,
        attachmentName: originalName.slice(0, 200),
        authorId: auth.userId,
        authorName: displayName(auth),
      },
    });
    await prisma.warranty.update({ where: { id }, data: { updatedAt: new Date() } });
    await this.announce(id);
    await this.announceMessage(warranty, msg, {
      ...resolved,
      preview: text ?? `📎 ${originalName}`,
      auth,
    });
    return this.toMessage(msg);
  }

  /**
   * Cambia la etiqueta de un archivo ya enviado (Recepción, Entrega a
   * proveedor, Soporte de cierre o General). Queda en la actividad: quien, que
   * archivo, de que etiqueta a cual.
   */
  async setFileTag(
    id: string,
    messageId: string,
    tag: WarrantyFileTag | null,
    auth: AuthContext,
  ): Promise<WarrantyMessageDto> {
    const { prisma } = getTenantContext();
    const msg = await prisma.warrantyMessage.findFirst({
      where: { id: messageId, warrantyId: id },
    });
    if (!msg) throw new NotFoundException('Ese archivo no está en la garantía.');
    if (msg.kind !== 'file') throw new BadRequestException('Solo los archivos llevan etiqueta.');
    const from = (msg.tag as WarrantyFileTag | null) ?? null;
    if (from === tag) return this.toMessage(msg);

    const [updated] = await prisma.$transaction([
      prisma.warrantyMessage.update({ where: { id: messageId }, data: { tag } }),
      prisma.warrantyEvent.create({
        data: {
          warrantyId: id,
          type: 'file_tag',
          note: null,
          data: {
            messageId,
            file: msg.attachmentName ?? 'archivo',
            from,
            to: tag,
          } as Prisma.InputJsonValue,
          actorId: auth.userId,
          actorName: displayName(auth),
        },
      }),
      prisma.warranty.update({ where: { id }, data: { updatedAt: new Date() } }),
    ]);
    await this.announce(id);
    return this.toMessage(updated);
  }

  // === Helpers ===

  /** Lo que hace falta de la garantia para avisar de un mensaje. */
  private async messageTarget(
    id: string,
  ): Promise<{ id: string; number: number; customerName: string }> {
    const { prisma } = getTenantContext();
    const found = await prisma.warranty.findUnique({
      where: { id },
      select: { id: true, number: true, customerName: true },
    });
    if (!found) throw new NotFoundException('Garantía no encontrada');
    return found;
  }

  /**
   * Menciones validas del mensaje (miembros del equipo). @todos = TODO el
   * equipo menos el autor (las garantias las ven todos); 📢@Nombre = super
   * mencion solo a esas personas. Ambas tambien cuentan como mencion normal.
   */
  private async resolveMentions(
    requested: string[] | undefined,
    mentionAll: boolean,
    superRequested: string[] | undefined,
    auth: AuthContext,
  ): Promise<{ mentions: string[]; superRecipients: string[]; personalSupers: string[] }> {
    const wanted = [...(requested ?? []), ...(superRequested ?? [])];
    if (wanted.length === 0 && !mentionAll) {
      return { mentions: [], superRecipients: [], personalSupers: [] };
    }
    const { tenantId } = getTenantContext();
    const members = await this.control.membership.findMany({
      where: { tenantId },
      select: { userId: true },
    });
    const valid = new Set(members.map((m) => m.userId));
    const personalSupers = [
      ...new Set((superRequested ?? []).filter((id) => valid.has(id) && id !== auth.userId)),
    ];
    const everyone = mentionAll
      ? members.map((m) => m.userId).filter((id) => id !== auth.userId)
      : [];
    const superRecipients = [...new Set([...everyone, ...personalSupers])];
    const mentions = [
      ...new Set([...(requested ?? []).filter((id) => valid.has(id)), ...superRecipients]),
    ];
    return { mentions, superRecipients, personalSupers };
  }

  /** "Leido hasta ahora" de un usuario en una garantia. */
  private async touchRead(warrantyId: string, userId: string): Promise<void> {
    const { prisma } = getTenantContext();
    await prisma.warrantyRead.upsert({
      where: { warrantyId_userId: { warrantyId, userId } },
      create: { warrantyId, userId, lastReadAt: new Date() },
      update: { lastReadAt: new Date() },
    });
  }

  /**
   * Avisa de un mensaje NUEVO de la conversacion, igual que en los pedidos:
   * alertas de super mencion (persisten hasta cerrarlas), evento en vivo para
   * la campana/sonido de los mencionados y participantes, y web push. Todo
   * best-effort: el mensaje ya se guardo.
   */
  private async announceMessage(
    warranty: { id: string; number: number; customerName: string },
    msg: { id: string; kind: string; createdAt: Date },
    opts: {
      mentions: string[];
      superRecipients: string[];
      personalSupers: string[];
      preview: string;
      auth: AuthContext;
    },
  ): Promise<void> {
    const { tenantId, prisma } = getTenantContext();
    const { mentions, superRecipients, personalSupers, auth } = opts;
    const personal = new Set(personalSupers);
    const author = displayName(auth);
    const label = radicadoLabel(warranty.number);

    if (superRecipients.length > 0) {
      try {
        await prisma.superMentionAlert.createMany({
          data: superRecipients.map((userId) => ({
            warrantyId: warranty.id,
            messageId: msg.id,
            userId,
            authorName: author,
            preview: opts.preview.slice(0, 140),
            scope: personal.has(userId) ? 'personal' : 'all',
          })),
        });
      } catch (err) {
        this.logger.warn(
          `Alertas de super mencion de ${msg.id} no guardadas: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    // Quien escribio en la conversacion (para avisarle de lo nuevo, como en
    // los pedidos) y a quien se le mueve la pagina de Menciones.
    let participants: string[] = [auth.userId];
    try {
      const thread = await prisma.warrantyMessage.findMany({
        where: { warrantyId: warranty.id, kind: { not: 'system' } },
        select: { authorId: true },
        distinct: ['authorId'],
      });
      participants = [...new Set([...thread.map((m) => m.authorId), auth.userId])];
    } catch (err) {
      this.logger.warn(
        `Participantes de la garantia ${warranty.id} no disponibles: ${err instanceof Error ? err.message : err}`,
      );
    }
    await this.realtime.publish(tenantId, {
      kind: 'warranty.message',
      warrantyId: warranty.id,
      number: warranty.number,
      radicado: label,
      customerName: warranty.customerName,
      messageId: msg.id,
      messageKind: msg.kind,
      authorId: auth.userId,
      authorName: author,
      body: opts.preview,
      mentions,
      participantIds: participants,
      feedUserIds: [...new Set([auth.userId, ...mentions])],
      superMention: superRecipients.length > 0,
      superMentionIds: superRecipients,
      personalSuperIds: personalSupers,
      createdAt: msg.createdAt.toISOString(),
    });
    await this.touchRead(warranty.id, auth.userId).catch(() => undefined);

    const url = `/garantias?g=${warranty.id}`;
    const preview = opts.preview.slice(0, 120);
    const mentioned = new Set(mentions.filter((id) => id !== auth.userId));
    const supers = new Set(superRecipients);
    const others = participants.filter((id) => id !== auth.userId && !mentioned.has(id));
    const base = {
      body: preview,
      url,
      author,
      msg: preview,
      customer: warranty.customerName,
      sede: `GARANTÍA ${label}`,
    };
    void Promise.all([
      this.push.sendToUsers(
        [...mentioned].filter((id) => supers.has(id)),
        {
          ...base,
          title: `📢 SÚPER MENCIÓN · Garantía ${label} · ${warranty.customerName}`,
        },
      ),
      this.push.sendToUsers(
        [...mentioned].filter((id) => !supers.has(id)),
        {
          ...base,
          title: `Garantía ${label} · ${warranty.customerName}`,
        },
      ),
      this.push.sendToUsers(others, {
        ...base,
        title: `Garantía ${label} · ${warranty.customerName}`,
      }),
    ]).catch(() => undefined);
  }

  private async assertExists(id: string): Promise<void> {
    const { prisma } = getTenantContext();
    const found = await prisma.warranty.findUnique({ where: { id }, select: { id: true } });
    if (!found) throw new NotFoundException('Garantía no encontrada');
  }

  /** El responsable tiene que ser del equipo de este tenant. */
  private async resolveAssignee(
    userId: string,
    auth: AuthContext,
  ): Promise<{ id: string; name: string } | null> {
    if (userId === auth.userId) return { id: auth.userId, name: displayName(auth) };
    const { tenantId } = getTenantContext();
    const m = await this.control.membership.findFirst({
      where: { tenantId, userId },
      include: { user: { select: { name: true, email: true } } },
    });
    if (!m) throw new BadRequestException('El responsable no es del equipo.');
    return { id: userId, name: m.user.name?.trim() || m.user.email };
  }

  private async systemMessage(id: string, auth: AuthContext, body: string): Promise<void> {
    const { prisma } = getTenantContext();
    await prisma.warrantyMessage.create({
      data: {
        warrantyId: id,
        kind: 'system',
        body,
        authorId: auth.userId,
        authorName: displayName(auth),
      },
    });
  }

  /** Aviso en vivo: solo la pagina de garantias lo escucha. */
  private async announce(warrantyId: string): Promise<void> {
    const { tenantId } = getTenantContext();
    await this.realtime.publish(tenantId, { kind: 'warranty.changed', warrantyId });
  }

  private toSummary(r: WarrantyRow, fileCount: number): WarrantySummary {
    return {
      id: r.id,
      number: r.number,
      status: r.status,
      resolution: r.resolution ?? null,
      receivedAt: dateOnlyFromDb(r.receivedAt) ?? '',
      store: r.store,
      customerName: r.customerName,
      customerDocument: r.customerDocument,
      customerPhone: r.customerPhone,
      city: r.city,
      deviceType: r.deviceType as WarrantySummary['deviceType'],
      brand: r.brand,
      model: r.model,
      serial: r.serial,
      reason: r.reason,
      assigneeId: r.assigneeId,
      assigneeName: r.assigneeName,
      supplier: r.supplier,
      closedAt: r.closedAt ? r.closedAt.toISOString() : null,
      updatedAt: r.updatedAt.toISOString(),
      fileCount,
    };
  }

  private toDetail(r: WarrantyRow, events: WarrantyEventRow[], fileCount: number): WarrantyDetail {
    return {
      ...this.toSummary(r, fileCount),
      customerEmail: r.customerEmail,
      purchaseDate: dateOnlyFromDb(r.purchaseDate),
      invoiceNumber: r.invoiceNumber,
      physicalCondition: r.physicalCondition,
      accessories: r.accessories as WarrantyDetail['accessories'],
      comments: r.comments,
      supplierSentAt: dateOnlyFromDb(r.supplierSentAt),
      closureNote: r.closureNote,
      createdByName: r.createdByName,
      createdAt: r.createdAt.toISOString(),
      events: events.map(
        (e): WarrantyEventDto => ({
          id: e.id,
          type: e.type as WarrantyEventDto['type'],
          fromStatus: e.fromStatus ?? null,
          toStatus: e.toStatus ?? null,
          note: e.note,
          data: (e.data as Record<string, unknown> | null) ?? null,
          actorName: e.actorName,
          createdAt: e.createdAt.toISOString(),
        }),
      ),
    };
  }

  private async toMessage(m: WarrantyMessageRow): Promise<WarrantyMessageDto> {
    const url = m.attachmentKey
      ? await this.storage.getSignedUrl(m.attachmentKey).catch((err: unknown) => {
          this.logger.warn(
            `No se pudo firmar ${m.attachmentKey}: ${err instanceof Error ? err.message : err}`,
          );
          return null;
        })
      : null;
    return {
      id: m.id,
      kind: m.kind as WarrantyMessageDto['kind'],
      body: m.body,
      tag: (m.tag as WarrantyFileTag | null) ?? null,
      attachmentUrl: url,
      attachmentMime: m.attachmentMime,
      attachmentName: m.attachmentName,
      authorId: m.authorId,
      authorName: m.authorName,
      mentions: m.mentions ?? [],
      createdAt: m.createdAt.toISOString(),
    };
  }
}
