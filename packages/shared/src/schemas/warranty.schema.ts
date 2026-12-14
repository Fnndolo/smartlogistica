import { z } from 'zod';

/**
 * GARANTIAS: el equipo que el cliente trae a la tienda por una falla. Reemplaza
 * la hoja de calculo "GARANTIAS" (un registro por radicado).
 *
 * Ciclo: Recibida -> (estado intermedio, solo si hace falta) -> Cerrada. Los
 * intermedios son "En proveedor" (fijo) y los que agregue el equipo ("En
 * reparacion", "Esperando repuesto"...): no todo se manda al proveedor. Cerrar
 * pide el MOTIVO. "Lista para entregar" se retiro: repetia lo de cerrar.
 */
export const warrantyBuiltinStatusSchema = z.enum(['received', 'at_supplier', 'closed']);
export type WarrantyBuiltinStatus = z.infer<typeof warrantyBuiltinStatusSchema>;

export const WARRANTY_STATUS_LABEL: Record<WarrantyBuiltinStatus, string> = {
  received: 'Recibida',
  at_supplier: 'En proveedor',
  closed: 'Cerrada',
};

/**
 * Estado guardado: la CLAVE de uno fijo ('received', 'at_supplier', 'closed')
 * o el NOMBRE de uno que agrego el equipo ("En reparación"). Como los motivos
 * de cierre: quitar un estado de la lista no deja garantias sin nombre.
 */
export const warrantyStatusSchema = z.string().trim().min(2).max(40);
export type WarrantyStatus = string;

export function isBuiltinStatus(status: string): status is WarrantyBuiltinStatus {
  return Object.prototype.hasOwnProperty.call(WARRANTY_STATUS_LABEL, status);
}

/** En un paso del medio: en proveedor o en uno de los que agrego el equipo. */
export function isIntermediateStatus(status: string | null | undefined): boolean {
  return Boolean(status) && status !== 'received' && status !== 'closed' && status !== 'ready';
}

/**
 * Nombre de un estado: los fijos traducidos, los agregados son su propio
 * nombre, y la actividad vieja conserva "Lista para entregar" (retirado).
 */
export function warrantyStatusLabel(status: string | null | undefined): string {
  if (!status) return '—';
  if (isBuiltinStatus(status)) return WARRANTY_STATUS_LABEL[status];
  return status === 'ready' ? 'Lista para entregar' : status;
}

/** Como va un estado en la URL de la lista (?estado=en-reparacion): sin tildes ni espacios. */
const BUILTIN_STATUS_SLUG: Record<WarrantyBuiltinStatus, string> = {
  received: 'recibida',
  at_supplier: 'proveedor',
  closed: 'cerrada',
};

export function warrantyStatusSlug(status: string): string {
  if (isBuiltinStatus(status)) return BUILTIN_STATUS_SLUG[status];
  return (
    status
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'estado'
  );
}

/**
 * Filtro de estado de la lista, ademas de los estados puntuales: "tramite"
 * (todo lo que no esta cerrado, la vista por defecto) y "todas".
 */
export const WARRANTY_STATUS_FILTER_OPEN = 'tramite';
export const WARRANTY_STATUS_FILTER_ALL = 'todas';

/**
 * A donde se puede pasar: una abierta se cierra o pasa a cualquier estado del
 * medio (y desde uno del medio vuelve a Recibida); una cerrada solo se reabre
 * (eso es de admins, lo exige el API).
 */
export function warrantyCanMove(from: string, to: string): boolean {
  if (from === to) return false;
  if (from === 'closed') return to === 'received';
  return true;
}

/** Un estado del medio para elegir. `id` null = fijo ("En proveedor", no se quita). */
export const warrantyStageOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  id: z.string().nullable(),
});
export type WarrantyStageOption = z.infer<typeof warrantyStageOptionSchema>;

export const createWarrantyStageSchema = z.object({
  label: z.string().trim().min(3, 'Escribe el estado').max(40, 'Máximo 40 caracteres'),
});
export type CreateWarrantyStageInput = z.infer<typeof createWarrantyStageSchema>;

/** Motivos de cierre que trae la plataforma (el equipo agrega los suyos). */
export const warrantyBuiltinResolutionSchema = z.enum([
  'repaired',
  'replaced',
  'refunded',
  'denied',
]);
export type WarrantyBuiltinResolution = z.infer<typeof warrantyBuiltinResolutionSchema>;

export const WARRANTY_RESOLUTION_LABEL: Record<WarrantyBuiltinResolution, string> = {
  repaired: 'Reparada',
  replaced: 'Cambio de equipo',
  refunded: 'Devolución de dinero',
  denied: 'No procede',
};

/**
 * Motivo de cierre guardado: la CLAVE de uno fijo ('repaired'...) o el TEXTO de
 * uno que agrego el equipo ("Nota crédito"). Asi borrar un motivo agregado no
 * deja garantias viejas sin nombre.
 */
export const warrantyResolutionSchema = z.string().trim().min(2).max(60);
export type WarrantyResolution = string;

/** Nombre visible del motivo de cierre (los agregados ya son su propio nombre). */
export function warrantyResolutionLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  return value in WARRANTY_RESOLUTION_LABEL
    ? WARRANTY_RESOLUTION_LABEL[value as WarrantyBuiltinResolution]
    : value;
}

/** Un motivo para elegir al cerrar. `id` null = de los fijos (no se puede quitar). */
export const warrantyResolutionOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  id: z.string().nullable(),
});
export type WarrantyResolutionOption = z.infer<typeof warrantyResolutionOptionSchema>;

export const createWarrantyResolutionSchema = z.object({
  label: z.string().trim().min(2, 'Escribe el motivo').max(60, 'Máximo 60 caracteres'),
});
export type CreateWarrantyResolutionInput = z.infer<typeof createWarrantyResolutionSchema>;

export const warrantyDeviceTypeSchema = z.enum([
  'celular',
  'computador',
  'tablet',
  'accesorio',
  'otro',
]);
export type WarrantyDeviceType = z.infer<typeof warrantyDeviceTypeSchema>;

export const WARRANTY_DEVICE_LABEL: Record<WarrantyDeviceType, string> = {
  celular: 'Celular',
  computador: 'Computador',
  tablet: 'Tablet',
  accesorio: 'Accesorio',
  otro: 'Otro',
};

export const warrantyAccessorySchema = z.enum(['cargador', 'cable', 'estuche', 'caja', 'otro']);
export type WarrantyAccessory = z.infer<typeof warrantyAccessorySchema>;

export const WARRANTY_ACCESSORY_LABEL: Record<WarrantyAccessory, string> = {
  cargador: 'Cargador',
  cable: 'Cable USB',
  estuche: 'Estuche',
  caja: 'Caja',
  otro: 'Otro',
};

/**
 * Para que es un archivo de la conversacion. Reemplaza las columnas sueltas de
 * la hoja (FOTO DE RECEPCION 1-3, VIDEO, SOPORTE DE ENTREGA, SOPORTE DE CIERRE):
 * aqui cada una admite VARIOS archivos.
 */
export const warrantyFileTagSchema = z.enum(['recepcion', 'proveedor', 'cierre']);
export type WarrantyFileTag = z.infer<typeof warrantyFileTagSchema>;

export const WARRANTY_FILE_TAG_LABEL: Record<WarrantyFileTag, string> = {
  recepcion: 'Recepción',
  proveedor: 'Entrega a proveedor',
  cierre: 'Soporte de cierre',
};

/** Fecha sin hora (AAAA-MM-DD): recepcion, compra, entrega al proveedor. */
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha invalida');

/** Texto opcional: vacio = null (el formulario manda "" cuando no se llena). */
const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

export const warrantyInputSchema = z.object({
  receivedAt: dateOnly,
  store: z.string().trim().min(2, 'Elige la tienda').max(80),
  customerName: z.string().trim().min(2, 'Escribe el nombre del cliente').max(120),
  customerDocument: z.string().trim().min(3, 'Escribe el documento').max(30),
  customerPhone: z.string().trim().min(5, 'Escribe el telefono').max(30),
  customerEmail: z
    .string()
    .trim()
    .max(120)
    .nullish()
    .transform((v) => (v ? v : null))
    .refine((v) => v === null || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), 'Correo invalido'),
  city: z.string().trim().min(2, 'Escribe la ciudad').max(80),
  deviceType: warrantyDeviceTypeSchema,
  brand: z.string().trim().min(1, 'Escribe la marca').max(60),
  model: z.string().trim().min(1, 'Escribe la referencia').max(120),
  serial: z.string().trim().min(3, 'Escribe el IMEI o serial').max(60),
  purchaseDate: dateOnly.nullish().transform((v) => v ?? null),
  invoiceNumber: optText(40),
  physicalCondition: z.string().trim().min(2, 'Describe el estado fisico').max(500),
  reason: z.string().trim().min(3, 'Escribe el motivo').max(1000),
  accessories: z.array(warrantyAccessorySchema).max(5).default([]),
  comments: optText(1000),
  assigneeId: z
    .string()
    .max(60)
    .nullish()
    .transform((v) => v ?? null),
  supplier: optText(120),
});
export type WarrantyInput = z.infer<typeof warrantyInputSchema>;

export const createWarrantySchema = warrantyInputSchema;
export type CreateWarrantyInput = z.input<typeof createWarrantySchema>;

export const updateWarrantySchema = warrantyInputSchema.partial();
export type UpdateWarrantyInput = z.input<typeof updateWarrantySchema>;

/**
 * Cambio de estado. Lo que pide cada destino lo valida el API:
 * - at_supplier: proveedor (y fecha de entrega, por defecto hoy).
 * - closed: motivo de cierre + nota de cierre.
 * - received (volvio a la tienda sin resolver, o reabrir): el motivo en la nota.
 * - uno agregado por el equipo ("En reparación"): la nota es opcional.
 */
export const warrantyStatusChangeSchema = z.object({
  to: warrantyStatusSchema,
  supplier: optText(120),
  supplierSentAt: dateOnly.nullish().transform((v) => v ?? null),
  resolution: warrantyResolutionSchema.nullish().transform((v) => v ?? null),
  note: optText(1000),
});
export type WarrantyStatusChangeInput = z.input<typeof warrantyStatusChangeSchema>;

export const warrantySummarySchema = z.object({
  id: z.string(),
  number: z.number().int(),
  /** Clave de un estado fijo o nombre de uno agregado (ver warrantyStatusLabel). */
  status: z.string(),
  /** Motivo de cierre (ver warrantyResolutionLabel). */
  resolution: z.string().nullable(),
  receivedAt: z.string(),
  store: z.string(),
  customerName: z.string(),
  customerDocument: z.string(),
  customerPhone: z.string(),
  city: z.string(),
  deviceType: warrantyDeviceTypeSchema,
  brand: z.string(),
  model: z.string(),
  serial: z.string(),
  reason: z.string(),
  assigneeId: z.string().nullable(),
  assigneeName: z.string().nullable(),
  supplier: z.string().nullable(),
  closedAt: z.string().nullable(),
  updatedAt: z.string(),
  /** Archivos en la conversacion (fotos, videos, soportes). */
  fileCount: z.number().int(),
});
export type WarrantySummary = z.infer<typeof warrantySummarySchema>;

export const warrantyEventSchema = z.object({
  id: z.string(),
  /** 'file_tag': se le cambio la etiqueta a un archivo de la conversacion. */
  type: z.enum(['created', 'status', 'updated', 'file_tag']),
  /** Texto y no enum: la actividad vieja puede traer estados retirados ('ready'). */
  fromStatus: z.string().nullable(),
  toStatus: z.string().nullable(),
  note: z.string().nullable(),
  /**
   * En 'updated': los campos que cambiaron ({ campo: [antes, ahora] }). En
   * 'file_tag': { messageId, file, from, to } (etiquetas; null = General).
   */
  data: z.record(z.unknown()).nullable(),
  actorName: z.string(),
  createdAt: z.string(),
});
export type WarrantyEvent = z.infer<typeof warrantyEventSchema>;

export const warrantyDetailSchema = warrantySummarySchema.extend({
  customerEmail: z.string().nullable(),
  purchaseDate: z.string().nullable(),
  invoiceNumber: z.string().nullable(),
  physicalCondition: z.string(),
  accessories: z.array(warrantyAccessorySchema),
  comments: z.string().nullable(),
  supplierSentAt: z.string().nullable(),
  closureNote: z.string().nullable(),
  createdByName: z.string(),
  createdAt: z.string(),
  events: z.array(warrantyEventSchema),
});
export type WarrantyDetail = z.infer<typeof warrantyDetailSchema>;

export const warrantyMessageSchema = z.object({
  id: z.string(),
  kind: z.enum(['text', 'file', 'system']),
  body: z.string().nullable(),
  tag: warrantyFileTagSchema.nullable(),
  attachmentUrl: z.string().nullable(),
  attachmentMime: z.string().nullable(),
  attachmentName: z.string().nullable(),
  authorId: z.string(),
  authorName: z.string(),
  /** userIds mencionados con @ (como en la conversacion de los pedidos). */
  mentions: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type WarrantyMessage = z.infer<typeof warrantyMessageSchema>;

export const createWarrantyMessageSchema = z.object({
  body: z.string().trim().min(1).max(4000),
  /** userIds mencionados; el server los valida contra el equipo. */
  mentions: z.array(z.string()).max(20).optional(),
  /** SUPER MENCION a todos (@todos): alerta modal + sonido a todo el equipo. */
  mentionAll: z.boolean().optional(),
  /** SUPER MENCION individual (📢@Nombre): la misma alerta, solo a esas personas. */
  superMentions: z.array(z.string()).max(20).optional(),
});
export type CreateWarrantyMessageInput = z.infer<typeof createWarrantyMessageSchema>;

/** Cambiar la etiqueta de un archivo ya enviado (null = General). Queda en la actividad. */
export const updateWarrantyFileTagSchema = z.object({
  tag: warrantyFileTagSchema.nullable(),
});
export type UpdateWarrantyFileTagInput = z.infer<typeof updateWarrantyFileTagSchema>;

/** Valores de un filtro: uno o varios (?store=A&store=B). */
const multi = (max: number) =>
  z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((v) =>
      (v === undefined ? [] : Array.isArray(v) ? v : [v])
        .map((s) => s.trim().slice(0, max))
        .filter(Boolean)
        .slice(0, 40),
    );

/** Sin responsable / sin proveedor, en los filtros de esos campos. */
export const WARRANTY_FILTER_NONE = 'ninguno';

/**
 * Filtros de la lista. `status`: "tramite" (por defecto: lo que no esta
 * cerrado), "todas", o estados puntuales por su slug ("recibida", "proveedor",
 * "en-reparacion", "cerrada"). `from`/`to`: rango de RECEPCION (ISO).
 */
export const listWarrantiesQuerySchema = z.object({
  status: multi(60),
  q: z.string().trim().max(100).optional(),
  from: z.string().trim().max(40).optional(),
  to: z.string().trim().max(40).optional(),
  /** Ids de responsable (o "ninguno"). */
  assignee: multi(60),
  store: multi(80),
  /** Proveedores (o "ninguno"). */
  supplier: multi(120),
  brand: multi(60),
  /** Motivos de cierre (clave fija o texto del agregado). */
  resolution: multi(60),
  /** Orden por fecha de recepcion: por defecto la mas reciente arriba. */
  dir: z.enum(['asc', 'desc']).catch('desc'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListWarrantiesQuery = z.infer<typeof listWarrantiesQuerySchema>;

/** Una opcion de filtro con cuantas garantias tiene. */
export const warrantyFacetOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  count: z.number().int(),
});
export type WarrantyFacetOption = z.infer<typeof warrantyFacetOptionSchema>;

export const warrantyListResponseSchema = z.object({
  items: z.array(warrantySummarySchema),
  total: z.number().int(),
  page: z.number().int(),
  totalPages: z.number().int(),
  /** Cuantas hay en cada estado (con los demas filtros aplicados, no el de estado). */
  counts: z.object({
    received: z.number().int(),
    /** En cualquier estado del medio (proveedor, reparación...). */
    inProgress: z.number().int(),
    closed: z.number().int(),
    /** Abiertas con mas de 15 dias desde que se recibieron. */
    overdue: z.number().int(),
    /**
     * Todos los estados en orden (Recibida, En proveedor, los agregados,
     * Cerrada), aunque esten en 0. `value` = slug para el filtro.
     */
    statuses: z.array(warrantyFacetOptionSchema.extend({ status: z.string() })),
  }),
});
export type WarrantyListResponse = z.infer<typeof warrantyListResponseSchema>;

/** Opciones de los filtros de la lista (lo que de verdad hay en las garantias). */
export const warrantyFacetsSchema = z.object({
  /** value = id del responsable o "ninguno". */
  assignees: z.array(warrantyFacetOptionSchema),
  stores: z.array(warrantyFacetOptionSchema),
  /** value = proveedor o "ninguno". */
  suppliers: z.array(warrantyFacetOptionSchema),
  brands: z.array(warrantyFacetOptionSchema),
  resolutions: z.array(warrantyFacetOptionSchema),
});
export type WarrantyFacets = z.infer<typeof warrantyFacetsSchema>;

/** Valores ya usados, para sugerir al escribir (tiendas, marcas, proveedores...). */
export const warrantySuggestionsSchema = z.object({
  stores: z.array(z.string()),
  brands: z.array(z.string()),
  suppliers: z.array(z.string()),
  cities: z.array(z.string()),
});
export type WarrantySuggestions = z.infer<typeof warrantySuggestionsSchema>;

/**
 * Lo que sale de Alegra para los seleccionables: los PROVEEDORES de las
 * empresas conectadas y una tienda por empresa ("SMART PASTO"...).
 */
export const warrantyAlegraCatalogSchema = z.object({
  suppliers: z.array(z.string()),
  stores: z.array(z.string()),
  /** Cuando se trajeron los proveedores (null = todavia no se han traido). */
  refreshedAt: z.string().nullable(),
});
export type WarrantyAlegraCatalog = z.infer<typeof warrantyAlegraCatalogSchema>;

// === Buscar al cliente por su documento (al radicar) ===

/** Datos del cliente encontrados por su cedula/NIT. */
export const warrantyCustomerSchema = z.object({
  found: z.boolean(),
  /** 'alegra' = contacto de una empresa de Alegra; 'warranty' = garantia anterior. */
  source: z.enum(['alegra', 'warranty']).nullable(),
  /** Empresa de Alegra que lo tenia. */
  company: z.string().nullable(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  city: z.string().nullable(),
});
export type WarrantyCustomer = z.infer<typeof warrantyCustomerSchema>;

/** Una garantia ya radicada para un equipo (para no radicarla dos veces). */
export const warrantyRefSchema = z.object({
  id: z.string(),
  number: z.number().int(),
  status: z.string(),
  /** Sigue en tramite (no esta cerrada). */
  open: z.boolean(),
});
export type WarrantyRef = z.infer<typeof warrantyRefSchema>;

/** ¿Ese IMEI/serial ya tiene garantia? La abierta si hay; si no, la ultima cerrada. */
export const warrantySerialCheckSchema = z.object({
  warranty: warrantyRefSchema.nullable(),
});
export type WarrantySerialCheck = z.infer<typeof warrantySerialCheckSchema>;

/** Un producto de una factura de venta del cliente, listo para llenar la garantia. */
export const warrantyInvoiceItemSchema = z.object({
  key: z.string(),
  name: z.string(),
  quantity: z.number(),
  /** IMEI validos de la linea (dos si el equipo es doble SIM). */
  imeis: z.array(z.string()),
  /** IMEI o serial para la garantia (el primero que se reconozca). */
  serial: z.string().nullable(),
  brand: z.string().nullable(),
  model: z.string(),
  deviceType: warrantyDeviceTypeSchema,
  /** A quien se le COMPRO ese IMEI (indice de facturas de compra de Alegra). */
  supplier: z.string().nullable(),
  supplierBillDate: z.string().nullable(),
  /**
   * Garantia que ya tiene este producto: por IMEI/serial o, si la linea no
   * trae ninguno, por factura y referencia. Abierta = no se puede radicar otra.
   */
  warranty: warrantyRefSchema.nullable(),
});
export type WarrantyInvoiceItem = z.infer<typeof warrantyInvoiceItemSchema>;

export const warrantyInvoiceSchema = z.object({
  id: z.string(),
  number: z.string(),
  /** AAAA-MM-DD */
  date: z.string(),
  company: z.string(),
  /** Tienda que se sugiere para la garantia (la de la empresa que facturo). */
  store: z.string(),
  total: z.number().nullable(),
  items: z.array(warrantyInvoiceItemSchema),
});
export type WarrantyInvoice = z.infer<typeof warrantyInvoiceSchema>;

export const warrantyCustomerInvoicesSchema = z.object({
  customer: warrantyCustomerSchema,
  /** Las facturas del cliente en TODAS las empresas, la mas reciente primero. */
  invoices: z.array(warrantyInvoiceSchema),
  /** Empresas que no respondieron: la lista puede estar incompleta. */
  failedCompanies: z.array(z.string()),
});
export type WarrantyCustomerInvoices = z.infer<typeof warrantyCustomerInvoicesSchema>;
