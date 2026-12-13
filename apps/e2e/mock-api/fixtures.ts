/**
 * Datos de prueba del API simulado. Cada objeto pasa por el esquema zod REAL de
 * @smartlogistica/shared: si el contrato cambia (campo nuevo obligatorio, tipo
 * distinto), el servidor simulado no arranca y las pruebas avisan, en vez de
 * probar contra datos que el API ya no devuelve.
 */
import {
  chatInboxItemSchema,
  memberSummarySchema,
  mentionItemSchema,
  orderDetailSchema,
  orderMessageSchema,
  orderSearchResultSchema,
  orderSummarySchema,
  warehouseSummarySchema,
} from '@smartlogistica/shared';
import type {
  ChatInboxItem,
  MemberSummary,
  MentionItem,
  OrderDetail,
  OrderMessage,
  OrderSearchResult,
  OrderSummary,
  SessionUser,
  WarehouseSummary,
} from '@smartlogistica/shared';

/** Credenciales que acepta el login simulado (no existen en ningun entorno real). */
export const E2E_EMAIL = 'e2e@smartlogistica.test';
export const E2E_PASSWORD = 'clave-de-prueba-e2e';
export const SESSION_COOKIE = 'smartlog_session';
export const SESSION_VALUE = 'sesion-e2e';

const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

export const ME: SessionUser = {
  id: 'u-e2e',
  email: E2E_EMAIL,
  name: 'Prueba E2E',
  activeTenantId: 't-e2e',
  activeTenantSlug: 'tienda-e2e',
  role: 'ADMIN',
};

export const WAREHOUSES: WarehouseSummary[] = [
  warehouseSummarySchema.parse({
    id: 'w-centro',
    name: 'Sede Centro',
    slug: 'centro',
    archived: false,
    invoicePrefix: null,
    orderCount: 1,
    createdAt: ago(60 * 24 * 90),
  }),
];

export const MEMBERS: MemberSummary[] = [
  { userId: ME.id, email: ME.email, name: ME.name, role: 'ADMIN', warehouseIds: [], isYou: true },
  {
    userId: 'u-ana',
    email: 'ana@smartlogistica.test',
    name: 'Ana Torres',
    role: 'OPERATOR',
    warehouseIds: ['w-centro'],
    isYou: false,
  },
].map((m) => memberSummarySchema.parse({ ...m, createdAt: ago(60 * 24 * 30) }));

function order(o: {
  id: string;
  externalId: string;
  customerName: string;
  product: string;
  sku: string;
  price: string;
  warehouseId: string | null;
  minutesAgo: number;
  unreadCount?: number;
}): OrderSummary {
  return orderSummarySchema.parse({
    id: o.id,
    externalId: o.externalId,
    provider: 'vtex',
    accountName: 'tiendae2e',
    customerName: o.customerName,
    customerDocument: '1085000000',
    status: 'ready-for-handling',
    totalValue: o.price,
    currency: 'COP',
    totalUnits: 1,
    items: [{ sku: o.sku, name: o.product, quantity: 1, unitPrice: o.price }],
    warehouseId: o.warehouseId,
    assignedAt: o.warehouseId ? ago(o.minutesAgo - 5) : null,
    hasDevicePhoto: false,
    unreadCount: o.unreadCount ?? 0,
    guideNumber: null,
    shippingState: null,
    shippingStatus: null,
    shippingUpdatedAt: null,
    addressStatus: null,
    confirmedAddress: null,
    addressConfirmedAt: null,
    marketplaceCreatedAt: ago(o.minutesAgo),
    receivedAt: ago(o.minutesAgo),
  });
}

export const ORDERS: OrderSummary[] = [
  order({
    id: 'o-1001',
    externalId: 'E2E-1001-01',
    customerName: 'Laura Gómez',
    product: 'Celular Alfa 128 GB Negro',
    sku: 'ALFA-128',
    price: '1899000',
    warehouseId: null,
    minutesAgo: 30,
    unreadCount: 1,
  }),
  order({
    id: 'o-1002',
    externalId: 'E2E-1002-01',
    customerName: 'Andrés Rojas',
    product: 'Celular Beta 256 GB Azul',
    sku: 'BETA-256',
    price: '2499000',
    warehouseId: 'w-centro',
    minutesAgo: 90,
  }),
  order({
    id: 'o-1003',
    externalId: 'E2E-1003-01',
    customerName: 'Camila Pérez',
    product: 'Audífonos Gamma',
    sku: 'GAMMA-01',
    price: '199000',
    warehouseId: null,
    minutesAgo: 240,
  }),
];

export function detailOf(o: OrderSummary): OrderDetail {
  return orderDetailSchema.parse({
    ...o,
    customerEmail: 'cliente@correo.test',
    customerPhone: '3000000000',
    shippingAddress: 'Calle 1 # 2-3, Barrio Centro',
    updatedAt: o.receivedAt,
  });
}

let seq = 0;
export function message(m: {
  orderId: string;
  authorId: string;
  authorName: string;
  body: string;
  minutesAgo?: number;
  mentions?: string[];
  replyToId?: string | null;
}): OrderMessage {
  seq += 1;
  return orderMessageSchema.parse({
    id: `m-${seq}`,
    orderId: m.orderId,
    authorId: m.authorId,
    authorName: m.authorName,
    kind: 'text',
    body: m.body,
    attachmentUrl: null,
    attachmentMime: null,
    imeis: [],
    mentions: m.mentions ?? [],
    replyToId: m.replyToId ?? null,
    reactions: [],
    createdAt: ago(m.minutesAgo ?? 0),
  });
}

/** Conversacion inicial de cada pedido (el servidor le agrega lo que se envie). */
export function initialMessages(): Map<string, OrderMessage[]> {
  return new Map([
    [
      'o-1001',
      [
        message({
          orderId: 'o-1001',
          authorId: 'u-ana',
          authorName: 'Ana Torres',
          body: 'Hola, ¿ya está lista la factura?',
          minutesAgo: 12,
        }),
        message({
          orderId: 'o-1001',
          authorId: ME.id,
          authorName: ME.name ?? 'Prueba E2E',
          body: 'Ya casi, la subo en un momento',
          minutesAgo: 10,
        }),
      ],
    ],
    [
      'o-1002',
      [
        message({
          orderId: 'o-1002',
          authorId: 'u-ana',
          authorName: 'Ana Torres',
          body: '@Prueba E2E revisa la dirección, por favor',
          minutesAgo: 50,
          mentions: [ME.id],
        }),
      ],
    ],
  ]);
}

const stageOf = (o: OrderSummary) => (o.warehouseId ? 'pending' : 'general');
const warehouseName = (id: string | null) => WAREHOUSES.find((w) => w.id === id)?.name ?? null;

export function chatInbox(messages: Map<string, OrderMessage[]>): ChatInboxItem[] {
  return ORDERS.flatMap((o) => {
    const thread = messages.get(o.id) ?? [];
    const last = thread[thread.length - 1];
    if (!last) return [];
    return [
      chatInboxItemSchema.parse({
        orderId: o.id,
        externalId: o.externalId,
        customerName: o.customerName,
        warehouseId: o.warehouseId,
        warehouseName: warehouseName(o.warehouseId),
        stage: stageOf(o),
        lastAuthor: last.authorName,
        lastBody: last.body ?? '',
        lastAt: last.createdAt,
        lastMine: last.authorId === ME.id,
        unreadCount: o.unreadCount,
        mentioned: last.mentions.includes(ME.id),
      }),
    ];
  });
}

export function mentions(messages: Map<string, OrderMessage[]>): MentionItem[] {
  return ORDERS.flatMap((o) =>
    (messages.get(o.id) ?? [])
      .filter((m) => m.mentions.includes(ME.id))
      .map((m) =>
        mentionItemSchema.parse({
          messageId: m.id,
          orderId: o.id,
          externalId: o.externalId,
          customerName: o.customerName,
          warehouseId: o.warehouseId,
          warehouseName: warehouseName(o.warehouseId),
          stage: stageOf(o),
          author: m.authorName,
          body: m.body ?? '',
          createdAt: m.createdAt,
          unread: true,
        }),
      ),
  );
}

const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

/** Coincide por cliente, N.º o producto, sin importar tildes ni mayusculas. */
export function matches(o: OrderSummary, q: string): boolean {
  const needle = fold(q.trim());
  if (!needle) return true;
  return [o.customerName, o.externalId, ...o.items.map((i) => i.name)].some((v) =>
    fold(v).includes(needle),
  );
}

export function searchResults(q: string): OrderSearchResult[] {
  return ORDERS.filter((o) => matches(o, q)).map((o) =>
    orderSearchResultSchema.parse({
      orderId: o.id,
      externalId: o.externalId,
      customerName: o.customerName,
      customerDocument: o.customerDocument,
      productName: o.items[0]?.name ?? null,
      warehouseId: o.warehouseId,
      warehouseName: warehouseName(o.warehouseId),
      stage: stageOf(o),
      createdAt: o.marketplaceCreatedAt,
    }),
  );
}
