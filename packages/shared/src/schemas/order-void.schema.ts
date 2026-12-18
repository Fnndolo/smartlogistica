import { z } from 'zod';

/**
 * ANULADOS: una venta que hay que anular, en DOS pasos.
 *
 * 1. Quien factura MARCA el pedido como anulado, con el motivo. No toca
 *    Alegra: el pedido sale de Por preparar / Facturados y queda en la lista de
 *    Anulados, para que contabilidad sepa que factura anular (antes no quedaba
 *    registro y el contador no se enteraba).
 * 2. Contabilidad (el propietario, o quien el autorice en Equipo) lo anula DE
 *    VERDAD en Alegra desde Anulados: la factura y los pagos que la cobraron.
 *
 * La lista distingue siempre las que ya estan anuladas en Alegra de las que
 * no. Antes del paso 2 la marca se puede deshacer (Restaurar).
 */

/** Permiso de la membresia para el paso 2. El propietario lo tiene siempre. */
export const PERMISSION_VOID_INVOICES = 'invoices.void';

export const requestOrderVoidSchema = z.object({
  /** Por que se anula: lo lee el contador. */
  reason: z
    .string()
    .trim()
    .min(3, 'Escribe el motivo (mínimo 3 caracteres)')
    .max(500, 'Máximo 500 caracteres'),
});
export type RequestOrderVoidInput = z.infer<typeof requestOrderVoidSchema>;

/** La marca de anulado de un pedido (null en el pedido = no esta anulado). */
export const orderVoidInfoSchema = z.object({
  requestedAt: z.string().datetime(),
  requestedById: z.string().nullable(),
  requestedByName: z.string().nullable(),
  reason: z.string(),
  /** Cuando se anulo DE VERDAD en Alegra. null = falta (lo hace contabilidad). */
  alegraVoidedAt: z.string().datetime().nullable(),
  alegraVoidedByName: z.string().nullable(),
  /** Ultimo intento fallido de anular en Alegra (se limpia al lograrlo). */
  alegraError: z.string().nullable(),
});
export type OrderVoidInfo = z.infer<typeof orderVoidInfoSchema>;

/** Vistas de Anulados: lo que falta anular en Alegra, lo ya anulado, o todo. */
export const voidedOrdersViewSchema = z.enum(['pendientes', 'anuladas', 'todas']);
export type VoidedOrdersView = z.infer<typeof voidedOrdersViewSchema>;

export const listVoidedOrdersQuerySchema = z.object({
  vista: voidedOrdersViewSchema.catch('pendientes'),
  /** Busca por Nº de pedido, cliente, Nº de factura o motivo. */
  q: z.string().trim().max(120).optional(),
  warehouse: z.string().trim().max(60).optional(),
  page: z.coerce.number().int().min(1).max(10_000).catch(1),
});
export type ListVoidedOrdersQuery = z.infer<typeof listVoidedOrdersQuerySchema>;

export const voidedOrderRowSchema = z.object({
  orderId: z.string(),
  externalId: z.string(),
  provider: z.string(),
  customerName: z.string(),
  customerDocument: z.string().nullable(),
  warehouseId: z.string().nullable(),
  warehouseName: z.string().nullable(),
  /** Producto principal del pedido (para reconocerlo de un vistazo). */
  product: z.string().nullable(),
  /** La factura de Alegra a anular. null = el evento no se encontro (raro). */
  invoice: z.object({ id: z.string(), number: z.string(), total: z.string() }).nullable(),
  void: orderVoidInfoSchema,
});
export type VoidedOrderRow = z.infer<typeof voidedOrderRowSchema>;

export const voidedOrdersResponseSchema = z.object({
  items: z.array(voidedOrderRowSchema),
  /** Conteos de las pestañas (con la busqueda y la sede aplicadas). */
  counts: z.object({ pending: z.number().int(), voided: z.number().int() }),
  /** ¿Quien consulta puede anular en Alegra? (el boton solo sale si si). */
  canVoid: z.boolean(),
  page: z.number().int(),
  totalPages: z.number().int(),
  total: z.number().int(),
});
export type VoidedOrdersResponse = z.infer<typeof voidedOrdersResponseSchema>;

/** Resultado de anular en Alegra (para el aviso). */
export const alegraVoidResultSchema = z.object({
  invoiceNumber: z.string(),
  /** Ya estaba anulada en Alegra (alguien lo hizo a mano): solo se registro. */
  alreadyVoid: z.boolean(),
  /** Pagos anulados junto con la factura. */
  payments: z.array(
    z.object({ id: z.string(), number: z.string().nullable(), amount: z.string() }),
  ),
});
export type AlegraVoidResult = z.infer<typeof alegraVoidResultSchema>;
