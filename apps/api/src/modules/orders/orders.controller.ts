import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  type MessageEvent,
  Param,
  Patch,
  Post,
  Query,
  Res,
  Sse,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { Observable } from 'rxjs';
import {
  assignOrdersSchema,
  catalogLookupSchema,
  createGuideSchema,
  createInvoiceSchema,
  createManualOrderSchema,
  createOrderMessageSchema,
  editOrderMessageSchema,
  toggleReactionSchema,
  devicePhotoKindSchema,
  listOrdersQuerySchema,
  orderReactionInputSchema,
  processAllSchema,
  skydropxQuoteInputSchema,
  createSkydropxGuideSchema,
  type CreateSkydropxGuideInput,
  createDeliverySupportSchema,
  type CreateDeliverySupportInput,
  type SkydropxQuoteInput,
  type SkydropxQuoteResponse,
  type AlegraItem,
  type AlegraPaymentAccount,
  type AssignOrdersInput,
  type CatalogLookupInput,
  type CatalogMatch,
  type CoordinadoraCity,
  type CreateGuideInput,
  type CreateInvoiceInput,
  type CreateManualOrderInput,
  type CreateOrderMessageInput,
  type EditOrderMessageInput,
  type OrderMessageHistory,
  type ToggleReactionInput,
  type DevicePhotoResponse,
  type Guide,
  type GuidePreview,
  type GuideTracking,
  type InvoicePreview,
  type InvoiceResult,
  type ListOrdersQuery,
  type ListOrdersResponse,
  type OrderDetail,
  type OrderReactionInput,
  type OrderAccount,
  type OrdersDashboard,
  type OrdersPulse,
  type Inbox,
  setPackedInputSchema,
  type ChatInboxItem,
  type SetPackedInput,
  type MentionItem,
  type OrderSearchResult,
  type OrderEvent,
  listVoidedOrdersQuerySchema,
  requestOrderVoidSchema,
  type AlegraVoidResult,
  type ListVoidedOrdersQuery,
  type RequestOrderVoidInput,
  type VoidedOrdersResponse,
  type OrderMessage,
  type ProcessAllInput,
  type ProcessAllResult,
} from '@smartlogistica/shared';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { parseIdList } from '../../common/parse-id-list';
import { SkipTenantContext } from '../../common/decorators/skip-tenant-context.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthContext } from '../../common/types/authenticated-request';
import { RealtimeService } from '../../infrastructure/realtime/realtime.service';
import { OrdersService } from './orders.service';

const SSE_HEARTBEAT_MS = 25_000;

/** Forma minima del archivo subido por multer (evita depender del namespace Express.Multer). */
interface UploadedImage {
  buffer: Buffer;
  mimetype: string;
}

/** Adjunto normal (foto/video/archivo): ademas del buffer, conserva el nombre original. */
interface UploadedFile {
  buffer: Buffer;
  mimetype: string;
  originalname?: string;
}

/** Tope de subida para adjuntos normales (videos incluidos). */
const ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;

@Controller('orders')
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly realtime: RealtimeService,
  ) {}

  @Get()
  async list(
    @Query(new ZodValidationPipe(listOrdersQuerySchema)) query: ListOrdersQuery,
    @CurrentUser() user: AuthContext,
  ): Promise<ListOrdersResponse> {
    return this.orders.list(query, user);
  }

  @Get('stats')
  async stats(): Promise<{ readyForHandling: number; handling: number; connections: number }> {
    return this.orders.stats();
  }

  /** "Pulso" de la vista de pedidos (4 metricas). Ruta literal: antes de :id. */
  @Get('pulse')
  async pulse(
    @Query('scope') scope: string | undefined,
    @Query('warehouse') warehouse: string | undefined,
    @Query('account') account: string | undefined,
    @CurrentUser() user: AuthContext,
  ): Promise<OrdersPulse> {
    const s = scope === 'pending' || scope === 'invoiced' ? scope : 'general';
    return this.orders.pulse(s, warehouse ?? null, user, account?.trim() || null);
  }

  /**
   * Datos del RESUMEN (portada): metricas, alertas y carga por sede en una sola
   * llamada. Ruta literal: va ANTES de las rutas con :id.
   */
  @Get('dashboard')
  async dashboard(@CurrentUser() user: AuthContext): Promise<OrdersDashboard> {
    return this.orders.dashboard(user);
  }

  /**
   * Refresca el estado de envio (rastreo Coordinadora por lotes) de los pedidos
   * con guia de una sede. Ruta literal: va ANTES de las rutas con :id.
   */
  @Post('refresh-shipping')
  @HttpCode(200)
  async refreshShipping(
    @Query('warehouse') warehouse: string,
    @CurrentUser() user: AuthContext,
  ): Promise<{ updated: number }> {
    if (!warehouse) throw new BadRequestException('Falta el parametro warehouse');
    return this.orders.refreshShipping(warehouse, user);
  }

  /**
   * Bandeja de la campana: pedidos con mensajes sin leer para el usuario actual.
   * Ruta literal: va ANTES de las rutas con :id.
   */
  @Get('inbox')
  async inbox(@CurrentUser() user: AuthContext): Promise<Inbox> {
    return this.orders.inbox(user);
  }

  /**
   * Tiendas conectadas (pestañas de pedidos generales), con su contador.
   * Ruta literal: va ANTES de las rutas con :id.
   */
  @Get('accounts')
  async accounts(@CurrentUser() user: AuthContext): Promise<OrderAccount[]> {
    return this.orders.orderAccounts(user);
  }

  /** Menciones a mi (pagina "Menciones"). Ruta literal: antes de :id. */
  @Get('mentions')
  async mentions(@CurrentUser() user: AuthContext): Promise<MentionItem[]> {
    return this.orders.mentionsFeed(user);
  }

  /** Marcar / desmarcar EMPACADO. */
  @Post(':id/packed')
  async setPacked(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(setPackedInputSchema)) body: SetPackedInput,
    @CurrentUser() user: AuthContext,
  ): Promise<{ ok: true }> {
    return this.orders.setPacked(id, body.packed, user);
  }

  /**
   * Todos los documentos del pedido UNIDOS en un PDF, para imprimir de una.
   *
   * `inline` y no `attachment`: se abre en el visor del navegador, que ya trae
   * su boton de imprimir. Descargarlo obligaria a buscar el archivo y abrirlo a
   * mano, que es justo el paso que este boton viene a quitar.
   */
  @Get(':id/print-pack')
  async printPack(
    @Param('id') id: string,
    @CurrentUser() user: AuthContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { pdf, fileName } = await this.orders.printPack(id, user);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${fileName}"`,
      'Content-Length': String(pdf.length),
    });
    return new StreamableFile(pdf);
  }

  /** Bandeja del chat interno: los pedidos en los que participo. */
  @Get('chats')
  async chats(@CurrentUser() user: AuthContext): Promise<ChatInboxItem[]> {
    return this.orders.chatsFeed(user);
  }

  /**
   * Productos DISTINTOS de la vista (sugerencias del filtro "Producto").
   * Ruta literal: antes de :id. Params normalizados a mano: con `?q=a&q=b`
   * Express entrega un ARRAY y `.trim()` reventaria en 500.
   */
  @Get('products')
  async products(
    @Query('warehouse') warehouse: string | string[] | undefined,
    @Query('q') q: string | string[] | undefined,
    @Query('state') state: string | string[] | undefined,
    @CurrentUser() user: AuthContext,
  ): Promise<string[]> {
    const one = (v: string | string[] | undefined): string =>
      typeof v === 'string' ? v : Array.isArray(v) ? String(v[0] ?? '') : '';
    return this.orders.productOptions(
      one(warehouse) || null,
      one(state) === 'invoiced' ? 'invoiced' : 'pending',
      one(q).trim().slice(0, 160),
      user,
    );
  }

  /**
   * ANULADOS: los pedidos marcados como anulados, con su estado en Alegra
   * (por anular / anulada). Ruta literal: antes de :id.
   */
  @Get('voided')
  async voided(
    @Query(new ZodValidationPipe(listVoidedOrdersQuerySchema)) query: ListVoidedOrdersQuery,
    @CurrentUser() user: AuthContext,
  ): Promise<VoidedOrdersResponse> {
    return this.orders.listVoided(query, user);
  }

  /** Busqueda global (generales + todas las sedes). Ruta literal: antes de :id. */
  @Get('search')
  async search(
    @Query('q') q: string | undefined,
    @CurrentUser() user: AuthContext,
  ): Promise<OrderSearchResult[]> {
    const query = (q ?? '').trim();
    if (query.length < 2) return [];
    return this.orders.globalSearch(query.slice(0, 120), user);
  }

  /** Alertas de SUPER MENCION (@todos) pendientes. Ruta literal: antes de :id. */
  @Get('super-mentions/pending')
  async pendingSuperMentions(@CurrentUser() user: AuthContext) {
    return this.orders.pendingSuperMentions(user);
  }

  /** Cierra alertas de super mencion (por messageIds). Ruta literal: antes de :id. */
  @Post('super-mentions/ack')
  @HttpCode(200)
  async ackSuperMentions(
    @Body('messageIds') messageIds: unknown,
    @CurrentUser() user: AuthContext,
  ): Promise<{ ok: true }> {
    const ids = Array.isArray(messageIds)
      ? messageIds.filter((x): x is string => typeof x === 'string').slice(0, 50)
      : [];
    return this.orders.ackSuperMentions(ids, user);
  }

  /**
   * "Montar pedido": crea un pedido EXTERNO a las plataformas directo en una
   * sede. Ruta literal: va ANTES de las rutas con :id.
   */
  @Post('manual')
  @HttpCode(201)
  async createManual(
    @Body(new ZodValidationPipe(createManualOrderSchema)) body: CreateManualOrderInput,
    @CurrentUser() user: AuthContext,
  ) {
    return this.orders.createManualOrder(body, user);
  }

  /** Asignar / transferir / devolver (warehouseId null) pedidos a una sede. */
  @Post('assign')
  @HttpCode(200)
  async assign(
    @Body(new ZodValidationPipe(assignOrdersSchema)) body: AssignOrdersInput,
    @CurrentUser() user: AuthContext,
  ): Promise<{ count: number }> {
    return this.orders.assign(body, user);
  }

  /**
   * Stream SSE de cambios de pedidos para el tenant activo. El cliente abre un
   * EventSource y recibe un mensaje cada vez que un pedido se crea/actualiza/
   * elimina (via backfill o webhook). Tambien manda un `ping` cada 25s para
   * mantener viva la conexion a traves de proxies.
   *
   * @SkipTenantContext: no necesita el Prisma del tenant (solo Redis pub/sub) y
   * ademas evita que TenantInterceptor cierre el stream con firstValueFrom.
   */
  @Sse('stream')
  @SkipTenantContext()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  stream(@CurrentUser() user: AuthContext): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      const tenantId = user.activeTenantId;
      if (!tenantId) {
        subscriber.complete();
        return;
      }

      const unsubscribe = this.realtime.subscribe(tenantId, (event) => {
        try {
          // "Escribiendo..." (WhatsApp y chat interno) va como evento CON NOMBRE:
          // llega cada 3 s mientras alguien escribe, y los clientes viejos lo
          // tomaban como "cambiaron los pedidos" y recargaban lista + conteos +
          // pulso en todas las pestañas. Ellos no escuchan 'typing' (lo ignoran);
          // los nuevos lo escuchan aparte (use-orders-stream).
          const typing = event.kind === 'wa.typing' || event.kind === 'chat.typing';
          subscriber.next(typing ? { type: 'typing', data: event } : { data: event });
        } catch {
          /* subscriber cerrado; la teardown limpia abajo */
        }
      });

      const heartbeat = setInterval(() => {
        if (subscriber.closed) {
          clearInterval(heartbeat);
          return;
        }
        try {
          subscriber.next({ type: 'ping', data: { t: Date.now() } });
        } catch {
          clearInterval(heartbeat);
        }
      }, SSE_HEARTBEAT_MS);

      return () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
    });
  }

  // === Drawer por pedido (detalle + conversacion + actividad) ===
  // NOTA: estas rutas con :id van DESPUES de las rutas literales (stats, stream)
  // para que Express no matchee /orders/stats o /orders/stream contra :id.

  @Get(':id')
  async detail(@Param('id') id: string, @CurrentUser() user: AuthContext): Promise<OrderDetail> {
    return this.orders.getDetail(id, user);
  }

  /** Elimina DEL TODO un pedido montado a mano (los de marketplace no se tocan). */
  @Delete(':id')
  @HttpCode(204)
  async deleteOrder(@Param('id') id: string, @CurrentUser() user: AuthContext): Promise<void> {
    await this.orders.deleteOrder(id, user);
  }

  @Get(':id/messages')
  async messages(
    @Param('id') id: string,
    @CurrentUser() user: AuthContext,
  ): Promise<OrderMessage[]> {
    return this.orders.listMessages(id, user);
  }

  @Post(':id/messages')
  @HttpCode(201)
  async postMessage(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(createOrderMessageSchema)) body: CreateOrderMessageInput,
    @CurrentUser() user: AuthContext,
  ): Promise<OrderMessage> {
    return this.orders.postMessage(id, body, user);
  }

  /** Señal efimera "esta escribiendo" (se emite por SSE a los chats abiertos). */
  @Post(':id/typing')
  @HttpCode(204)
  async typing(@Param('id') id: string, @CurrentUser() user: AuthContext): Promise<void> {
    await this.orders.typing(id, user);
  }

  /** Alterna MI reaccion con un emoji sobre un mensaje del chat. */
  @Post(':id/messages/:messageId/reactions')
  @HttpCode(200)
  async toggleReaction(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body(new ZodValidationPipe(toggleReactionSchema)) body: ToggleReactionInput,
    @CurrentUser() user: AuthContext,
  ): Promise<OrderMessage> {
    return this.orders.toggleReaction(id, messageId, body.emoji, user);
  }

  /** "Tomar pedido": queda a mi cargo; nadie mas puede tomarlo. */
  @Post(':id/claim')
  @HttpCode(200)
  async claim(@Param('id') id: string, @CurrentUser() user: AuthContext): Promise<{ ok: true }> {
    return this.orders.claimOrder(id, user);
  }

  /** Soltar un pedido tomado (solo quien lo tomo, o un admin). */
  @Delete(':id/claim')
  @HttpCode(200)
  async unclaim(@Param('id') id: string, @CurrentUser() user: AuthContext): Promise<{ ok: true }> {
    return this.orders.unclaimOrder(id, user);
  }

  /** Alterna MI reaccion con un emoji sobre el PEDIDO (cualquiera puede). */
  @Post(':id/reactions')
  @HttpCode(200)
  async toggleOrderReaction(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(orderReactionInputSchema)) body: OrderReactionInput,
    @CurrentUser() user: AuthContext,
  ): Promise<{ removed: boolean }> {
    return this.orders.toggleOrderReaction(id, body.emoji, user);
  }

  /** Edita el texto de un mensaje propio (queda historial para admins). */
  @Patch(':id/messages/:messageId')
  async editMessage(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body(new ZodValidationPipe(editOrderMessageSchema)) body: EditOrderMessageInput,
    @CurrentUser() user: AuthContext,
  ): Promise<OrderMessage> {
    return this.orders.editMessage(id, messageId, body, user);
  }

  /** Versiones anteriores de un mensaje editado. Solo el propietario. */
  @Get(':id/messages/:messageId/history')
  async messageHistory(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @CurrentUser() user: AuthContext,
  ): Promise<OrderMessageHistory> {
    return this.orders.messageHistory(id, messageId, user);
  }

  /** Elimina un mensaje del chat (incluidas las fotos). Autor o admin. */
  @Delete(':id/messages/:messageId')
  @HttpCode(204)
  async deleteMessage(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @CurrentUser() user: AuthContext,
  ): Promise<void> {
    await this.orders.deleteMessage(id, messageId, user);
  }

  /** Marca como leido el hilo del pedido (al abrir la conversacion). */
  @Post(':id/read')
  @HttpCode(204)
  async markRead(@Param('id') id: string, @CurrentUser() user: AuthContext): Promise<void> {
    await this.orders.markRead(id, user);
  }

  @Get(':id/events')
  async events(@Param('id') id: string, @CurrentUser() user: AuthContext): Promise<OrderEvent[]> {
    return this.orders.listEvents(id, user);
  }

  /**
   * Sube la foto de un dispositivo (multipart, campo `file`; `?kind=imei|serial`).
   * El backend lee el/los codigo(s) con IA; si no hay ninguno responde 400 y no
   * guarda nada. Devuelve el mensaje + los matches del catalogo de compras.
   */
  @Post(':id/device-photo')
  @HttpCode(201)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 15 * 1024 * 1024 } }))
  async devicePhoto(
    @Param('id') id: string,
    @Query('kind') kind: string,
    @UploadedFile() file: UploadedImage | undefined,
    @CurrentUser() user: AuthContext,
  ): Promise<DevicePhotoResponse> {
    if (!file) throw new BadRequestException('No se recibio ninguna imagen');
    const parsed = devicePhotoKindSchema.safeParse(kind);
    if (!parsed.success)
      throw new BadRequestException('El parametro kind debe ser "imei" o "serial"');
    return this.orders.addDevicePhoto(id, file, parsed.data, user);
  }

  /**
   * Sube un adjunto NORMAL (foto/video/archivo, campo `file`) a la conversacion,
   * SIN lectura de IMEI/serial: solo almacenamiento. Devuelve el mensaje creado.
   */
  @Post(':id/attachment')
  @HttpCode(201)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: ATTACHMENT_MAX_BYTES } }))
  async attachment(
    @Param('id') id: string,
    @UploadedFile() file: UploadedFile | undefined,
    @Body('caption') caption: string | undefined,
    @Body('mentions') mentions: string | undefined,
    @Body('mentionAll') mentionAll: string | undefined,
    @Body('superMentions') superMentions: string | undefined,
    @Body('replyToId') replyToId: string | undefined,
    @CurrentUser() user: AuthContext,
  ): Promise<OrderMessage> {
    if (!file) throw new BadRequestException('No se recibio ningun archivo');
    return this.orders.addAttachment(
      id,
      file,
      user,
      typeof caption === 'string' ? caption : undefined,
      {
        // Multipart solo trae texto: las menciones viajan como JSON.
        mentions: parseIdList(mentions),
        mentionAll: mentionAll === 'true',
        superMentions: parseIdList(superMentions),
        replyToId: typeof replyToId === 'string' && replyToId ? replyToId.slice(0, 60) : undefined,
      },
    );
  }

  /** Busca codigos (IMEI/serial) en el catalogo de compras — para re-mostrar matches. */
  @Post(':id/catalog-lookup')
  @HttpCode(200)
  async catalogLookup(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(catalogLookupSchema)) body: CatalogLookupInput,
    @CurrentUser() user: AuthContext,
  ): Promise<CatalogMatch[]> {
    return this.orders.lookupCodes(id, body.codes, user);
  }

  // === Facturacion ===

  /** Preview: cliente + una linea por codigo con producto + precio sugerido. */
  @Get(':id/invoice-preview')
  async invoicePreview(
    @Param('id') id: string,
    @CurrentUser() user: AuthContext,
  ): Promise<InvoicePreview> {
    return this.orders.invoicePreview(id, user);
  }

  /** Busca items de Alegra (selector manual de producto). */
  @Get(':id/alegra-items')
  async alegraItems(
    @Param('id') id: string,
    @Query('q') q: string,
    @CurrentUser() user: AuthContext,
  ): Promise<AlegraItem[]> {
    return this.orders.searchAlegraItems(id, (q ?? '').trim(), user);
  }

  /** Cuentas de banco de Alegra (medios de pago de pedidos montados a mano). */
  @Get(':id/payment-accounts')
  async paymentAccounts(
    @Param('id') id: string,
    @CurrentUser() user: AuthContext,
  ): Promise<AlegraPaymentAccount[]> {
    return this.orders.listPaymentAccounts(id, user);
  }

  /** Emite la factura de venta en Alegra (cerrada/cobrada, cuenta MARKETPLACE ADDI). */
  @Post(':id/invoice')
  @HttpCode(201)
  async invoice(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(createInvoiceSchema)) body: CreateInvoiceInput,
    @CurrentUser() user: AuthContext,
  ): Promise<InvoiceResult> {
    return this.orders.createInvoice(id, body, user);
  }

  // === Guias (Coordinadora) ===

  /** Preview: destinatario (de VTEX, editable) + remitente (sede) + paquete. */
  @Get(':id/guide-preview')
  async guidePreview(
    @Param('id') id: string,
    @CurrentUser() user: AuthContext,
  ): Promise<GuidePreview> {
    return this.orders.guidePreview(id, user);
  }

  /** Busca ciudades (codigo DANE) para el selector de destino. */
  @Get(':id/guide-cities')
  async guideCities(
    @Param('id') id: string,
    @Query('q') q: string,
    @CurrentUser() user: AuthContext,
  ): Promise<CoordinadoraCity[]> {
    return this.orders.searchGuideCities(id, (q ?? '').trim(), user);
  }

  /** Genera la guia en Coordinadora y adjunta el rotulo al chat. */
  @Post(':id/guide')
  @HttpCode(201)
  async guide(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(createGuideSchema)) body: CreateGuideInput,
    @CurrentUser() user: AuthContext,
  ): Promise<Guide> {
    return this.orders.generateGuide(id, body, user);
  }

  /** SKYDROPX: cotiza el envio en TODAS las transportadoras disponibles. */
  @Post(':id/skydropx-quote')
  @HttpCode(200)
  async skydropxQuote(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(skydropxQuoteInputSchema)) body: SkydropxQuoteInput,
    @CurrentUser() user: AuthContext,
  ): Promise<SkydropxQuoteResponse> {
    return this.orders.skydropxQuote(id, body, user);
  }

  /** SKYDROPX: genera la guia con la tarifa elegida (mismo pipeline de cierre). */
  @Post(':id/guide-skydropx')
  @HttpCode(201)
  async guideSkydropx(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(createSkydropxGuideSchema)) body: CreateSkydropxGuideInput,
    @CurrentUser() user: AuthContext,
  ): Promise<Guide> {
    return this.orders.generateGuideSkydropx(id, body, user);
  }

  /**
   * DOMICILIO (transportadora propia): emite el soporte de entrega, lo deja en
   * la conversacion y cierra el pedido en VTEX SIN numero de guia ni link.
   */
  @Post(':id/delivery-support')
  @HttpCode(201)
  async deliverySupport(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(createDeliverySupportSchema)) body: CreateDeliverySupportInput,
    @CurrentUser() user: AuthContext,
  ): Promise<Guide> {
    return this.orders.generateDeliverySupport(id, body, user);
  }

  /**
   * Marca el pedido como ANULADO (paso 1). No toca Alegra: deja el registro
   * para que contabilidad anule la factura desde Anulados.
   */
  @Post(':id/void')
  @HttpCode(200)
  async requestVoid(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(requestOrderVoidSchema)) body: RequestOrderVoidInput,
    @CurrentUser() user: AuthContext,
  ): Promise<{ ok: true }> {
    return this.orders.requestVoid(id, body.reason, user);
  }

  /** Deshace la marca de anulado (antes de anular en Alegra). */
  @Post(':id/void/restore')
  @HttpCode(200)
  async restoreVoid(
    @Param('id') id: string,
    @CurrentUser() user: AuthContext,
  ): Promise<{ ok: true }> {
    return this.orders.restoreVoid(id, user);
  }

  /** Anula DE VERDAD en Alegra (paso 2): pagos + factura. Solo contabilidad. */
  @Post(':id/void/alegra')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async voidInAlegra(
    @Param('id') id: string,
    @CurrentUser() user: AuthContext,
  ): Promise<AlegraVoidResult> {
    return this.orders.voidInAlegra(id, user);
  }

  /**
   * REINTENTA el cierre del pedido cuando el envio ya se emitio pero VTEX fallo.
   * Idempotente: si ya estaba cerrado, no vuelve a facturar.
   */
  @Post(':id/finalize')
  @HttpCode(200)
  async finalize(
    @Param('id') id: string,
    @CurrentUser() user: AuthContext,
  ): Promise<{ ok: boolean }> {
    return this.orders.retryFinalize(id, user);
  }

  /**
   * Cierra la entrega de un DOMICILIO (no hay rastreo que lo haga solo).
   * Idempotente: si ya estaba entregado devuelve ok sin tocar nada.
   */
  @Post(':id/delivered')
  @HttpCode(200)
  async markDelivered(
    @Param('id') id: string,
    @CurrentUser() user: AuthContext,
  ): Promise<{ ok: boolean }> {
    return this.orders.markDelivered(id, user);
  }

  /**
   * Flujo completo en un paso: factura + guia + cierre en VTEX (MKT). Es una
   * ALTERNATIVA: el flujo por pasos (invoice / guide) sigue funcionando igual.
   */
  @Post(':id/process-all')
  @HttpCode(201)
  async processAll(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(processAllSchema)) body: ProcessAllInput,
    @CurrentUser() user: AuthContext,
  ): Promise<ProcessAllResult> {
    return this.orders.processAll(id, body, user);
  }

  /** Seguimiento detallado del envio (rastreo de la guia en Coordinadora). */
  @Get(':id/tracking')
  async tracking(
    @Param('id') id: string,
    @CurrentUser() user: AuthContext,
  ): Promise<GuideTracking | null> {
    return this.orders.orderTracking(id, user);
  }
}
