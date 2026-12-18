import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { isAxiosError } from 'axios';
import type {
  InvoiceIncomplete,
  InvoiceMismatch,
  InvoiceWarnings,
  AlegraItem,
  AlegraPaymentAccount,
  AssignOrdersInput,
  CatalogMatch,
  CreateInvoiceInput,
  CoordinadoraCity,
  CreateGuideInput,
  CreateSkydropxGuideInput,
  SkydropxQuoteInput,
  SkydropxQuoteResponse,
  CreateDeliverySupportInput,
  CreateInvoiceLine,
  CreateManualOrderInput,
  CreateOrderMessageInput,
  EditOrderMessageInput,
  OrderMessageHistory,
  DevicePhotoKind,
  DevicePhotoResponse,
  ExistingInvoice,
  Guide,
  ShipmentVia,
  GuidePreview,
  GuideTracking,
  InvoicePreview,
  InvoiceResult,
  ListOrdersQuery,
  ListOrdersResponse,
  OrderDetail,
  OrderEvent as OrderEventDto,
  OrderMessage as OrderMessageDto,
  OrderAccount,
  OrderSummary,
  OrdersDashboard,
  OrdersPulse,
  SuperMentionAlert as SuperMentionAlertDto,
  ProcessAllInput,
  ProcessAllResult,
  Inbox,
  InboxItem,
  ChatInboxItem,
  MentionItem,
  OrderSearchResult,
  AlegraVoidResult,
  ListVoidedOrdersQuery,
  OrderVoidInfo,
  VoidedOrderRow,
  VoidedOrdersResponse,
} from '@smartlogistica/shared';
import {
  DELIVERY_COURIER,
  DELIVERY_SUPPORT_PREFIX,
  GUIDE_CHANNEL_LABEL,
  guidesEnabledFor,
  guidesEnabledForOrder,
  INVOICE_WARNINGS_CODE,
  type MarketplaceProvider,
} from '@smartlogistica/shared';
import { PDFDocument } from 'pdf-lib';

import { Prisma } from '.prisma/tenant-client';
import type { PrismaClient } from '.prisma/tenant-client';

import {
  canManageOrders,
  canSeeAudit,
  canTransferOrders,
  canVoidInAlegra,
  isAdmin,
} from '../../common/rbac';
import type { AuthContext } from '../../common/types/authenticated-request';
import { SharedQueries } from '../../common/shared-queries';
import { getTenantContext } from '../../infrastructure/tenant-context';
import { ControlPlaneService } from '../../infrastructure/prisma/control-plane.service';
import { PushService } from '../../infrastructure/push/push.service';
import { RealtimeService } from '../../infrastructure/realtime/realtime.service';
import { CatalogService } from '../../infrastructure/catalog/catalog.service';
import { StorageService } from '../../infrastructure/storage/storage.service';
import { AiConnectionService } from '../ai/ai-connection.service';
import { actorOf, AuditService } from '../audit/audit.service';
import { type ImageMime } from '../ai/ai-vision-client.service';
import { AddiLbaService } from '../marketplaces/addi/addi-lba.service';
import { AlegraService, type InvoiceClient } from '../marketplaces/alegra/alegra.service';
import { ExternalCertificateService } from '../marketplaces/alegra/external-certificate.service';
import { WarrantyService } from '../marketplaces/alegra/warranty.service';
import {
  CoordinadoraService,
  postalCodeByCity,
} from '../marketplaces/coordinadora/coordinadora.service';
import { postalCodeForCity, postalCodeForDane } from '../marketplaces/skydropx/co-postal';
import type { RastreoResult } from '../marketplaces/coordinadora/coordinadora-client.service';
import { MktDocumentService } from '../marketplaces/vtex/mkt-document.service';
import { VtexClient } from '../marketplaces/vtex/vtex-client.service';
import { DispatchRelationService } from '../marketplaces/skydropx/dispatch-relation.service';
import { SkydropxService } from '../marketplaces/skydropx/skydropx.service';
import { waCanReachCustomers } from '../whatsapp/wa-shared';
import { WaUpsellService } from '../whatsapp/wa-upsell.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { WarehousesService } from '../warehouses/warehouses.service';
import { DeliverySupportService } from './delivery-support.service';
import { loadGuideModule } from './guide-module.store';
import { loadPlatforms } from './platforms.store';

const IMAGE_EXT: Record<ImageMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/**
 * Eventos que marcan un pedido como FINALIZADO (pasa a "Facturados" de la sede):
 * - vtex_invoiced: cerrado en VTEX (guia + MKT + factura VTEX), pedidos de marketplace.
 * - manual_completed: pedido MONTADO a mano completado (factura + guia; sin VTEX ni MKT).
 */
const FINALIZED_EVENTS = ['vtex_invoiced', 'manual_completed'];

/**
 * Actividad que deja una factura emitida IGNORANDO un aviso de la IA (el
 * usuario leyo el modal y facturo igual). Registros los filtra aparte.
 */
const IGNORED_MISMATCH_EVENT = 'invoiced_product_mismatch';
const IGNORED_INCOMPLETE_EVENT = 'invoiced_incomplete';

/** Tope de espera de la IA al revisar una factura: facturar nunca se cuelga por ella. */
const INVOICE_CHECK_TIMEOUT_MS = 10_000;

/** Tope de veredictos de la IA guardados en memoria (al pasarse se va el mas viejo). */
const VERDICT_CACHE_MAX = 5_000;

/**
 * El nombre de un producto del pedido es un COMBO ("CELULAR X + RELOJ SMART
 * WATCH"): trae accesorios que van en su propia linea de la factura. El "+"
 * pegado ("PRO+") es parte del modelo, no un combo.
 */
const COMBO_RE = /\s\+\s*\S|\b(combo|obsequio|regalo|incluye)\b/i;

/** Nombre comparable: sin tildes, mayusculas y espacios simples. */
function normName(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
}

/** `p` o, si falla o tarda mas de `ms`, `fallback` (lo que llegue tarde se ignora). */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Map con tope: guardar uno nuevo con el Map lleno saca el mas viejo. */
function cacheSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= VERDICT_CACHE_MAX) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}

/** Huella de unos avisos: confirmar exige que sean ESTOS (si cambian, se re-pregunta). */
function warningsToken(
  mismatches: InvoiceMismatch[],
  incomplete: InvoiceIncomplete | null,
): string {
  const body = JSON.stringify({
    m: mismatches.map((m) => [m.expected, m.found, m.note]),
    i: incomplete ? [incomplete.missing, incomplete.note] : null,
  });
  return createHash('sha256').update(body).digest('hex').slice(0, 24);
}

/**
 * Tope de vida de una bandeja guardada (Chats / Menciones). Un mensaje nuevo
 * la descarta al instante para quienes participan en ese pedido; lo que no
 * avisa (pedido movido de sede o cerrado) se ve, como mucho, a este plazo.
 */
const CHAT_FEED_TTL_MS = 30_000;

/** Eventos que cambian pedidos: invalidan las lecturas compartidas (lista, conteos, pulso). */
const ORDER_CHANGE_EVENTS = new Set(['orders.refresh', 'order.upserted', 'order.removed']);
/** Vida de una lectura compartida aunque no llegue ningun evento. */
const SHARED_READ_TTL_MS = 5_000;

type OrderWithItems = Prisma.OrderGetPayload<{ include: { items: true } }>;
type OrderMessageRow = Prisma.OrderMessageGetPayload<Record<string, never>>;
type OrderEventRow = Prisma.OrderEventGetPayload<Record<string, never>>;
type MessageReactionRow = Prisma.MessageReactionGetPayload<Record<string, never>>;

/** Copia de un mensaje borrado del chat, tal como queda en la bitacora. */
interface DeletedMessageSnapshot {
  id: string;
  kind: string;
  authorId: string | null;
  authorName: string | null;
  body: string | null;
  caption: string | null;
  attachmentKey: string | null;
  attachmentMime: string | null;
  imeis: string[];
  mentions: string[];
  replyToId: string | null;
  editedAt: string | null;
  createdAt: string;
}

/** Texto del aviso de un adjunto sin pie de foto ("📷 Foto", "🎥 Video"...). */
function attachmentLabel(mime: string, name: string): string {
  if (mime.startsWith('image/')) return '📷 Foto';
  if (mime.startsWith('video/')) return '🎥 Video';
  if (mime.startsWith('audio/')) return '🎤 Audio';
  return `📎 ${name}`;
}

/** Nombre visible del usuario para chat/actividad (cae al correo si no tiene). */
function displayName(auth: AuthContext): string {
  return auth.name?.trim() || auth.email;
}

/** Filas de reaccion -> resumen por emoji (conteo, si el viewer reacciono, quienes). */
function groupReactions(
  rows: MessageReactionRow[],
  viewerId: string | undefined,
): OrderMessageDto['reactions'] {
  if (rows.length === 0) return [];
  const byEmoji = new Map<string, { count: number; mine: boolean; users: string[] }>();
  for (const r of rows) {
    const g = byEmoji.get(r.emoji) ?? { count: 0, mine: false, users: [] };
    g.count += 1;
    if (r.userId === viewerId) g.mine = true;
    if (g.users.length < 12) g.users.push(r.userName);
    byEmoji.set(r.emoji, g);
  }
  return [...byEmoji.entries()].map(([emoji, g]) => ({ emoji, ...g }));
}

/**
 * Arranque del dia de HOY en horario de Colombia (GMT-5, sin DST) expresado en
 * UTC. Lo usan el pulso de generales y el Resumen: "hoy" tiene que significar
 * lo mismo en las dos pantallas.
 */
function startOfTodayBogota(now = new Date()): Date {
  const bogota = new Date(now.getTime() - 5 * 3_600_000);
  return new Date(
    Date.UTC(bogota.getUTCFullYear(), bogota.getUTCMonth(), bogota.getUTCDate(), 5, 0, 0),
  );
}

/** No leidos de un pedido: total + si me mencionan + ultimo mensaje (preview). */
interface UnreadInfo {
  count: number;
  mentioned: boolean;
  lastAt: Date;
  preview: string;
  lastAuthor: string;
}

@Injectable()
export class OrdersService implements OnModuleInit {
  private readonly logger = new Logger(OrdersService.name);

  /**
   * Candado en memoria contra dobles operaciones: dos clicks seguidos a
   * "Facturar" (o dos pestañas) creaban DOS facturas porque ambas requests
   * pasaban el chequeo de existingInvoice antes de que la primera terminara.
   */
  private readonly opLocks = new Set<string>();
  // Veredictos de la IA "producto a facturar vs pedido" (por linea, evita
  // re-pagar el LLM en cada refetch del preview). null = coincide.
  private readonly productMatchCache = new Map<string, InvoiceMismatch | null>();
  // Veredictos de la IA "¿la factura trae todo el pedido?" (por pedido + las
  // lineas exactas). null = completa. El preview lo calienta: al facturar con
  // las mismas lineas la respuesta es inmediata.
  private readonly completenessCache = new Map<string, InvoiceIncomplete | null>();
  /**
   * Bandejas de Chats y Menciones por usuario. Las pide CADA pestaña abierta
   * (el numerito del menu) con cada evento en vivo, y cada una recorre el chat
   * entero (~0,4 s): una rafaga de eventos de WhatsApp por todas las pestañas
   * saturo la base y freno la plataforma entera. Las pestañas del mismo usuario
   * comparten la consulta, y el resultado vale hasta que el chat cambia de
   * verdad o el usuario lee.
   *
   * Un mensaje nuevo solo descarta las bandejas de los que participan en ESE
   * pedido (el evento trae `feedUserIds`): descartarlas todas hacia que cada
   * usuario conectado la recalculara a la vez con cada mensaje. Una edicion o
   * un borrado, que son raros, suben la generacion del tenant (todas).
   */
  private readonly feedCache = new Map<
    string,
    { gen: number; at: number; value: Promise<unknown> }
  >();
  private readonly feedGen = new Map<string, number>();
  /** Lista, conteo, pulso y estadisticas: iguales para todas las pestañas que piden lo mismo. */
  private readonly sharedReads = new SharedQueries(SHARED_READ_TTL_MS);

  onModuleInit(): void {
    this.realtime.subscribeAll((tenantId, event) => {
      if (ORDER_CHANGE_EVENTS.has(event.kind)) this.sharedReads.bump(tenantId);
      if (event.kind === 'chat.message' && Array.isArray(event.feedUserIds)) {
        for (const userId of event.feedUserIds) this.dropFeedsOf(tenantId, String(userId));
      } else if (event.kind === 'chat.message' || event.kind === 'chat.edit') {
        this.bumpFeeds(tenantId);
      }
    });
  }

  private bumpFeeds(tenantId: string): void {
    this.feedGen.set(tenantId, (this.feedGen.get(tenantId) ?? 0) + 1);
  }

  private dropFeedsOf(tenantId: string, userId: string): void {
    this.feedCache.delete(`${tenantId}:${userId}:chats`);
    this.feedCache.delete(`${tenantId}:${userId}:mentions`);
  }

  private cachedFeed<T>(name: string, auth: AuthContext, load: () => Promise<T>): Promise<T> {
    const { tenantId } = getTenantContext();
    const key = `${tenantId}:${auth.userId}:${name}`;
    const gen = this.feedGen.get(tenantId) ?? 0;
    const hit = this.feedCache.get(key);
    if (hit && hit.gen === gen && Date.now() - hit.at < CHAT_FEED_TTL_MS) {
      return hit.value as Promise<T>;
    }
    const value = load();
    this.feedCache.set(key, { gen, at: Date.now(), value });
    // Un fallo no se queda guardado: la siguiente peticion reintenta.
    value.catch(() => {
      if (this.feedCache.get(key)?.value === value) this.feedCache.delete(key);
    });
    return value;
  }

  /** Leer un hilo cambia los no leidos de ESE usuario: sus bandejas se recalculan. */
  private dropFeeds(userId: string): void {
    this.dropFeedsOf(getTenantContext().tenantId, userId);
  }

  private acquireLock(key: string, busyMessage: string): void {
    if (this.opLocks.has(key)) throw new ConflictException(busyMessage);
    this.opLocks.add(key);
  }

  /**
   * ¿Se generan guias para los pedidos de este canal (vtex, manual...)? Se
   * apaga POR CANAL en Ajustes › Envios; por defecto, si.
   */
  private async guidesEnabled(provider: string): Promise<boolean> {
    return guidesEnabledFor(await loadGuideModule(), provider);
  }

  /**
   * ¿Este PEDIDO genera guia propia? Lo del canal, salvo que ya traiga la guia
   * de ADDI: ese se despacha con ella y se cierra al facturar (aunque las
   * guias del canal esten encendidas). Ver guidesEnabledForOrder en shared.
   */
  private async guidesEnabledForOrder(order: {
    provider: string;
    addiGuide?: string | null;
  }): Promise<boolean> {
    return guidesEnabledForOrder(await loadGuideModule(), order);
  }

  /**
   * Con las guias APAGADAS para el canal del pedido (o si el pedido ya trae la
   * guia de Addi) no se emite ningun envio:
   * ni Coordinadora, ni Skydropx, ni soporte de domicilio, ni "Hacer todo". El
   * front ya no los ofrece; esto ataja una pestaña que quedo abierta de antes.
   * Si el pedido no existe, no decide aqui: lo rechaza la carga de siempre.
   */
  private async assertGuidesEnabled(orderId: string): Promise<void> {
    const row = await getTenantContext().prisma.order.findUnique({
      where: { id: orderId },
      select: { provider: true, addiGuide: true },
    });
    if (!row || (await this.guidesEnabledForOrder(row))) return;
    if (row.provider === 'vtex' && row.addiGuide) {
      throw new BadRequestException(
        `Este pedido ya tiene la guía de Addi ${row.addiGuide}: se despacha con esa (el rótulo está en la conversación) y al facturar se cierra solo en VTEX.`,
      );
    }
    throw new BadRequestException(
      `Las guías están apagadas para los pedidos de ${GUIDE_CHANNEL_LABEL[row.provider as MarketplaceProvider] ?? row.provider}: al facturar, el pedido se cierra solo. Para generar guías, enciéndelas en Ajustes › Envíos.`,
    );
  }

  constructor(
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
    private readonly warehouses: WarehousesService,
    private readonly storage: StorageService,
    private readonly ai: AiConnectionService,
    private readonly catalog: CatalogService,
    private readonly alegra: AlegraService,
    private readonly warranty: WarrantyService,
    private readonly externalCertificate: ExternalCertificateService,
    private readonly coordinadora: CoordinadoraService,
    private readonly vtex: VtexClient,
    private readonly mkt: MktDocumentService,
    private readonly control: ControlPlaneService,
    private readonly whatsapp: WhatsappService,
    private readonly upsell: WaUpsellService,
    private readonly skydropx: SkydropxService,
    private readonly dispatchRelation: DispatchRelationService,
    private readonly deliverySupport: DeliverySupportService,
    private readonly audit: AuditService,
    private readonly addiLba: AddiLbaService,
  ) {}

  async list(query: ListOrdersQuery, auth: AuthContext): Promise<ListOrdersResponse> {
    const { tenantId, prisma } = getTenantContext();

    const where: Prisma.OrderWhereInput = {};

    if (query.warehouse) {
      // Vista de una sede: el operador debe tener acceso a ella.
      const allowed = await this.warehouses.accessibleWarehouseIds(auth);
      if (allowed && !allowed.includes(query.warehouse)) {
        throw new ForbiddenException('Sin acceso a esta sede');
      }
      where.warehouseId = query.warehouse;
      // En la sede mostramos todos los pedidos asignados (ya no son espejo de VTEX).
    } else {
      // Pedidos generales (sin asignar). Admins y gestores.
      if (!canManageOrders(auth)) throw new ForbiddenException('Sin acceso a pedidos generales');
      where.warehouseId = null;
      // Pestañas por tienda: con dos VTEX conectados, cada una se ve aparte.
      // Solo aqui — en la sede los pedidos ya estan mezclados a proposito.
      if (query.account) where.accountName = query.account;
      if (query.state === 'invoiced') {
        // Trazabilidad TOTAL de lo que se procesa POR FUERA de SmartLogistica:
        // TODO pedido sin asignar que avanzo mas alla de ready-for-handling
        // (handling, invoiced, lo que sea) vive aqui — nada se borra.
        where.status = { not: 'ready-for-handling' };
      } else {
        // Espejo de VTEX en ready-for-handling.
        where.status = 'ready-for-handling';
      }
    }

    // ANULADOS: los marcados como anulados viven en su propia vista (Anulados),
    // fuera de Por preparar / Facturados / generales.
    where.voidRequestedAt = null;

    // Etapa (solo en sede): un pedido pasa a "Facturados" cuando se FINALIZA
    // (vtex_invoiced para marketplace; manual_completed para montados a mano),
    // NO con solo facturar en Alegra. Asi, un pedido facturado en Alegra pero
    // sin guia sigue en "Por preparar" hasta completar el flujo.
    if (query.warehouse && query.state) {
      where.events =
        query.state === 'invoiced'
          ? { some: { type: { in: FINALIZED_EVENTS } } }
          : { none: { type: { in: FINALIZED_EVENTS } } };
    }

    // Filtro por estado del envio (Facturados). 'sin_movimientos' incluye los que
    // aun no se han rastreado (shippingState null). Se usa AND para no chocar con
    // el OR de la busqueda (q).
    if (query.warehouse && query.shipping) {
      if (query.shipping === 'sin_movimientos') {
        where.AND = [{ OR: [{ shippingState: 'sin_movimientos' }, { shippingState: null }] }];
      } else {
        where.shippingState = query.shipping;
      }
    }

    // Empaque (Facturados): la cola de trabajo de los empacadores. Es una marca
    // PROPIA, no el estado del pedido — ese lo pisa la sincronizacion de VTEX.
    if (query.packed) {
      where.packedAt = query.packed === 'yes' ? { not: null } : null;
    }

    // Filtro por confirmacion de direccion (WhatsApp). Aplica en General y Por
    // preparar (no en Facturados). Multiselect: "confirmed,pending" -> OR de
    // estados; 'pending' = el cliente aun no responde (null). Va dentro de AND
    // para no chocar con el OR de la busqueda (q).
    if (query.address && query.state !== 'invoiced') {
      const parts = new Set(query.address.split(','));
      const statuses = [...parts].filter((p) => p !== 'pending');
      const or: Prisma.OrderWhereInput[] = [];
      if (statuses.length > 0) or.push({ addressStatus: { in: statuses } });
      if (parts.has('pending')) or.push({ addressStatus: null });
      if (or.length > 0) {
        where.AND = [
          ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
          { OR: or },
        ];
      }
    }

    // Filtro por PRODUCTO. Va en AND para no chocar con el OR de la busqueda (q).
    if (query.product) {
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
        { items: { some: { name: { contains: query.product, mode: 'insensitive' } } } },
      ];
    }

    if (query.from || query.to) {
      where.marketplaceCreatedAt = {};
      if (query.from)
        (where.marketplaceCreatedAt as Prisma.DateTimeFilter).gte = new Date(query.from);
      if (query.to) (where.marketplaceCreatedAt as Prisma.DateTimeFilter).lte = new Date(query.to);
    }
    if (query.q) {
      const q = query.q;
      where.OR = this.searchConditions(q);
    }

    // SEDE · Por preparar: SIEMPRE del mas antiguo al mas reciente, sin opcion
    // de cambiarlo (pedido expreso: si se deja elegir, lo cambian y los
    // pedidos viejos se quedan atras). El id desempata para paginar estable.
    const orderBy: Prisma.OrderOrderByWithRelationInput[] =
      query.warehouse && query.state !== 'invoiced'
        ? [{ marketplaceCreatedAt: 'asc' }, { id: 'asc' }]
        : [this.buildOrderBy(query.sort, query.dir)];
    const skip = (query.page - 1) * query.limit;

    // Pagina y total son iguales para todas las pestañas con la misma vista (el
    // acceso ya se valido arriba): se comparten. Lo de cada usuario (no leidos,
    // reacciones) se calcula abajo, por peticion.
    const whereKey = JSON.stringify(where);
    const [rows, total] = await Promise.all([
      this.sharedReads.run(
        tenantId,
        `list:${whereKey}:${JSON.stringify(orderBy)}:${skip}:${query.limit}`,
        () =>
          prisma.order.findMany({
            where,
            orderBy,
            skip,
            take: query.limit,
            include: { items: { orderBy: { name: 'asc' } } },
          }),
      ),
      this.sharedReads.run(tenantId, `count:${whereKey}`, () => prisma.order.count({ where })),
    ]);

    // Que pedidos de esta pagina ya tienen foto IMEI/serial (indicador en la tabla)
    // + mensajes sin leer por pedido (badge) + reacciones agregadas por pedido
    // + estado del MENSAJE de confirmacion de WhatsApp (enviado / sin enviar).
    const ids = rows.map((r) => r.id);
    const [withPhoto, unread, reactions, waSent, waConn] =
      rows.length === 0
        ? [
            new Set<string>(),
            new Map<string, UnreadInfo>(),
            new Map<string, OrderSummary['reactions']>(),
            new Set<string>(),
            { d360: null } as {
              d360: { createdAt: Date; mode: string; provider: string } | null;
            },
          ]
        : await Promise.all([
            prisma.orderMessage
              .groupBy({
                by: ['orderId'],
                where: { orderId: { in: ids }, kind: { in: ['imei_photo', 'serial_photo'] } },
              })
              .then((g) => new Set(g.map((x) => x.orderId))),
            this.unreadMap(auth.userId, { orderIds: ids }),
            this.reactionsMap(ids, auth.userId),
            prisma.orderEvent
              .findMany({
                where: { orderId: { in: ids }, type: 'wa_confirmation' },
                select: { orderId: true },
                distinct: ['orderId'],
              })
              .then((g) => new Set(g.map((x) => x.orderId))),
            // Linea de WhatsApp predeterminada (con su modo). El corte de
            // "desde cuando la plataforma manda las confirmaciones" es su fecha
            // de alta, asi que se toma la MAS ANTIGUA.
            prisma.waLine
              .findFirst({
                orderBy: { createdAt: 'asc' },
                // `provider` va aqui porque la regla de "¿alcanza a un cliente
                // real?" depende de el: el sandbox es de 360dialog, Meta no
                // tiene. Sin traerlo, una linea de Meta se juzgaba por casualidad.
                select: { createdAt: true, mode: true, provider: true },
              })
              .then((d360) => ({ d360 })),
          ]);

    // 'unsent' SOLO desde que la PLATAFORMA esta a cargo de las confirmaciones
    // (los pedidos de la era n8n no tienen evento aca aunque SI se les envio).
    // El corte es la fecha de la conexion Whapify original (ya purgada): desde
    // ahi todo pedido sin evento realmente quedo sin mensaje.
    // El SANDBOX solo gobierna pedidos MONTADOS a mano (los de ensayo).
    const WA_CONFIRMATION_SINCE = new Date('2026-08-14T01:32:33Z');
    const waStateOf = (o: OrderWithItems): OrderSummary['waConfirmation'] => {
      if (!o.customerPhone) return null;
      if (o.provider !== 'vtex' && o.provider !== 'manual') return null;
      const governs = waCanReachCustomers(waConn.d360, o.provider);
      if (!governs) return null;
      if (waSent.has(o.id)) return 'sent';
      const since =
        waConn.d360!.createdAt < WA_CONFIRMATION_SINCE
          ? waConn.d360!.createdAt
          : WA_CONFIRMATION_SINCE;
      return o.status === 'ready-for-handling' && o.marketplaceCreatedAt >= since ? 'unsent' : null;
    };

    return {
      items: rows.map((o) =>
        this.toSummary(
          o,
          withPhoto.has(o.id),
          unread.get(o.id)?.count ?? 0,
          auth.userId,
          reactions.get(o.id) ?? [],
          waStateOf(o),
        ),
      ),
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    };
  }

  /**
   * Nombres de producto DISTINTOS de la vista actual (sugerencias del filtro
   * "Producto"). Mismo scope que list(): seguridad (sede/generales) Y etapa
   * (Por preparar vs Facturados) — sugerir un producto que en esa pestaña da
   * 0 resultados solo confunde.
   */
  /**
   * Tiendas conectadas para las PESTAÑAS de pedidos generales, con cuantos
   * pedidos sin asignar tiene cada una.
   *
   * Sale de las CONEXIONES, no de los pedidos: una tienda recien conectada
   * (todavia sin pedidos) tiene que aparecer igual, y una cuenta desconectada
   * cuyos pedidos siguen ahi tambien — por eso se suman las cuentas que
   * aparecen en los pedidos aunque ya no tengan conexion.
   */
  async orderAccounts(auth: AuthContext): Promise<OrderAccount[]> {
    if (!canManageOrders(auth)) throw new ForbiddenException('Sin acceso a pedidos generales');
    const { prisma } = getTenantContext();

    const [conns, counts] = await Promise.all([
      prisma.marketplaceConnection.findMany({
        where: { provider: 'vtex' },
        select: { accountName: true, label: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.order.groupBy({
        by: ['accountName'],
        where: { warehouseId: null, status: 'ready-for-handling' },
        _count: { _all: true },
      }),
    ]);

    const byAccount = new Map(counts.map((c) => [c.accountName, c._count._all]));
    const out: OrderAccount[] = conns.map((c) => ({
      accountName: c.accountName,
      label: c.label?.trim() || c.accountName,
      count: byAccount.get(c.accountName) ?? 0,
    }));

    // Cuentas con pedidos pero sin conexion viva (se desconecto y los pedidos
    // quedaron): igual se listan, o esos pedidos serian invisibles.
    const known = new Set(out.map((o) => o.accountName));
    for (const c of counts) {
      if (c.accountName && c.accountName !== 'manual' && !known.has(c.accountName)) {
        out.push({ accountName: c.accountName, label: c.accountName, count: c._count._all });
      }
    }
    return out;
  }

  async productOptions(
    warehouseId: string | null,
    state: 'pending' | 'invoiced',
    q: string,
    auth: AuthContext,
  ): Promise<string[]> {
    const { prisma } = getTenantContext();
    if (warehouseId) {
      const allowed = await this.warehouses.accessibleWarehouseIds(auth);
      if (allowed && !allowed.includes(warehouseId)) {
        throw new ForbiddenException('Sin acceso a esta sede');
      }
    } else if (!canManageOrders(auth)) {
      throw new ForbiddenException('Sin acceso a pedidos generales');
    }

    const orderWhere: Prisma.OrderWhereInput = warehouseId
      ? {
          warehouseId,
          voidRequestedAt: null,
          events:
            state === 'invoiced'
              ? { some: { type: { in: FINALIZED_EVENTS } } }
              : { none: { type: { in: FINALIZED_EVENTS } } },
        }
      : {
          warehouseId: null,
          voidRequestedAt: null,
          status: state === 'invoiced' ? { not: 'ready-for-handling' } : 'ready-for-handling',
        };

    // groupBy, NO findMany+distinct: sin el preview nativeDistinct, Prisma
    // deduplica `distinct` EN MEMORIA y el take no limita el SQL (traeria
    // TODOS los items del scope en cada tecla). groupBy si empuja
    // GROUP BY + LIMIT a Postgres.
    const rows = await prisma.orderItem.groupBy({
      by: ['name'],
      where: {
        ...(q ? { name: { contains: q, mode: 'insensitive' } } : {}),
        order: orderWhere,
      },
      orderBy: { name: 'asc' },
      take: 20,
    });
    return rows.map((r) => r.name);
  }

  /** Reacciones por pedido, agregadas: [{emoji, count, mine}] en orden de llegada. */
  private async reactionsMap(
    orderIds: string[],
    viewerId: string,
  ): Promise<Map<string, OrderSummary['reactions']>> {
    const { prisma } = getTenantContext();
    const rows = await prisma.orderReaction.findMany({
      where: { orderId: { in: orderIds } },
      orderBy: { createdAt: 'asc' },
      select: { orderId: true, emoji: true, userId: true, userName: true },
    });
    const out = new Map<string, OrderSummary['reactions']>();
    for (const r of rows) {
      const list = out.get(r.orderId) ?? [];
      if (!out.has(r.orderId)) out.set(r.orderId, list);
      const agg = list.find((x) => x.emoji === r.emoji);
      const yo = r.userId === viewerId;
      if (agg) {
        agg.count += 1;
        if (yo) agg.mine = true;
        else agg.names.push(r.userName);
      } else {
        list.push({ emoji: r.emoji, count: 1, mine: yo, names: yo ? [] : [r.userName] });
      }
    }
    return out;
  }

  /**
   * Marca (o desmarca) el pedido como EMPACADO.
   *
   * Se puede DESHACER a proposito: la marca la pone el boton de imprimir, y una
   * impresora atascada o un clic de mas no pueden dejar un pedido marcado para
   * siempre — el empacador tiene que poder corregirlo sin llamar a nadie.
   */
  async setPacked(orderId: string, packed: boolean, auth: AuthContext): Promise<{ ok: true }> {
    await this.loadAccessibleOrder(orderId, auth);
    const { tenantId, prisma } = getTenantContext();
    const name = displayName(auth);
    await prisma.order.update({
      where: { id: orderId },
      data: packed
        ? { packedAt: new Date(), packedById: auth.userId, packedByName: name }
        : { packedAt: null, packedById: null, packedByName: null },
    });
    await prisma.orderEvent.create({
      data: {
        orderId,
        type: packed ? 'packed' : 'unpacked',
        actorId: auth.userId,
        actorName: name,
        data: {} as Prisma.InputJsonValue,
      },
    });
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    return { ok: true };
  }

  /**
   * TODOS los documentos del pedido en UN solo PDF.
   *
   * Unir en el servidor y no abrir tres pestañas: cada PDF suelto es un dialogo
   * de impresion mas, y el empacador acaba imprimiendo de tres en tres y
   * perdiendo alguno. Un archivo, un dialogo, un trabajo.
   *
   * Se toma lo que HAY adjunto al chat, sin exigir una lista fija: lo que aplica
   * cambia por pedido (domicilio en vez de guia, certificado solo en algunas
   * sedes) y una regla rigida dejaria sin imprimir justo los casos raros.
   */
  async printPack(orderId: string, auth: AuthContext): Promise<{ pdf: Buffer; fileName: string }> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    const { tenantId, prisma } = getTenantContext();
    if (!this.storage.isConfigured()) {
      throw new BadRequestException('El almacenamiento de archivos no está configurado');
    }
    const all = await prisma.orderMessage.findMany({
      where: { orderId, attachmentMime: 'application/pdf', attachmentKey: { not: null } },
      orderBy: { createdAt: 'asc' },
      select: { body: true, attachmentKey: true },
    });
    // Un pedido tiene UNA guia vigente: si hay varios rotulos (la guia de Addi
    // se re-emite con otro remitente al cambiar de sede), solo va el ultimo —
    // el anterior lleva el remitente viejo del MISMO numero de guia.
    const isGuide = (d: { body: string | null }) => (d.body ?? '').startsWith('GUIA-');
    let lastGuide = -1;
    all.forEach((d, i) => {
      if (isGuide(d)) lastGuide = i;
    });
    const docs = all.filter((d, i) => !isGuide(d) || i === lastGuide);
    if (docs.length === 0) {
      throw new BadRequestException('Este pedido todavía no tiene documentos para imprimir');
    }

    const merged = await PDFDocument.create();
    const fallidos: string[] = [];
    for (const d of docs) {
      try {
        const obj = await this.storage.get(d.attachmentKey!);
        if (!obj) throw new Error('no esta en el almacenamiento');
        const src = await PDFDocument.load(obj.buffer);
        const pages = await merged.copyPages(src, src.getPageIndices());
        for (const pg of pages) merged.addPage(pg);
      } catch {
        // Un PDF ilegible no puede cancelar la impresion de los demas: se anota
        // y se sigue. Si fallan TODOS si se avisa, abajo.
        fallidos.push(d.body ?? 'documento');
      }
    }
    if (merged.getPageCount() === 0) {
      throw new BadRequestException(
        `No se pudo leer ninguno de los ${docs.length} documentos del pedido`,
      );
    }
    if (fallidos.length > 0) {
      this.logger.warn(
        `Imprimir todo (${order.externalId}): no se pudieron unir ${fallidos.join(', ')}`,
      );
    }
    // Marca y aviso SOLO LA PRIMERA VEZ. El PDF se abre en una pestaña, asi que
    // recargarla vuelve a pasar por aqui: sin esta guarda, cada F5 dejaria otro
    // "X imprimio todo" en el chat. Y el aviso se escribe AQUI, cuando el PDF ya
    // existe — anunciarlo desde el navegador seria contar algo que quiza fallo.
    const { prisma: db } = getTenantContext();
    const yaEstaba = await db.order.findUnique({
      where: { id: orderId },
      select: { packedAt: true },
    });
    if (!yaEstaba?.packedAt) {
      await this.setPacked(orderId, true, auth);
      const n = merged.getPageCount();
      await this.systemMessage(
        orderId,
        auth,
        `${displayName(auth)} imprimió todo · ${docs.length} documento${docs.length === 1 ? '' : 's'}, ${n} página${n === 1 ? '' : 's'}.`,
      );
      // Sin evento de tiempo real: los mensajes de sistema del resto del codigo
      // tampoco lo publican, y setPacked ya dispara un refresco de la lista.
    }

    return {
      pdf: Buffer.from(await merged.save()),
      fileName: `PEDIDO-${order.externalId}.pdf`,
    };
  }

  /** "Tomar pedido": queda a cargo de quien lo toma; nadie mas puede tomarlo. */
  async claimOrder(orderId: string, auth: AuthContext): Promise<{ ok: true }> {
    await this.loadAccessibleOrder(orderId, auth);
    const { tenantId, prisma } = getTenantContext();
    const name = displayName(auth);
    // Guard atomico: solo si esta libre (dos clicks a la vez -> uno gana).
    const res = await prisma.order.updateMany({
      where: { id: orderId, claimedById: null },
      data: { claimedById: auth.userId, claimedByName: name, claimedAt: new Date() },
    });
    if (res.count === 0) {
      const cur = await prisma.order.findUnique({
        where: { id: orderId },
        select: { claimedById: true, claimedByName: true },
      });
      if (cur?.claimedById === auth.userId) return { ok: true }; // ya era mio
      throw new ConflictException(`Ya lo tomó ${cur?.claimedByName ?? 'otra persona'}`);
    }
    await prisma.orderEvent.create({
      data: { orderId, type: 'claimed', actorId: auth.userId, actorName: name },
    });
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    return { ok: true };
  }

  /** Soltar un pedido tomado. Solo quien lo tomo (o un admin, por si acaso). */
  async unclaimOrder(orderId: string, auth: AuthContext): Promise<{ ok: true }> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    const { tenantId, prisma } = getTenantContext();
    if (!order.claimedById) return { ok: true };
    if (order.claimedById !== auth.userId && !isAdmin(auth)) {
      throw new ForbiddenException(`Solo ${order.claimedByName ?? 'quien lo tomó'} puede soltarlo`);
    }
    await prisma.order.update({
      where: { id: orderId },
      data: { claimedById: null, claimedByName: null, claimedAt: null },
    });
    await prisma.orderEvent.create({
      data: { orderId, type: 'unclaimed', actorId: auth.userId, actorName: displayName(auth) },
    });
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    return { ok: true };
  }

  /** Reaccion al PEDIDO (toggle, como en los mensajes): cualquiera puede. */
  async toggleOrderReaction(
    orderId: string,
    emoji: string,
    auth: AuthContext,
  ): Promise<{ removed: boolean }> {
    await this.loadAccessibleOrder(orderId, auth);
    const { tenantId, prisma } = getTenantContext();
    const key = { orderId, userId: auth.userId, emoji };
    const existing = await prisma.orderReaction.findUnique({
      where: { orderId_userId_emoji: key },
    });
    if (existing) {
      await prisma.orderReaction.delete({ where: { id: existing.id } });
    } else {
      await prisma.orderReaction.create({ data: { ...key, userName: displayName(auth) } });
    }
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    return { removed: Boolean(existing) };
  }

  /**
   * "Pulso" de la vista: 4 metricas segun donde estes (generales / por
   * preparar de una sede / facturados de una sede).
   */
  async pulse(
    scope: 'general' | 'pending' | 'invoiced',
    warehouseId: string | null,
    auth: AuthContext,
    /** Pestaña de tienda activa en generales (null = todas). */
    account: string | null = null,
  ): Promise<OrdersPulse> {
    const { tenantId } = getTenantContext();
    // El ACCESO se valida por peticion; los numeros son iguales para todos los
    // que miran la misma vista y se comparten (ver SharedQueries).
    if (scope === 'general') {
      // Mismo scope que list()/loadAccessibleOrder: quien ve la tabla de
      // generales ve su pulso (si no, la tira de metricas daria 403).
      if (!canManageOrders(auth)) throw new ForbiddenException('Sin acceso a pedidos generales');
    } else {
      if (!warehouseId) throw new BadRequestException('Falta la sede');
      const allowed = await this.warehouses.accessibleWarehouseIds(auth);
      if (allowed && !allowed.includes(warehouseId)) {
        throw new ForbiddenException('No tienes acceso a esta sede');
      }
    }
    return this.sharedReads.run(
      tenantId,
      `pulse:${scope}:${warehouseId ?? ''}:${account ?? ''}`,
      () => this.loadPulse(scope, warehouseId, account),
    );
  }

  private async loadPulse(
    scope: 'general' | 'pending' | 'invoiced',
    warehouseId: string | null,
    account: string | null,
  ): Promise<OrdersPulse> {
    const { prisma } = getTenantContext();

    if (scope === 'general') {
      // "Hoy" en horario de Colombia (GMT-5, sin DST).
      const startToday = startOfTodayBogota();
      const startYesterday = new Date(startToday.getTime() - 24 * 3_600_000);
      // OJO: la vista de generales es el espejo en 'ready-for-handling'. Los
      // facturados POR FUERA (status invoiced, trazabilidad) tambien tienen
      // warehouseId null — sin el filtro de status inflaban "sin asignar" a
      // miles cuando la tabla mostraba unos cientos.
      // La pestaña de tienda manda tambien aqui: si no, las metricas hablarian
      // de una tabla distinta de la que se esta viendo.
      const acc = account ? { accountName: account } : {};
      const mirror = { warehouseId: null, status: 'ready-for-handling', ...acc } as const;
      const [today, yesterday, unassigned, addrPending, unclaimed] = await Promise.all([
        prisma.order.count({ where: { ...acc, marketplaceCreatedAt: { gte: startToday } } }),
        prisma.order.count({
          where: { ...acc, marketplaceCreatedAt: { gte: startYesterday, lt: startToday } },
        }),
        prisma.order.count({ where: mirror }),
        prisma.order.count({ where: { ...mirror, addressStatus: null } }),
        prisma.order.count({ where: { ...mirror, claimedById: null } }),
      ]);
      return {
        scope,
        a: today,
        b: unassigned,
        c: addrPending,
        d: unclaimed,
        deltaToday: today - yesterday,
      };
    }

    if (scope === 'pending') {
      const base: Prisma.OrderWhereInput = {
        warehouseId,
        voidRequestedAt: null,
        events: { none: { type: { in: FINALIZED_EVENTS } } },
      };
      const [total, withPhoto, addrPending, unclaimed] = await Promise.all([
        prisma.order.count({ where: base }),
        prisma.order.count({
          where: { ...base, messages: { some: { kind: { in: ['imei_photo', 'serial_photo'] } } } },
        }),
        prisma.order.count({ where: { ...base, addressStatus: null } }),
        prisma.order.count({ where: { ...base, claimedById: null } }),
      ]);
      return { scope, a: total, b: withPhoto, c: addrPending, d: unclaimed, deltaToday: null };
    }

    const base: Prisma.OrderWhereInput = {
      warehouseId,
      voidRequestedAt: null,
      events: { some: { type: { in: FINALIZED_EVENTS } } },
    };
    const [total, transit, issues, delivered] = await Promise.all([
      prisma.order.count({ where: base }),
      prisma.order.count({ where: { ...base, shippingState: 'en_transito' } }),
      prisma.order.count({ where: { ...base, shippingState: 'novedad' } }),
      prisma.order.count({ where: { ...base, shippingState: 'entregado' } }),
    ]);
    return { scope, a: total, b: transit, c: issues, d: delivered, deltaToday: null };
  }

  /**
   * Datos del RESUMEN (la portada): las 3 metricas de arriba, las alertas de
   * "Necesitan atencion" y la carga por sede, en un solo viaje.
   *
   * No inventa estados: reusa los mismos criterios que la tabla y el pulso —
   * el espejo de generales (sin sede + ready-for-handling), "por preparar" =
   * pedido de sede sin evento finalizador (igual que el badge del sidebar) y
   * el "hoy" de Colombia (startOfTodayBogota).
   */
  async dashboard(auth: AuthContext): Promise<OrdersDashboard> {
    // Mismo gate que el pulso de generales: el Resumen muestra generales.
    if (!canManageOrders(auth)) throw new ForbiddenException('Sin acceso al resumen de pedidos');
    const { prisma } = getTenantContext();
    // null = todas las sedes (admin/gestor). Un operador no pasa el gate de
    // arriba, pero si algun dia entrara solo contaria SUS sedes.
    const allowed = await this.warehouses.accessibleWarehouseIds(auth);
    const ofMine: Prisma.OrderWhereInput = allowed ? { warehouseId: { in: allowed } } : {};

    const startToday = startOfTodayBogota();
    const over24hAgo = new Date(Date.now() - 24 * 3_600_000);

    // Generales = espejo de VTEX. Los facturados POR FUERA (mismo warehouseId
    // null pero otro status) son solo trazabilidad: no son "sin asignar".
    const mirror: Prisma.OrderWhereInput = { warehouseId: null, status: 'ready-for-handling' };
    // Por preparar: en una sede viva y sin evento finalizador. El filtro de
    // sede archivada mantiene el total cuadrado con la suma de perWarehouse.
    const pendingWhere: Prisma.OrderWhereInput = {
      ...ofMine,
      warehouse: { is: { archived: false } },
      voidRequestedAt: null,
      events: { none: { type: { in: FINALIZED_EVENTS } } },
    };
    // "Vivos" = lo que el equipo todavia trabaja (generales + por preparar).
    const alive: Prisma.OrderWhereInput = { OR: [mirror, pendingWhere] };

    const [
      unassigned,
      unassignedOver24h,
      pending,
      pendingInvoiced,
      dispatchedToday,
      shippingIssues,
      addressPending,
      unclaimed,
      sedes,
    ] = await Promise.all([
      prisma.order.count({ where: mirror }),
      prisma.order.count({ where: { ...mirror, marketplaceCreatedAt: { lt: over24hAgo } } }),
      prisma.order.count({ where: pendingWhere }),
      // Ya facturado en Alegra pero sin cerrar todavia (evento 'invoiced').
      // Va en AND: dos filtros sobre `events` no caben en el mismo objeto.
      prisma.order.count({
        where: {
          ...ofMine,
          warehouse: { is: { archived: false } },
          voidRequestedAt: null,
          AND: [
            { events: { none: { type: { in: FINALIZED_EVENTS } } } },
            { events: { some: { type: 'invoiced' } } },
          ],
        },
      }),
      // Despachados hoy = la guia se genero hoy (evento 'guide_generated').
      prisma.order.count({
        where: {
          ...ofMine,
          events: { some: { type: 'guide_generated', createdAt: { gte: startToday } } },
        },
      }),
      // Novedad del envio: NO se filtra por "vivos" — cuando la transportadora
      // reporta el problema el pedido ya suele estar cerrado (Facturados).
      prisma.order.count({ where: { ...ofMine, shippingState: 'novedad', voidRequestedAt: null } }),
      prisma.order.count({ where: { ...alive, addressStatus: null } }),
      prisma.order.count({ where: { ...alive, claimedById: null } }),
      // Carga por sede: la misma lista (y el mismo conteo) del sidebar.
      this.warehouses.list(auth),
    ]);

    return {
      unassigned,
      unassignedOver24h,
      pending,
      pendingInvoiced,
      dispatchedToday,
      shippingIssues,
      addressPending,
      unclaimed,
      perWarehouse: sedes.map((w) => ({
        id: w.id,
        slug: w.slug,
        name: w.name,
        pending: w.orderCount,
      })),
    };
  }

  /**
   * Asigna / transfiere / devuelve (warehouseId null) pedidos. Solo admins: la
   * transferencia entre sedes NO la hace un gestor (decision del propietario).
   */
  async assign(input: AssignOrdersInput, auth: AuthContext): Promise<{ count: number }> {
    if (!canTransferOrders(auth)) {
      throw new ForbiddenException('Solo administradores pueden asignar pedidos');
    }
    const { tenantId, prisma } = getTenantContext();

    // Validaciones EN PARALELO (eran 3-4 esperas encadenadas que retrasaban el
    // aviso en vivo a la sede destino): sede destino + pedidos finalizados +
    // estado previo (sede origen y si es montado a mano).
    const [wh, finalized, prior] = await Promise.all([
      input.warehouseId
        ? prisma.warehouse.findUnique({ where: { id: input.warehouseId } })
        : Promise.resolve(null),
      // No mover pedidos ya FINALIZADOS (cerrados en VTEX o completados a mano).
      // Uno solo facturado en Alegra sin cerrar todavia se puede mover.
      prisma.orderEvent.findMany({
        where: {
          orderId: { in: input.orderIds },
          type: { in: [...FINALIZED_EVENTS, 'vtex_invoiced_external'] },
        },
        select: { orderId: true },
        distinct: ['orderId'],
      }),
      prisma.order.findMany({
        where: { id: { in: input.orderIds } },
        select: {
          id: true,
          warehouseId: true,
          provider: true,
          status: true,
          voidRequestedAt: true,
        },
      }),
    ]);
    // ANULADOS: se quedan donde se marcaron (contabilidad anula con la cuenta
    // de Alegra de esa sede). Para moverlo, primero se restaura.
    const voided = prior.filter((p) => p.voidRequestedAt);
    if (voided.length > 0) {
      throw new BadRequestException(
        `${voided.length === 1 ? 'Ese pedido está anulado' : `${voided.length} pedidos están anulados`}: no se puede mover. Restáuralo en Anulados si fue un error.`,
      );
    }
    // Los EXTERNOS (sin asignar y ya avanzados en VTEX) son solo trazabilidad:
    // no se asignan a sedes.
    if (
      prior.some(
        (p) => !p.warehouseId && p.provider === 'vtex' && p.status !== 'ready-for-handling',
      )
    ) {
      throw new BadRequestException(
        'Ese pedido se procesó por fuera: es solo trazabilidad, no se puede asignar',
      );
    }

    if (input.warehouseId && (!wh || wh.archived)) {
      throw new NotFoundException('Sede no encontrada o archivada');
    }
    const toName = wh?.name ?? null;
    if (finalized.length > 0) {
      throw new BadRequestException(
        `No se pueden mover ${finalized.length} pedido(s) ya facturados (finalizados). ` +
          'Estos pedidos ya estan cerrados.',
      );
    }
    // Los pedidos MONTADOS a mano nacen en una sede y no tienen espejo en VTEX:
    // no pueden "devolverse a generales" (esa vista es el espejo del marketplace).
    if (input.warehouseId === null && prior.some((o) => o.provider === 'manual')) {
      throw new BadRequestException(
        'Los pedidos montados a mano no van a generales. Si hace falta, transfiérelos a otra sede.',
      );
    }

    const result = await prisma.order.updateMany({
      where: { id: { in: input.orderIds } },
      data: {
        warehouseId: input.warehouseId,
        assignedAt: input.warehouseId ? new Date() : null,
      },
    });

    // Guias de ADDI: el rotulo de la sede ANTERIOR se elimina en cuanto el
    // pedido cambia de sede (lleva el remitente viejo de la misma guia). Va
    // ANTES del aviso en vivo para que el chat abierto se refresque ya sin el.
    // Queda en la bitacora: el propietario lo sigue viendo, en rojo.
    const retired = await this.addiLba
      .retireLabels(
        prior.filter((o) => o.warehouseId !== input.warehouseId).map((o) => o.id),
        actorOf(auth),
        toName,
      )
      .catch((err) => {
        this.logger.warn(`Rotulos de Addi anteriores no retirados: ${(err as Error).message}`);
        return 0;
      });
    if (retired > 0) this.bumpFeeds(tenantId);

    // INMEDIATEZ: el cambio ya esta en la base -> avisar YA a todas las vistas
    // (la sede destino lo pinta al instante). La actividad se registra despues:
    // no cambia la lista y no tiene por que retrasar el aviso.
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });

    // Registrar actividad por pedido, con NOMBRES de sede (la Actividad debe
    // decir a cual sede se asigno/transfirio y desde cual venia).
    const to = input.warehouseId;
    const fromIds = [...new Set(prior.map((o) => o.warehouseId).filter((x): x is string => !!x))];
    const fromNames = new Map(
      (
        await prisma.warehouse.findMany({
          where: { id: { in: fromIds } },
          select: { id: true, name: true },
        })
      ).map((w) => [w.id, w.name]),
    );
    await prisma.orderEvent.createMany({
      data: prior.map((o) => ({
        orderId: o.id,
        type: to === null ? 'returned' : o.warehouseId === null ? 'assigned' : 'transferred',
        actorId: auth.userId,
        actorName: displayName(auth),
        data: {
          from: o.warehouseId,
          to,
          fromName: o.warehouseId ? (fromNames.get(o.warehouseId) ?? null) : null,
          toName,
        } as Prisma.InputJsonValue,
      })),
    });

    // Guias de ADDI: al llegar a una sede, la guia que genero Addi pasa al
    // remitente de esa sede y el rotulo cae al chat. En segundo plano y sin
    // esperar: el traslado ya quedo hecho (onAssigned nunca lanza).
    void this.addiLba.onAssigned(
      prior.filter((o) => o.provider === 'vtex').map((o) => o.id),
      to,
    );

    return { count: result.count };
  }

  /**
   * "MONTAR PEDIDO": crea un pedido EXTERNO a las plataformas directo en una
   * sede (lo que antes se escribia a mano en Google Chat). El producto viene del
   * catalogo de Alegra de la sede y la ciudad del catalogo DANE (asi factura y
   * guia salen sin re-digitar nada). Lo puede montar cualquier miembro con
   * acceso a la sede. No genera MKT ni toca VTEX: su cierre es manual_completed.
   */
  async createManualOrder(input: CreateManualOrderInput, auth: AuthContext): Promise<OrderSummary> {
    const { tenantId, prisma } = getTenantContext();

    // Acceso: la sede existe y el usuario puede trabajar en ella.
    const wh = await prisma.warehouse.findUnique({ where: { id: input.warehouseId } });
    if (!wh || wh.archived) throw new NotFoundException('Sede no encontrada');
    const allowed = await this.warehouses.accessibleWarehouseIds(auth);
    if (allowed && !allowed.includes(input.warehouseId)) {
      throw new ForbiddenException('Sin acceso a esta sede');
    }

    // Plataforma de origen (Krediya, Mercado Libre...): debe existir en el
    // catalogo. VTEX no es elegible aqui — esos pedidos llegan solos.
    const platforms = await loadPlatforms();
    const platform = platforms.find((pl) => pl.id === input.platformId && pl.id !== 'vtex');
    if (!platform) {
      throw new BadRequestException(
        'Plataforma no valida. Elige una del catalogo (o creala en Ajustes).',
      );
    }

    const c = input.customer;
    // El schema ya normalizo la forma vieja (un solo `product`) a lista.
    const productos = input.products;
    if (productos.length === 0) throw new BadRequestException('Agrega al menos un producto');
    const phone = c.phone.replace(/\D/g, '') || c.phone;
    const total = productos.reduce((s, p) => s + p.price * p.quantity, 0);
    const unidades = productos.reduce((s, p) => s + p.quantity, 0);
    const nameParts = c.name.trim().split(/\s+/).filter(Boolean);
    // El rawPayload IMITA la forma de VTEX que ya leen extractInvoiceClient /
    // extractShippingAddress / extractRealEmail: cero ramas nuevas en factura y
    // guia. `manual` guarda ademas la ciudad DANE elegida (sin re-resolver) y
    // la plataforma de origen (el color del badge vive en el catalogo).
    const rawPayload = {
      manual: {
        platform: { id: platform.id, name: platform.name },
        cityCode: c.cityCode,
        cityName: c.cityName ?? null,
        createdBy: displayName(auth),
      },
      clientProfileData: {
        firstName: nameParts.slice(0, Math.max(1, nameParts.length - 2)).join(' ') || c.name,
        lastName: nameParts.slice(Math.max(1, nameParts.length - 2)).join(' '),
        document: c.document,
        phone,
        email: c.email ?? null,
      },
      shippingData: {
        address: {
          street: c.address,
          city: c.cityName ?? null,
          state: c.cityDepartment ?? null,
        },
      },
    } as Prisma.InputJsonValue;

    // Nº propio y legible: MP-0001, MP-0002... a partir del MAYOR que exista, no
    // del conteo: con pedidos montados eliminados el conteo se quedaba atras y,
    // con 5 borrados, los 5 reintentos chocaban todos con numeros ya usados
    // ("Internal server error" al montar). Reintenta si dos personas montan a
    // la vez y chocan en el unique provider+externalId.
    let order: OrderWithItems | null = null;
    const [{ max }] = await prisma.$queryRaw<Array<{ max: number | null }>>`
      SELECT max(substring("externalId" from 4)::int) AS max
      FROM "Order"
      WHERE provider = 'manual' AND "externalId" ~ '^MP-[0-9]+$'`;
    const base = max ?? 0;
    for (let attempt = 0; attempt < 5 && !order; attempt++) {
      const externalId = `MP-${String(base + 1 + attempt).padStart(4, '0')}`;
      try {
        order = await prisma.order.create({
          data: {
            externalId,
            provider: 'manual',
            accountName: 'manual',
            customerName: c.name.trim().toUpperCase(),
            customerEmail: c.email ?? null,
            customerDocument: c.document,
            customerPhone: phone,
            status: 'ready-for-handling',
            totalValue: total,
            currency: 'COP',
            totalUnits: unidades,
            // Producto cabeza (denormalizado) para poder ordenar por producto.
            // Con varias lineas manda la PRIMERA, que es la que se eligio antes
            // — igual que en los pedidos de VTEX con varios articulos.
            primaryProduct: productos[0].name,
            warehouseId: input.warehouseId,
            assignedAt: new Date(),
            // La direccion la dicto el cliente al montar el pedido: nace
            // CONFIRMADA (no pasa por la confirmacion de WhatsApp).
            addressStatus: 'confirmed',
            addressConfirmedAt: new Date(),
            marketplaceCreatedAt: new Date(),
            rawPayload,
            items: {
              // sku = id del item de Alegra: el preview de factura lo usa para
              // sembrar la linea sin foto IMEI de por medio.
              create: productos.map((p) => ({
                sku: p.itemId,
                name: p.name,
                quantity: p.quantity,
                unitPrice: p.price,
              })),
            },
          },
          include: { items: { orderBy: { name: 'asc' } } },
        });
      } catch (err) {
        // P2002 = choco el unique provider+externalId (dos montando a la vez).
        const conflict =
          typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
        if (!conflict || attempt === 4) throw err;
      }
    }
    if (!order) throw new BadRequestException('No se pudo crear el pedido, intenta de nuevo');

    await Promise.all([
      prisma.orderEvent.create({
        data: {
          orderId: order.id,
          type: 'created',
          actorId: auth.userId,
          actorName: displayName(auth),
          data: {
            manual: true,
            warehouseName: wh.name,
            platform: platform.name,
          } as Prisma.InputJsonValue,
        },
      }),
      this.systemMessage(
        order.id,
        auth,
        `Pedido montado a mano (${platform.name}): ` +
          `${productos.map((p) => `${p.quantity} × ${p.name}`).join(' · ')} · ${formatCop(total)}.`,
      ),
    ]);

    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    return this.toSummary(order, false, 0, auth.userId, []);
  }

  /**
   * ELIMINA del todo un pedido MONTADO a mano (chat, fotos, actividad — todo).
   * Los de marketplace no se tocan (son el espejo de VTEX). Si ya tiene factura
   * o guia, solo un admin puede eliminarlo (esos documentos existen en Alegra/
   * Coordinadora: eliminar aqui no los anula). Los adjuntos de storage se
   * borran en background (best-effort).
   */
  async deleteOrder(orderId: string, auth: AuthContext): Promise<void> {
    // Tomar los MISMOS candados de facturar/guia: si hay una factura o guia EN
    // CURSO (la llamada a Alegra/Coordinadora tarda segundos y su evento se
    // escribe al final), borrar en esa ventana dejaria el documento emitido
    // afuera sin ningun rastro aca. Con los locks, el borrado espera su turno
    // (o falla claro) y el chequeo de eventos de abajo ya ve la realidad.
    this.acquireLock(`${orderId}:invoice`, 'Hay una facturación en curso: espera a que termine.');
    try {
      // Si este segundo candado falla, el finally de afuera libera el primero.
      this.acquireLock(`${orderId}:guide`, 'Hay una guía en curso: espera a que termine.');
      try {
        await this.deleteOrderLocked(orderId, auth);
      } finally {
        this.opLocks.delete(`${orderId}:guide`);
      }
    } finally {
      this.opLocks.delete(`${orderId}:invoice`);
    }
  }

  private async deleteOrderLocked(orderId: string, auth: AuthContext): Promise<void> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    if (order.provider !== 'manual') {
      throw new BadRequestException('Solo los pedidos montados a mano se pueden eliminar.');
    }

    const { tenantId, prisma } = getTenantContext();
    const hasDocs = await prisma.orderEvent.findFirst({
      where: { orderId, type: { in: ['invoiced', 'guide_generated', 'manual_completed'] } },
      select: { id: true },
    });
    if (hasDocs && !isAdmin(auth)) {
      throw new ForbiddenException(
        'Este pedido ya tiene factura o guía: solo un administrador puede eliminarlo (y debe anularlas en Alegra/Coordinadora aparte).',
      );
    }

    // Keys de adjuntos ANTES de borrar (la cascada se lleva los mensajes).
    const sede = order.warehouseId
      ? await prisma.warehouse
          .findUnique({ where: { id: order.warehouseId }, select: { name: true } })
          .catch(() => null)
      : null;
    const attachments = await prisma.orderMessage.findMany({
      where: { orderId, attachmentKey: { not: null } },
      select: { attachmentKey: true },
    });

    // La cascada de FKs borra items, mensajes, eventos, lecturas, reacciones y
    // alertas de super mencion. P2025 = otro lo borro primero -> 404, no 500.
    try {
      await prisma.order.delete({ where: { id: orderId } });
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2025') {
        throw new NotFoundException('El pedido ya fue eliminado');
      }
      throw err;
    }

    if (this.storage.isConfigured()) {
      void (async () => {
        for (const a of attachments) {
          if (a.attachmentKey) await this.storage.delete(a.attachmentKey).catch(() => null);
        }
      })();
    }

    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    // La cascada borro tambien su actividad: esta fila es lo unico que queda.
    await this.audit.log(actorOf(auth), {
      action: 'order.deleted',
      resource: `order:${orderId}`,
      summary: `Eliminó el pedido montado a mano${sede ? ` de ${sede.name}` : ''}`,
      detail: hasDocs ? 'Ya tenía factura o guía: hay que anularlas aparte.' : null,
      data: {
        externalId: order.externalId,
        customerName: order.customerName,
        warehouseId: order.warehouseId,
      },
    });
  }

  // === ANULADOS ===
  //
  // Anular tiene DOS pasos a proposito:
  //  1. Quien factura marca el pedido como ANULADO (requestVoid). No toca
  //     Alegra: solo deja el registro para que contabilidad sepa que anular.
  //     El pedido sale de Por preparar / Facturados y vive en Anulados.
  //  2. Contabilidad (propietario o quien el propietario autorice) lo anula
  //     DE VERDAD en Alegra (voidInAlegra): pagos asociados + factura.
  // La lista distingue siempre los dos estados (alegraVoidedAt).

  /** Corta guia/cierre/factura/transferencia sobre un pedido anulado. */
  private assertNotVoided(order: { voidRequestedAt: Date | null }): void {
    if (order.voidRequestedAt) {
      throw new BadRequestException(
        'Este pedido está anulado. Si fue un error, restáuralo desde Anulados.',
      );
    }
  }

  async requestVoid(orderId: string, reason: string, auth: AuthContext): Promise<{ ok: true }> {
    // Mismo candado de facturar: no marcar mientras sale la factura.
    this.acquireLock(`${orderId}:invoice`, 'Hay una facturación en curso: espera a que termine.');
    try {
      const order = await this.loadAccessibleOrder(orderId, auth);
      if (order.voidRequestedAt) {
        throw new ConflictException('Este pedido ya está anulado.');
      }
      const invoice = await this.existingInvoice(orderId);
      if (!invoice) {
        throw new BadRequestException(
          'Este pedido no tiene factura de Alegra: no hay nada que anular.',
        );
      }
      const { tenantId, prisma } = getTenantContext();
      const name = displayName(auth);
      const text = reason.trim();
      const invoiceWarehouseId = await this.invoiceWarehouseId(orderId, order.warehouseId);

      // updateMany con voidRequestedAt: null = la marca es atomica (dos clics
      // seguidos o dos personas a la vez: solo uno gana).
      const now = new Date();
      const won = await prisma.order.updateMany({
        where: { id: orderId, voidRequestedAt: null },
        data: {
          voidRequestedAt: now,
          voidRequestedById: auth.userId,
          voidRequestedByName: name,
          voidReason: text,
          alegraVoidError: null,
        },
      });
      if (won.count === 0) throw new ConflictException('Este pedido ya está anulado.');

      await prisma.orderEvent.create({
        data: {
          orderId,
          type: 'void_requested',
          actorId: auth.userId,
          actorName: name,
          data: {
            reason: text,
            invoiceId: invoice.id,
            invoiceNumber: invoice.number,
            total: invoice.total,
            warehouseId: invoiceWarehouseId,
          } as Prisma.InputJsonValue,
        },
      });
      await prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: name,
          kind: 'system',
          body: `Pedido ANULADO (factura ${invoice.number}). Motivo: ${text}. Queda pendiente anularla en Alegra.`.slice(
            0,
            500,
          ),
          imeis: [],
        },
      });
      await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
      return { ok: true };
    } finally {
      this.opLocks.delete(`${orderId}:invoice`);
    }
  }

  /** Deshace la marca (fue un error). Solo ANTES de anular en Alegra. */
  async restoreVoid(orderId: string, auth: AuthContext): Promise<{ ok: true }> {
    this.acquireLock(`${orderId}:void`, 'Hay una anulación en curso: espera a que termine.');
    try {
      const { tenantId, prisma } = getTenantContext();
      const order = await this.loadAccessibleOrder(orderId, auth);
      if (!order.voidRequestedAt) throw new BadRequestException('Este pedido no está anulado.');
      if (order.alegraVoidedAt) {
        throw new BadRequestException(
          'La factura ya se anuló en Alegra: el pedido no se puede restaurar.',
        );
      }
      if (!isAdmin(auth) && !canVoidInAlegra(auth) && order.voidRequestedById !== auth.userId) {
        throw new ForbiddenException(
          'Solo quien lo anuló, un administrador o contabilidad pueden restaurarlo.',
        );
      }
      const won = await prisma.order.updateMany({
        where: { id: orderId, voidRequestedAt: { not: null }, alegraVoidedAt: null },
        data: {
          voidRequestedAt: null,
          voidRequestedById: null,
          voidRequestedByName: null,
          voidReason: null,
          alegraVoidError: null,
        },
      });
      if (won.count === 0) {
        throw new ConflictException('El pedido cambió mientras tanto: recarga la lista.');
      }
      const name = displayName(auth);
      await prisma.orderEvent.create({
        data: {
          orderId,
          type: 'void_restored',
          actorId: auth.userId,
          actorName: name,
          data: {
            reason: order.voidReason,
            requestedByName: order.voidRequestedByName,
          } as Prisma.InputJsonValue,
        },
      });
      await prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: name,
          kind: 'system',
          body: 'Pedido RESTAURADO: ya no está anulado.',
          imeis: [],
        },
      });
      await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
      return { ok: true };
    } finally {
      this.opLocks.delete(`${orderId}:void`);
    }
  }

  /**
   * Anula DE VERDAD en Alegra: los pagos asociados y la factura. Solo el
   * propietario o a quien el propietario le dio el permiso (Equipo).
   */
  async voidInAlegra(orderId: string, auth: AuthContext): Promise<AlegraVoidResult> {
    if (!canVoidInAlegra(auth)) {
      throw new ForbiddenException(
        'No tienes permiso para anular en Alegra. El propietario lo da desde Equipo.',
      );
    }
    this.acquireLock(`${orderId}:void`, 'Ya se está anulando este pedido: espera a que termine.');
    try {
      const { tenantId, prisma } = getTenantContext();
      const order = await prisma.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          warehouseId: true,
          voidRequestedAt: true,
          voidReason: true,
          alegraVoidedAt: true,
        },
      });
      if (!order) throw new NotFoundException('Pedido no encontrado');
      if (!order.voidRequestedAt) {
        throw new BadRequestException(
          'Primero hay que marcar el pedido como anulado (botón Anular venta).',
        );
      }
      if (order.alegraVoidedAt) {
        throw new ConflictException('Esta factura ya está anulada en Alegra.');
      }
      const invoice = await this.existingInvoice(orderId);
      if (!invoice?.id) {
        throw new BadRequestException('No se encontró la factura de Alegra de este pedido.');
      }
      const warehouseId = await this.invoiceWarehouseId(orderId, order.warehouseId);
      if (!warehouseId) {
        throw new BadRequestException(
          'No se sabe con qué cuenta de Alegra se emitió la factura (el pedido no tiene sede).',
        );
      }

      const cause = `Anulado desde SmartLogística: ${order.voidReason ?? 'sin motivo'}`;
      let result: AlegraVoidResult;
      try {
        result = await this.alegra.voidInvoiceInAlegra(
          warehouseId,
          { id: invoice.id, number: invoice.number },
          cause,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await prisma.order
          .update({ where: { id: orderId }, data: { alegraVoidError: msg.slice(0, 500) } })
          .catch(() => undefined);
        await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
        throw err;
      }

      const name = displayName(auth);
      await prisma.order.update({
        where: { id: orderId },
        data: {
          alegraVoidedAt: new Date(),
          alegraVoidedById: auth.userId,
          alegraVoidedByName: name,
          alegraVoidError: null,
        },
      });
      await prisma.orderEvent.create({
        data: {
          orderId,
          type: 'alegra_voided',
          actorId: auth.userId,
          actorName: name,
          data: {
            invoiceId: invoice.id,
            invoiceNumber: result.invoiceNumber,
            alreadyVoid: result.alreadyVoid,
            payments: result.payments,
            warehouseId,
          } as Prisma.InputJsonValue,
        },
      });
      const paysTxt =
        result.payments.length === 0
          ? ''
          : ` y ${result.payments.length === 1 ? 'su pago' : `sus ${result.payments.length} pagos`} (${result.payments
              .map((p) => p.number ?? p.id)
              .join(', ')})`;
      await prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: name,
          kind: 'system',
          body: (result.alreadyVoid
            ? `La factura ${result.invoiceNumber} ya estaba anulada en Alegra: quedó registrada como anulada.`
            : `Factura ${result.invoiceNumber}${paysTxt} ANULADA en Alegra.`
          ).slice(0, 500),
          imeis: [],
        },
      });
      await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
      return result;
    } finally {
      this.opLocks.delete(`${orderId}:void`);
    }
  }

  /**
   * La cuenta de Alegra con la que se EMITIO la factura: la sede guardada en
   * el evento (facturas nuevas) o, en las viejas, la sede actual del pedido
   * (un pedido facturado ya no se puede mover, asi que coincide).
   */
  private async invoiceWarehouseId(
    orderId: string,
    fallback: string | null,
  ): Promise<string | null> {
    const { prisma } = getTenantContext();
    const ev = await prisma.orderEvent.findFirst({
      where: { orderId, type: 'invoiced' },
      orderBy: { createdAt: 'desc' },
      select: { data: true },
    });
    const d = (ev?.data ?? {}) as Record<string, unknown>;
    return typeof d.warehouseId === 'string' && d.warehouseId ? d.warehouseId : fallback;
  }

  async listVoided(query: ListVoidedOrdersQuery, auth: AuthContext): Promise<VoidedOrdersResponse> {
    const { prisma } = getTenantContext();
    const canVoid = canVoidInAlegra(auth);
    // Contabilidad ve TODAS las sedes; el resto, las suyas (como en la sede).
    const allowed = canVoid ? null : await this.warehouses.accessibleWarehouseIds(auth);
    if (query.warehouse && allowed && !allowed.includes(query.warehouse)) {
      throw new ForbiddenException('Sin acceso a esta sede');
    }

    const scope: Prisma.OrderWhereInput = {
      voidRequestedAt: { not: null },
      ...(query.warehouse
        ? { warehouseId: query.warehouse }
        : allowed
          ? { warehouseId: { in: allowed } }
          : {}),
    };
    const q = query.q?.trim();
    const search: Prisma.OrderWhereInput = q
      ? {
          OR: [
            { externalId: { contains: q, mode: 'insensitive' } },
            { customerName: { contains: q, mode: 'insensitive' } },
            { customerDocument: { contains: q, mode: 'insensitive' } },
            { voidReason: { contains: q, mode: 'insensitive' } },
            {
              events: {
                some: {
                  type: 'invoiced',
                  data: { path: ['number'], string_contains: q },
                },
              },
            },
          ],
        }
      : {};
    const view: Prisma.OrderWhereInput =
      query.vista === 'pendientes'
        ? { alegraVoidedAt: null }
        : query.vista === 'anuladas'
          ? { alegraVoidedAt: { not: null } }
          : {};
    const where: Prisma.OrderWhereInput = { AND: [scope, search, view] };

    const PAGE = 50;
    const [total, pending, voided] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.count({ where: { AND: [scope, search, { alegraVoidedAt: null }] } }),
      prisma.order.count({ where: { AND: [scope, search, { alegraVoidedAt: { not: null } }] } }),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / PAGE));
    const page = Math.min(Math.max(1, query.page), totalPages);
    const rows = await prisma.order.findMany({
      where,
      orderBy: { voidRequestedAt: 'desc' },
      skip: (page - 1) * PAGE,
      take: PAGE,
      include: {
        items: { orderBy: { name: 'asc' }, select: { name: true, quantity: true } },
        warehouse: { select: { name: true } },
        events: {
          where: { type: 'invoiced' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { data: true },
        },
      },
    });

    const items: VoidedOrderRow[] = rows.map((o) => {
      const d = (o.events[0]?.data ?? null) as Record<string, unknown> | null;
      const str = (v: unknown) => (v == null ? '' : String(v));
      const product = o.items
        .map((i) => (i.quantity > 1 ? `${i.quantity} × ${i.name}` : i.name))
        .join(' + ');
      return {
        orderId: o.id,
        externalId: o.externalId,
        provider: o.provider as VoidedOrderRow['provider'],
        customerName: o.customerName,
        customerDocument: o.customerDocument,
        warehouseId: o.warehouseId,
        warehouseName: o.warehouse?.name ?? null,
        product: product || null,
        invoice: d ? { id: str(d.id), number: str(d.number), total: str(d.total) } : null,
        void: voidInfoOf(o)!,
      };
    });
    return { items, counts: { pending, voided }, canVoid, page, totalPages, total };
  }

  // === Drawer por pedido: detalle + conversacion + actividad ===

  async getDetail(orderId: string, auth: AuthContext): Promise<OrderDetail> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    const { prisma } = getTenantContext();
    // unreadMap REAL para este usuario: el separador "No leidos" del chat lo
    // necesita tambien al entrar por notificacion/deep-link (antes iba en 0).
    const [photoCount, unread, reactions] = await Promise.all([
      prisma.orderMessage.count({
        where: { orderId, kind: { in: ['imei_photo', 'serial_photo'] } },
      }),
      this.unreadMap(auth.userId, { orderIds: [orderId] }),
      this.reactionsMap([orderId], auth.userId),
    ]);
    return this.toDetail(
      order,
      photoCount > 0,
      unread.get(orderId)?.count ?? 0,
      auth.userId,
      reactions.get(orderId) ?? [],
    );
  }

  async listMessages(orderId: string, auth: AuthContext): Promise<OrderMessageDto[]> {
    await this.loadAccessibleOrder(orderId, auth);
    const { prisma } = getTenantContext();
    const rows = await prisma.orderMessage.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
      include: { reactions: true },
    });
    const live = await Promise.all(rows.map((m) => this.toMessage(m, auth.userId)));
    if (!canSeeAudit(auth)) return live;
    // El PROPIETARIO sigue viendo lo que se borro, en su sitio y en rojo.
    const deleted = await this.deletedMessages(orderId);
    if (deleted.length === 0) return live;
    return [...live, ...deleted].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Mensajes BORRADOS del chat de un pedido, tal como estaban (la foja que
   * dejo deleteMessage en la bitacora). Solo para el propietario.
   */
  private async deletedMessages(orderId: string): Promise<OrderMessageDto[]> {
    const gone = await this.audit.forResource(['chat.message_deleted'], `order:${orderId}`);
    const out = await Promise.all(
      gone.map(async (g): Promise<OrderMessageDto | null> => {
        const snap = g.meta.message as DeletedMessageSnapshot | undefined;
        if (!snap?.id || !snap.createdAt) return null;
        const dto = await this.toMessage({
          id: snap.id,
          orderId,
          authorId: snap.authorId ?? '',
          authorName: snap.authorName ?? '',
          kind: snap.kind ?? 'text',
          body: snap.body ?? null,
          caption: snap.caption ?? null,
          attachmentKey: snap.attachmentKey ?? null,
          attachmentUrl: null,
          attachmentMime: snap.attachmentMime ?? null,
          imeis: snap.imeis ?? [],
          mentions: snap.mentions ?? [],
          replyToId: snap.replyToId ?? null,
          editedAt: snap.editedAt ? new Date(snap.editedAt) : null,
          createdAt: new Date(snap.createdAt),
        }).catch(() => null);
        if (!dto) return null;
        return {
          ...dto,
          deleted: { at: g.createdAt.toISOString(), byName: g.actorName ?? 'Alguien' },
        };
      }),
    );
    return out.filter((m): m is OrderMessageDto => m !== null);
  }

  async postMessage(
    orderId: string,
    input: CreateOrderMessageInput,
    auth: AuthContext,
  ): Promise<OrderMessageDto> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    const { prisma } = getTenantContext();
    const mentionAll = input.mentionAll === true;
    const { mentions, superRecipients, personalSupers } = await this.resolveMentions(
      order,
      input.mentions,
      mentionAll,
      auth,
      input.superMentions,
    );
    const replyTo = await this.resolveReplyTo(orderId, input.replyToId);
    const msg = await prisma.orderMessage.create({
      data: {
        orderId,
        authorId: auth.userId,
        authorName: displayName(auth),
        kind: 'text',
        body: input.body,
        mentions,
        replyToId: replyTo?.id ?? null,
      },
    });
    await this.announceMessage(order, msg, {
      mentions,
      superRecipients,
      personalSupers,
      mentionAll,
      replyTo,
      preview: input.body ?? '',
      auth,
    });
    return this.toMessage(msg, auth.userId);
  }

  /**
   * Menciones validas del mensaje. Con SUPER MENCION (@todos) se suman como
   * destinatarios todos los que ven todas las sedes (admins y gestores) + los
   * operadores con acceso a la sede del pedido (nunca el autor): asi cuentan en
   * /mentions y en no-leidos, y ademas reciben su alerta persistente.
   *
   * SUPER MENCION INDIVIDUAL (📢@Nombre): la misma alerta, pero solo a las
   * personas nombradas asi (validas y que no sean el autor). Tambien cuentan
   * como mencion normal.
   */
  private async resolveMentions(
    order: { warehouseId: string | null },
    requested: string[] | undefined,
    mentionAll: boolean,
    auth: AuthContext,
    superRequested?: string[],
  ): Promise<{ mentions: string[]; superRecipients: string[]; personalSupers: string[] }> {
    const { tenantId, prisma } = getTenantContext();
    const valid = new Set(
      await this.validMentions(tenantId, [...(requested ?? []), ...(superRequested ?? [])]),
    );
    let mentions = [...new Set((requested ?? []).filter((id) => valid.has(id)))];
    const personalSupers = [
      ...new Set((superRequested ?? []).filter((id) => valid.has(id) && id !== auth.userId)),
    ];
    let superRecipients: string[] = [];
    if (mentionAll) {
      const memberships = await this.control.membership.findMany({
        where: { tenantId },
        select: { userId: true, role: true },
      });
      const operatorIds = memberships.filter((m) => m.role === 'OPERATOR').map((m) => m.userId);
      let allowedOperators = new Set<string>();
      if (order.warehouseId && operatorIds.length > 0) {
        const links = await prisma.warehouseMember.findMany({
          where: { warehouseId: order.warehouseId, userId: { in: operatorIds } },
          select: { userId: true },
        });
        allowedOperators = new Set(links.map((l) => l.userId));
      }
      superRecipients = memberships
        .filter(
          (m) =>
            m.userId !== auth.userId && (m.role !== 'OPERATOR' || allowedOperators.has(m.userId)),
        )
        .map((m) => m.userId);
      mentions = [...new Set([...mentions, ...superRecipients])];
    }
    if (personalSupers.length > 0) {
      mentions = [...new Set([...mentions, ...personalSupers])];
      superRecipients = [...new Set([...superRecipients, ...personalSupers])];
    }
    return { mentions, superRecipients, personalSupers };
  }

  /** La cita solo vale si el mensaje citado es de ESTE pedido. */
  private async resolveReplyTo(
    orderId: string,
    replyToId: string | undefined,
  ): Promise<{ id: string; authorId: string } | null> {
    if (!replyToId) return null;
    const { prisma } = getTenantContext();
    return prisma.orderMessage.findFirst({
      where: { id: replyToId, orderId },
      select: { id: true, authorId: true },
    });
  }

  /**
   * Avisa de un mensaje NUEVO del chat (texto o adjunto): super mencion, SSE
   * para los chats abiertos y las campanas, marca de leido del autor y web
   * push. Antes esto vivia dentro de postMessage y un adjunto con texto no
   * avisaba a nadie: la mencion de la foto se perdia.
   */
  private async announceMessage(
    order: { id: string; externalId: string; customerName: string; warehouseId: string | null },
    msg: { id: string; kind: string; createdAt: Date },
    opts: {
      mentions: string[];
      /** Todos los que reciben alerta de super mencion (@todos y 📢@Nombre). */
      superRecipients: string[];
      /** Los nombrados con 📢 (su alerta dice "te hizo una super mencion"). */
      personalSupers: string[];
      mentionAll: boolean;
      replyTo: { id: string; authorId: string } | null;
      /** Texto del aviso: el cuerpo, o el pie de foto, o "📷 Foto". */
      preview: string;
      auth: AuthContext;
    },
  ): Promise<void> {
    const { tenantId, prisma } = getTenantContext();
    const { mentions, superRecipients, personalSupers, mentionAll, replyTo, auth } = opts;
    const orderId = order.id;
    const personal = new Set(personalSupers);
    // Alertas de SUPER MENCION: una fila por destinatario. Persisten hasta que
    // cada quien la cierre — el que no esta en la plataforma la ve al volver.
    // Va ANTES del aviso en vivo (el "ya lo vi" del receptor no puede llegar
    // antes que la fila) y es best-effort: el mensaje ya se guardo.
    if (superRecipients.length > 0) {
      try {
        await prisma.superMentionAlert.createMany({
          data: superRecipients.map((userId) => ({
            orderId,
            messageId: msg.id,
            userId,
            authorName: displayName(auth),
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

    // AL PESTAÑEO: chat.message se publica PRIMERO (es lo que pinta el mensaje
    // en el chat abierto del receptor); lo secundario (marcar leido, push) va
    // despues y no puede retrasarlo.
    // Participantes (avisos y push: quien ESCRIBIO en el pedido) y bandejas que
    // cambian con este mensaje (Chats / Menciones: cualquiera que figure como
    // autor —tambien de un mensaje de sistema— o mencionado). Una sola consulta
    // y best-effort: el mensaje YA se guardo, y un fallo aqui (base saturada)
    // no puede convertir el envio en un error que invite a reenviarlo.
    let participants: string[] = [auth.userId];
    let feedUserIds: string[] = [auth.userId, ...mentions];
    try {
      const thread = await prisma.orderMessage.findMany({
        where: { orderId },
        select: { authorId: true, kind: true, mentions: true },
      });
      participants = [
        ...new Set([
          ...thread.filter((m) => m.kind !== 'system').map((m) => m.authorId),
          auth.userId,
        ]),
      ];
      feedUserIds = [
        ...new Set([...thread.flatMap((m) => [m.authorId, ...m.mentions]), auth.userId]),
      ];
    } catch (err) {
      this.logger.warn(
        `Participantes del pedido ${orderId} no disponibles: ${err instanceof Error ? err.message : err}`,
      );
    }
    await this.realtime.publish(tenantId, {
      kind: 'chat.message',
      orderId,
      externalId: order.externalId,
      customerName: order.customerName,
      warehouseId: order.warehouseId,
      messageId: msg.id,
      // 'text' se inyecta tal cual en el chat abierto; un adjunto no (su URL
      // va firmada): el receptor lo trae con un refetch.
      messageKind: msg.kind,
      authorId: auth.userId,
      authorName: displayName(auth),
      // Cuerpo COMPLETO: el chat abierto del receptor lo inyecta directo a su
      // cache (aparece al instante, sin refetch).
      body: opts.preview,
      mentions,
      replyToId: replyTo?.id ?? null,
      replyToAuthorId: replyTo?.authorId ?? null,
      participantIds: participants,
      feedUserIds,
      // Alerta modal + sonido: superMentionIds dice A QUIEN (@todos y 📢);
      // personalSuperIds, a quien lo nombraron a el solo.
      superMention: superRecipients.length > 0,
      superMentionIds: superRecipients,
      personalSuperIds: personalSupers,
      createdAt: msg.createdAt.toISOString(),
    });
    // Quien escribe obviamente ya "leyo" el hilo -> marcar leido para no contarse a si mismo.
    // SIN orders.refresh: chat.message ya refresca la lista (no leidos) y las
    // bandejas. Con el refresh, CADA pestaña abierta recargaba lista + conteos
    // + pulso con cada mensaje que alguien escribia, y eso tumbaba la base.
    // Best-effort, igual que lo de abajo: el mensaje ya se guardo y se anuncio.
    await this.touchRead(orderId, auth.userId).catch(() => undefined);

    // WEB PUSH (app CERRADA): mencionados con titulo especial; respondido y
    // demas participantes con el generico. Nunca al propio autor. El titulo
    // lleva el NOMBRE DEL CLIENTE del pedido (no el MKT).
    const url = order.warehouseId
      ? `/warehouses/${order.warehouseId}?order=${orderId}`
      : `/orders?order=${orderId}`;
    const preview = opts.preview.slice(0, 120);
    const sede = order.warehouseId
      ? ((
          await prisma.warehouse
            .findUnique({ where: { id: order.warehouseId }, select: { name: true } })
            .catch(() => null)
        )?.name ?? 'PEDIDOS GENERALES')
      : 'PEDIDOS GENERALES';
    const mentioned = new Set(mentions.filter((id) => id !== auth.userId));
    const supers = new Set(superRecipients);
    const others = new Set(
      [...participants, replyTo?.authorId ?? '']
        .filter(Boolean)
        .filter((id) => id !== auth.userId && !mentioned.has(id)),
    );
    void Promise.all([
      this.push.sendToUsers(
        [...mentioned].filter((id) => supers.has(id)),
        {
          title: `📢 SÚPER MENCIÓN · ${sede} · ${order.customerName}`,
          body: preview,
          url,
          author: displayName(auth),
          msg: preview,
          customer: order.customerName,
          sede,
        },
      ),
      this.push.sendToUsers(
        [...mentioned].filter((id) => !supers.has(id)),
        {
          title: `${sede} · ${order.customerName}`,
          body: preview,
          url,
          author: displayName(auth),
          msg: preview,
          customer: order.customerName,
          sede,
        },
      ),
      this.push.sendToUsers([...others], {
        title: `${sede} · ${order.customerName}`,
        body: preview,
        url,
        author: displayName(auth),
        msg: preview,
        customer: order.customerName,
        sede,
      }),
    ]).catch(() => undefined);
  }

  /**
   * Señal "esta escribiendo" (efimera, sin DB): se publica por SSE y los chats
   * abiertos de ese pedido la muestran unos segundos. El cliente la manda
   * throttled desde la primera letra.
   */
  async typing(orderId: string, auth: AuthContext): Promise<void> {
    await this.loadAccessibleOrder(orderId, auth);
    const { tenantId } = getTenantContext();
    await this.realtime.publish(tenantId, {
      kind: 'chat.typing',
      orderId,
      userId: auth.userId,
      userName: displayName(auth),
    });
  }

  /** Alterna MI reaccion con un emoji sobre un mensaje. Devuelve el mensaje actualizado. */
  async toggleReaction(
    orderId: string,
    messageId: string,
    emoji: string,
    auth: AuthContext,
  ): Promise<OrderMessageDto> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    const { tenantId, prisma } = getTenantContext();
    const msg = await prisma.orderMessage.findUnique({ where: { id: messageId } });
    if (!msg || msg.orderId !== orderId) throw new NotFoundException('Mensaje no encontrado');
    if (msg.kind === 'system') {
      throw new ForbiddenException('Los mensajes de sistema no admiten reacciones.');
    }

    const key = { messageId_userId_emoji: { messageId, userId: auth.userId, emoji } };
    const existing = await prisma.messageReaction.findUnique({ where: key });
    if (existing) {
      await prisma.messageReaction.delete({ where: key });
      // Evento tambien al QUITAR (removed: true): los chats abiertos actualizan
      // el chip al instante. No genera sonido/notificacion en el cliente.
      await this.realtime.publish(tenantId, {
        kind: 'chat.reaction',
        removed: true,
        orderId,
        externalId: order.externalId,
        customerName: order.customerName,
        warehouseId: order.warehouseId,
        messageId,
        emoji,
        reactorId: auth.userId,
        reactorName: displayName(auth),
        messageAuthorId: msg.authorId,
      });
    } else {
      await prisma.messageReaction.create({
        data: { messageId, userId: auth.userId, userName: displayName(auth), emoji },
      });
      // Notificar SOLO al reaccionar (no al quitar): el autor del mensaje
      // recibe sonido/notificacion en su cliente.
      await this.realtime.publish(tenantId, {
        kind: 'chat.reaction',
        removed: false,
        orderId,
        externalId: order.externalId,
        customerName: order.customerName,
        warehouseId: order.warehouseId,
        messageId,
        emoji,
        reactorId: auth.userId,
        reactorName: displayName(auth),
        messageAuthorId: msg.authorId,
      });
      if (msg.authorId !== auth.userId) {
        // WEB PUSH al autor del mensaje (aunque tenga la app cerrada).
        const sede = order.warehouseId
          ? ((
              await prisma.warehouse.findUnique({
                where: { id: order.warehouseId },
                select: { name: true },
              })
            )?.name ?? 'PEDIDOS GENERALES')
          : 'PEDIDOS GENERALES';
        void this.push
          .sendToUsers([msg.authorId], {
            title: `${sede} · ${order.customerName}`,
            body: msg.body ? `A: "${msg.body.slice(0, 100)}"` : 'A tu mensaje',
            url: order.warehouseId
              ? `/warehouses/${order.warehouseId}?order=${orderId}`
              : `/orders?order=${orderId}`,
            author: displayName(auth),
            msg: `reaccionó ${emoji}`,
            customer: order.customerName,
            sede,
          })
          .catch(() => undefined);
      }
    }

    // SIN orders.refresh: chat.reaction ya actualiza los chats abiertos, y una
    // reaccion a un mensaje no cambia la lista (sus chips son las del pedido,
    // toggleOrderReaction) ni el pulso. Con el refresh, cada 👍 recargaba
    // lista + conteos + pulso en TODAS las pestañas.
    const fresh = await prisma.orderMessage.findUniqueOrThrow({
      where: { id: messageId },
      include: { reactions: true },
    });
    return this.toMessage(fresh, auth.userId);
  }

  /**
   * Alertas de SUPER MENCION sin cerrar para el usuario (se muestran al
   * volver): de pedidos y de garantias, @todos o personales (📢@Nombre).
   */
  async pendingSuperMentions(auth: AuthContext): Promise<SuperMentionAlertDto[]> {
    const { prisma } = getTenantContext();
    const rows = await prisma.superMentionAlert.findMany({
      where: { userId: auth.userId, seenAt: null },
      orderBy: { createdAt: 'desc' },
      take: 5,
      include: {
        order: { select: { externalId: true, customerName: true, warehouseId: true } },
      },
    });
    if (rows.length === 0) return [];
    const orderIds = [...new Set(rows.map((r) => r.orderId).filter((id): id is string => !!id))];
    const warrantyIds = [
      ...new Set(rows.map((r) => r.warrantyId).filter((id): id is string => !!id)),
    ];
    const [invoicedRows, warranties] = await Promise.all([
      orderIds.length > 0
        ? prisma.orderEvent.findMany({
            where: {
              orderId: { in: orderIds },
              type: { in: [...FINALIZED_EVENTS, 'vtex_invoiced_external'] },
            },
            select: { orderId: true },
            distinct: ['orderId'],
          })
        : Promise.resolve([] as Array<{ orderId: string }>),
      // Consulta aparte (no include): donde aun no existen las garantias, las
      // alertas de pedidos siguen funcionando.
      warrantyIds.length > 0
        ? prisma.warranty.findMany({
            where: { id: { in: warrantyIds } },
            select: { id: true, number: true, customerName: true },
          })
        : Promise.resolve([] as Array<{ id: string; number: number; customerName: string }>),
    ]);
    const invoiced = new Set(invoicedRows.map((e) => e.orderId));
    const warrantyById = new Map(warranties.map((w) => [w.id, w]));

    const out: SuperMentionAlertDto[] = [];
    for (const r of rows) {
      const scope = r.scope === 'personal' ? ('personal' as const) : ('all' as const);
      const base = {
        id: r.id,
        messageId: r.messageId,
        authorName: r.authorName,
        preview: r.preview,
        scope,
        createdAt: r.createdAt.toISOString(),
      };
      if (r.warrantyId) {
        const w = warrantyById.get(r.warrantyId);
        if (!w) continue;
        out.push({
          ...base,
          source: 'warranty',
          warrantyId: w.id,
          orderId: '',
          externalId: `#${String(w.number).padStart(4, '0')}`,
          customerName: w.customerName,
          warehouseId: null,
          stage: 'general',
        });
        continue;
      }
      if (!r.orderId || !r.order) continue;
      out.push({
        ...base,
        source: 'order',
        warrantyId: null,
        orderId: r.orderId,
        externalId: r.order.externalId,
        customerName: r.order.customerName,
        warehouseId: r.order.warehouseId,
        stage: r.order.warehouseId ? (invoiced.has(r.orderId) ? 'invoiced' : 'pending') : 'general',
      });
    }
    return out;
  }

  /** Cierra (ack) las alertas de super mencion del usuario para esos mensajes. */
  async ackSuperMentions(messageIds: string[], auth: AuthContext): Promise<{ ok: true }> {
    const { prisma } = getTenantContext();
    if (messageIds.length > 0) {
      await prisma.superMentionAlert.updateMany({
        where: { userId: auth.userId, messageId: { in: messageIds }, seenAt: null },
        data: { seenAt: new Date() },
      });
    }
    return { ok: true };
  }

  /** Filtra las menciones a userIds que de verdad son miembros del workspace. */
  private async validMentions(tenantId: string, mentions?: string[]): Promise<string[]> {
    const ids = [...new Set((mentions ?? []).filter(Boolean))];
    if (ids.length === 0) return [];
    const members = await this.control.membership.findMany({
      where: { tenantId, userId: { in: ids } },
      select: { userId: true },
    });
    return members.map((m) => m.userId);
  }

  /** Upsert del estado de lectura del hilo de un pedido para un usuario (lastReadAt = ahora). */
  private async touchRead(orderId: string, userId: string): Promise<void> {
    const { prisma } = getTenantContext();
    await prisma.orderRead.upsert({
      where: { orderId_userId: { orderId, userId } },
      create: { orderId, userId, lastReadAt: new Date() },
      update: { lastReadAt: new Date() },
    });
    this.dropFeeds(userId);
  }

  /**
   * Marca como leido el hilo del pedido (al abrir la conversacion). No publica
   * por SSE a proposito: es un cambio del propio usuario, y publicar haria que
   * TODOS refresquen el chat sin motivo. El cliente invalida sus vistas local.
   */
  async markRead(orderId: string, auth: AuthContext): Promise<void> {
    await this.loadAccessibleOrder(orderId, auth);
    await this.touchRead(orderId, auth.userId);
  }

  /**
   * No leidos por pedido para un usuario: mensajes de OTROS (no de sistema)
   * creados despues de su `lastReadAt` de cada hilo. Un solo par de queries.
   *  - `orderIds`: acota a esos pedidos (badge de la lista).
   *  - `scopeWarehouseIds`: null = admin (todo); si no, solo pedidos de esas sedes.
   *  - `since`: piso temporal (para la bandeja, evita escanear todo el historial).
   */
  private async unreadMap(
    userId: string,
    opts: { orderIds?: string[]; scopeWarehouseIds?: string[] | null; since?: Date } = {},
  ): Promise<Map<string, UnreadInfo>> {
    const { prisma } = getTenantContext();
    const result = new Map<string, UnreadInfo>();

    const messageWhere: Prisma.OrderMessageWhereInput = {
      authorId: { not: userId },
      kind: { not: 'system' },
    };
    if (opts.orderIds) {
      if (opts.orderIds.length === 0) return result;
      messageWhere.orderId = { in: opts.orderIds };
    }
    if (opts.since) messageWhere.createdAt = { gte: opts.since };
    if (opts.scopeWarehouseIds)
      messageWhere.order = { warehouseId: { in: opts.scopeWarehouseIds } };

    const [reads, messages] = await Promise.all([
      prisma.orderRead.findMany({
        where: { userId, ...(opts.orderIds ? { orderId: { in: opts.orderIds } } : {}) },
        select: { orderId: true, lastReadAt: true },
      }),
      prisma.orderMessage.findMany({
        where: messageWhere,
        select: {
          orderId: true,
          createdAt: true,
          mentions: true,
          kind: true,
          body: true,
          authorName: true,
        },
        orderBy: { createdAt: 'asc' },
        take: 5000, // guardarril; a escala de PyME no se alcanza
      }),
    ]);

    const lastRead = new Map(reads.map((r) => [r.orderId, r.lastReadAt.getTime()]));
    for (const m of messages) {
      // Sin fila de lectura => nunca abrio el hilo => todo cuenta como no leido.
      if (m.createdAt.getTime() <= (lastRead.get(m.orderId) ?? 0)) continue;
      const prev = result.get(m.orderId);
      const mentioned = m.mentions.includes(userId);
      if (prev) {
        prev.count += 1;
        prev.mentioned = prev.mentioned || mentioned;
        prev.lastAt = m.createdAt;
        prev.preview = messagePreview(m.kind, m.body);
        prev.lastAuthor = m.authorName;
      } else {
        result.set(m.orderId, {
          count: 1,
          mentioned,
          lastAt: m.createdAt,
          preview: messagePreview(m.kind, m.body),
          lastAuthor: m.authorName,
        });
      }
    }
    return result;
  }

  /**
   * Bandeja de la campana: pedidos con mensajes sin leer para el usuario, mas
   * recientes primero. Respeta el alcance por sede del operador.
   */
  async inbox(auth: AuthContext): Promise<Inbox> {
    const { prisma } = getTenantContext();
    const scope = await this.warehouses.accessibleWarehouseIds(auth);
    const since = new Date(Date.now() - 30 * 24 * 60 * 60_000); // ultimos 30 dias
    const unread = await this.unreadMap(auth.userId, { scopeWarehouseIds: scope, since });
    if (unread.size === 0) return { items: [], totalUnread: 0, mentions: 0 };

    const orders = await prisma.order.findMany({
      where: { id: { in: [...unread.keys()] } },
      select: { id: true, externalId: true, customerName: true, warehouseId: true },
    });
    const byId = new Map(orders.map((o) => [o.id, o]));

    const items: InboxItem[] = [];
    let totalUnread = 0;
    let mentions = 0;
    for (const [orderId, info] of unread) {
      const o = byId.get(orderId);
      if (!o) continue; // el pedido pudo borrarse
      totalUnread += info.count;
      if (info.mentioned) mentions += 1;
      items.push({
        orderId,
        externalId: o.externalId,
        customerName: o.customerName,
        warehouseId: o.warehouseId,
        unreadCount: info.count,
        mentioned: info.mentioned,
        lastMessageAt: info.lastAt.toISOString(),
        preview: info.preview,
        lastAuthor: info.lastAuthor,
      });
    }
    items.sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
    return { items, totalUnread, mentions };
  }

  /**
   * Menciones a mi (pagina "Menciones", tipo Google Chat): cada mensaje donde me
   * mencionaron, mas reciente primero, con el pedido y si sigue sin leer.
   */
  mentionsFeed(auth: AuthContext): Promise<MentionItem[]> {
    return this.cachedFeed('mentions', auth, () => this.loadMentionsFeed(auth));
  }

  private async loadMentionsFeed(auth: AuthContext): Promise<MentionItem[]> {
    const { prisma } = getTenantContext();
    const scope = await this.warehouses.accessibleWarehouseIds(auth);

    const messages = await prisma.orderMessage.findMany({
      where: {
        mentions: { has: auth.userId },
        ...(scope ? { order: { warehouseId: { in: scope } } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        orderId: true,
        authorName: true,
        kind: true,
        body: true,
        createdAt: true,
        order: {
          select: {
            externalId: true,
            customerName: true,
            warehouseId: true,
            warehouse: { select: { name: true } },
          },
        },
      },
    });
    if (messages.length === 0) return [];

    const orderIds = [...new Set(messages.map((m) => m.orderId))];
    const [reads, invoicedEvents] = await Promise.all([
      prisma.orderRead.findMany({
        where: { userId: auth.userId, orderId: { in: orderIds } },
        select: { orderId: true, lastReadAt: true },
      }),
      prisma.orderEvent.findMany({
        where: { orderId: { in: orderIds }, type: { in: FINALIZED_EVENTS } },
        select: { orderId: true },
        distinct: ['orderId'],
      }),
    ]);
    const lastRead = new Map(reads.map((r) => [r.orderId, r.lastReadAt.getTime()]));
    const invoiced = new Set(invoicedEvents.map((e) => e.orderId));

    return messages.map((m) => ({
      messageId: m.id,
      orderId: m.orderId,
      externalId: m.order.externalId,
      customerName: m.order.customerName,
      warehouseId: m.order.warehouseId,
      warehouseName: m.order.warehouse?.name ?? null,
      stage: !m.order.warehouseId ? 'general' : invoiced.has(m.orderId) ? 'invoiced' : 'pending',
      author: m.authorName,
      body: m.body ?? messagePreview(m.kind, m.body),
      createdAt: m.createdAt.toISOString(),
      unread: m.createdAt.getTime() > (lastRead.get(m.orderId) ?? 0),
      source: 'order' as const,
      warrantyId: null,
    }));
  }

  /**
   * Busqueda GLOBAL: pedidos en generales y en TODAS las sedes (por preparar y
   * facturados) por cliente, N.º, cedula o producto. Un operador solo busca en
   * sus sedes. Devuelve lo minimo para abrir el pedido donde corresponde.
   */
  /**
   * Condiciones del buscador (lista + buscador global): nombre, N° de pedido,
   * cedula, producto y TELEFONO. Para el telefono se busca tambien solo con
   * los digitos (los VTEX guardan "+57..." y los manuales los 10 digitos).
   */
  private searchConditions(q: string): Prisma.OrderWhereInput[] {
    const conditions: Prisma.OrderWhereInput[] = [
      { customerName: { contains: q, mode: 'insensitive' } },
      { externalId: { contains: q, mode: 'insensitive' } },
      { customerDocument: { contains: q, mode: 'insensitive' } },
      { customerPhone: { contains: q, mode: 'insensitive' } },
      { items: { some: { name: { contains: q, mode: 'insensitive' } } } },
    ];
    const digits = q.replace(/\D/g, '');
    if (digits.length >= 4 && digits !== q) {
      conditions.push({ customerPhone: { contains: digits } });
    }
    return conditions;
  }

  async globalSearch(q: string, auth: AuthContext): Promise<OrderSearchResult[]> {
    const { prisma } = getTenantContext();
    const scope = await this.warehouses.accessibleWarehouseIds(auth);

    const rows = await prisma.order.findMany({
      where: {
        ...(scope ? { warehouseId: { in: scope } } : {}),
        OR: this.searchConditions(q),
      },
      orderBy: { marketplaceCreatedAt: 'desc' },
      take: 20,
      select: {
        id: true,
        externalId: true,
        customerName: true,
        customerDocument: true,
        warehouseId: true,
        marketplaceCreatedAt: true,
        warehouse: { select: { name: true } },
        items: { select: { name: true }, orderBy: { name: 'asc' }, take: 1 },
      },
    });
    if (rows.length === 0) return [];

    const invoiced = new Set(
      (
        await prisma.orderEvent.findMany({
          where: { orderId: { in: rows.map((r) => r.id) }, type: { in: FINALIZED_EVENTS } },
          select: { orderId: true },
          distinct: ['orderId'],
        })
      ).map((e) => e.orderId),
    );

    return rows.map((r) => ({
      orderId: r.id,
      externalId: r.externalId,
      customerName: r.customerName,
      customerDocument: r.customerDocument,
      productName: r.items[0]?.name ?? null,
      warehouseId: r.warehouseId,
      warehouseName: r.warehouse?.name ?? null,
      stage: !r.warehouseId ? 'general' : invoiced.has(r.id) ? 'invoiced' : 'pending',
      createdAt: r.marketplaceCreatedAt.toISOString(),
    }));
  }

  /**
   * Edita el texto de un mensaje del chat. SOLO su autor, y solo mensajes de
   * texto (fotos/documentos/sistema no). El texto anterior se guarda en
   * OrderMessageEdit: todos ven "editado", pero el historial de lo que decia
   * solo lo abre el propietario (messageHistory).
   *
   * Las menciones se recalculan con el texto nuevo, pero editar no notifica:
   * ni push ni super mencion — eso queda para mensajes nuevos.
   */
  async editMessage(
    orderId: string,
    messageId: string,
    input: EditOrderMessageInput,
    auth: AuthContext,
  ): Promise<OrderMessageDto> {
    await this.loadAccessibleOrder(orderId, auth);
    const { tenantId, prisma } = getTenantContext();
    const msg = await prisma.orderMessage.findUnique({
      where: { id: messageId },
      include: { reactions: true },
    });
    if (!msg || msg.orderId !== orderId) {
      throw new NotFoundException('Mensaje no encontrado');
    }
    if (msg.kind !== 'text') {
      throw new BadRequestException('Solo se pueden editar los mensajes de texto.');
    }
    if (msg.authorId !== auth.userId) {
      throw new ForbiddenException('Solo quien escribió el mensaje puede editarlo.');
    }
    // Sin cambios: no se ensucia el historial con una "edicion" vacia.
    if ((msg.body ?? '') === input.body) return this.toMessage(msg, auth.userId);

    const mentions = await this.validMentions(tenantId, input.mentions);
    const editedAt = new Date();
    const [, fresh] = await prisma.$transaction([
      prisma.orderMessageEdit.create({
        data: {
          messageId,
          previousBody: msg.body,
          editedById: auth.userId,
          editedByName: displayName(auth),
          createdAt: editedAt,
        },
      }),
      prisma.orderMessage.update({
        where: { id: messageId },
        data: { body: input.body, mentions, editedAt },
        include: { reactions: true },
      }),
    ]);

    // Los chats abiertos cambian el texto en su cache al instante.
    await this.realtime.publish(tenantId, {
      kind: 'chat.edit',
      orderId,
      messageId,
      authorId: auth.userId,
      body: input.body,
      mentions,
      editedAt: editedAt.toISOString(),
    });
    return this.toMessage(fresh, auth.userId);
  }

  /** Versiones de un mensaje editado, de la original a la actual. Solo el propietario. */
  async messageHistory(
    orderId: string,
    messageId: string,
    auth: AuthContext,
  ): Promise<OrderMessageHistory> {
    if (!canSeeAudit(auth)) {
      throw new ForbiddenException('Solo el propietario ve el historial de un mensaje.');
    }
    await this.loadAccessibleOrder(orderId, auth);
    const { prisma } = getTenantContext();
    const msg = await prisma.orderMessage.findUnique({
      where: { id: messageId },
      include: { edits: { orderBy: { createdAt: 'asc' } } },
    });
    if (!msg || msg.orderId !== orderId) {
      throw new NotFoundException('Mensaje no encontrado');
    }
    // Cada edicion guarda el texto que REEMPLAZO: la version i se escribio
    // cuando se creo el mensaje (i=0) o en la edicion i-1, y la ultima es el
    // texto actual.
    const versions = msg.edits.map((e, i) => ({
      body: e.previousBody,
      at: (i === 0 ? msg.createdAt : msg.edits[i - 1]!.createdAt).toISOString(),
      byName: i === 0 ? msg.authorName : msg.edits[i - 1]!.editedByName,
    }));
    const last = msg.edits[msg.edits.length - 1];
    versions.push({
      body: msg.body,
      at: (last?.createdAt ?? msg.createdAt).toISOString(),
      byName: last?.editedByName ?? msg.authorName,
    });
    return { versions };
  }

  /**
   * Elimina un mensaje del chat (incluidas las fotos). Puede hacerlo el autor del
   * mensaje o un administrador. No se permite borrar mensajes de sistema.
   *
   * Para el equipo el mensaje desaparece, pero NO se pierde: queda copiado en la
   * bitacora (y su adjunto sigue en storage) para que el PROPIETARIO lo siga
   * viendo en el chat, en rojo, con quien y cuando lo borro.
   */
  async deleteMessage(orderId: string, messageId: string, auth: AuthContext): Promise<void> {
    await this.loadAccessibleOrder(orderId, auth);
    const { tenantId, prisma } = getTenantContext();
    const msg = await prisma.orderMessage.findUnique({ where: { id: messageId } });
    if (!msg || msg.orderId !== orderId) {
      throw new NotFoundException('Mensaje no encontrado');
    }
    if (msg.kind === 'system') {
      throw new ForbiddenException('Los mensajes de sistema no se pueden eliminar.');
    }
    if (!isAdmin(auth) && msg.authorId !== auth.userId) {
      throw new ForbiddenException('Solo el autor o un administrador puede eliminar el mensaje.');
    }

    await prisma.orderMessage.delete({ where: { id: messageId } });
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    // El borrado no viaja como evento de chat: las bandejas se recalculan aqui.
    this.bumpFeeds(tenantId);

    const order = await prisma.order
      .findUnique({ where: { id: orderId }, select: { externalId: true, customerName: true } })
      .catch(() => null);
    const snapshot: DeletedMessageSnapshot = {
      id: msg.id,
      kind: msg.kind,
      authorId: msg.authorId,
      authorName: msg.authorName,
      body: msg.body,
      caption: msg.caption,
      attachmentKey: msg.attachmentKey,
      attachmentMime: msg.attachmentMime,
      imeis: msg.imeis,
      mentions: msg.mentions,
      replyToId: msg.replyToId,
      editedAt: msg.editedAt?.toISOString() ?? null,
      createdAt: msg.createdAt.toISOString(),
    };
    await this.audit.log(actorOf(auth), {
      action: 'chat.message_deleted',
      resource: `order:${orderId}`,
      summary:
        msg.authorId === auth.userId
          ? 'Eliminó un mensaje suyo del chat'
          : `Eliminó un mensaje de ${msg.authorName} del chat`,
      // Lo que decia: el texto entero, o "📎 archivo · pie de foto".
      detail:
        msg.kind === 'text'
          ? msg.body
          : [messagePreview(msg.kind, msg.body), msg.caption].filter(Boolean).join(' · '),
      data: {
        message: snapshot,
        externalId: order?.externalId ?? null,
        customerName: order?.customerName ?? null,
      },
    });
  }

  /** Linea de tiempo del pedido (pestaña Actividad). Solo el propietario. */
  async listEvents(orderId: string, auth: AuthContext): Promise<OrderEventDto[]> {
    if (!canSeeAudit(auth)) {
      throw new ForbiddenException('Solo el propietario ve la actividad del pedido.');
    }
    await this.loadAccessibleOrder(orderId, auth);
    const { prisma } = getTenantContext();
    const rows = await prisma.orderEvent.findMany({
      where: { orderId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((e) => this.toEvent(e));
  }

  /**
   * Sube la foto de un dispositivo (kind=imei|serial): lee el/los codigo(s) con IA
   * (IMEI valida Luhn; serial no). SOLO si hay al menos uno guarda la imagen en
   * storage y crea el mensaje (imei_photo/serial_photo). Ademas busca cada codigo
   * en el catalogo de compras y devuelve los matches (producto/costo/proveedor).
   * Si la imagen no contiene ningun codigo -> error (no se guarda nada).
   */
  async addDevicePhoto(
    orderId: string,
    file: { buffer: Buffer; mimetype: string },
    kind: DevicePhotoKind,
    auth: AuthContext,
  ): Promise<DevicePhotoResponse> {
    await this.loadAccessibleOrder(orderId, auth);
    const { tenantId, prisma } = getTenantContext();

    const mime = file.mimetype as ImageMime;
    if (!(mime in IMAGE_EXT)) {
      throw new BadRequestException('Formato no soportado. Sube una imagen JPG, PNG, WEBP o GIF.');
    }

    // 1+2 EN PARALELO: la IA lee el codigo mientras la imagen sube al storage
    // (antes iban en serie y se sumaban los tiempos). Si la IA no encuentra
    // nada, la imagen recien subida se borra (best-effort) y se corta.
    const base64 = file.buffer.toString('base64');
    const key = `tenants/${tenantId}/orders/${orderId}/${randomUUID()}.${IMAGE_EXT[mime]}`;
    const [codes] = await Promise.all([
      kind === 'imei' ? this.ai.extractImeis(base64, mime) : this.ai.extractSerials(base64, mime),
      this.storage.put(key, file.buffer, mime),
    ]);
    if (codes.length === 0) {
      void this.storage.delete(key).catch(() => undefined);
      throw new BadRequestException(
        kind === 'imei'
          ? 'No se detecto ningun IMEI valido en la imagen. Sube una foto nitida del IMEI.'
          : 'No se detecto ningun serial en la imagen. Sube una foto nitida del serial.',
      );
    }

    // 3. Registrar el mensaje en la conversacion del pedido.
    const msg = await prisma.orderMessage.create({
      data: {
        orderId,
        authorId: auth.userId,
        authorName: displayName(auth),
        kind: kind === 'imei' ? 'imei_photo' : 'serial_photo',
        body: null,
        attachmentKey: key,
        attachmentMime: mime,
        imeis: codes,
      },
    });
    await this.dropFeedsForOrder(orderId);
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });

    // 4. Buscar cada codigo en el catalogo de compras (best-effort).
    const matches = await this.catalog.findByCodes(codes).catch(() => [] as CatalogMatch[]);
    return { message: await this.toMessage(msg), matches };
  }

  /**
   * Sube un adjunto NORMAL al chat (foto / video / archivo) — sin lectura de
   * IMEI/serial ni catalogo: solo se guarda y se muestra en la conversacion. El
   * nombre original queda en `body` (para descargar/rotular). kind='file'; el
   * front decide como pintarlo segun el mime (imagen inline, video, o tarjeta).
   */
  async addAttachment(
    orderId: string,
    file: { buffer: Buffer; mimetype: string; originalname?: string },
    auth: AuthContext,
    caption?: string,
    extras: {
      mentions?: string[];
      mentionAll?: boolean;
      superMentions?: string[];
      replyToId?: string;
    } = {},
  ): Promise<OrderMessageDto> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    const { tenantId, prisma } = getTenantContext();

    if (!this.storage.isConfigured()) {
      throw new BadRequestException('El almacenamiento de archivos no esta configurado.');
    }
    if (!file?.buffer?.length) {
      throw new BadRequestException('El archivo llego vacio.');
    }

    const mime = (file.mimetype || 'application/octet-stream').toLowerCase();
    const originalName = (file.originalname ?? '').trim() || `archivo-${Date.now()}`;
    const ext = extFromNameOrMime(originalName, mime);
    const key = `tenants/${tenantId}/orders/${orderId}/${slugForKey(originalName)}-${randomUUID()}${ext}`;

    await this.storage.put(key, file.buffer, mime, contentDisposition(originalName));

    // El pie de foto se trata como cualquier texto del chat: sus @menciones
    // notifican, @todos es super mencion y puede responder citando.
    const text = caption?.trim().slice(0, 2000) || null;
    const mentionAll = Boolean(text) && extras.mentionAll === true;
    const { mentions, superRecipients, personalSupers } = text
      ? await this.resolveMentions(order, extras.mentions, mentionAll, auth, extras.superMentions)
      : {
          mentions: [] as string[],
          superRecipients: [] as string[],
          personalSupers: [] as string[],
        };
    const replyTo = await this.resolveReplyTo(orderId, extras.replyToId);

    const msg = await prisma.orderMessage.create({
      data: {
        orderId,
        authorId: auth.userId,
        authorName: displayName(auth),
        kind: 'file',
        body: originalName,
        // Texto que acompaña al adjunto (estilo WhatsApp): mismo mensaje.
        caption: text,
        attachmentKey: key,
        attachmentMime: mime,
        imeis: [],
        mentions,
        replyToId: replyTo?.id ?? null,
      },
    });
    await this.announceMessage(order, msg, {
      mentions,
      superRecipients,
      personalSupers,
      mentionAll,
      replyTo,
      preview: text ?? attachmentLabel(mime, originalName),
      auth,
    });
    return this.toMessage(msg, auth.userId);
  }

  /** Busca codigos (IMEI/serial) en el catalogo — para re-mostrar los matches. */
  async lookupCodes(orderId: string, codes: string[], auth: AuthContext): Promise<CatalogMatch[]> {
    await this.loadAccessibleOrder(orderId, auth);
    return this.catalog.findByCodes(codes).catch(() => [] as CatalogMatch[]);
  }

  // === Facturacion ===

  /**
   * BANDEJA del chat interno: los pedidos donde PARTICIPO — porque escribi o
   * porque me mencionaron — ordenados por su ultimo mensaje.
   *
   * Ojo a la diferencia con `mentionsFeed`: alli cada fila es un mensaje que me
   * nombra; aqui cada fila es una CONVERSACION y lo que se muestra es lo ultimo
   * que se dijo en ella, lo haya escrito quien lo haya escrito. Por eso el orden
   * sale del hilo entero y no de cuando me nombraron: una bandeja que ordenara
   * por "cuando me hablaron" enterraria la respuesta que llego despues.
   */
  chatsFeed(auth: AuthContext): Promise<ChatInboxItem[]> {
    return this.cachedFeed('chats', auth, () => this.loadChatsFeed(auth));
  }

  private async loadChatsFeed(auth: AuthContext): Promise<ChatInboxItem[]> {
    const { prisma } = getTenantContext();
    const scope = await this.warehouses.accessibleWarehouseIds(auth);
    // Sin sedes asignadas no hay nada que pueda ver: cortar aqui evita ademas
    // un `IN ()` vacio, que en SQL no es valido.
    if (scope?.length === 0) return [];

    // DISTINCT ON = el ultimo mensaje de cada hilo. Va en crudo porque el
    // `distinct` de Prisma exige ordenar primero por la columna distinguida, y
    // aqui hace falta ordenar por fecha DENTRO de cada pedido.
    const scopeSql = scope
      ? Prisma.sql`AND o."warehouseId" IN (${Prisma.join(scope)})`
      : Prisma.empty;
    const rows = await prisma.$queryRaw<
      Array<{
        orderId: string;
        authorId: string;
        authorName: string;
        kind: string;
        body: string | null;
        createdAt: Date;
      }>
    >`
      SELECT * FROM (
        SELECT DISTINCT ON (m."orderId")
               m."orderId", m."authorId", m."authorName", m.kind, m.body, m."createdAt"
        FROM "OrderMessage" m
        JOIN "Order" o ON o.id = m."orderId"
        WHERE m."orderId" IN (
          SELECT mm."orderId" FROM "OrderMessage" mm
          WHERE mm."authorId" = ${auth.userId} OR ${auth.userId} = ANY(mm.mentions)
        ) ${scopeSql}
        ORDER BY m."orderId", m."createdAt" DESC
      ) t ORDER BY t."createdAt" DESC
      LIMIT 200`;
    if (rows.length === 0) return [];

    const orderIds = rows.map((r) => r.orderId);
    const [orders, invoicedEvents, unread] = await Promise.all([
      prisma.order.findMany({
        where: { id: { in: orderIds } },
        select: {
          id: true,
          externalId: true,
          customerName: true,
          warehouseId: true,
          warehouse: { select: { name: true } },
        },
      }),
      prisma.orderEvent.findMany({
        where: { orderId: { in: orderIds }, type: { in: FINALIZED_EVENTS } },
        select: { orderId: true },
        distinct: ['orderId'],
      }),
      this.unreadMap(auth.userId, { orderIds }),
    ]);
    const byId = new Map(orders.map((o) => [o.id, o]));
    const invoiced = new Set(invoicedEvents.map((e) => e.orderId));

    return rows.flatMap((r) => {
      const order = byId.get(r.orderId);
      // El pedido pudo borrarse entre las dos consultas: se salta en vez de
      // pintar una fila sin destino a la que no se puede entrar.
      if (!order) return [];
      const u = unread.get(r.orderId);
      return [
        {
          orderId: r.orderId,
          externalId: order.externalId,
          customerName: order.customerName,
          warehouseId: order.warehouseId,
          warehouseName: order.warehouse?.name ?? null,
          stage: !order.warehouseId
            ? ('general' as const)
            : invoiced.has(r.orderId)
              ? ('invoiced' as const)
              : ('pending' as const),
          lastAuthor: r.authorName,
          lastBody: messagePreview(r.kind, r.body),
          lastAt: r.createdAt.toISOString(),
          lastMine: r.authorId === auth.userId,
          unreadCount: u?.count ?? 0,
          mentioned: u?.mentioned ?? false,
        },
      ];
    });
  }

  /** Grupos de codigos por FOTO: cada foto (message) es un grupo (una linea/producto). */
  private async orderCodeGroups(orderId: string): Promise<string[][]> {
    const { prisma } = getTenantContext();
    const rows = await prisma.orderMessage.findMany({
      where: { orderId, kind: { in: ['imei_photo', 'serial_photo'] } },
      select: { imeis: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => r.imeis).filter((codes) => codes.length > 0);
  }

  /** Si el pedido ya fue facturado, devuelve la factura (del evento 'invoiced'); si no, null. */
  private async existingInvoice(orderId: string): Promise<ExistingInvoice | null> {
    const { prisma } = getTenantContext();
    const ev = await prisma.orderEvent.findFirst({
      where: { orderId, type: 'invoiced' },
      orderBy: { createdAt: 'desc' },
    });
    if (!ev) return null;
    const d = (ev.data ?? {}) as Record<string, unknown>;
    const asStr = (v: unknown): string => (v == null ? '' : String(v));
    return {
      id: asStr(d.id),
      number: asStr(d.number),
      status: asStr(d.status) || 'closed',
      total: asStr(d.total),
      createdAt: ev.createdAt.toISOString(),
    };
  }

  /**
   * Facturado POR FUERA de SmartLogistica (cerrado directo en VTEX): no se
   * factura ni se genera guia desde aqui — solo trazabilidad.
   */
  private async ensureNotExternallyInvoiced(orderId: string): Promise<void> {
    const { prisma } = getTenantContext();
    const ev = await prisma.orderEvent.findFirst({
      where: { orderId, type: 'vtex_invoiced_external' },
      select: { id: true },
    });
    if (ev) {
      throw new BadRequestException(
        'Este pedido fue facturado POR FUERA de SmartLogística: no permite facturar ni generar guía.',
      );
    }
  }

  /** Preview: cliente completo (del pedido) + una linea por FOTO (producto + precio). */
  async invoicePreview(orderId: string, auth: AuthContext): Promise<InvoicePreview> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    await this.ensureNotExternallyInvoiced(orderId);
    if (!order.warehouseId) {
      throw new BadRequestException('Asigna el pedido a una sede para poder facturar.');
    }

    // A quien factura esta sede en Alegra (null = al comprador). El panel lo
    // avisa: la factura contable puede ir a otro nombre que el del documento.
    const billedTo = await this.alegra.getFixedClient(order.warehouseId);

    // Si ya se facturo, no preparamos lineas: el front muestra la factura emitida.
    const invoice = await this.existingInvoice(orderId);
    if (invoice) {
      const c = extractInvoiceClient(order);
      // ¿Ya quedo cerrado (VTEX o montado a mano)? Con las guias apagadas el
      // panel ofrece reintentar el cierre si no.
      const closed = await getTenantContext().prisma.orderEvent.findFirst({
        where: { orderId, type: { in: FINALIZED_EVENTS } },
        select: { id: true },
      });
      return {
        invoice,
        billedTo,
        closed: Boolean(closed),
        lines: [],
        incomplete: null,
        void: voidInfoOf(order),
        client: {
          name: c.name,
          identification: c.identification,
          email: c.email,
          phone: c.phone,
          address: c.address?.street ?? null,
        },
      };
    }

    const groups = await this.orderCodeGroups(orderId);

    // Pedido MONTADO a mano sin fotos aun: la linea se siembra directo del
    // producto elegido al montarlo (sku = id del item de Alegra). Ya es exacta:
    // sin prorrateo ni veredicto de IA (el producto ES el del pedido).
    if (order.provider === 'manual' && groups.length === 0) {
      const client = extractInvoiceClient(order);
      return {
        invoice: null,
        billedTo,
        closed: false,
        void: null,
        lines: order.items.map((i) => ({
          codes: [],
          itemId: i.sku,
          productName: i.name,
          suggestedPrice: i.unitPrice.toString(),
          quantity: i.quantity,
          matched: true,
          mismatch: null,
        })),
        incomplete: null,
        client: {
          name: client.name,
          identification: client.identification,
          email: client.email,
          phone: client.phone,
          address: client.address?.street ?? null,
        },
      };
    }

    const lines = await this.alegra.invoicePreviewLines(order.warehouseId, groups, auth);

    // El precio de venta viene del PEDIDO (VTEX), no del precio de lista de Alegra.
    const vtexItems = order.items.map((i) => ({ name: i.name, unitPrice: i.unitPrice.toString() }));
    const priced = lines.map((l) => ({
      ...l,
      suggestedPrice: vtexPriceForProduct(l.productName, vtexItems) ?? l.suggestedPrice,
    }));

    // IA experta en celulares, sobre las lineas de las FOTOS: ¿cada producto
    // corresponde a ALGUNO del PEDIDO (modelo + almacenamiento + RAM)? ¿y no
    // falta nada (el reloj del combo)? Aqui solo AVISA en el panel; al facturar
    // el API vuelve a revisar las lineas finales (con estos veredictos ya en
    // cache) y pide confirmarlo. Best-effort: sin IA no hay aviso.
    const orderNames = order.items.map((i) => i.name).filter(Boolean);
    const [withVerdict, incomplete] = await Promise.all([
      Promise.all(
        priced.map(async (l) => ({
          ...l,
          mismatch:
            l.productName && orderNames.length > 0
              ? await this.productMismatch(orderId, orderNames, l.productName)
              : null,
        })),
      ),
      // Con alguna foto sin producto aun no se sabe que se va a facturar.
      priced.length > 0 && priced.every((l) => l.productName)
        ? this.incompleteness(
            order,
            priced.map((l) => ({ name: l.productName!, quantity: l.quantity ?? 1 })),
          )
        : Promise.resolve(null),
    ]);

    const client = extractInvoiceClient(order);
    return {
      invoice: null,
      billedTo,
      closed: false,
      void: null,
      // Precio sugerido = el del PRODUCTO en el pedido, sin envio ni recargos
      // (decision del usuario 2026-12-18: antes se repartia el total del pedido
      // entre las lineas y la factura salia con el envio sumado).
      lines: withVerdict,
      incomplete,
      client: {
        name: client.name,
        identification: client.identification,
        email: client.email,
        phone: client.phone,
        address: client.address?.street ?? null,
      },
    };
  }

  /**
   * ¿El producto a facturar `name` es el del pedido? Aviso de la IA o null
   * (coincide, o no se pudo revisar). Con cache por pedido + producto; un fallo
   * de la IA no se guarda (se reintenta la proxima vez).
   */
  private productMismatch(
    orderId: string,
    orderNames: string[],
    name: string,
  ): Promise<InvoiceMismatch | null> {
    // Mismo nombre que un producto del pedido (los montados a mano, que se
    // eligen del propio catalogo de Alegra): ni se pregunta.
    const target = normName(name);
    if (orderNames.some((n) => normName(n) === target)) return Promise.resolve(null);
    const key = `${orderId}:${name}`;
    if (this.productMatchCache.has(key)) {
      return Promise.resolve(this.productMatchCache.get(key) ?? null);
    }
    const pending = this.ai.verifyProductMatch(orderNames, name).then((verdict) => {
      if (!verdict) return null;
      const mismatch = verdict.match
        ? null
        : { expected: verdict.expected, found: name, note: verdict.note };
      cacheSet(this.productMatchCache, key, mismatch);
      return mismatch;
    });
    return withTimeout(pending, INVOICE_CHECK_TIMEOUT_MS, null);
  }

  /**
   * ¿Las lineas traen TODO el pedido? Aviso de lo que falta, o null.
   *
   * La IA solo se consulta cuando hay algo que revisar: un combo ("+ reloj")
   * o menos unidades facturadas que pedidas. Si la IA no responde, cuenta lo
   * seguro: menos unidades que las pedidas es incompleto siempre.
   */
  private async incompleteness(
    order: { id: string; items: Array<{ name: string; quantity: number }> },
    lines: Array<{ name: string; quantity: number }>,
  ): Promise<InvoiceIncomplete | null> {
    const items = order.items.filter((i) => i.name?.trim());
    if (items.length === 0 || lines.length === 0) return null;
    const ordered = items.reduce((s, i) => s + i.quantity, 0);
    const invoiced = lines.reduce((s, l) => s + l.quantity, 0);
    const short = invoiced < ordered;
    const combo = items.some((i) => COMBO_RE.test(i.name));
    if (!combo && !short) return null;

    const key =
      `${order.id}:` +
      JSON.stringify([
        items.map((i) => [normName(i.name), i.quantity]),
        lines.map((l) => [normName(l.name), l.quantity]).sort(),
      ]);
    let verdict: InvoiceIncomplete | null | 'unknown';
    if (this.completenessCache.has(key)) {
      verdict = this.completenessCache.get(key) ?? null;
    } else {
      const pending = this.ai
        .verifyInvoiceCompleteness(
          items.map((i) => ({ name: i.name, quantity: i.quantity })),
          lines,
        )
        .then((v): InvoiceIncomplete | null | 'unknown' => {
          if (!v) return 'unknown';
          const result = v.complete
            ? null
            : {
                missing: v.missing,
                note:
                  v.note.trim() ||
                  (v.missing.length > 0
                    ? `Falta facturar: ${v.missing.join(', ')}.`
                    : 'La factura no trae todo el pedido.'),
              };
          cacheSet(this.completenessCache, key, result);
          return result;
        });
      verdict = await withTimeout(pending, INVOICE_CHECK_TIMEOUT_MS, 'unknown' as const);
    }
    if (verdict && verdict !== 'unknown') return verdict;
    return short
      ? {
          missing: [],
          note: `El pedido trae ${ordered} producto${ordered === 1 ? '' : 's'} y la factura solo ${invoiced}.`,
        }
      : null;
  }

  /**
   * Avisos de la IA para unas lineas a facturar: productos que no son los del
   * pedido y lo que falte facturar. null = sin avisos (o no se pudo revisar).
   */
  private async invoiceWarnings(
    order: OrderWithItems,
    lines: Array<{ name: string | null; quantity: number }>,
  ): Promise<InvoiceWarnings | null> {
    const orderNames = order.items.map((i) => i.name).filter(Boolean);
    if (orderNames.length === 0 || lines.length === 0) return null;
    const named = lines.flatMap((l) =>
      l.name?.trim() ? [{ name: l.name.trim(), quantity: l.quantity }] : [],
    );
    const [mismatches, incomplete] = await Promise.all([
      Promise.all(named.map((l) => this.productMismatch(order.id, orderNames, l.name))),
      // Con alguna linea sin nombre no se sabe que se factura: no se adivina.
      named.length === lines.length ? this.incompleteness(order, named) : Promise.resolve(null),
    ]);
    const found = mismatches.filter((m): m is InvoiceMismatch => m !== null);
    if (found.length === 0 && !incomplete) return null;
    return { mismatches: found, incomplete, token: warningsToken(found, incomplete) };
  }

  /** Nombre de cada linea: el que manda el panel o, si falta, el del catalogo de Alegra. */
  private async invoiceLineNames(
    warehouseId: string,
    lines: CreateInvoiceLine[],
  ): Promise<Array<string | null>> {
    const unnamed = lines.filter((l) => !l.name?.trim()).map((l) => l.itemId);
    const resolved =
      unnamed.length > 0
        ? await withTimeout(
            this.alegra.itemNames(warehouseId, unnamed),
            INVOICE_CHECK_TIMEOUT_MS,
            new Map<string, string>(),
          )
        : new Map<string, string>();
    return lines.map((l) => l.name?.trim() || resolved.get(l.itemId) || null);
  }

  /**
   * Rastro de una factura emitida IGNORANDO avisos de la IA: un evento por tipo
   * de aviso en la actividad del pedido (y de ahi en Registros, con su filtro).
   * Best-effort: la factura ya quedo emitida.
   */
  private async recordIgnoredWarnings(
    orderId: string,
    warnings: InvoiceWarnings,
    invoiceNumber: string,
    auth: AuthContext,
  ): Promise<void> {
    const actor = { orderId, actorId: auth.userId, actorName: displayName(auth) };
    const rows: Prisma.OrderEventCreateManyInput[] = [];
    if (warnings.mismatches.length > 0) {
      rows.push({
        ...actor,
        type: IGNORED_MISMATCH_EVENT,
        data: { invoiceNumber, mismatches: warnings.mismatches } as Prisma.InputJsonValue,
      });
    }
    if (warnings.incomplete) {
      rows.push({
        ...actor,
        type: IGNORED_INCOMPLETE_EVENT,
        data: {
          invoiceNumber,
          missing: warnings.incomplete.missing,
          note: warnings.incomplete.note,
        } as Prisma.InputJsonValue,
      });
    }
    if (rows.length === 0) return;
    try {
      await getTenantContext().prisma.orderEvent.createMany({ data: rows });
    } catch (err) {
      this.logger.warn(
        `No se pudo registrar el aviso ignorado del pedido ${orderId}: ${(err as Error).message}`,
      );
    }
  }

  /** Busca items de Alegra (selector manual de producto) usando el Alegra de la sede del pedido. */
  async searchAlegraItems(
    orderId: string,
    query: string,
    auth: AuthContext,
  ): Promise<AlegraItem[]> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    if (!order.warehouseId) throw new BadRequestException('Asigna el pedido a una sede.');
    return this.alegra.searchItems(order.warehouseId, query, auth);
  }

  /**
   * Cuentas de banco de Alegra de la sede del pedido — para elegir los pagos de
   * la factura de un pedido MONTADO a mano.
   */
  async listPaymentAccounts(orderId: string, auth: AuthContext): Promise<AlegraPaymentAccount[]> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    if (!order.warehouseId) throw new BadRequestException('Asigna el pedido a una sede.');
    return this.alegra.listPaymentAccounts(order.warehouseId, auth);
  }

  /** Emite la factura de venta en Alegra y la registra en el pedido. */
  async createInvoice(
    orderId: string,
    input: CreateInvoiceInput,
    auth: AuthContext,
  ): Promise<InvoiceResult> {
    this.acquireLock(`${orderId}:invoice`, 'Ya hay una facturación en curso para este pedido.');
    try {
      return await this.createInvoiceLocked(orderId, input, auth);
    } finally {
      this.opLocks.delete(`${orderId}:invoice`);
    }
  }

  private async createInvoiceLocked(
    orderId: string,
    input: CreateInvoiceInput,
    auth: AuthContext,
  ): Promise<InvoiceResult> {
    await this.ensureNotExternallyInvoiced(orderId);
    const order = await this.loadAccessibleOrder(orderId, auth);
    this.assertNotVoided(order);
    if (!order.warehouseId) {
      throw new BadRequestException('Asigna el pedido a una sede para facturar.');
    }

    // Evitar doble facturacion: si ya hay una factura para este pedido, cortar.
    const already = await this.existingInvoice(orderId);
    if (already) {
      throw new ConflictException(
        `Este pedido ya fue facturado (Factura ${already.number}). Anula esa factura en Alegra antes de volver a facturar.`,
      );
    }

    const { tenantId, prisma } = getTenantContext();

    // Pagos elegidos: SOLO para pedidos montados a mano. Los de marketplace
    // siguen saliendo pagados con MARKETPLACE ADDI, como siempre.
    const manual = order.provider === 'manual';
    if (!manual && input.payments && input.payments.length > 0) {
      throw new BadRequestException(
        'Los pagos personalizados solo aplican a pedidos montados a mano.',
      );
    }
    if (manual && !input.payments) {
      throw new BadRequestException('Elige el/los medios de pago de la factura.');
    }

    // AVISOS DE LA IA sobre las lineas FINALES (equipo que no es el del pedido,
    // o falta parte del pedido): con alguno no se factura hasta que el usuario
    // lo lea y confirme (el panel abre el modal con este 409 y reenvia el
    // token). Confirmados, quedan en la actividad del pedido y en Registros.
    // Un panel viejo (sin el campo) factura como antes: no se le bloquea.
    let warnings: InvoiceWarnings | null = null;
    if (input.acknowledgedWarnings !== undefined) {
      const names = await this.invoiceLineNames(order.warehouseId, input.lines);
      warnings = await this.invoiceWarnings(
        order,
        input.lines.map((l, i) => ({ name: names[i] ?? null, quantity: l.quantity })),
      );
      if (warnings && input.acknowledgedWarnings !== warnings.token) {
        throw new ConflictException({
          statusCode: 409,
          code: INVOICE_WARNINGS_CODE,
          message: 'Revisa los avisos de la IA antes de facturar.',
          warnings,
        });
      }
    }

    const client = extractInvoiceClient(order);
    const { result, payment } = await this.alegra.createInvoiceForWarehouse(
      order.warehouseId,
      client,
      input.lines,
      auth,
      manual
        ? {
            manualPayments: input.payments ?? [],
            // Las de marketplace dicen ADDI; las montadas a mano, la plataforma
            // que se eligio al montarlas (Krediya, Mercado Libre...).
            anotation: manualPlatformOf(order)?.name.toUpperCase() ?? null,
          }
        : undefined,
    );

    // Registrar en el pedido: mensaje de sistema + evento en la actividad.
    // Si Alegra registro un total DISTINTO al enviado (el "peso perdido"),
    // que quede visible en el chat en vez de descubrirse despues.
    const sentTotal = input.lines.reduce((s, l) => s + Math.round(l.price) * l.quantity, 0);
    const emittedTotal = Number(result.total);
    const totalMismatch =
      Number.isFinite(emittedTotal) && Math.abs(emittedTotal - sentTotal) >= 0.5;
    await prisma.orderMessage.create({
      data: {
        orderId,
        authorId: auth.userId,
        authorName: displayName(auth),
        kind: 'system',
        body:
          `Factura ${result.number} emitida en Alegra (${result.status}).` +
          (totalMismatch
            ? ` ⚠️ OJO: Alegra la registró por $${emittedTotal} y se enviaron $${sentTotal} — revisar en Alegra.`
            : ''),
        imeis: [],
      },
    });

    // PDF + Certificado de Garantia + adjunto al chat: EN BACKGROUND. La
    // factura ya quedo emitida; descargar el PDF de Alegra, transformarlo y
    // subirlo agregaba 2-4s al boton sin aportar nada a la respuesta. El
    // documento aparece en el chat segundos despues via SSE.
    const warehouseId = order.warehouseId;
    void (async () => {
      try {
        // Modo del certificado de la sede. 'off' = no se adjunta nada, asi que
        // ni se baja el PDF de Alegra.
        const mode = await this.warranty.modeFor(warehouseId).catch(() => 'template' as const);
        if (mode === 'off' || !this.storage.isConfigured()) return;

        // Emisor EXTERNO: el documento no se deriva de la factura, lo crea el
        // servicio externo con su propio consecutivo. Solo se adjunta ese PDF.
        if (mode === 'external') {
          await this.attachExternalCertificate({
            orderId,
            warehouseId,
            tenantId,
            auth,
            client,
            lines: input.lines,
            invoiceNumber: result.number,
          });
          return;
        }

        const pdf = await this.alegra.invoicePdf(warehouseId, result.id);
        if (!pdf) return;
        // Certificado: si la sede tiene plantilla, la factura se transforma
        // (nunca se envia la factura cruda). Si no hay plantilla, va la original.
        const clientNameRaw = (client.name ?? '').trim().toUpperCase();
        // Si la sede factura a un CLIENTE FIJO, el PDF que baja de Alegra lleva
        // el nombre de ESE contacto. Mandarlo crudo al chat seria enseñarle al
        // comprador a nombre de quien se facturo de verdad: con cliente fijo la
        // plantilla es OBLIGATORIA y, si falla, no se adjunta nada.
        const fixedClient = await this.alegra.getFixedClient(warehouseId).catch(() => null);
        let finalPdf: Buffer;
        try {
          const certificate = await this.warranty.certificateFor(
            warehouseId,
            pdf,
            {
              moneda: 'COP',
              fecha: new Date().toISOString().slice(0, 10),
              // SIEMPRE el comprador: es el que recibe el documento.
              cliente: clientNameRaw,
              identificacion: client.identification ?? '',
              telefono: client.phone ?? '',
              email: client.email ?? '',
              direccion: client.address?.street ?? '',
              ciudad: client.address?.city ?? '',
              numeroFactura: result.number,
              // Forma/medio de pago REALES de la factura de Alegra.
              formaPago: payment.formaPago,
              medioPago: payment.medioPago,
            },
            { required: Boolean(fixedClient) },
          );
          finalPdf = certificate ?? pdf;
        } catch (err) {
          await prisma.orderMessage.create({
            data: {
              orderId,
              authorId: auth.userId,
              authorName: displayName(auth),
              kind: 'system',
              body:
                `La factura ${result.number} quedó emitida en Alegra, pero NO se pudo generar el ` +
                `documento a nombre del cliente, así que no se adjuntó nada (habría salido a nombre ` +
                `de ${fixedClient?.name ?? 'el cliente fijo'}). Revisa la plantilla del certificado ` +
                `en los Ajustes de la sede. Detalle: ${(err as Error).message}`.slice(0, 500),
              imeis: [],
            },
          });
          await this.dropFeedsForOrder(orderId);
          await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
          return;
        }

        // Nombre del archivo: FACTURA-<NOMBRE CLIENTE EN MAYUSCULA>.
        const clientName = clientNameRaw || `FACTURA ${result.number}`;
        const fileName = `FACTURA-${clientName}.pdf`;
        const key = `tenants/${tenantId}/orders/${orderId}/${slugForKey(fileName)}-${randomUUID()}.pdf`;
        await this.storage.put(key, finalPdf, 'application/pdf', contentDisposition(fileName));
        await prisma.orderMessage.create({
          data: {
            orderId,
            authorId: auth.userId,
            authorName: displayName(auth),
            kind: 'document',
            body: fileName,
            attachmentKey: key,
            attachmentMime: 'application/pdf',
            imeis: [],
          },
        });
        await this.dropFeedsForOrder(orderId);
        await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
      } catch {
        // best-effort: la facturacion nunca se bloquea por el adjunto
      }
    })();
    await prisma.orderEvent.create({
      data: {
        orderId,
        type: 'invoiced',
        actorId: auth.userId,
        actorName: displayName(auth),
        data: {
          number: result.number,
          id: result.id,
          status: result.status,
          total: result.total,
          // La sede que la EMITIO (su cuenta de Alegra): anularla despues usa
          // esa cuenta aunque el pedido se haya movido.
          warehouseId: order.warehouseId,
        } as Prisma.InputJsonValue,
      },
    });
    // Se facturo con avisos de la IA confirmados: queda el rastro.
    if (warnings) await this.recordIgnoredWarnings(orderId, warnings, result.number, auth);
    await this.stampInvoicedAt(prisma, orderId);
    // Pedido montado a mano: si la guia ya existia, con la factura queda COMPLETO
    // (pasa a Facturados). Best-effort: la factura ya quedo emitida igual.
    if (manual) await this.finalizeManual(order, auth).catch(() => null);
    // GUIAS APAGADAS PARA VTEX: no habra guia que cierre el pedido, asi que el
    // cierre en VTEX (factura de salida sin tracking + MKT al chat) sale YA.
    // Solo VTEX, explicito: otro marketplace que llegue tendra su propio cierre.
    // Best-effort como siempre: si VTEX falla, la factura de Alegra queda y el
    // panel ofrece "Cerrar en VTEX" (retryFinalize).
    // Igual el que ya trae la guia de ADDI, con las guias encendidas o no.
    else if (order.provider === 'vtex' && !(await this.guidesEnabledForOrder(order))) {
      await this.closeInVtexAtInvoice(order, auth);
    }
    await this.dropFeedsForOrder(orderId);
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    return result;
  }

  /**
   * Emite el certificado en el servicio EXTERNO y lo adjunta al chat.
   *
   * A diferencia de la plantilla, el documento no sale de la factura de Alegra:
   * lo crea el emisor externo con su propio consecutivo. Por eso NO hay
   * respaldo con la factura cruda — si falla, se avisa en el chat y no se
   * adjunta nada (mandar la factura seria mandar un documento distinto del que
   * la sede decidio entregar).
   */
  private async attachExternalCertificate(args: {
    orderId: string;
    warehouseId: string;
    tenantId: string;
    auth: AuthContext;
    client: InvoiceClient;
    lines: CreateInvoiceLine[];
    invoiceNumber: string;
  }): Promise<void> {
    const { orderId, warehouseId, tenantId, auth, client, lines, invoiceNumber } = args;
    const { prisma } = getTenantContext();
    const clientName = (client.name ?? '').trim().toUpperCase();

    const note = (body: string) =>
      prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: displayName(auth),
          kind: 'system',
          body: body.slice(0, 500),
          imeis: [],
        },
      });

    try {
      // Las lineas guardan itemId; el emisor externo necesita el NOMBRE.
      const names = await this.alegra
        .itemNames(
          warehouseId,
          lines.map((l) => l.itemId),
        )
        .catch(() => new Map<string, string>());

      const items = lines.map((l) => ({
        // Si el catalogo no resolvio el nombre, la descripcion de la linea es
        // mejor que un item en blanco en un documento que firma el cliente.
        product: names.get(l.itemId) ?? l.description?.trim() ?? `Item ${l.itemId}`,
        ...(l.description?.trim() ? { description: l.description.trim() } : {}),
        price: Math.round(l.price),
        quantity: l.quantity,
      }));

      const { pdf, reference } = await this.externalCertificate.issue(warehouseId, {
        clientName,
        clientCedula: client.identification ?? '',
        clientAddress: client.address?.street ?? '',
        clientPhone: client.phone ?? '',
        items,
      });

      const fileName = `CERTIFICADO-${clientName || reference}.pdf`;
      const key = `tenants/${tenantId}/orders/${orderId}/${slugForKey(fileName)}-${randomUUID()}.pdf`;
      await this.storage.put(key, pdf, 'application/pdf', contentDisposition(fileName));
      await prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: displayName(auth),
          kind: 'document',
          body: fileName,
          attachmentKey: key,
          attachmentMime: 'application/pdf',
          imeis: [],
        },
      });
    } catch (err) {
      await note(
        `La factura ${invoiceNumber} quedó emitida en Alegra, pero NO se pudo emitir el ` +
          `certificado de garantía en el servicio externo, así que no se adjuntó nada. ` +
          `Revisa el emisor en los Ajustes de la sede. Detalle: ${(err as Error).message}`,
      );
    }
    await this.dropFeedsForOrder(orderId);
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
  }

  // === Guias (Coordinadora) ===

  /** Si el pedido ya tiene guia (evento 'guide_generated'), la devuelve; si no, null. */
  private async existingGuide(orderId: string): Promise<Guide | null> {
    const { prisma } = getTenantContext();
    const ev = await prisma.orderEvent.findFirst({
      where: { orderId, type: 'guide_generated' },
      orderBy: { createdAt: 'desc' },
    });
    if (!ev) return null;
    const d = (ev.data ?? {}) as Record<string, unknown>;
    const asStr = (v: unknown): string => (v == null ? '' : String(v));
    // `via` distingue el envio a domicilio (sin guia real) de una guia de
    // transportadora. Los eventos viejos no lo traen -> null = Coordinadora.
    const via =
      d.via === 'skydropx' || d.via === 'domicilio' || d.via === 'coordinadora' ? d.via : null;
    return {
      id: asStr(d.id),
      number: asStr(d.number),
      url: d.url != null ? String(d.url) : null,
      createdAt: ev.createdAt.toISOString(),
      via: via as ShipmentVia | null,
    };
  }

  /**
   * Preview de guia: destinatario (de VTEX, editable), remitente (de la sede) y
   * paquete (defaults editables). Si ya se genero, devuelve la guia (bloquea).
   */
  async guidePreview(orderId: string, auth: AuthContext): Promise<GuidePreview> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    await this.ensureNotExternallyInvoiced(orderId);
    if (!order.warehouseId) {
      throw new BadRequestException('Asigna el pedido a una sede para generar guia.');
    }

    const sender = await this.coordinadora.senderFor(order.warehouseId);
    const client = extractInvoiceClient(order);
    // Pedido montado a mano: la ciudad se eligio del catalogo DANE al montarlo
    // (guardada en rawPayload.manual) — no hay nada que resolver.
    const manualCity = manualCityOf(order);
    const [city, packagePresets, guide, invoice] = await Promise.all([
      manualCity
        ? Promise.resolve(manualCity)
        : this.coordinadora
            .resolveCity(
              order.warehouseId,
              client.address?.city ?? null,
              client.address?.department ?? null,
            )
            .catch(() => null),
      this.warehouses.getGlobalPackagePresets(),
      this.existingGuide(orderId),
      this.existingInvoice(orderId),
    ]);

    const { rotuloId, ...senderData } = sender;
    return {
      guide,
      packagePresets,
      // Para el SOPORTE DE ENTREGA del domicilio: el "No. Orden" impreso es el
      // Nº de la factura de Alegra, y las lineas arrancan con los productos del
      // pedido (editables antes de emitir).
      invoiceNumber: invoice?.number || null,
      items: order.items.map((it) => ({ name: it.name, quantity: it.quantity })),
      recipient: {
        name: client.name,
        document: client.identification,
        // Si el cliente MODIFICO su direccion por WhatsApp, la guia arranca con esa
        // (editable/verificable antes de generar). Si no, la de VTEX.
        address:
          order.addressStatus === 'modified' && order.confirmedAddress
            ? order.confirmedAddress
            : (client.address?.street ?? extractShippingAddress(order.rawPayload) ?? ''),
        cityCode: city?.code ?? null,
        cityName: city?.name ?? client.address?.city ?? null,
        // CP y DEPARTAMENTO YA resueltos (DANE exacto > nombre > pedido): los
        // campos del modo Skydropx arrancan llenos, sin esperar a cotizar.
        postalCode:
          postalCodeForDane(city?.code) ||
          postalCodeForCity(
            (city?.name ?? client.address?.city ?? '').replace(/\s*\(.*?\)\s*/g, ''),
            city?.department ?? client.address?.department ?? '',
          ) ||
          (client.address?.zipCode ?? '').trim() ||
          null,
        department: city?.department || (client.address?.department ?? '').trim() || null,
        phone: client.phone,
      },
      sender: senderData,
      rotuloId,
      package: {
        weight: 1,
        height: 10,
        width: 15,
        length: 20,
        units: 1,
        content: 'TECNOLOGIA',
        // Regla del negocio: se declara LA MITAD del total de la compra
        // (editable antes de generar si un envio necesita otro monto).
        declaredValue: Math.round((Number(order.totalValue) || 0) / 2),
        observations: '',
      },
    };
  }

  /**
   * Refresca el ESTADO DE ENVIO de los pedidos de una sede que tienen guia y aun
   * no estan entregados. Usa el rastreo por LOTES (una llamada por tanda), asi que
   * no hace N peticiones a Coordinadora. Devuelve cuantos se actualizaron.
   */
  async refreshShipping(warehouseId: string, auth: AuthContext): Promise<{ updated: number }> {
    const allowed = await this.warehouses.accessibleWarehouseIds(auth);
    if (allowed && !allowed.includes(warehouseId)) {
      throw new ForbiddenException('Sin acceso a esta sede');
    }
    return this.refreshShippingForWarehouse(warehouseId);
  }

  /**
   * Nucleo del refresco de envio de una sede, SIN control de acceso. Lo usa el
   * camino con auth (arriba) y tambien el job de fondo que consulta Coordinadora
   * en tiempo real (ShippingRefreshProcessor), que corre dentro de
   * `tenantContext.run(...)` — por eso aqui basta con getTenantContext().
   */
  async refreshShippingForWarehouse(warehouseId: string): Promise<{ updated: number }> {
    const { tenantId, prisma } = getTenantContext();

    const pending = await prisma.order.findMany({
      where: {
        warehouseId,
        guideNumber: { not: null },
        // Las guias de SKYDROPX van por su propio rastreo (abajo). Y el
        // DOMICILIO no se rastrea: no existe guia que consultar (ademas nunca
        // escribe guideNumber, asi que este filtro es defensa en profundidad).
        AND: [
          { OR: [{ shippingProvider: null }, { shippingProvider: { not: 'skydropx' } }] },
          { OR: [{ shippingProvider: null }, { shippingProvider: { not: 'domicilio' } }] },
        ],
        // Todo lo que NO esta entregado (los entregados ya no cambian). Incluye
        // shippingState null: en Prisma `NOT: {x:'entregado'}` excluiria los null
        // (NULL <> 'entregado' no es true en SQL), y esos justamente son los que
        // nunca se han rastreado.
        OR: [{ shippingState: null }, { shippingState: { not: 'entregado' } }],
      },
      select: { id: true, guideNumber: true, shippingState: true, shippingStatus: true },
    });

    let updated = 0;

    // SKYDROPX: rastreo por shipment id, secuencial (su API limita 2 req/s).
    const skyPending = await prisma.order.findMany({
      where: {
        warehouseId,
        skydropxShipmentId: { not: null },
        OR: [{ shippingState: null }, { shippingState: { not: 'entregado' } }],
      },
      select: {
        id: true,
        skydropxShipmentId: true,
        shippingState: true,
        shippingStatus: true,
        guideNumber: true,
      },
    });
    for (const o of skyPending) {
      // RESCATE del rotulo: si la guia se creo antes de que Skydropx emitiera
      // los documentos, el pedido quedo con el UUID del envio como "guia" y sin
      // rotulo en el chat. Aqui se rellena en cuanto la paqueteria los publica.
      if (o.guideNumber === o.skydropxShipmentId) {
        // Adjuntar documentos TAMBIEN cuenta como cambio: si no, el chat
        // abierto no se entera y hay que recargar para ver el rotulo.
        if (
          await this.backfillSkydropxLabel(tenantId, prisma, o.id, o.skydropxShipmentId as string)
        ) {
          await this.dropFeedsForOrder(o.id);
          updated++;
        }
      }
      // La RELACION DE DESPACHO se comprueba aparte del rotulo: los pedidos
      // rescatados antes de que existiera (o cuya generacion fallo) ya no
      // entran por la rama de arriba y se quedarian sin ella.
      if (await this.ensureDispatchRelation(prisma, o.id, o.skydropxShipmentId as string)) {
        await this.dropFeedsForOrder(o.id);
        updated++;
      }
      const t = await this.skydropx.tracking(o.skydropxShipmentId as string);
      if (!t) continue;
      const statusText = t.carrier ? `${t.carrier} · ${t.statusText}` : t.statusText;
      if (t.state !== o.shippingState || statusText !== o.shippingStatus) {
        await prisma.order.update({
          where: { id: o.id },
          data: {
            shippingState: t.state,
            shippingStatus: statusText,
            shippingUpdatedAt: new Date(),
          },
        });
        updated++;
        // TRANSICION a ENTREGADO: toque 3 del flujo del respaldo, igual que
        // con Coordinadora.
        if (t.state === 'entregado' && o.shippingState !== 'entregado') {
          this.upsell.triggerDelivered(tenantId, prisma, o.id);
        }
      }
      await new Promise((r) => setTimeout(r, 600));
    }

    if (pending.length === 0) {
      if (updated > 0) await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
      return { updated };
    }
    for (let i = 0; i < pending.length; i += SHIPPING_BATCH) {
      const chunk = pending.slice(i, i + SHIPPING_BATCH);
      const codigos = chunk.map((o) => o.guideNumber as string);
      let results;
      try {
        results = await this.coordinadora.trackGuidesBatch(warehouseId, codigos);
      } catch {
        continue; // best-effort: si una tanda falla, seguimos con las demas
      }
      const byCode = new Map(results.map((r) => [r.codigoRemision, r]));
      for (let k = 0; k < chunk.length; k++) {
        const order = chunk[k];
        const r = byCode.get(order.guideNumber as string) ?? results[k];
        if (!r) continue;
        const { state, status } = deriveShipping(r);
        // Solo escribir cuando el estado REALMENTE cambio. Como el job corre en
        // bucle, actualizar sin cambios generaria un SSE (y un refetch en el
        // navegador) inutil cada ciclo, ademas de writes de mas.
        if (state === order.shippingState && status === order.shippingStatus) continue;
        await prisma.order.update({
          where: { id: order.id },
          data: { shippingState: state, shippingStatus: status, shippingUpdatedAt: new Date() },
        });
        updated++;
        // TRANSICION a ENTREGADO: dispara el toque 3 del flujo del respaldo
        // (plantilla; el sender re-verifica celular/interes/duplicado).
        if (state === 'entregado' && order.shippingState !== 'entregado') {
          this.upsell.triggerDelivered(tenantId, prisma, order.id);
        }
      }
    }
    if (updated > 0) await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    return { updated };
  }

  /** Seguimiento detallado del pedido (Coordinadora o Skydropx). null si no tiene guia. */
  async orderTracking(orderId: string, auth: AuthContext): Promise<GuideTracking | null> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    if (!order.warehouseId) return null;
    const guide = await this.existingGuide(orderId);
    if (!guide) return null;
    // DOMICILIO (transportadora propia): no hay guia real, asi que no hay nada
    // que rastrear. Sin este corte se llamaria a Coordinadora con "DOM-xxxxx".
    if (order.shippingProvider === 'domicilio' || guide.via === 'domicilio') return null;
    // Guia hecha por SKYDROPX: el rastreo va por su API e indica la
    // TRANSPORTADORA real por la que salio el envio.
    if (order.shippingProvider === 'skydropx' && order.skydropxShipmentId) {
      const t = await this.skydropx.tracking(order.skydropxShipmentId);
      const events = (t?.events ?? []).map((e, i) => ({
        codigo: i,
        descripcion: [e.description, e.location].filter(Boolean).join(' · '),
        fecha: e.date.slice(0, 10),
        hora: e.date.slice(11, 16),
      }));
      return {
        guideNumber: guide.number,
        carrier: t?.carrier ?? order.shippingStatus ?? 'Skydropx',
        codigoEstado: 0,
        descripcionEstado: t?.statusText ?? order.shippingStatus ?? 'Sin movimientos',
        fechaRecogida: '',
        fechaEntrega: t?.state === 'entregado' ? (events[0]?.fecha ?? '') : '',
        horaEntrega: '',
        nombreOrigen: '',
        nombreDestino: order.customerName ?? '',
        trackingUrl: '',
        estados: events,
        novedades: [],
      };
    }
    return this.coordinadora.trackGuide(order.warehouseId, guide.number, auth);
  }

  // === SKYDROPX: segunda transportadora (Coordinadora sigue de default) ===

  /** Departamento por ciudad de origen (las sedes del negocio). */
  private static readonly DEPT_BY_CITY: Record<string, string> = {
    medellin: 'Antioquia',
    pasto: 'Nariño',
    bogota: 'Bogotá D.C.',
    cali: 'Valle del Cauca',
  };

  /**
   * Parte el nombre de sede formato Coordinadora: "MEDELLIN (ANT) — Antioquia"
   * -> { city: 'MEDELLIN', dept: 'Antioquia' }. Con respaldo del mapa por
   * ciudad (contiene, no igualdad) — un departamento VACIO es 4xx en Skydropx.
   */
  private parseCityDept(cityName: string | null): { city: string; dept: string } {
    const raw = (cityName ?? '').trim();
    const [cityPart, deptPart] = raw.split('—');
    const city = (cityPart ?? '').replace(/\(.*?\)/g, '').trim() || raw;
    let dept = (deptPart ?? '').trim();
    if (!dept) {
      const norm = city
        .toLowerCase()
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '')
        .trim();
      for (const [key, d] of Object.entries(OrdersService.DEPT_BY_CITY)) {
        if (norm.includes(key)) {
          dept = d;
          break;
        }
      }
    }
    return { city, dept: dept || city };
  }

  /** Cotiza el envio del pedido en TODAS las transportadoras de Skydropx. */
  async skydropxQuote(
    orderId: string,
    input: SkydropxQuoteInput,
    auth: AuthContext,
  ): Promise<SkydropxQuoteResponse> {
    if (!canManageOrders(auth)) {
      throw new ForbiddenException('No tienes permiso para cotizar envíos.');
    }
    await this.ensureNotExternallyInvoiced(orderId);
    const order = await this.loadAccessibleOrder(orderId, auth);
    if (!order.warehouseId)
      throw new BadRequestException('Asigna el pedido a una sede para cotizar.');
    // Remitente: la PLANTILLA Skydropx fijada en la sede manda (verificada:
    // habilita paqueterias que exigen origen verificado, ej. Inter); sin
    // plantilla, direccion cruda de la conexion Coordinadora.
    const { prisma: db } = getTenantContext();
    const sedeCfg = await db.skydropxSedeConfig
      .findUnique({ where: { warehouseId: order.warehouseId } })
      .catch(() => null);
    const sender = await this.coordinadora.senderFor(order.warehouseId);
    const cpFrom = sender.postalCode ?? postalCodeByCity(sender.cityName);
    if (!sedeCfg && !cpFrom) {
      throw new BadRequestException(
        'La sede no tiene remitente Skydropx fijado ni código postal de origen (Ajustes de la sede).',
      );
    }
    const client = extractInvoiceClient(order);
    let cpTo = (input.postalCodeTo ?? '').trim();
    let cityTo = (input.cityTo ?? '').trim();
    let deptTo = (input.departmentTo ?? '').trim();
    let daneTo: string | null = null;
    if (!cityTo) {
      // Ciudad AUTOMATICA: se resuelve contra el catalogo de Coordinadora
      // (unico con matching por sede) SOLO para obtener nombre canonico y
      // DANE; el formato final (depto completo) y el CP salen del catalogo
      // postal nacional embebido.
      const resolved = await this.coordinadora
        .resolveCity(
          order.warehouseId,
          client.address?.city ?? null,
          client.address?.department ?? null,
        )
        .catch(() => null);
      cityTo = resolved
        ? resolved.name.replace(/\s*\(.*?\)\s*/g, '').trim()
        : (client.address?.city ?? '').trim();
      deptTo = deptTo || resolved?.department || (client.address?.department ?? '').trim();
      daneTo = resolved?.code ?? null;
    }
    deptTo = deptTo || cityTo;
    // CP SIEMPRE automatico: DANE exacto > nombre de ciudad > zip del pedido.
    cpTo =
      cpTo ||
      postalCodeForDane(daneTo) ||
      postalCodeForCity(cityTo, deptTo) ||
      (client.address?.zipCode ?? '').trim();
    if (!cpTo && !cityTo) {
      throw new BadRequestException(
        'El pedido no trae código postal ni ciudad de destino: completa al menos uno para cotizar.',
      );
    }
    const senderCity = this.parseCityDept(sender.cityName);
    const { quotationId, rates } = await this.skydropx.quote({
      from: sedeCfg
        ? { address_template_id: sedeCfg.addressTemplateId }
        : {
            country_code: 'CO',
            postal_code: cpFrom as string,
            area_level1: senderCity.dept,
            area_level2: senderCity.city,
            area_level3: '',
          },
      to: {
        country_code: 'CO',
        postal_code: cpTo,
        area_level1: deptTo,
        area_level2: cityTo,
        area_level3: '',
      },
      parcel: {
        length: input.package.length,
        width: input.package.width,
        height: input.package.height,
        weight: input.package.weight,
        declared_amount: input.package.declaredValue,
      },
    });
    return { quotationId, postalCodeTo: cpTo, cityTo, departmentTo: deptTo, rates };
  }

  /** Genera la guia por SKYDROPX con la tarifa elegida (mismo pipeline). */
  async generateGuideSkydropx(
    orderId: string,
    input: CreateSkydropxGuideInput,
    auth: AuthContext,
  ): Promise<Guide> {
    // MISMO permiso que la guia de Coordinadora. Sin esto un OPERATOR podia
    // emitir una guia real (con su costo) por Skydropx pero no por
    // Coordinadora: las dos son la misma operacion del pedido.
    if (!canManageOrders(auth)) {
      throw new ForbiddenException('No tienes permiso para generar guías.');
    }
    await this.assertGuidesEnabled(orderId);
    this.acquireLock(`${orderId}:guide`, 'Ya hay una guía en curso para este pedido.');
    try {
      return await this.generateGuideSkydropxLocked(orderId, input, auth);
    } finally {
      this.opLocks.delete(`${orderId}:guide`);
    }
  }

  private async generateGuideSkydropxLocked(
    orderId: string,
    input: CreateSkydropxGuideInput,
    auth: AuthContext,
  ): Promise<Guide> {
    await this.ensureNotExternallyInvoiced(orderId);
    const order = await this.loadAccessibleOrder(orderId, auth);
    this.assertNotVoided(order);
    if (!order.warehouseId) {
      throw new BadRequestException('Asigna el pedido a una sede para generar guia.');
    }
    const already = await this.existingGuide(orderId);
    if (already) {
      throw new ConflictException(
        `Este pedido ya tiene guia (${already.number}). Anulala antes de generar otra.`,
      );
    }
    const { tenantId, prisma } = getTenantContext();
    // La plantilla Skydropx fijada en la sede MANDA (origen verificado).
    const sedeCfg = await prisma.skydropxSedeConfig
      .findUnique({ where: { warehouseId: order.warehouseId } })
      .catch(() => null);
    const sender = await this.coordinadora.senderFor(order.warehouseId);
    const cpFrom = sender.postalCode ?? postalCodeByCity(sender.cityName);
    if (!sedeCfg && !cpFrom) {
      throw new BadRequestException(
        'La sede no tiene remitente Skydropx fijado ni código postal de origen (Ajustes de la sede).',
      );
    }
    const client = extractInvoiceClient(order);
    const senderCity = this.parseCityDept(sender.cityName);

    // Skydropx EXIGE email en ambas direcciones (422 verificado): el del
    // remitente es el correo de envios del negocio (fijo para TODAS las
    // sedes); el del destinatario, el real del pedido o el mismo de respaldo.
    const senderEmail = process.env.SKYDROPX_SENDER_EMAIL ?? 'smartg.envios@gmail.com';
    // Destino: MISMA cadena de resolucion que la cotizacion (ciudad canonica
    // + DANE exacto > nombre > zip del pedido) — si divergen, el rotulo
    // saldria para un destino distinto al de la tarifa elegida.
    const cityIn = (input.cityTo ?? '').trim();
    let toCity = cityIn || (client.address?.city ?? '').trim();
    let toDept = (input.departmentTo ?? '').trim() || (client.address?.department ?? '').trim();
    let daneTo: string | null = null;
    if (!cityIn) {
      const resolved = await this.coordinadora
        .resolveCity(
          order.warehouseId,
          client.address?.city ?? null,
          client.address?.department ?? null,
        )
        .catch(() => null);
      if (resolved) {
        toCity = resolved.name.replace(/\s*\(.*?\)\s*/g, '').trim();
        toDept = toDept || resolved.department;
        daneTo = resolved.code;
      }
    }
    toDept = toDept || toCity;
    const cpTo =
      (input.postalCodeTo ?? '').trim() ||
      postalCodeForDane(daneTo) ||
      postalCodeForCity(toCity, toDept) ||
      (client.address?.zipCode ?? '').trim();
    const ship = await this.skydropx
      .createShipment({
        rateId: input.rateId,
        quotationId: input.quotationId,
        carrierName: input.carrierCode,
        packagingCode: input.packagingCode,
        from: sedeCfg
          ? { address_template_id: sedeCfg.addressTemplateId }
          : {
              country_code: 'CO',
              postal_code: cpFrom as string,
              area_level1: senderCity.dept,
              area_level2: senderCity.city,
              area_level3: '',
              street1: sender.address,
              name: sender.name,
              company: sender.name,
              phone: sender.phone,
              email: senderEmail,
            },
        to: {
          country_code: 'CO',
          postal_code: cpTo,
          area_level1: toDept,
          area_level2: toCity,
          area_level3: '',
          street1: input.recipient.address,
          name: input.recipient.name,
          phone: input.recipient.phone,
          email: input.recipient.email?.trim() || client.email?.trim() || senderEmail,
        },
        parcel: {
          length: input.package.length,
          width: input.package.width,
          height: input.package.height,
          weight: input.package.weight,
          declared_amount: input.package.declaredValue,
        },
        packageContent: input.packageContent,
      })
      .catch((err: unknown) => {
        // Skydropx responde un 422 cripticio cuando la paqueteria exige origen
        // VERIFICADO y la sede no tiene remitente fijado (va la direccion cruda
        // de Coordinadora, que Skydropx no tiene verificada). Se traduce a algo
        // accionable en vez de escupir el volcado del API.
        const detail = err instanceof Error ? err.message : String(err);
        if (/verificaci[oó]n de direcci[oó]n de origen/i.test(detail)) {
          const sede = sender.name || 'esta sede';
          throw new BadRequestException(
            sedeCfg
              ? `La transportadora ${input.carrier} exige un origen verificado y el remitente Skydropx fijado en ${sede} («${sedeCfg.alias ?? ''}») no está verificado para ella. Elige otra transportadora, o fija en los Ajustes de la sede una dirección con esa transportadora verificada.`
              : `La sede ${sede} no tiene remitente Skydropx fijado, y ${input.carrier} exige un origen verificado. Ve a los Ajustes de la sede → «Remitente Skydropx» y fija una de tus direcciones verificadas.`,
          );
        }
        throw err;
      });
    const carrier = ship.carrier || input.carrier || 'Skydropx';

    // Pipeline identico al de Coordinadora: aviso + evento + denormalizado.
    await Promise.all([
      prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: displayName(auth),
          kind: 'system',
          body: `Guia ${ship.trackingNumber} generada via Skydropx (${carrier}).`,
          imeis: [],
        },
      }),
      prisma.orderEvent.create({
        data: {
          orderId,
          type: 'guide_generated',
          actorId: auth.userId,
          actorName: displayName(auth),
          data: {
            number: ship.trackingNumber,
            id: ship.shipmentId,
            url: ship.labelUrl,
            cod: null,
            via: 'skydropx',
            carrier,
          } as Prisma.InputJsonValue,
        },
      }),
      prisma.order.update({
        where: { id: orderId },
        data: {
          guideNumber: ship.trackingNumber,
          shippingState: 'sin_movimientos',
          shippingStatus: `${carrier} · Guia creada`,
          shippingUpdatedAt: new Date(),
          shippingProvider: 'skydropx',
          skydropxShipmentId: ship.shipmentId || null,
        },
      }),
    ]);

    // Etiqueta -> chat interno + WhatsApp; cierre segun el origen. Best-effort.
    const label = ship.labelUrl ? await this.skydropx.downloadLabel(ship.labelUrl) : null;
    const [rotuloKey] = await Promise.all([
      this.attachRotulo(orderId, order, { number: ship.trackingNumber }, label, auth),
      order.provider === 'manual'
        ? this.finalizeManual(order, auth).catch(() => null)
        : this.finalizeVtex(order, auth).catch(() => null),
    ]);
    if (label) {
      void this.whatsapp
        .sendGuideByWhatsApp(
          tenantId,
          prisma,
          { id: orderId, customerPhone: order.customerPhone, customerName: order.customerName },
          label,
          rotuloKey,
          carrier,
        )
        .catch(() => null);
    }
    // Inter Rapidisimo pide ADEMAS la relacion de despacho (la que firma el
    // recolector). Solo va al chat interno: es un documento operativo, no del
    // cliente. Best-effort, nunca tumba la guia.
    await this.attachDispatchRelation(orderId, order, ship.shipmentId, carrier, auth);
    await this.dropFeedsForOrder(orderId);
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    return {
      id: ship.shipmentId || ship.trackingNumber,
      number: ship.trackingNumber,
      url: ship.labelUrl ?? '',
      createdAt: new Date().toISOString(),
      via: 'skydropx',
    };
  }

  // === DOMICILIO: transportadora propia (envio SIN guia) ===

  /** Nombre del PDF que se adjunta al chat. */
  private static readonly DELIVERY_FILE_PREFIX = 'SOPORTE-ENTREGA-';

  /**
   * Emite el SOPORTE DE ENTREGA de un domicilio y cierra el pedido.
   *
   * No hay transportadora, no hay guia, no hay rastreo: el unico documento es
   * el soporte, que se imprime y firma el cliente al recibir. El cierre en VTEX
   * es el mismo de siempre pero con `courier` de domicilio y SIN tracking.
   */
  async generateDeliverySupport(
    orderId: string,
    input: CreateDeliverySupportInput,
    auth: AuthContext,
  ): Promise<Guide> {
    // MISMO permiso que las dos guias: emitir el soporte factura el pedido en
    // VTEX, que es irreversible. Va inline porque aqui no hay servicio de
    // transportadora que traiga su propio gate.
    if (!canManageOrders(auth)) {
      throw new ForbiddenException('No tienes permiso para emitir soportes de entrega.');
    }
    await this.assertGuidesEnabled(orderId);
    // MISMA clave que Coordinadora y Skydropx: un pedido tiene un solo envio en
    // vuelo, salga como salga.
    this.acquireLock(`${orderId}:guide`, 'Ya hay un envío en curso para este pedido.');
    try {
      return await this.generateDeliverySupportLocked(orderId, input, auth);
    } finally {
      this.opLocks.delete(`${orderId}:guide`);
    }
  }

  private async generateDeliverySupportLocked(
    orderId: string,
    input: CreateDeliverySupportInput,
    auth: AuthContext,
  ): Promise<Guide> {
    await this.ensureNotExternallyInvoiced(orderId);
    const order = await this.loadAccessibleOrder(orderId, auth);
    this.assertNotVoided(order);
    if (!order.warehouseId) {
      throw new BadRequestException(
        'Asigna el pedido a una sede para emitir el soporte de entrega.',
      );
    }
    const already = await this.existingGuide(orderId);
    if (already) {
      throw new ConflictException(
        `Este pedido ya tiene envío (${already.number}). Anúlalo antes de emitir otro.`,
      );
    }
    // La factura de Alegra es REQUISITO, no opcional como en las guias: el
    // "No. Orden" impreso en el soporte es su numero. Sin ella el documento
    // saldria mutilado y ademas el cierre en VTEX no tendria numero que enviar.
    const invoice = await this.existingInvoice(orderId);
    if (!invoice?.number) {
      throw new BadRequestException(
        'Factura primero en Alegra: el «No. Orden» del soporte de entrega es el N° de esa factura.',
      );
    }

    const { tenantId, prisma } = getTenantContext();
    const number = `${DELIVERY_SUPPORT_PREFIX}${invoice.number}`;

    // El PDF se arma ANTES de escribir nada: es lo unico que puede reventar por
    // datos raros (un glifo fuera de WinAnsi), y asi el pedido queda intacto.
    const pdf = await this.deliverySupport.build({
      invoiceNumber: invoice.number,
      customerName: input.recipient.name,
      customerDocument: input.recipient.document,
      customerPhone: input.recipient.phone,
      address: input.recipient.address,
      deliveryDate: input.deliveryDate ?? bogotaToday(),
      items: input.items,
    });

    // Tres escrituras puras sin llamada externa de por medio -> en transaccion.
    // Evita el estado imposible "evento creado pero shippingProvider sin
    // escribir", que dejaria el pedido bloqueado y a la vez diciendo "sin guia".
    await prisma.$transaction([
      prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: displayName(auth),
          kind: 'system',
          body: `Soporte de entrega ${number} emitido · entrega a domicilio (transportadora propia).`,
          imeis: [],
        },
      }),
      prisma.orderEvent.create({
        data: {
          orderId,
          type: 'guide_generated',
          actorId: auth.userId,
          actorName: displayName(auth),
          data: {
            number,
            id: number,
            url: null, // no hay rotulo ni rastreo
            cod: null,
            via: 'domicilio',
            carrier: DELIVERY_COURIER,
            invoiceNumber: invoice.number,
          } as Prisma.InputJsonValue,
        },
      }),
      prisma.order.update({
        where: { id: orderId },
        data: {
          // guideNumber SE QUEDA NULL a proposito: el poll de rastreo selecciona
          // por esa columna y "DOM-xxxxx" no es una guia que nadie pueda seguir.
          shippingProvider: 'domicilio',
          shippingState: 'en_transito',
          shippingStatus: 'Domicilio propio · En reparto',
          shippingUpdatedAt: new Date(),
        },
      }),
    ]);

    // Soporte al chat + cierre del pedido. Best-effort las dos: el soporte ya
    // quedo emitido y ninguna de las dos puede tumbarlo.
    // NO se manda nada por WhatsApp: la plantilla de guia lleva el link de
    // rastreo horneado dentro y aqui no hay nada que rastrear.
    await Promise.all([
      this.attachDeliverySupport(orderId, number, pdf, auth),
      order.provider === 'manual'
        ? this.finalizeManual(order, auth).catch(() => null)
        : this.finalizeVtex({ ...order, shippingProvider: 'domicilio' }, auth).catch(() => null),
    ]);

    await this.dropFeedsForOrder(orderId);
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    return { id: number, number, url: null, createdAt: new Date().toISOString(), via: 'domicilio' };
  }

  /** Sube el soporte de entrega y lo deja en la conversacion del pedido. */
  private async attachDeliverySupport(
    orderId: string,
    number: string,
    pdf: Buffer,
    auth: AuthContext,
  ): Promise<void> {
    if (!this.storage.isConfigured()) return;
    const { tenantId, prisma } = getTenantContext();
    try {
      const fileName = `${OrdersService.DELIVERY_FILE_PREFIX}${number}.pdf`;
      const key = `tenants/${tenantId}/orders/${orderId}/${slugForKey(fileName)}-${randomUUID()}.pdf`;
      await this.storage.put(key, pdf, 'application/pdf', contentDisposition(fileName));
      await prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: displayName(auth),
          kind: 'document',
          body: fileName,
          attachmentKey: key,
          attachmentMime: 'application/pdf',
          imeis: [],
        },
      });
    } catch {
      // El soporte ya quedo emitido: un fallo al adjuntarlo no lo tumba.
    }
  }

  /**
   * MARCA ENTREGADO un envio a domicilio. Es la unica forma de cerrarle el
   * ciclo: el poll de rastreo no lo toca (no hay guia que consultar), asi que
   * sin esto se quedaria en "en transito" para siempre, inflando el pulso de la
   * sede y dejando fuera el toque post-entrega de WhatsApp.
   */
  async markDelivered(orderId: string, auth: AuthContext): Promise<{ ok: boolean }> {
    if (!canManageOrders(auth)) {
      throw new ForbiddenException('No tienes permiso para cerrar entregas.');
    }
    const { tenantId, prisma } = getTenantContext();
    const order = await this.loadAccessibleOrder(orderId, auth);
    if (order.shippingProvider !== 'domicilio') {
      throw new BadRequestException(
        'Solo las entregas a domicilio se marcan a mano: las de transportadora las cierra el rastreo.',
      );
    }
    if (order.shippingState === 'entregado') return { ok: true };

    await prisma.$transaction([
      prisma.order.update({
        where: { id: orderId },
        data: {
          shippingState: 'entregado',
          shippingStatus: 'Entregado a domicilio',
          shippingUpdatedAt: new Date(),
        },
      }),
      prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: displayName(auth),
          kind: 'system',
          body: 'Entrega a domicilio confirmada.',
          imeis: [],
        },
      }),
    ]);
    // Mismo toque 3 del flujo de respaldo que dispara el rastreo al entregar.
    this.upsell.triggerDelivered(tenantId, prisma, orderId);
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
    return { ok: true };
  }

  /**
   * REINTENTA el cierre del pedido (VTEX o manual) cuando el envio ya se emitio
   * pero el cierre fallo (VTEX caido, timeout...). Idempotente: si ya se cerro,
   * `finalizeVtex` sale solo por su evento `vtex_invoiced`.
   */
  async retryFinalize(orderId: string, auth: AuthContext): Promise<{ ok: boolean }> {
    if (!canManageOrders(auth)) {
      throw new ForbiddenException('No tienes permiso para cerrar pedidos.');
    }
    // MISMA clave que emitir el envio: si no, un reintento podria solaparse con
    // una guia en curso y facturar dos veces en VTEX (irreversible).
    this.acquireLock(`${orderId}:guide`, 'Ya hay una operación en curso para este pedido.');
    try {
      const order = await this.loadAccessibleOrder(orderId, auth);
      this.assertNotVoided(order);
      if (order.provider === 'manual') await this.finalizeManual(order, auth);
      else await this.finalizeVtex(order, auth);
      const { prisma } = getTenantContext();
      const done = await prisma.orderEvent.findFirst({
        where: { orderId, type: { in: FINALIZED_EVENTS } },
        select: { id: true },
      });
      return { ok: Boolean(done) };
    } finally {
      this.opLocks.delete(`${orderId}:guide`);
    }
  }

  /** Busca ciudades (selector de destino) via la conexion de la sede del pedido. */
  async searchGuideCities(
    orderId: string,
    query: string,
    auth: AuthContext,
  ): Promise<CoordinadoraCity[]> {
    const order = await this.loadAccessibleOrder(orderId, auth);
    if (!order.warehouseId) throw new BadRequestException('Asigna el pedido a una sede.');
    return this.coordinadora.searchCities(order.warehouseId, query);
  }

  /**
   * Flujo completo en un paso: factura de Alegra -> guia de Coordinadora (que ya
   * cierra el pedido en VTEX y genera el MKT). Alternativa al flujo por pasos,
   * que sigue existiendo igual.
   *
   * Es secuencial a proposito: el cierre en VTEX necesita el Nº de factura de
   * Alegra, asi que la guia no puede arrancar antes. Reusa createInvoice/
   * generateGuide, de modo que hereda sus validaciones (no re-facturar, no
   * duplicar guia) y sus mensajes en el chat.
   */
  async processAll(
    orderId: string,
    input: ProcessAllInput,
    auth: AuthContext,
  ): Promise<ProcessAllResult> {
    // ANTES de facturar: si se revisara en la guia, la factura ya habria
    // salido y "Hacer todo" quedaria a medias.
    await this.assertGuidesEnabled(orderId);
    const invoice = await this.createInvoice(orderId, input.invoice, auth);
    const guide = await this.generateGuide(orderId, input.guide, auth);
    return { invoice, guide };
  }

  /** Genera la guia en Coordinadora, adjunta el rotulo al chat y registra el evento. */
  async generateGuide(orderId: string, input: CreateGuideInput, auth: AuthContext): Promise<Guide> {
    await this.assertGuidesEnabled(orderId);
    this.acquireLock(`${orderId}:guide`, 'Ya hay una guía en curso para este pedido.');
    try {
      return await this.generateGuideLocked(orderId, input, auth);
    } finally {
      this.opLocks.delete(`${orderId}:guide`);
    }
  }

  private async generateGuideLocked(
    orderId: string,
    input: CreateGuideInput,
    auth: AuthContext,
  ): Promise<Guide> {
    await this.ensureNotExternallyInvoiced(orderId);
    const order = await this.loadAccessibleOrder(orderId, auth);
    this.assertNotVoided(order);
    if (!order.warehouseId) {
      throw new BadRequestException('Asigna el pedido a una sede para generar guia.');
    }

    // Evitar doble generacion.
    const already = await this.existingGuide(orderId);
    if (already) {
      throw new ConflictException(
        `Este pedido ya tiene guia (${already.number}). Anulala en Coordinadora antes de generar otra.`,
      );
    }

    const { tenantId, prisma } = getTenantContext();

    // Recaudo CONTRAENTREGA: disponible para TODOS los pedidos (manuales y de
    // marketplace). Referencia del recaudo = Nº de factura de Alegra si ya
    // existe; si no, el Nº del pedido.
    let recaudo: { referencia: string; valor: number } | undefined;
    if (input.codValue != null) {
      const inv = await this.existingInvoice(orderId);
      recaudo = { referencia: inv?.number || order.externalId, valor: input.codValue };
    }

    // referencia = null: en el portal de Coordinadora esa columna va vacia (el
    // numero de guia ya identifica el envio; el user no quiere el MKT ahi).
    const { guide, rotulo } = await this.coordinadora.generateGuideForWarehouse(
      order.warehouseId,
      input.recipient,
      input.package,
      null,
      input.rotuloId,
      auth,
      recaudo,
    );

    // Mensaje de sistema + evento + denormalizado del envio: tres escrituras
    // independientes -> juntas (antes eran tres esperas encadenadas). Va primero
    // para que el aviso de la guia quede antes que el rotulo en el chat.
    await Promise.all([
      prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: displayName(auth),
          kind: 'system',
          body: recaudo
            ? `Guia ${guide.number} generada en Coordinadora · recaudo contraentrega ${formatCop(recaudo.valor)}.`
            : `Guia ${guide.number} generada en Coordinadora.`,
          imeis: [],
        },
      }),
      prisma.orderEvent.create({
        data: {
          orderId,
          type: 'guide_generated',
          actorId: auth.userId,
          actorName: displayName(auth),
          data: {
            number: guide.number,
            id: guide.id,
            url: guide.url,
            cod: recaudo?.valor ?? null,
          } as Prisma.InputJsonValue,
        },
      }),
      // Denormalizar el Nº de guia + estado inicial (para listar/filtrar el envio).
      prisma.order.update({
        where: { id: orderId },
        data: {
          guideNumber: guide.number,
          shippingState: 'sin_movimientos',
          shippingStatus: 'Sin movimientos',
          shippingUpdatedAt: new Date(),
        },
      }),
    ]);

    // Adjuntar el rotulo al chat y CERRAR el pedido solo dependen de la guia y
    // no entre si -> en paralelo. El cierre segun el origen: marketplace = VTEX
    // (start-handling + invoice + tracking + MKT); montado a mano = cierre local
    // (sin VTEX ni MKT). Ambos best-effort: si fallan, la guia ya quedo.
    const [rotuloKey] = await Promise.all([
      this.attachRotulo(orderId, order, guide, rotulo, auth),
      order.provider === 'manual'
        ? this.finalizeManual(order, auth).catch(() => null)
        : this.finalizeVtex(order, auth).catch(() => null),
    ]);

    // GUIA AL CLIENTE por WhatsApp (plantilla con el PDF del rotulo adjunto:
    // llega SIEMPRE, con o sin ventana de 24h). Fire-and-forget: la guia ya
    // quedo y esto jamas la bloquea; un fallo de entrega avisa al chat interno.
    if (rotulo) {
      void this.whatsapp
        .sendGuideByWhatsApp(
          tenantId,
          prisma,
          { id: orderId, customerPhone: order.customerPhone, customerName: order.customerName },
          rotulo,
          rotuloKey,
          // Guia directa: siempre Coordinadora (su plantilla es la general).
          'coordinadora',
        )
        .catch(() => null);
    }

    await this.dropFeedsForOrder(orderId);
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });

    return {
      id: guide.id,
      number: guide.number,
      url: guide.url,
      createdAt: new Date().toISOString(),
      via: 'coordinadora',
    };
  }

  /**
   * RESCATE del rotulo de Skydropx. Su API crea el envio de forma asincrona: si
   * al generar la guia la paqueteria aun no habia emitido los documentos, el
   * pedido quedo con el UUID del envio como numero y sin rotulo en el chat.
   * Aqui, ya con los documentos publicados, se corrige el numero, se manda el
   * rotulo al chat y se envia la guia por WhatsApp — lo mismo que habria pasado
   * en el momento. Idempotente: solo actua mientras el numero siga siendo el UUID.
   */
  private async backfillSkydropxLabel(
    tenantId: string,
    prisma: PrismaClient,
    orderId: string,
    shipmentId: string,
  ): Promise<boolean> {
    const docs = await this.skydropx.shipmentDocs(shipmentId).catch(() => null);
    if (!docs?.trackingNumber || docs.trackingNumber === shipmentId) return false;

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order || order.guideNumber !== shipmentId) return false; // ya lo rescato otra pasada
    const actor = await this.guideActor(prisma, orderId);

    await prisma.order.update({
      where: { id: orderId },
      data: { guideNumber: docs.trackingNumber },
    });
    await prisma.orderEvent.create({
      data: {
        orderId,
        type: 'guide_generated',
        actorId: null,
        actorName: 'Sistema',
        data: {
          number: docs.trackingNumber,
          id: shipmentId,
          url: docs.labelUrl,
          cod: null,
          via: 'skydropx',
          carrier: docs.carrier,
        } as Prisma.InputJsonValue,
      },
    });
    await prisma.orderMessage.create({
      data: {
        orderId,
        // El aviso SI es del sistema (lo confirmo la transportadora); los
        // documentos van a nombre de quien genero la guia.
        authorId: 'system',
        authorName: 'Sistema',
        kind: 'system',
        body: `Guia ${docs.trackingNumber} confirmada por ${docs.carrier ?? 'la transportadora'}.`,
        imeis: [],
      },
    });

    // La relacion de despacho tambien se rescata (Inter Rapidisimo).
    await this.attachDispatchRelation(orderId, order, shipmentId, docs.carrier ?? '', actor);

    const label = docs.labelUrl ? await this.skydropx.downloadLabel(docs.labelUrl) : null;
    if (!label) return true;
    const rotuloKey = await this.attachRotulo(
      orderId,
      order,
      { number: docs.trackingNumber },
      label,
      actor,
    );
    await this.whatsapp
      .sendGuideByWhatsApp(
        tenantId,
        prisma,
        { id: orderId, customerPhone: order.customerPhone, customerName: order.customerName },
        label,
        rotuloKey,
        docs.carrier,
      )
      .catch(() => null);
    return true;
  }

  /** Marcador del adjunto de la relacion, para no duplicarla. */
  private static readonly DISPATCH_PREFIX = 'RELACION-DESPACHO-';

  /**
   * Quien "firma" los documentos que se adjuntan DESPUES de generar la guia
   * (rotulo y relacion). No es el sistema: es la MISMA persona que genero la
   * guia — que Skydropx tarde en emitir el PDF es un detalle tecnico, no
   * cambia de quien es el trabajo. Se toma del evento de la guia; si no
   * estuviera, cae a quien tiene el pedido y por ultimo a Sistema.
   */
  private async guideActor(prisma: PrismaClient, orderId: string): Promise<AuthContext> {
    const ev = await prisma.orderEvent.findFirst({
      where: { orderId, type: 'guide_generated', actorId: { not: null } },
      orderBy: { createdAt: 'asc' },
      select: { actorId: true, actorName: true },
    });
    const order = ev
      ? null
      : await prisma.order.findUnique({
          where: { id: orderId },
          select: { claimedById: true, claimedByName: true },
        });
    const userId = ev?.actorId ?? order?.claimedById ?? 'system';
    const name = ev?.actorName ?? order?.claimedByName ?? 'Sistema';
    return { userId, name } as unknown as AuthContext;
  }

  /**
   * Se asegura de que el pedido TENGA su relacion de despacho. Idempotente: si
   * ya hay un adjunto con el prefijo, no hace nada. Corre en el refresco de
   * envios, asi que tambien alcanza a los pedidos anteriores a esta funcion.
   */
  private async ensureDispatchRelation(
    prisma: PrismaClient,
    orderId: string,
    shipmentId: string,
  ): Promise<boolean> {
    const already = await prisma.orderMessage.findFirst({
      where: { orderId, kind: 'document', body: { startsWith: OrdersService.DISPATCH_PREFIX } },
      select: { id: true },
    });
    if (already) return false;
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order) return false;
    const rel = await this.skydropx.shipmentRelation(shipmentId).catch(() => null);
    if (!rel?.carrier) return false;
    // Solo Inter Rapidisimo la usa. Con otra transportadora no hay nada que
    // adjuntar y NO es un cambio: antes devolvia true y el rastreo publicaba un
    // orders.refresh cada 2 min por sede, que recargaba todas las pestañas.
    if (!/inter\s*rapid/i.test(rel.carrier)) return false;
    return this.attachDispatchRelation(
      orderId,
      order,
      shipmentId,
      rel.carrier,
      await this.guideActor(prisma, orderId),
    );
  }

  /**
   * RELACION DE DESPACHO al chat interno. Solo Inter Rapidisimo la exige (es el
   * comprobante que firma el recolector); las demas transportadoras no la usan.
   * El PDF lo generamos nosotros calcado del que emite el panel de Skydropx,
   * porque su API no lo expone. Best-effort: nunca tumba la guia. Devuelve si
   * la adjunto (el rastreo solo avisa un cambio cuando de verdad lo hubo).
   */
  private async attachDispatchRelation(
    orderId: string,
    order: OrderWithItems,
    shipmentId: string,
    carrier: string,
    auth: AuthContext,
  ): Promise<boolean> {
    if (!/inter\s*rapid/i.test(carrier) || !shipmentId) return false;
    if (!this.storage.isConfigured()) return false;
    try {
      const rel = await this.skydropx.shipmentRelation(shipmentId);
      if (!rel?.trackingNumber || !rel.from || !rel.to || !rel.parcel) return false;
      const pdf = await this.dispatchRelation.build({
        // Skydropx numera las suyas SKD-xxxx; la nuestra se identifica con la guia.
        relationNumber: `SKD-${rel.trackingNumber}`,
        trackingNumber: rel.trackingNumber,
        from: rel.from,
        to: rel.to,
        content: rel.parcel.content,
        weightKg: rel.parcel.weight,
        length: rel.parcel.length,
        width: rel.parcel.width,
        height: rel.parcel.height,
        packages: 1,
      });
      const { tenantId, prisma } = getTenantContext();
      const fileName = `${OrdersService.DISPATCH_PREFIX}${rel.trackingNumber}.pdf`;
      const key = `tenants/${tenantId}/orders/${orderId}/${slugForKey(fileName)}-${randomUUID()}.pdf`;
      await this.storage.put(key, pdf, 'application/pdf', contentDisposition(fileName));
      await prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: displayName(auth),
          kind: 'document',
          body: fileName,
          attachmentKey: key,
          attachmentMime: 'application/pdf',
          imeis: [],
        },
      });
      return true;
    } catch {
      // Documento operativo: si falla, la guia y el rotulo siguen su curso.
      return false;
    }
  }

  /** Sube el rotulo (sticker) a storage y lo adjunta al chat. Best-effort.
   * Devuelve la KEY del PDF en storage (la reutiliza la guia por WhatsApp). */
  private async attachRotulo(
    orderId: string,
    order: OrderWithItems,
    guide: { number: string },
    rotulo: Buffer | null,
    auth: AuthContext,
  ): Promise<string | null> {
    if (!rotulo || !this.storage.isConfigured()) return null;
    const { tenantId, prisma } = getTenantContext();
    try {
      const clientName = (order.customerName ?? '').trim().toUpperCase() || guide.number;
      const fileName = `GUIA-${clientName}.pdf`;
      const key = `tenants/${tenantId}/orders/${orderId}/${slugForKey(fileName)}-${randomUUID()}.pdf`;
      await this.storage.put(key, rotulo, 'application/pdf', contentDisposition(fileName));
      await prisma.orderMessage.create({
        data: {
          orderId,
          authorId: auth.userId,
          authorName: displayName(auth),
          kind: 'document',
          body: fileName,
          attachmentKey: key,
          attachmentMime: 'application/pdf',
          imeis: [],
        },
      });
      return key;
    } catch {
      // no bloquear la guia por un fallo al adjuntar el rotulo
      return null;
    }
  }

  /**
   * Cierre en VTEX AL FACTURAR (modulo de guias apagado). Toma el candado del
   * envio, el MISMO de la guia y del reintento: dos cierres a la vez
   * facturarian dos veces en VTEX, que es irreversible. Si ya hay un cierre en
   * curso no hace nada: ese termina el trabajo.
   */
  private async closeInVtexAtInvoice(order: OrderWithItems, auth: AuthContext): Promise<void> {
    const key = `${order.id}:guide`;
    if (this.opLocks.has(key)) return;
    this.opLocks.add(key);
    try {
      await this.finalizeVtex(order, auth);
    } catch {
      // finalizeVtex ya avisa en el chat lo de VTEX; la factura ya quedo.
    } finally {
      this.opLocks.delete(key);
    }
  }

  /**
   * Factura el pedido en VTEX (start-handling + invoice) y lo deja en
   * `invoiced`. Best-effort e idempotente. Requiere factura de Alegra (para el
   * numero) + guia, cuyo numero viaja como tracking. Con el modulo de guias
   * APAGADO no hay guia: se llama al facturar y la factura de VTEX va sin
   * tracking.
   */
  private async finalizeVtex(order: OrderWithItems, auth: AuthContext): Promise<void> {
    if (!order.warehouseId) return;
    const { tenantId, prisma } = getTenantContext();

    // Idempotente: no re-facturar en VTEX.
    const done = await prisma.orderEvent.findFirst({
      where: { orderId: order.id, type: 'vtex_invoiced' },
    });
    if (done) return;

    const invoice = await this.existingInvoice(order.id);
    const guide = await this.existingGuide(order.id);
    // Sin guia solo se cierra con el modulo APAGADO (si esta encendido, la guia
    // es la que cierra y aun no se ha generado).
    // (Ni con el pedido que ya trae la guia de Addi: no tendra guia propia.)
    const withoutGuide = !guide && !(await this.guidesEnabledForOrder(order));
    if (!invoice || (!guide && !withoutGuide)) {
      await this.systemMessage(
        order.id,
        auth,
        'No se facturo en VTEX: falta la factura de Alegra o la guia de Coordinadora.',
      );
      return;
    }

    const wh = await prisma.warehouse.findUnique({
      where: { id: order.warehouseId },
      select: { invoicePrefix: true },
    });
    // invoiceNumber = prefijo de la sede + numero de factura de Alegra (ej. "PA25879").
    const invoiceNumber = `${wh?.invoicePrefix ?? ''}${invoice.number}`;
    const invoiceValue =
      vtexValueCents(order.rawPayload) ?? Math.round(Number(order.totalValue) * 100);

    let mktPdf: Buffer | null = null;
    try {
      const http = await this.vtex.forTenant(tenantId, order.accountName);
      // start-handling solo aplica desde ready-for-handling; si ya esta en handling
      // devuelve error -> best-effort (lo ignoramos y seguimos con la factura).
      await this.vtex.startHandling(http, order.externalId).catch(() => null);
      // DOMICILIO (transportadora propia): la factura va SIN tracking. Los
      // campos se OMITEN (undefined -> axios no los serializa); mandarlos como
      // "" crearia en VTEX un paquete con seguimiento vacio, que es justo el
      // enlace muerto que no debe llegarle al cliente.
      const viaDomicilio = order.shippingProvider === 'domicilio' || guide?.via === 'domicilio';
      await this.vtex.notifyInvoice(
        http,
        order.externalId,
        viaDomicilio
          ? {
              type: 'Output',
              issuanceDate: new Date().toISOString(),
              invoiceNumber,
              invoiceValue,
              courier: DELIVERY_COURIER,
            }
          : !guide
            ? {
                // MODULO DE GUIAS APAGADO: no hay numero que mandar como
                // tracking. Mismo payload que domicilio (verificado en
                // produccion: VTEX deja el pedido en invoiced con el tracking
                // vacio), con la transportadora generica de siempre.
                type: 'Output',
                issuanceDate: new Date().toISOString(),
                invoiceNumber,
                invoiceValue,
                courier: 'Transportadora estándar',
              }
            : {
                type: 'Output',
                issuanceDate: new Date().toISOString(),
                invoiceNumber,
                invoiceValue,
                trackingNumber: guide.number,
                trackingUrl: 'https://coordinadora.com/rastreo/rastreo-de-guia/',
                courier: 'Transportadora estándar',
              },
      );
      // Re-traer el pedido (ya con la factura/tracking cargados) y generar el MKT.
      const detail = await this.vtex.getOrder(http, order.externalId);
      mktPdf = await this.mkt.build(detail).catch(() => null);
    } catch (err) {
      const msg = vtexErrorMessage(err);
      await this.systemMessage(order.id, auth, `No se pudo facturar en VTEX: ${msg}`.slice(0, 400));
      return;
    }

    // Estado local -> invoiced (inmediato, sin depender del webhook de VTEX).
    await prisma.order.update({ where: { id: order.id }, data: { status: 'invoiced' } });
    await prisma.orderEvent.create({
      data: {
        orderId: order.id,
        type: 'vtex_invoiced',
        actorId: auth.userId,
        actorName: displayName(auth),
        data: { invoiceNumber, tracking: guide?.number ?? null } as Prisma.InputJsonValue,
      },
    });
    await this.stampInvoicedAt(prisma, order.id);
    await this.systemMessage(
      order.id,
      auth,
      withoutGuide
        ? `Facturado en VTEX sin guía (módulo de guías apagado) · MKT ${invoiceNumber}.`
        : `Facturado en VTEX · MKT ${invoiceNumber}.`,
    );

    // Adjuntar el MKT (identico al Print order de VTEX) al chat como archivo.
    if (mktPdf && this.storage.isConfigured()) {
      try {
        const fileName = `${order.externalId}.pdf`; // ej. MKT-1567202541865-01.pdf
        const key = `tenants/${tenantId}/orders/${order.id}/${slugForKey(fileName)}-${randomUUID()}.pdf`;
        await this.storage.put(key, mktPdf, 'application/pdf', contentDisposition(fileName));
        await prisma.orderMessage.create({
          data: {
            orderId: order.id,
            authorId: auth.userId,
            authorName: displayName(auth),
            kind: 'document',
            body: fileName,
            attachmentKey: key,
            attachmentMime: 'application/pdf',
            imeis: [],
          },
        });
      } catch {
        // no bloquear por un fallo al adjuntar el MKT
      }
    }
    await this.dropFeedsForOrder(order.id);
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
  }

  /**
   * Cierre de un pedido MONTADO a mano: cuando ya tiene factura de Alegra y guia
   * de Coordinadora, pasa a "Facturados" (evento manual_completed + status
   * invoiced). Sin VTEX y sin MKT — este pedido no existe en el marketplace.
   * Idempotente y best-effort (se llama tras facturar y tras generar la guia).
   */
  private async finalizeManual(order: OrderWithItems, auth: AuthContext): Promise<void> {
    if (!order.warehouseId) return;
    const { tenantId, prisma } = getTenantContext();

    const done = await prisma.orderEvent.findFirst({
      where: { orderId: order.id, type: 'manual_completed' },
    });
    if (done) return;

    const [invoice, guide] = await Promise.all([
      this.existingInvoice(order.id),
      this.existingGuide(order.id),
    ]);
    // Aun falta una de las dos patas: se completara en el otro paso. Con el
    // modulo de guias APAGADO no habra guia: la factura sola lo completa.
    if (!invoice || (!guide && (await this.guidesEnabled(order.provider)))) return;

    await prisma.order.update({ where: { id: order.id }, data: { status: 'invoiced' } });
    await prisma.orderEvent.create({
      data: {
        orderId: order.id,
        type: 'manual_completed',
        actorId: auth.userId,
        actorName: displayName(auth),
        data: {
          invoiceNumber: invoice.number,
          tracking: guide?.number ?? null,
        } as Prisma.InputJsonValue,
      },
    });
    await this.systemMessage(
      order.id,
      auth,
      guide
        ? `Pedido completado · Factura ${invoice.number} + guia ${guide.number} (montado a mano, sin MKT).`
        : `Pedido completado · Factura ${invoice.number} (montado a mano, sin guía ni MKT).`,
    );
    await this.realtime.publish(tenantId, { kind: 'orders.refresh' });
  }

  private async systemMessage(orderId: string, auth: AuthContext, body: string): Promise<void> {
    const { prisma } = getTenantContext();
    await prisma.orderMessage.create({
      data: {
        orderId,
        authorId: auth.userId,
        authorName: displayName(auth),
        kind: 'system',
        body,
        imeis: [],
      },
    });
    await this.dropFeedsForOrder(orderId);
  }

  /**
   * Un mensaje que NO viaja como chat.message (sistema, foto IMEI) tambien
   * cambia el ultimo mensaje en las bandejas de quienes participan en el
   * pedido: se descartan las suyas. Best-effort.
   */
  private async dropFeedsForOrder(orderId: string): Promise<void> {
    const { tenantId, prisma } = getTenantContext();
    const thread = await prisma.orderMessage
      .findMany({ where: { orderId }, select: { authorId: true, mentions: true } })
      .catch(() => [] as Array<{ authorId: string; mentions: string[] }>);
    for (const userId of new Set(thread.flatMap((m) => [m.authorId, ...m.mentions]))) {
      this.dropFeedsOf(tenantId, userId);
    }
  }

  /**
   * Carga un pedido verificando acceso: los generales (warehouseId null) los ven
   * quienes trabajan pedidos (admins y gestores); los de una sede, quien tenga
   * acceso a esa sede.
   */
  private async loadAccessibleOrder(orderId: string, auth: AuthContext): Promise<OrderWithItems> {
    const { prisma } = getTenantContext();
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: { orderBy: { name: 'asc' } } },
    });
    if (!order) throw new NotFoundException('Pedido no encontrado');

    // Quien anula en Alegra (el contador) trabaja la lista de Anulados de
    // TODAS las sedes: puede abrir esos pedidos aunque no sea de la sede.
    if (order.voidRequestedAt && canVoidInAlegra(auth)) return order;

    if (order.warehouseId === null) {
      if (!canManageOrders(auth)) throw new ForbiddenException('Sin acceso a este pedido');
    } else {
      const allowed = await this.warehouses.accessibleWarehouseIds(auth);
      if (allowed && !allowed.includes(order.warehouseId)) {
        throw new ForbiddenException('Sin acceso a este pedido');
      }
    }
    return order;
  }

  async stats(): Promise<{ readyForHandling: number; handling: number; connections: number }> {
    const { tenantId, prisma } = getTenantContext();
    return this.sharedReads.run(tenantId, 'stats', async () => {
      const [readyForHandling, handling, connections] = await Promise.all([
        prisma.order.count({ where: { status: 'ready-for-handling', warehouseId: null } }),
        prisma.order.count({ where: { status: 'handling' } }),
        prisma.marketplaceConnection.count({ where: { status: 'connected' } }),
      ]);
      return { readyForHandling, handling, connections };
    });
  }

  /**
   * Marca CUANDO se facturo el pedido, si aun no estaba marcado.
   *
   * `updateMany` con `invoicedAt: null` en el filtro lo hace idempotente sin
   * leer antes: gana el primer camino que pase (la factura de Alegra, el cierre
   * en VTEX o el cierre externo) y los siguientes no lo pisan. Importa porque
   * la fecha buena es la PRIMERA, no la ultima.
   */
  private async stampInvoicedAt(prisma: PrismaClient, orderId: string): Promise<void> {
    await prisma.order
      .updateMany({ where: { id: orderId, invoicedAt: null }, data: { invoicedAt: new Date() } })
      .catch(() => null);
  }

  private buildOrderBy(
    sort: ListOrdersQuery['sort'],
    dir: ListOrdersQuery['dir'],
  ): Prisma.OrderOrderByWithRelationInput {
    switch (sort) {
      case 'quantity':
        return { totalUnits: dir };
      case 'price':
        return { totalValue: dir };
      case 'invoiced':
        // Los sin fecha al FINAL en los dos sentidos: un pedido sin facturar no
        // es "el mas viejo" ni "el mas nuevo", es que no tiene ese dato.
        return { invoicedAt: { sort: dir, nulls: 'last' } };
      case 'product':
        // Agrupa los pedidos del MISMO articulo. Los pedidos sin producto (o
        // anteriores a la columna) van SIEMPRE al final, en los dos sentidos:
        // el vacio no es "la A" ni "la Z", es ausencia de dato.
        return { primaryProduct: { sort: dir, nulls: 'last' } };
      case 'date':
      default:
        return { marketplaceCreatedAt: dir };
    }
  }

  private toSummary(
    o: OrderWithItems,
    hasDevicePhoto = false,
    unreadCount = 0,
    viewerId?: string,
    reactions: OrderSummary['reactions'] = [],
    waConfirmation: OrderSummary['waConfirmation'] = null,
  ): OrderSummary {
    // Fotos del marketplace (del payload guardado): sin persistir ni re-sincronizar.
    const images = extractItemImages(o.rawPayload);
    return {
      unreadCount,
      waConfirmation,
      // Plataforma de origen (solo montados a mano; en VTEX el provider basta).
      platform: manualPlatformOf(o),
      claimedBy: o.claimedById
        ? { userId: o.claimedById, name: o.claimedByName ?? '', mine: o.claimedById === viewerId }
        : null,
      reactions,
      id: o.id,
      externalId: o.externalId,
      provider: o.provider as OrderSummary['provider'],
      accountName: o.accountName,
      customerName: o.customerName,
      customerDocument: o.customerDocument,
      status: o.status,
      totalValue: o.totalValue.toString(),
      currency: o.currency,
      totalUnits: o.totalUnits,
      items: o.items.map((i) => ({
        sku: i.sku,
        name: i.name,
        quantity: i.quantity,
        unitPrice: i.unitPrice.toString(),
        imageUrl: images.get(i.sku) ?? images.get(i.name) ?? null,
      })),
      warehouseId: o.warehouseId,
      assignedAt: o.assignedAt ? o.assignedAt.toISOString() : null,
      hasDevicePhoto,
      guideNumber: o.guideNumber,
      shippingState: (o.shippingState as OrderSummary['shippingState']) ?? null,
      shippingStatus: o.shippingStatus,
      shippingUpdatedAt: o.shippingUpdatedAt ? o.shippingUpdatedAt.toISOString() : null,
      // Sin esto la tabla no puede distinguir "sin guia" de "sale por domicilio".
      shippingProvider: o.shippingProvider,
      addiGuide: o.addiGuide,
      addressStatus: (o.addressStatus as OrderSummary['addressStatus']) ?? null,
      confirmedAddress: o.confirmedAddress,
      addressConfirmedAt: o.addressConfirmedAt ? o.addressConfirmedAt.toISOString() : null,
      invoicedAt: o.invoicedAt ? o.invoicedAt.toISOString() : null,
      packedAt: o.packedAt ? o.packedAt.toISOString() : null,
      packedByName: o.packedByName,
      void: voidInfoOf(o),
      marketplaceCreatedAt: o.marketplaceCreatedAt.toISOString(),
      receivedAt: o.receivedAt.toISOString(),
    };
  }

  private toDetail(
    o: OrderWithItems,
    hasDevicePhoto = false,
    unreadCount = 0,
    viewerId?: string,
    reactions: OrderSummary['reactions'] = [],
  ): OrderDetail {
    return {
      ...this.toSummary(o, hasDevicePhoto, unreadCount, viewerId, reactions),
      // El correo REAL (el de facturar), nunca el enmascarado @ct.vtex.com.br.
      customerEmail: extractRealEmail(o.rawPayload) ?? pickRealEmail(o.customerEmail),
      customerPhone: o.customerPhone,
      shippingAddress: extractShippingAddress(o.rawPayload),
      updatedAt: o.updatedAt.toISOString(),
    };
  }

  private async toMessage(
    m: OrderMessageRow & { reactions?: MessageReactionRow[] },
    viewerId?: string,
  ): Promise<OrderMessageDto> {
    // La URL del adjunto se firma al vuelo (nunca se persiste una URL que expira).
    const attachmentUrl =
      m.attachmentKey && this.storage.isConfigured()
        ? await this.storage.getSignedUrl(m.attachmentKey)
        : null;
    return {
      id: m.id,
      orderId: m.orderId,
      authorId: m.authorId,
      authorName: m.authorName,
      kind: m.kind as OrderMessageDto['kind'],
      body: m.body,
      caption: m.caption ?? null,
      attachmentUrl,
      attachmentMime: m.attachmentMime,
      imeis: m.imeis,
      mentions: m.mentions,
      replyToId: m.replyToId ?? null,
      reactions: groupReactions(m.reactions ?? [], viewerId),
      editedAt: m.editedAt?.toISOString() ?? null,
      deleted: null,
      createdAt: m.createdAt.toISOString(),
    };
  }

  private toEvent(e: OrderEventRow): OrderEventDto {
    return {
      id: e.id,
      type: e.type,
      actorName: e.actorName,
      data: (e.data ?? {}) as Record<string, unknown>,
      createdAt: e.createdAt.toISOString(),
    };
  }
}

/**
 * Fotos de producto del rawPayload, indexadas por SKU y por nombre: VTEX manda
 * `items[].imageUrl` y el pedido guarda el payload entero, asi que las traen
 * TODOS los pedidos ya sincronizados (nada que migrar ni re-sincronizar).
 * Se indexa por refId/id/sellerSku porque OrderItem.sku guarda `refId ?? id`.
 */
function extractItemImages(rawPayload: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!rawPayload || typeof rawPayload !== 'object') return out;
  const items = (rawPayload as Record<string, unknown>).items;
  if (!Array.isArray(items)) return out;
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const it = raw as Record<string, unknown>;
    const url = typeof it.imageUrl === 'string' ? it.imageUrl.trim() : '';
    if (!url.startsWith('http')) continue;
    for (const key of [it.refId, it.id, it.sellerSku, it.name]) {
      if (typeof key === 'string' && key.trim() && !out.has(key.trim())) {
        out.set(key.trim(), url);
      }
    }
  }
  return out;
}

/**
 * Extrae una direccion de envio legible del rawPayload de VTEX. Defensivo: la
 * forma del payload varia, devolvemos null si no hay datos utiles.
 */
function extractShippingAddress(rawPayload: unknown): string | null {
  if (!rawPayload || typeof rawPayload !== 'object') return null;
  const shippingData = (rawPayload as Record<string, unknown>).shippingData;
  const address =
    shippingData && typeof shippingData === 'object'
      ? (shippingData as Record<string, unknown>).address
      : undefined;
  if (!address || typeof address !== 'object') return null;
  const a = address as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

  const line1 = [str(a.street), str(a.number)].filter(Boolean).join(' ');
  const parts = [
    line1,
    str(a.complement),
    str(a.neighborhood),
    str(a.city),
    str(a.state),
    str(a.postalCode),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * Extrae los datos del cliente para facturar del rawPayload de VTEX. OJO con el
 * email: el de clientProfileData suele ser el ENMASCARADO (...@ct.vtex.com.br);
 * el real viene en openTextField.value (las "notas" del marketplace).
 */
function extractInvoiceClient(order: OrderWithItems): InvoiceClient {
  const raw = (order.rawPayload ?? {}) as Record<string, unknown>;
  const cpd = (raw.clientProfileData ?? {}) as Record<string, unknown>;
  const notes = (raw.openTextField as { value?: unknown } | undefined)?.value;
  const email = pickRealEmail(notes, cpd.email);
  const phone = normalizeCoPhone(
    order.customerPhone ?? (typeof cpd.phone === 'string' ? cpd.phone : null),
  );

  const addr = ((raw.shippingData as { address?: unknown } | undefined)?.address ?? {}) as Record<
    string,
    unknown
  >;
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const base = [str(addr.street), str(addr.number), str(addr.complement)].filter(Boolean).join(' ');
  const hood = str(addr.neighborhood);
  const street = base ? (hood ? `${base}, ${hood}` : base) : null;
  const city = str(addr.city) || null;
  const department = str(addr.state) || null;
  const zipCode = str(addr.postalCode) || null;

  return {
    name: order.customerName,
    firstName: typeof cpd.firstName === 'string' ? cpd.firstName : null,
    lastName: typeof cpd.lastName === 'string' ? cpd.lastName : null,
    identification: order.customerDocument,
    email,
    phone,
    address: street || city ? { street, city, department, zipCode } : null,
  };
}

/** Guias por llamada de rastreo (el rastreo acepta varias en una sola peticion). */
const SHIPPING_BATCH = 40;

/**
 * Estado normalizado del envio desde el rastreo de Coordinadora:
 * entregado > novedad > en_transito > sin_movimientos.
 */
function deriveShipping(r: RastreoResult): { state: string; status: string } {
  if (r.fechaEntrega.trim()) {
    return { state: 'entregado', status: r.descripcionEstado.trim() || 'Entregado' };
  }
  if (r.novedades.length > 0) {
    const last = r.novedades[r.novedades.length - 1];
    return { state: 'novedad', status: last?.descripcion?.trim() || 'Novedad' };
  }
  const desc = r.descripcionEstado.trim() || r.estados[0]?.descripcion?.trim() || '';
  if (desc || r.estados.length > 0) return { state: 'en_transito', status: desc || 'En transito' };
  return { state: 'sin_movimientos', status: 'Sin movimientos' };
}

/** Valor del pedido en CENTAVOS desde el rawPayload de VTEX (detail.value ya viene en centavos). */
function vtexValueCents(rawPayload: unknown): number | null {
  const v = (rawPayload as { value?: unknown } | null)?.value;
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
}

/** Mensaje util de un error de VTEX (extrae el detalle del body de la respuesta). */
function vtexErrorMessage(err: unknown): string {
  if (isAxiosError(err)) {
    const status = err.response?.status;
    const data = err.response?.data as
      | { error?: { message?: string; code?: string }; message?: string }
      | string
      | undefined;
    let detail: string | undefined;
    if (typeof data === 'string') detail = data;
    else if (data && typeof data === 'object') detail = data.error?.message ?? data.message;
    return `${status ?? ''} ${detail ?? err.message}`.trim();
  }
  return err instanceof Error ? err.message : 'error desconocido';
}

/**
 * Plataforma de origen de un pedido MONTADO a mano (rawPayload.manual.platform).
 * null para los de marketplace y para manuales viejos sin plataforma guardada.
 */
function manualPlatformOf(order: OrderWithItems): { id: string; name: string } | null {
  if (order.provider !== 'manual') return null;
  const p = (
    order.rawPayload as { manual?: { platform?: { id?: unknown; name?: unknown } } } | null
  )?.manual?.platform;
  if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' || !p.id || !p.name) return null;
  return { id: p.id, name: p.name };
}

/**
 * Ciudad DANE elegida al MONTAR el pedido a mano (guardada en rawPayload.manual).
 * null para pedidos de marketplace (su ciudad se resuelve contra el catalogo).
 */
function manualCityOf(order: OrderWithItems): CoordinadoraCity | null {
  if (order.provider !== 'manual') return null;
  const m = (order.rawPayload as { manual?: { cityCode?: unknown; cityName?: unknown } } | null)
    ?.manual;
  if (!m || typeof m.cityCode !== 'string' || !m.cityCode) return null;
  return {
    code: m.cityCode,
    name: typeof m.cityName === 'string' ? m.cityName : '',
    department: '',
  };
}

/** "$1.600.000" para mensajes de sistema (es-CO, sin decimales). */
function formatCop(value: number): string {
  try {
    return new Intl.NumberFormat('es-CO', {
      style: 'currency',
      currency: 'COP',
      maximumFractionDigits: 0,
    }).format(value);
  } catch {
    return `$${Math.round(value)}`;
  }
}

/** Telefono colombiano sin el prefijo +57 (para la factura). "+573137097919" -> "3137097919". */
function normalizeCoPhone(phone: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '').replace(/^57(?=\d{10}$)/, '');
  return digits || null;
}

/**
 * Email REAL del cliente desde el rawPayload de VTEX (el mismo que se usa para
 * facturar): el de clientProfileData es el enmascarado (...@ct.vtex.com.br); el
 * real viene en openTextField.value (las notas del marketplace). null si no hay.
 */
function extractRealEmail(rawPayload: unknown): string | null {
  const raw = (rawPayload ?? {}) as Record<string, unknown>;
  const cpd = (raw.clientProfileData ?? {}) as Record<string, unknown>;
  const notes = (raw.openTextField as { value?: unknown } | undefined)?.value;
  return pickRealEmail(notes, cpd.email);
}

/** Devuelve el primer candidato que sea un email real (no el enmascarado de VTEX). */
function pickRealEmail(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (typeof c === 'string') {
      const e = c.trim();
      if (/@/.test(e) && !/ct\.vtex\.com\.br/i.test(e) && e.length < 120) return e;
    }
  }
  return null;
}

/**
 * Precio unitario (desde VTEX) para una linea de factura. El nombre del producto
 * viene de Alegra; lo cruzamos con los items del pedido por coincidencia de tokens.
 * Con un solo item en el pedido, ese es el precio. null si no hay match.
 */
function vtexPriceForProduct(
  productName: string | null,
  items: Array<{ name: string; unitPrice: string }>,
): string | null {
  if (items.length === 0) return null;
  if (items.length === 1) return items[0].unitPrice;
  if (!productName) return null;

  const tokens = tokenizeName(productName);
  let best: { price: string; score: number } | null = null;
  for (const it of items) {
    const itTokens = new Set(tokenizeName(it.name));
    const score = tokens.reduce((n, t) => n + (itTokens.has(t) ? 1 : 0), 0);
    if (score > 0 && (!best || score > best.score)) {
      best = { price: it.unitPrice, score };
    }
  }
  return best?.price ?? null;
}

function tokenizeName(s: string): string[] {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

/**
 * Fecha de HOY en Bogota (YYYY-MM-DD). El servidor corre en UTC, asi que un
 * `toISOString().slice(0,10)` despues de las 19:00 imprimiria el dia siguiente
 * en el soporte de entrega.
 */
function bogotaToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/** Slug ASCII para el nombre de archivo dentro de la key de storage. */
/** Texto corto de vista previa de un mensaje para la bandeja de notificaciones. */
function messagePreview(kind: string, body: string | null): string {
  switch (kind) {
    case 'imei_photo':
      return '📷 Foto IMEI';
    case 'serial_photo':
      return '📷 Foto serial';
    case 'document':
      return `📄 ${body ?? 'Documento'}`;
    case 'file':
      return `📎 ${body ?? 'Archivo'}`;
    default:
      return (body ?? '').slice(0, 120) || 'Mensaje';
  }
}

/** Extension para la key del objeto: la del nombre original, o derivada del mime. */
function extFromNameOrMime(name: string, mime: string): string {
  const fromName = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1];
  if (fromName) return `.${fromName.toLowerCase()}`;
  const sub = mime.split('/')[1];
  return sub ? `.${sub.split(';')[0].trim()}` : '';
}

function slugForKey(fileName: string): string {
  return (
    fileName
      .replace(/\.[a-z0-9]+$/i, '') // quitar extension
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'archivo'
  );
}

/**
 * Content-Disposition `inline` con el nombre para descargar. `inline` permite la
 * vista previa (no fuerza descarga); el navegador usa el filename al guardar.
 * Se incluye version ASCII + RFC 5987 (UTF-8) para acentos/espacios (ej. MUÑOZ).
 */
function contentDisposition(fileName: string): string {
  const ascii = fileName
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/"/g, '');
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/** Estado de anulacion del pedido (null = no anulado). */
function voidInfoOf(o: {
  voidRequestedAt: Date | null;
  voidRequestedById: string | null;
  voidRequestedByName: string | null;
  voidReason: string | null;
  alegraVoidedAt: Date | null;
  alegraVoidedByName: string | null;
  alegraVoidError: string | null;
}): OrderVoidInfo | null {
  if (!o.voidRequestedAt) return null;
  return {
    requestedAt: o.voidRequestedAt.toISOString(),
    requestedById: o.voidRequestedById,
    requestedByName: o.voidRequestedByName,
    reason: o.voidReason ?? '',
    alegraVoidedAt: o.alegraVoidedAt ? o.alegraVoidedAt.toISOString() : null,
    alegraVoidedByName: o.alegraVoidedByName,
    alegraError: o.alegraVoidError,
  };
}
