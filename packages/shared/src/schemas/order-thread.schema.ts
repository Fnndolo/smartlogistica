import { z } from 'zod';

import { orderSummarySchema } from './order.schema';

/**
 * Detalle completo de un pedido (pestaña "Detalle" del drawer). Extiende el
 * summary con contacto y direccion de envio (derivada del rawPayload en el server).
 */
export const orderDetailSchema = orderSummarySchema.extend({
  customerEmail: z.string().nullable(),
  customerPhone: z.string().nullable(),
  shippingAddress: z.string().nullable(),
  updatedAt: z.string().datetime(),
});
export type OrderDetail = z.infer<typeof orderDetailSchema>;

// === Conversacion ===

export const orderMessageKindSchema = z.enum([
  'text',
  'imei_photo',
  'serial_photo',
  'document',
  'file', // adjunto normal (foto/video/archivo), sin lectura de IMEI/serial
  'system',
]);
export type OrderMessageKind = z.infer<typeof orderMessageKindSchema>;

/** Resumen de reacciones a un mensaje, agrupadas por emoji. */
export const messageReactionSchema = z.object({
  emoji: z.string(),
  count: z.number().int(),
  /** Si YO reaccione con este emoji (para pintar el chip activo y togglear). */
  mine: z.boolean(),
  /** Nombres de quienes reaccionaron (tooltip). */
  users: z.array(z.string()),
});
export type MessageReaction = z.infer<typeof messageReactionSchema>;

/** Quien borro un mensaje y cuando (chat interno y WhatsApp). */
export const deletedMarkSchema = z.object({
  at: z.string().datetime(),
  byName: z.string(),
});
export type DeletedMark = z.infer<typeof deletedMarkSchema>;

export const orderMessageSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  authorId: z.string(),
  authorName: z.string(),
  kind: orderMessageKindSchema,
  body: z.string().nullable(),
  // Texto que acompaña un adjunto (estilo WhatsApp): viaja EN el mismo mensaje.
  caption: z.string().nullable().default(null),
  attachmentUrl: z.string().nullable(),
  attachmentMime: z.string().nullable(),
  imeis: z.array(z.string()),
  // userIds mencionados con @ (para resaltar y notificar).
  mentions: z.array(z.string()),
  // Id del mensaje citado (responder); el front lo resuelve en la lista cargada.
  replyToId: z.string().nullable(),
  reactions: z.array(messageReactionSchema),
  // Ultima edicion (null = nunca se edito): todos ven "editado"; el historial
  // de versiones solo lo abre el propietario.
  editedAt: z.string().datetime().nullable().default(null),
  /**
   * Mensaje ELIMINADO. Solo le llega al propietario (al resto el mensaje
   * simplemente ya no esta): se pinta en rojo con quien y cuando lo borro.
   */
  deleted: deletedMarkSchema.nullable().default(null),
  createdAt: z.string().datetime(),
});
export type OrderMessage = z.infer<typeof orderMessageSchema>;

/** Editar el texto de un mensaje propio. Mismo tope que al escribirlo. */
export const editOrderMessageSchema = z.object({
  body: z.string().trim().min(1, 'Escribe un mensaje').max(2000),
  mentions: z.array(z.string()).max(20).optional(),
});
export type EditOrderMessageInput = z.infer<typeof editOrderMessageSchema>;

/**
 * Historial de un mensaje editado (solo el propietario), de la version
 * original a la actual. `at` = cuando se escribio ESA version.
 */
export const orderMessageHistorySchema = z.object({
  versions: z.array(
    z.object({
      body: z.string().nullable(),
      at: z.string().datetime(),
      /** Quien escribio esta version (en la original, el autor). */
      byName: z.string(),
    }),
  ),
});
export type OrderMessageHistory = z.infer<typeof orderMessageHistorySchema>;

/**
 * Alerta de SUPER MENCION pendiente para el usuario. `scope`: 'all' = @todos,
 * 'personal' = lo nombraron a EL con 📢. `source`: de la conversacion de un
 * pedido o de una garantia (entonces `orderId` va vacio y `warrantyId` y
 * `externalId` = radicado).
 */
export const superMentionAlertSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  messageId: z.string(),
  externalId: z.string(),
  customerName: z.string(),
  warehouseId: z.string().nullable(),
  stage: z.enum(['general', 'pending', 'invoiced']),
  authorName: z.string(),
  preview: z.string(),
  scope: z.enum(['all', 'personal']).default('all'),
  source: z.enum(['order', 'warranty']).default('order'),
  warrantyId: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
});
export type SuperMentionAlert = z.infer<typeof superMentionAlertSchema>;

export const createOrderMessageSchema = z.object({
  body: z.string().trim().min(1, 'Escribe un mensaje').max(2000),
  // userIds mencionados; el server los valida contra el equipo del workspace.
  mentions: z.array(z.string()).max(20).optional(),
  // Mensaje al que se responde (debe ser del mismo pedido).
  replyToId: z.string().optional(),
  // SUPER MENCION (@todos): alerta modal + sonido a todo el equipo con acceso
  // al pedido. El server calcula los destinatarios.
  mentionAll: z.boolean().optional(),
  // SUPER MENCION individual (📢@Nombre): la misma alerta, solo a esas personas.
  superMentions: z.array(z.string()).max(20).optional(),
});
export type CreateOrderMessageInput = z.infer<typeof createOrderMessageSchema>;

/** Alternar una reaccion (si ya existe la mia con ese emoji, se quita). */
export const toggleReactionSchema = z.object({
  emoji: z.string().trim().min(1).max(16),
});
export type ToggleReactionInput = z.infer<typeof toggleReactionSchema>;

// === Bandeja de no leidos (la campana de notificaciones) ===

/** Un pedido con actividad sin leer para el usuario actual. */
export const inboxItemSchema = z.object({
  orderId: z.string(),
  externalId: z.string(),
  customerName: z.string(),
  warehouseId: z.string().nullable(),
  unreadCount: z.number().int(),
  mentioned: z.boolean(), // true si alguno de los no leidos me menciona
  lastMessageAt: z.string().datetime(),
  preview: z.string(),
  /** Quien escribio el ultimo mensaje ("Ingrid Tatiana"). */
  lastAuthor: z.string(),
});
export type InboxItem = z.infer<typeof inboxItemSchema>;

export const inboxSchema = z.object({
  items: z.array(inboxItemSchema),
  totalUnread: z.number().int(),
  mentions: z.number().int(),
});
export type Inbox = z.infer<typeof inboxSchema>;

// === Menciones (pagina tipo Google Chat) ===

/** Una mencion a mi en el chat de un pedido. */
export const mentionItemSchema = z.object({
  messageId: z.string(),
  orderId: z.string(),
  externalId: z.string(),
  customerName: z.string(),
  warehouseId: z.string().nullable(),
  warehouseName: z.string().nullable(),
  /** 'general' (sin asignar) | 'pending' (por preparar) | 'invoiced' (facturados). */
  stage: z.enum(['general', 'pending', 'invoiced']),
  author: z.string(),
  body: z.string(),
  createdAt: z.string().datetime(),
  unread: z.boolean(),
  /**
   * De donde viene: la conversacion de un pedido o la de una GARANTIA. En una
   * garantia `orderId` va vacio, `warrantyId` la identifica, `externalId` es el
   * radicado y `warehouseName` la tienda.
   */
  source: z.enum(['order', 'warranty']).default('order'),
  warrantyId: z.string().nullable().default(null),
});
export type MentionItem = z.infer<typeof mentionItemSchema>;

/**
 * Una fila de la BANDEJA del chat interno: un pedido en el que participo —
 * porque escribi en el o porque me mencionaron — con su ULTIMO mensaje.
 *
 * No es lo mismo que una mencion: alli cada fila es un mensaje suelto; aqui
 * cada fila es una CONVERSACION, con lo ultimo que se dijo, venga de quien
 * venga. Por eso se ordena por `lastAt` y no por cuando me nombraron.
 */
export const chatInboxItemSchema = z.object({
  orderId: z.string(),
  externalId: z.string(),
  customerName: z.string(),
  warehouseId: z.string().nullable(),
  warehouseName: z.string().nullable(),
  /** 'general' (sin asignar) | 'pending' (por preparar) | 'invoiced'. */
  stage: z.enum(['general', 'pending', 'invoiced']),
  lastAuthor: z.string(),
  lastBody: z.string(),
  lastAt: z.string().datetime(),
  /** true = ese ultimo mensaje lo escribi yo (la fila lo marca con "Tú:"). */
  lastMine: z.boolean(),
  unreadCount: z.number().int().min(0),
  /** true = entre lo que no he leido hay una mencion a mi. */
  mentioned: z.boolean(),
});
export type ChatInboxItem = z.infer<typeof chatInboxItemSchema>;

// === Busqueda global (pedidos en generales y todas las sedes) ===

export const orderSearchResultSchema = z.object({
  orderId: z.string(),
  externalId: z.string(),
  customerName: z.string(),
  customerDocument: z.string().nullable(),
  productName: z.string().nullable(),
  warehouseId: z.string().nullable(),
  warehouseName: z.string().nullable(),
  stage: z.enum(['general', 'pending', 'invoiced']),
  createdAt: z.string().datetime(),
});
export type OrderSearchResult = z.infer<typeof orderSearchResultSchema>;

// === Actividad ===

export const orderEventSchema = z.object({
  id: z.string(),
  type: z.string(),
  actorName: z.string().nullable(),
  data: z.record(z.unknown()),
  createdAt: z.string().datetime(),
});
export type OrderEvent = z.infer<typeof orderEventSchema>;
