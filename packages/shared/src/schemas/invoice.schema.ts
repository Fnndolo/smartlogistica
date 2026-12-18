import { z } from 'zod';

import { orderVoidInfoSchema } from './order-void.schema';

/** Item del catalogo de Alegra (para el selector manual de producto). */
export const alegraItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  price: z.string().nullable(),
  reference: z.string().nullable(),
});
export type AlegraItem = z.infer<typeof alegraItemSchema>;

/** Vendedor guardado en Alegra (catalogo /sellers de la cuenta de la sede). */
export const alegraSellerSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type AlegraSeller = z.infer<typeof alegraSellerSchema>;

/**
 * Eleccion de vendedor del USUARIO actual en una sede: sus facturas salen con
 * ese seller de Alegra. null = facturar sin vendedor.
 */
export const saveSellerPrefSchema = z.object({ seller: alegraSellerSchema.nullable() });
export type SaveSellerPrefInput = z.infer<typeof saveSellerPrefSchema>;

/**
 * AVISO de la IA (experta en celulares): el producto de una linea no
 * corresponde al del PEDIDO (modelo/almacenamiento/RAM, o un accesorio que el
 * pedido no trae).
 */
export const invoiceMismatchSchema = z.object({
  /** Producto del pedido mas parecido, textual. */
  expected: z.string(),
  /** Lo que se va a facturar (nombre del producto de Alegra). */
  found: z.string(),
  note: z.string(),
});
export type InvoiceMismatch = z.infer<typeof invoiceMismatchSchema>;

/**
 * AVISO de la IA: la factura NO trae todo el pedido. Tipico de los combos
 * ("celular + reloj"): se factura el equipo y se olvida el accesorio.
 */
export const invoiceIncompleteSchema = z.object({
  /** Lo que falta facturar, tal como lo dice el pedido ("Reloj Smart Watch"). */
  missing: z.array(z.string()),
  note: z.string(),
});
export type InvoiceIncomplete = z.infer<typeof invoiceIncompleteSchema>;

/**
 * Avisos de una factura antes de emitirla. Si hay alguno, el API NO factura
 * hasta que se confirme (el modal de 5 s); confirmarlo deja el rastro en el
 * pedido y en Registros.
 */
export const invoiceWarningsSchema = z.object({
  mismatches: z.array(invoiceMismatchSchema),
  incomplete: invoiceIncompleteSchema.nullable(),
  /** Huella de ESTOS avisos: se devuelve al confirmar. Si al facturar los
   *  avisos ya son otros, se vuelve a preguntar en vez de facturar a ciegas. */
  token: z.string(),
});
export type InvoiceWarnings = z.infer<typeof invoiceWarningsSchema>;

/** `code` del 409 que pide confirmar los avisos (trae `warnings`). */
export const INVOICE_WARNINGS_CODE = 'INVOICE_WARNINGS';

/**
 * Una linea del preview = UNA foto (un celular).
 *
 * `codes` trae SOLO EL IMEI 1, aunque la foto de un dual-SIM tenga dos: el
 * negocio factura con el primero. Es lo que se ve en el panel y lo que acaba,
 * tal cual y sin ningun texto alrededor, en la descripcion de la factura.
 */
export const invoiceLinePreviewSchema = z.object({
  codes: z.array(z.string()),
  itemId: z.string().nullable(),
  productName: z.string().nullable(),
  suggestedPrice: z.string().nullable(),
  // Cantidad sugerida (los pedidos MONTADOS a mano pueden traer mas de 1 unidad
  // del producto elegido; las lineas por foto siempre son 1).
  quantity: z.number().int().min(1).default(1),
  matched: z.boolean(),
  // AVISO de la IA (experta en celulares): el producto de la COMPRA no
  // corresponde al del PEDIDO (modelo/almacenamiento/RAM). Facturar igual pide
  // confirmarlo. null = coincide o no se pudo verificar.
  mismatch: invoiceMismatchSchema.nullable().default(null),
});
export type InvoiceLinePreview = z.infer<typeof invoiceLinePreviewSchema>;

/** Factura ya emitida para este pedido (si existe): bloquea volver a facturar. */
export const existingInvoiceSchema = z.object({
  id: z.string(),
  number: z.string(),
  status: z.string(),
  total: z.string(),
  createdAt: z.string(),
});
export type ExistingInvoice = z.infer<typeof existingInvoiceSchema>;

/** Preview de factura: cliente completo (del pedido) + una linea por foto. */
/**
 * CLIENTE FIJO de Alegra de una sede: si esta configurado, todas las facturas
 * de esa sede se emiten en Alegra a su nombre (es lo contable). El comprador no
 * cambia en ningun otro sitio: la guia, el chat y el documento que se le envia
 * siguen siendo suyos.
 */
export const alegraFixedClientSchema = z.object({
  id: z.string(),
  name: z.string(),
  identification: z.string().nullable().default(null),
});
export type AlegraFixedClient = z.infer<typeof alegraFixedClientSchema>;

/** Un contacto de Alegra en el buscador del cliente fijo. */
export const alegraContactSchema = z.object({
  id: z.string(),
  name: z.string(),
  identification: z.string().nullable().default(null),
});
export type AlegraContact = z.infer<typeof alegraContactSchema>;

/** Fijar (o quitar, con null) el cliente al que factura una sede. */
export const setAlegraFixedClientSchema = z.object({
  client: alegraFixedClientSchema.nullable(),
});
export type SetAlegraFixedClientInput = z.infer<typeof setAlegraFixedClientSchema>;

/**
 * BODEGA de Alegra de una sede: de que bodega salen los productos que factura.
 *
 * Varias sedes pueden compartir una misma empresa de Alegra con bodegas
 * distintas (PEDIDOS PEREIRA factura en la empresa de Pasto, desde "Bodega
 * Pereira"). Sin esto la factura no lleva bodega y Alegra usa la
 * predeterminada: un producto que solo existe en otra bodega se rechaza
 * ("No se encontró el ítem ... en la bodega", code 3095) y uno que existe en
 * las dos se descuenta del inventario de OTRA sede sin que nadie lo note.
 * null = la predeterminada de la empresa, que es lo de antes.
 */
export const alegraBodegaSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
});
export type AlegraBodega = z.infer<typeof alegraBodegaSchema>;

/** Una bodega de la empresa de Alegra, para el selector de la sede. */
export const alegraBodegaOptionSchema = alegraBodegaSchema.extend({
  isDefault: z.boolean(),
});
export type AlegraBodegaOption = z.infer<typeof alegraBodegaOptionSchema>;

/** Fijar (o quitar, con null) la bodega desde la que factura una sede. */
export const setAlegraBodegaSchema = z.object({
  bodega: alegraBodegaSchema.nullable(),
});
export type SetAlegraBodegaInput = z.infer<typeof setAlegraBodegaSchema>;

export const invoicePreviewSchema = z.object({
  client: z.object({
    name: z.string(),
    identification: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    address: z.string().nullable(),
  }),
  lines: z.array(invoiceLinePreviewSchema),
  /** Cliente FIJO de la sede (null = se factura al comprador, lo de siempre).
   *  Se muestra en el panel para que nadie se lleve la sorpresa: la factura
   *  contable sale a su nombre, el documento del chat al del comprador. */
  billedTo: alegraFixedClientSchema.nullable().default(null),
  // Si el pedido ya se facturo, aqui va la factura -> el front no deja re-facturar.
  invoice: existingInvoiceSchema.nullable(),
  /** El pedido ya quedo CERRADO: facturado en VTEX o, si es montado a mano,
   *  completo. Con el modulo de guias apagado el cierre sale al facturar, y si
   *  fallo (VTEX caido) el panel ofrece reintentarlo desde aqui. */
  closed: z.boolean().default(false),
  /** AVISO de la IA para las lineas de las FOTOS: falta facturar parte del
   *  pedido (p. ej. el reloj del combo). null = completo o no se pudo revisar. */
  incomplete: invoiceIncompleteSchema.nullable().default(null),
  /** El pedido esta marcado como ANULADO (null = no). El panel de la factura
   *  muestra el estado y, si aun no se anulo en Alegra, deja restaurarlo. */
  void: orderVoidInfoSchema.nullable().default(null),
});
export type InvoicePreview = z.infer<typeof invoicePreviewSchema>;

/** Linea a facturar (ya revisada/corregida por el usuario). */
export const createInvoiceLineSchema = z.object({
  itemId: z.string().min(1, 'Falta el producto'),
  /** Nombre del producto de Alegra que se ve en el panel: con el se revisa,
   *  antes de facturar, que el producto sea el del pedido y que no falte nada. */
  name: z.string().trim().max(300).optional(),
  description: z.string().max(500).optional(),
  price: z.number().nonnegative(),
  quantity: z.number().int().min(1).default(1),
});
export type CreateInvoiceLine = z.infer<typeof createInvoiceLineSchema>;

/**
 * Cuenta de banco de Alegra (para elegir el medio de pago en pedidos montados
 * a mano). Solo id + nombre — nunca saldos ni datos sensibles.
 */
export const alegraPaymentAccountSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type AlegraPaymentAccount = z.infer<typeof alegraPaymentAccountSchema>;

/** Medios de pago que acepta Alegra al registrar un pago de factura. */
export const invoicePaymentMethodSchema = z.enum(['transfer', 'cash', 'debit-card', 'credit-card']);
export type InvoicePaymentMethod = z.infer<typeof invoicePaymentMethodSchema>;

/**
 * Un pago de la factura (pedidos MONTADOS a mano): cuenta de Alegra + valor.
 * Como en Alegra, se pueden registrar hasta 3 distintos; si la suma no llega al
 * total, la factura queda ABIERTA por el resto (p. ej. recaudo contraentrega).
 */
export const invoicePaymentSchema = z.object({
  accountId: z.string().min(1, 'Falta la cuenta'),
  amount: z.number().positive('Valor invalido'),
  method: invoicePaymentMethodSchema.default('transfer'),
});
export type InvoicePaymentInput = z.infer<typeof invoicePaymentSchema>;

export const createInvoiceSchema = z.object({
  lines: z.array(createInvoiceLineSchema).min(1, 'Agrega al menos un producto').max(50),
  // SOLO pedidos montados a mano: pagos elegidos (los VTEX siguen saliendo
  // pagados con la cuenta MARKETPLACE ADDI, como siempre).
  payments: z.array(invoicePaymentSchema).max(3, 'Maximo 3 pagos').optional(),
  /**
   * Avisos de la IA (producto distinto / pedido incompleto) que el usuario leyo
   * y decidio facturar igual: el `token` del 409 que los mostro.
   * null = aun no ha visto ninguno (el panel siempre lo manda: el API revisa).
   * Ausente = panel viejo (antes de existir el control): se factura sin el.
   */
  acknowledgedWarnings: z.string().max(100).nullable().optional(),
});
export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;

/** Resultado de emitir la factura en Alegra. */
export const invoiceResultSchema = z.object({
  id: z.string(),
  number: z.string(),
  status: z.string(),
  total: z.string(),
  balance: z.string(),
});
export type InvoiceResult = z.infer<typeof invoiceResultSchema>;
