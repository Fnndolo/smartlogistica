import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { BadRequestException } from '@nestjs/common';
import { isAxiosError, type AxiosInstance } from 'axios';
import type {
  AlegraBodega,
  AlegraBodegaOption,
  AlegraConnectionSummary,
  AlegraContact,
  AlegraCredentialsInput,
  AlegraFixedClient,
  AlegraImeiMatch,
  AlegraItem,
  AlegraPaymentAccount,
  AlegraSeller,
  AlegraSyncResult,
  AlegraTestResult,
  AlegraVoidResult,
  CreateInvoiceLine,
  InvoiceLinePreview,
  InvoicePaymentInput,
  InvoiceResult,
} from '@smartlogistica/shared';
import { alegraBodegaSchema, alegraFixedClientSchema } from '@smartlogistica/shared';
import { Prisma } from '.prisma/tenant-client';

import { canManageOrders, isAdmin } from '../../../common/rbac';
import type { AuthContext } from '../../../common/types/authenticated-request';
import { CatalogService } from '../../../infrastructure/catalog/catalog.service';
import { EnvelopeService } from '../../../infrastructure/crypto/envelope.service';
import { getTenantContext } from '../../../infrastructure/tenant-context';
import { AiConnectionService } from '../../ai/ai-connection.service';
import { extractValidImeis } from '../../ai/imei.util';
import { WarehousesService } from '../../warehouses/warehouses.service';
import {
  AlegraClient,
  ALEGRA_MAX_LIMIT,
  type AlegraBankAccount,
  type AlegraInvoiceResult,
  type AlegraInvoiceSummary,
  type AlegraRawItem,
} from './alegra-client.service';

/**
 * IMEI / seriales de una factura, sin repetidos y ordenados: la huella para
 * reconocer la MISMA venta en Alegra. La descripcion de cada linea es solo el
 * codigo (ver buildLines en el panel de facturar).
 */
function invoiceCodes(descriptions: Array<string | null | undefined>): string[] {
  return [
    ...new Set(
      descriptions.flatMap((d) =>
        String(d ?? '')
          .split(/[\s,]+/)
          .map((c) => c.trim())
          .filter(Boolean),
      ),
    ),
  ].sort();
}

export interface InvoiceClient {
  name: string;
  firstName: string | null;
  lastName: string | null;
  identification: string | null;
  email: string | null;
  phone: string | null;
  address: {
    street: string | null;
    city: string | null;
    department: string | null;
    zipCode: string | null;
  } | null;
}

/**
 * Paginas de 30 que se piden por cada sondeo. Alegra no deja pedir mas de 30 de
 * una (ALEGRA_MAX_LIMIT), asi que juntar candidatos es pedir varias paginas.
 * Dos = 60 por palabra: suficiente para un catalogo de celulares sin convertir
 * cada tecleo en una rafaga de peticiones.
 */
const ITEM_SEARCH_PAGES = 2;
/** Cuantos productos se devuelven al selector (lo que cabe sin marear). */
const ITEM_SEARCH_RESULTS = 30;

/**
 * Texto comparable: sin mayusculas, sin tildes y con los signos convertidos en
 * espacio. Lo ultimo importa — "256GB/4RAM" tiene que partirse en palabras
 * igual que "256GB 4RAM", o la barra escondería el "4ram".
 */
function normalizeSearch(s: string): string {
  return (s ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Sync inline con tope (para no colgar el request si hay muchas facturas).
const SYNC_PAGE_LIMIT = 30;
const SYNC_MAX_PAGES = 20; // hasta 600 facturas
const DETAIL_CONCURRENCY = 6;
const UPSERT_CONCURRENCY = 10;

interface ImeiRecord {
  imei: string;
  billId: string;
  billNumber: string | null;
  billDate: Date | null;
  providerName: string | null;
  itemName: string | null;
  unitCost: number | null;
  observations: string | null;
}

/** Ejecuta fn sobre items con concurrencia acotada. */
async function mapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/** Arma el nameObject (Alegra lo exige para personas) desde first/last name de VTEX. */
function buildNameObject(
  firstName: string | null,
  lastName: string | null,
  fullName: string,
): { firstName: string; secondName: string; lastName: string; secondLastName: string } {
  const fn = (firstName ?? '').trim().toUpperCase();
  const ln = (lastName ?? '').trim().toUpperCase();
  if (fn || ln) {
    const fp = fn.split(/\s+/).filter(Boolean);
    const lp = ln.split(/\s+/).filter(Boolean);
    return {
      firstName: fp[0] ?? fullName.toUpperCase(),
      secondName: fp.slice(1).join(' '),
      lastName: lp[0] ?? fp.slice(-1)[0] ?? '.',
      secondLastName: lp.slice(1).join(' '),
    };
  }
  const parts = (fullName ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] ?? (fullName || 'CLIENTE').toUpperCase(),
    secondName: parts.length > 2 ? (parts[1] ?? '') : '',
    lastName: parts.length > 2 ? (parts[2] ?? '') : (parts[1] ?? parts[0] ?? '.'),
    secondLastName: parts.slice(3).join(' '),
  };
}

// Codigos de Alegra -> etiqueta que aparece en la factura (para el Certificado).
const PAYMENT_FORM_LABEL: Record<string, string> = { CASH: 'Contado', CREDIT: 'Credito' };
const PAYMENT_METHOD_LABEL: Record<string, string> = {
  CASH: 'Efectivo',
  DEBIT_TRANSFER: 'Transferencia débito',
  CREDIT_TRANSFER: 'Transferencia crédito',
  TRANSFER: 'Transferencia',
  DEBIT_CARD: 'Tarjeta débito',
  CREDIT_CARD: 'Tarjeta crédito',
  CHECK: 'Cheque',
  BANK_DEPOSIT: 'Consignación',
  ELECTRONIC_MONEY: 'Dinero electrónico',
  OTHER: 'Otro',
};
/** "DEBIT_TRANSFER" -> "Debit transfer" (fallback si Alegra manda un codigo nuevo). */
function humanizeCode(code: string): string {
  const s = code.toLowerCase().replace(/_/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function paymentFormLabel(code: string | undefined): string {
  if (!code) return 'Contado';
  return PAYMENT_FORM_LABEL[code] ?? humanizeCode(code);
}
function paymentMethodLabel(code: string | undefined): string {
  if (!code) return 'Transferencia';
  return PAYMENT_METHOD_LABEL[code] ?? humanizeCode(code);
}

/** "VALLE DEL CAUCA" -> "Valle del Cauca" (Alegra prefiere title-case en el depto). */
function titleCase(value: string | null): string | null {
  if (!value) return value;
  const small = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'e']);
  return value
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w, i) => (i > 0 && small.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

interface AlegraImeiRow {
  imei: string;
  billId: string;
  billNumber: string | null;
  billDate: Date | null;
  providerName: string | null;
  itemName: string | null;
  unitCost: { toString(): string } | null;
  sourceWarehouseId: string;
  syncedAt: Date;
}

interface AlegraConnectionRow {
  warehouseId: string;
  email: string;
  companyName: string | null;
  status: string;
  lastError: string | null;
  createdAt: Date;
}

@Injectable()
export class AlegraService {
  private readonly logger = new Logger(AlegraService.name);

  constructor(
    private readonly client: AlegraClient,
    private readonly envelope: EnvelopeService,
    private readonly warehouses: WarehousesService,
    private readonly catalog: CatalogService,
    private readonly ai: AiConnectionService,
  ) {}

  /** Conexion Alegra de una sede (o null si no esta conectada). Solo admin:
   *  el GESTOR ve todas las sedes, y sin este gate leeria la conexion (correo
   *  de la cuenta, empresa, estado) de cada una. */
  async get(warehouseId: string, auth: AuthContext): Promise<AlegraConnectionSummary | null> {
    this.assertAdmin(auth);
    await this.assertWarehouseAccess(warehouseId, auth);
    const { prisma } = getTenantContext();
    const conn = await prisma.alegraConnection.findUnique({ where: { warehouseId } });
    return conn ? this.toSummary(conn) : null;
  }

  /** Valida credenciales contra Alegra sin persistir nada. Solo admin. */
  async test(
    warehouseId: string,
    input: AlegraCredentialsInput,
    auth: AuthContext,
  ): Promise<AlegraTestResult> {
    this.assertAdmin(auth);
    await this.assertWarehouseAccess(warehouseId, auth);
    try {
      const { companyName } = await this.client.testCredentials(input);
      return { ok: true, companyName };
    } catch (err) {
      throw this.translateError(err, 'No se pudo conectar a Alegra');
    }
  }

  /** Conecta (o reconecta) Alegra a la sede. Valida -> cifra token -> upsert. Solo admin. */
  async connect(
    warehouseId: string,
    input: AlegraCredentialsInput,
    auth: AuthContext,
  ): Promise<AlegraConnectionSummary> {
    this.assertAdmin(auth);
    await this.assertWarehouseAccess(warehouseId, auth);
    const { tenantId, prisma } = getTenantContext();

    // 1. Validar primero — falla rapido sin guardar nada.
    let companyName: string | null = null;
    try {
      companyName = (await this.client.testCredentials(input)).companyName;
    } catch (err) {
      throw this.translateError(err, 'Las credenciales de Alegra son invalidas');
    }

    // 2. Cifrar el token con la DEK del tenant (blob auto-contenido iv+tag+ct).
    const encryptedToken = await this.envelope.encryptField(tenantId, input.token);

    const previous = await prisma.alegraConnection.findUnique({
      where: { warehouseId },
      select: { companyName: true },
    });

    // 3. Upsert (1:1 con la sede).
    const conn = await prisma.alegraConnection.upsert({
      where: { warehouseId },
      create: {
        warehouseId,
        email: input.email,
        encryptedToken,
        companyName,
        status: 'connected',
        lastError: null,
      },
      update: {
        email: input.email,
        encryptedToken,
        companyName,
        status: 'connected',
        lastError: null,
      },
    });

    // 4. Si la sede quedo en OTRA empresa de Alegra, lo configurado contra la
    //    anterior no sirve: los ids de vendedor, cliente fijo y bodega son por
    //    empresa, y el mismo numero alla es otra persona/cliente/bodega. Se
    //    limpia para que se vuelva a elegir, en vez de facturar a nombre de
    //    quien no es.
    const fold = (v: string | null | undefined): string =>
      (v ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
    if (previous?.companyName && companyName && fold(previous.companyName) !== fold(companyName)) {
      await prisma.$transaction([
        prisma.alegraSellerPref.deleteMany({ where: { warehouseId } }),
        prisma.warehouse.update({
          where: { id: warehouseId },
          data: { alegraFixedClient: Prisma.DbNull, alegraBodega: Prisma.DbNull },
        }),
      ]);
      this.logger.log(
        `Sede ${warehouseId} paso de «${previous.companyName}» a «${companyName}»: se limpiaron vendedores, cliente fijo y bodega`,
      );
    }
    this.bankAccountsCache.delete(warehouseId);
    for (const key of this.sellerCheckCache.keys()) {
      if (key.startsWith(`${warehouseId}:`)) this.sellerCheckCache.delete(key);
    }

    return this.toSummary(conn);
  }

  /** Desconecta Alegra de la sede (borra credenciales). Solo admin. */
  async disconnect(warehouseId: string, auth: AuthContext): Promise<void> {
    this.assertAdmin(auth);
    await this.assertWarehouseAccess(warehouseId, auth);
    const { prisma } = getTenantContext();
    await prisma.alegraConnection.deleteMany({ where: { warehouseId } });
  }

  // === Indice por IMEI ===

  /**
   * Espeja las facturas de compra de la sede a la tabla AlegraImeiIndex, parseando
   * el/los IMEI de cada linea (observations/description). Solo admin. Inline con
   * tope (SYNC_MAX_PAGES); si se topa, `capped=true`.
   */
  async syncWarehouse(warehouseId: string, auth: AuthContext): Promise<AlegraSyncResult> {
    this.assertAdmin(auth);
    await this.assertWarehouseAccess(warehouseId, auth);
    const { tenantId, prisma } = getTenantContext();
    const http = await this.client.forWarehouse(tenantId, warehouseId);

    // 1. Juntar facturas (paginado, mas nuevas primero, con tope).
    const bills = [];
    let capped = false;
    for (let page = 0; page < SYNC_MAX_PAGES; page++) {
      const batch = await this.client.listBills(http, {
        start: page * SYNC_PAGE_LIMIT,
        limit: SYNC_PAGE_LIMIT,
      });
      bills.push(...batch);
      if (batch.length < SYNC_PAGE_LIMIT) break;
      if (page === SYNC_MAX_PAGES - 1) capped = true;
    }

    // 2. Extraer IMEIs de cada linea (detalle si el list no trae items).
    const records = new Map<string, ImeiRecord>();
    await mapLimit(bills, DETAIL_CONCURRENCY, async (bill) => {
      const detail = bill.purchases?.items
        ? bill
        : await this.client.getBill(http, String(bill.id));
      const items = detail.purchases?.items ?? detail.items ?? [];
      const billNumber =
        detail.numberTemplate?.fullNumber ?? detail.billNumber ?? String(detail.id);
      const billDate = detail.date ? new Date(detail.date) : null;
      const providerName = detail.provider?.name ?? null;
      for (const line of items) {
        const text = line.observations ?? line.description ?? '';
        if (!text) continue;
        const unit = line.price != null ? Number(line.price) : NaN;
        for (const imei of extractValidImeis(text)) {
          records.set(imei, {
            imei,
            billId: String(detail.id),
            billNumber,
            billDate,
            providerName,
            itemName: line.name ?? null,
            unitCost: Number.isNaN(unit) ? null : unit,
            observations: text.slice(0, 2000),
          });
        }
      }
    });

    // 3. Upsert al indice (imei unico).
    await mapLimit([...records.values()], UPSERT_CONCURRENCY, async (r) => {
      const data = {
        billId: r.billId,
        billNumber: r.billNumber,
        billDate: r.billDate,
        providerName: r.providerName,
        itemName: r.itemName,
        unitCost: r.unitCost,
        sourceWarehouseId: warehouseId,
        observations: r.observations,
        syncedAt: new Date(),
      };
      await prisma.alegraImeiIndex.upsert({
        where: { imei: r.imei },
        create: { imei: r.imei, ...data },
        update: data,
      });
    });

    return { bills: bills.length, imeisIndexed: records.size, capped };
  }

  /** Busca un IMEI en el indice (con verificacion de acceso a la sede). */
  async lookupImei(
    warehouseId: string,
    imei: string,
    auth: AuthContext,
  ): Promise<AlegraImeiMatch | null> {
    await this.assertWarehouseAccess(warehouseId, auth);
    return this.findByImei(imei);
  }

  /** Busqueda interna por IMEI (sin auth) — la usa el flujo Foto IMEI. */
  async findByImei(imei: string): Promise<AlegraImeiMatch | null> {
    const { prisma } = getTenantContext();
    const row = await prisma.alegraImeiIndex.findUnique({ where: { imei } });
    return row ? this.toImeiMatch(row) : null;
  }

  private toImeiMatch(row: AlegraImeiRow): AlegraImeiMatch {
    return {
      imei: row.imei,
      billId: row.billId,
      billNumber: row.billNumber,
      billDate: row.billDate ? row.billDate.toISOString() : null,
      providerName: row.providerName,
      itemName: row.itemName,
      unitCost: row.unitCost != null ? row.unitCost.toString() : null,
      sourceWarehouseId: row.sourceWarehouseId,
      syncedAt: row.syncedAt.toISOString(),
    };
  }

  // === Facturacion (venta) ===

  private static readonly ADDI_ACCOUNT_MATCH = /marketplace\s*addi|(^|\s)addi(\s|$)/i;

  /** Las cuentas bancarias casi nunca cambian; se cachean para no pedirlas a Alegra en cada factura. */
  private static readonly BANK_ACCOUNTS_TTL_MS = 10 * 60_000;
  private readonly bankAccountsCache = new Map<
    string,
    { at: number; accounts: AlegraBankAccount[] }
  >();

  private async listBankAccountsCached(
    warehouseId: string,
    http: AxiosInstance,
  ): Promise<AlegraBankAccount[]> {
    const hit = this.bankAccountsCache.get(warehouseId);
    if (hit && Date.now() - hit.at < AlegraService.BANK_ACCOUNTS_TTL_MS) return hit.accounts;
    const accounts = await this.client.listBankAccounts(http);
    this.bankAccountsCache.set(warehouseId, { at: Date.now(), accounts });
    return accounts;
  }

  private static readonly SELLER_CHECK_TTL_MS = 10 * 60_000;
  private readonly sellerCheckCache = new Map<
    string,
    { at: number; name: string | null; status: string | null }
  >();

  /**
   * La preferencia de vendedor guardada sigue siendo la MISMA persona en el
   * Alegra de la sede?
   *
   * Los ids de vendedor son por empresa. Si una sede se reconecta a otra
   * empresa de Alegra, la preferencia guardada apunta a un id que alla es otra
   * persona: paso con PEDIDOS PEREIRA, donde el "ESTEBAN RODRIGUEZ" guardado
   * como id 17 es, en la empresa actual, "ESTEFANY (EXTERNA)", inactiva. Si
   * esta inactivo Alegra lo rechaza con un mensaje que no dice que hacer; si
   * esta activo, la factura sale a nombre de OTRO vendedor sin que nadie lo
   * note (y con ella la comision). Se compara id + nombre + estado.
   *
   * Si Alegra no responde, no se bloquea: se deja que la factura decida.
   */
  private async assertSellerStillValid(
    warehouseId: string,
    http: AxiosInstance,
    pref: { sellerId: string; sellerName: string },
  ): Promise<void> {
    const key = `${warehouseId}:${pref.sellerId}`;
    let hit = this.sellerCheckCache.get(key);
    if (!hit || Date.now() - hit.at > AlegraService.SELLER_CHECK_TTL_MS) {
      const seller = await this.client.getSeller(http, pref.sellerId).catch(() => undefined);
      if (seller === undefined) return;
      hit = { at: Date.now(), name: seller?.name ?? null, status: seller?.status ?? null };
      this.sellerCheckCache.set(key, hit);
    }
    const fold = (v: string): string =>
      v.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
    const active = (hit.status ?? 'active') === 'active';
    if (hit.name != null && active && fold(hit.name) === fold(pref.sellerName)) return;

    const ahora =
      hit.name == null
        ? 'no existe'
        : !active
          ? `es «${hit.name}» y está inactivo`
          : `ahora es «${hit.name}»`;
    throw new BadRequestException(
      `Tu vendedor de Alegra en esta sede quedó desactualizado: guardaste «${pref.sellerName}», ` +
        `pero en el Alegra de la sede ese vendedor ${ahora}. Elígelo de nuevo en Ajustes › Tu cuenta.`,
    );
  }

  /**
   * Cuentas de banco de Alegra de la sede (para elegir los pagos de una factura
   * de pedido MONTADO a mano). Cualquier miembro con acceso a la sede.
   */
  async listPaymentAccounts(
    warehouseId: string,
    auth: AuthContext,
  ): Promise<AlegraPaymentAccount[]> {
    await this.assertWarehouseAccess(warehouseId, auth);
    const { tenantId } = getTenantContext();
    const http = await this.client.forWarehouse(tenantId, warehouseId);
    const accounts = await this.listBankAccountsCached(warehouseId, http);
    return accounts.filter((a) => a.name).map((a) => ({ id: String(a.id), name: String(a.name) }));
  }

  /**
   * Busca productos en el catalogo de Alegra POR PALABRAS SUELTAS.
   *
   * Alegra busca por SUBCADENA: "15c 256" no encuentra
   * "XIAOMI REDMI 15C 8RAM 256GB" porque entre "15c" y "256" hay un "8ram" de
   * por medio. Pero quien escribe eso esta describiendo el equipo, no citando
   * su nombre exacto — y espera los dos Redmi de 256.
   *
   * Asi que se parte en palabras y se pide un producto que las tenga TODAS, en
   * cualquier orden y en cualquier parte del nombre. Como Alegra no sabe hacer
   * eso, se le piden candidatos y el cruce se hace aqui. Los sondeos son:
   *
   *  - La FRASE COMPLETA. Es lo que Alegra hace bien, y lo que salga de ahi es
   *    lo mas parecido a lo que se escribio: asegura que los aciertos exactos
   *    nunca se pierdan por el recorte de paginas.
   *  - Las DOS palabras mas largas, que son las que menos productos devuelven.
   *    Van dos y no una porque el tope de Alegra corta: preguntando solo por
   *    "256" el Redmi podria quedar fuera de las paginas que se piden, pero
   *    entra por "15c". Se unen los conjuntos y luego se exige tenerlas todas.
   */
  async searchItems(warehouseId: string, query: string, auth: AuthContext): Promise<AlegraItem[]> {
    await this.assertWarehouseAccess(warehouseId, auth);
    const { tenantId } = getTenantContext();
    const http = await this.client.forWarehouse(tenantId, warehouseId);

    const frase = normalizeSearch(query);
    const tokens = frase.split(' ').filter(Boolean);
    if (tokens.length === 0) return [];

    // Una sola palabra: Alegra ya hace exactamente esto. Sin vueltas.
    if (tokens.length === 1) {
      const items = await this.client.searchItems(http, tokens[0]);
      return items.map((i) => this.toItem(i));
    }

    const probes = [frase, ...[...tokens].sort((a, b) => b.length - a.length).slice(0, 2)];
    const results = await Promise.allSettled(
      probes.map((p, i) =>
        // La frase completa con UNA pagina: si hay aciertos exactos son pocos,
        // y su papel aqui es de precision, no de cobertura.
        this.itemCandidates(http, p, i === 0 ? 1 : ITEM_SEARCH_PAGES),
      ),
    );

    // Si TODOS los sondeos fallaron es un fallo de Alegra, no un catalogo sin
    // coincidencias: se avisa. Devolver [] fue exactamente lo que escondio que
    // se estaba pidiendo un limite que Alegra rechaza.
    const batches = results
      .filter((r): r is PromiseFulfilledResult<AlegraRawItem[]> => r.status === 'fulfilled')
      .map((r) => r.value);
    if (batches.length === 0) {
      const primero = results[0];
      throw this.alegraError(
        primero?.status === 'rejected' ? primero.reason : null,
        'No se pudo buscar en el catalogo de Alegra',
      );
    }

    const seen = new Set<string>();
    const candidates: AlegraItem[] = [];
    for (const raw of batches.flat()) {
      const item = this.toItem(raw);
      if (item.id && !seen.has(item.id)) {
        seen.add(item.id);
        candidates.push(item);
      }
    }

    return (
      candidates
        .map((item) => ({ item, name: normalizeSearch(item.name) }))
        .filter(({ name }) => tokens.every((t) => name.includes(t)))
        // Lo que mas se parece a lo que se escribio, primero: primero los que
        // llevan la frase tal cual, luego los nombres mas cortos — entre dos que
        // cumplen, el corto es el que no trae palabras de mas.
        .sort((a, b) => {
          const af = a.name.includes(frase) ? 0 : 1;
          const bf = b.name.includes(frase) ? 0 : 1;
          return af - bf || a.name.length - b.name.length || a.name.localeCompare(b.name);
        })
        .slice(0, ITEM_SEARCH_RESULTS)
        .map(({ item }) => item)
    );
  }

  /**
   * Candidatos de Alegra para UN texto, pidiendo varias paginas seguidas.
   * Corta en cuanto una pagina viene incompleta: ahi se acabo el catalogo.
   */
  private async itemCandidates(
    http: AxiosInstance,
    query: string,
    pages: number,
  ): Promise<AlegraRawItem[]> {
    const out: AlegraRawItem[] = [];
    for (let page = 0; page < pages; page++) {
      const batch = await this.client.searchItems(
        http,
        query,
        ALEGRA_MAX_LIMIT,
        page * ALEGRA_MAX_LIMIT,
      );
      out.push(...batch);
      if (batch.length < ALEGRA_MAX_LIMIT) break;
    }
    return out;
  }

  /**
   * Nombres del catalogo para unos itemIds. USO INTERNO (certificado externo):
   * lo llama el flujo de facturacion, que ya valido el acceso a la sede, asi
   * que no lleva gate de auth.
   *
   * Las lineas de la factura solo guardan el itemId; el emisor externo necesita
   * el NOMBRE del producto. Los ids que no resuelvan quedan fuera del Map y el
   * caller decide el respaldo.
   */
  async itemNames(warehouseId: string, itemIds: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(itemIds.filter(Boolean))];
    const out = new Map<string, string>();
    if (unique.length === 0) return out;
    const { tenantId } = getTenantContext();
    const http = await this.client.forWarehouse(tenantId, warehouseId);
    const found = await Promise.all(unique.map((id) => this.client.getItem(http, id)));
    unique.forEach((id, i) => {
      const name = found[i]?.name;
      if (name) out.set(id, String(name));
    });
    return out;
  }

  /** Vendedores guardados en la cuenta Alegra de la sede (solo activos). */
  async listSellers(warehouseId: string, auth: AuthContext): Promise<AlegraSeller[]> {
    await this.assertWarehouseAccess(warehouseId, auth);
    const { tenantId } = getTenantContext();
    const http = await this.client.forWarehouse(tenantId, warehouseId);
    try {
      const sellers = await this.client.listSellers(http);
      return sellers
        .filter((s) => (s.status ?? 'active') === 'active' && s.name)
        .map((s) => ({ id: String(s.id), name: String(s.name) }));
    } catch (err) {
      throw this.alegraError(err, 'No se pudieron traer los vendedores de Alegra');
    }
  }

  /** Vendedor elegido por el USUARIO actual para esta sede (null = sin vendedor). */
  async getSellerPref(warehouseId: string, auth: AuthContext): Promise<AlegraSeller | null> {
    await this.assertWarehouseAccess(warehouseId, auth);
    const { prisma } = getTenantContext();
    const pref = await prisma.alegraSellerPref.findUnique({
      where: { warehouseId_userId: { warehouseId, userId: auth.userId } },
    });
    return pref ? { id: pref.sellerId, name: pref.sellerName } : null;
  }

  /** Guarda (o limpia, con null) el vendedor del USUARIO actual en esta sede. */
  async saveSellerPref(
    warehouseId: string,
    seller: AlegraSeller | null,
    auth: AuthContext,
  ): Promise<AlegraSeller | null> {
    await this.assertWarehouseAccess(warehouseId, auth);
    const { prisma } = getTenantContext();
    if (!seller) {
      await prisma.alegraSellerPref
        .delete({ where: { warehouseId_userId: { warehouseId, userId: auth.userId } } })
        .catch(() => null);
      return null;
    }
    await prisma.alegraSellerPref.upsert({
      where: { warehouseId_userId: { warehouseId, userId: auth.userId } },
      create: { warehouseId, userId: auth.userId, sellerId: seller.id, sellerName: seller.name },
      update: { sellerId: seller.id, sellerName: seller.name },
    });
    return seller;
  }

  /**
   * Una linea por GRUPO (= una foto). Los codigos de la misma foto (dual-SIM) van
   * en la misma linea/producto. Resuelve el producto por el primer codigo que
   * matchee (los de una foto son el mismo equipo) + precio de venta sugerido.
   */
  async invoicePreviewLines(
    warehouseId: string,
    groups: string[][],
    auth: AuthContext,
  ): Promise<InvoiceLinePreview[]> {
    await this.assertWarehouseAccess(warehouseId, auth);
    const { tenantId } = getTenantContext();
    const http = await this.client.forWarehouse(tenantId, warehouseId);

    return Promise.all(
      groups.map(async (codes) => {
        let match: Awaited<ReturnType<CatalogService['findByCode']>> = null;
        for (const c of codes) {
          match = await this.catalog.findByCode(c).catch(() => null);
          if (match?.itemId) break;
        }
        let suggestedPrice: string | null = null;
        if (match?.itemId) {
          const item = await this.client.getItem(http, match.itemId);
          suggestedPrice = item ? this.itemSalePrice(item) : null;
        }
        return {
          // SOLO EL IMEI 1. La foto de un equipo dual-SIM trae dos, y hasta
          // ahora los dos acababan en la descripcion de la factura. El negocio
          // factura con el primero y nada mas, asi que se recorta AQUI y no al
          // enviar: el panel muestra lo mismo que se va a facturar, sin
          // sorpresas al guardar. La BUSQUEDA de producto de arriba si mira
          // todos los codigos — encontrar el equipo no tiene por que empeorar.
          codes: codes.slice(0, 1),
          itemId: match?.itemId ?? null,
          productName: match?.productName ?? null,
          suggestedPrice,
          quantity: 1, // una foto = un equipo
          matched: Boolean(match?.itemId),
          // El veredicto de la IA (compra vs pedido) lo agrega OrdersService.
          mismatch: null,
        };
      }),
    );
  }

  // === CLIENTE FIJO de la sede ===

  /**
   * A quien factura esta sede en Alegra. null = al comprador, lo de siempre.
   * Lee la columna sin validar contra Alegra: es un dato ya elegido, y una
   * llamada de red aqui estaria en el camino critico de CADA factura.
   */
  async getFixedClient(warehouseId: string): Promise<AlegraFixedClient | null> {
    const { prisma } = getTenantContext();
    const wh = await prisma.warehouse.findUnique({
      where: { id: warehouseId },
      select: { alegraFixedClient: true },
    });
    if (!wh?.alegraFixedClient) return null;
    const parsed = alegraFixedClientSchema.safeParse(wh.alegraFixedClient);
    return parsed.success ? parsed.data : null;
  }

  /** Igual que getFixedClient pero comprobando acceso a la sede (para el API). */
  async getFixedClientFor(
    warehouseId: string,
    auth: AuthContext,
  ): Promise<AlegraFixedClient | null> {
    await this.assertWarehouseAccess(warehouseId, auth);
    return this.getFixedClient(warehouseId);
  }

  /** Fija (o quita, con null) el cliente al que factura la sede. Solo admin. */
  async setFixedClient(
    warehouseId: string,
    client: AlegraFixedClient | null,
    auth: AuthContext,
  ): Promise<AlegraFixedClient | null> {
    if (!isAdmin(auth)) {
      throw new ForbiddenException('Solo administradores cambian a quién factura la sede');
    }
    await this.assertWarehouseAccess(warehouseId, auth);
    const { prisma } = getTenantContext();
    await prisma.warehouse.update({
      where: { id: warehouseId },
      data: {
        alegraFixedClient: client ? (client as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
      },
    });
    return client;
  }

  // === BODEGA de la sede ===

  /**
   * Bodega de Alegra desde la que factura esta sede. null = la predeterminada
   * de la empresa (lo de antes). Lee la columna sin ir a Alegra: esta en el
   * camino critico de CADA factura.
   */
  async getBodega(warehouseId: string): Promise<AlegraBodega | null> {
    const { prisma } = getTenantContext();
    const wh = await prisma.warehouse.findUnique({
      where: { id: warehouseId },
      select: { alegraBodega: true },
    });
    if (!wh?.alegraBodega) return null;
    const parsed = alegraBodegaSchema.safeParse(wh.alegraBodega);
    return parsed.success ? parsed.data : null;
  }

  /** Igual que getBodega pero comprobando acceso a la sede (para el API). */
  async getBodegaFor(warehouseId: string, auth: AuthContext): Promise<AlegraBodega | null> {
    await this.assertWarehouseAccess(warehouseId, auth);
    return this.getBodega(warehouseId);
  }

  /** Bodegas activas de la empresa de Alegra de la sede, para el selector. Solo admin. */
  async listBodegas(warehouseId: string, auth: AuthContext): Promise<AlegraBodegaOption[]> {
    if (!isAdmin(auth)) {
      throw new ForbiddenException('Solo administradores gestionan la facturación de la sede');
    }
    await this.assertWarehouseAccess(warehouseId, auth);
    const { tenantId } = getTenantContext();
    const http = await this.client.forWarehouse(tenantId, warehouseId);
    try {
      const rows = await this.client.listBodegas(http);
      return rows
        .filter((b) => (b.status ?? 'active') === 'active')
        .map((b) => ({
          id: String(b.id),
          name: String(b.name ?? `Bodega ${b.id}`),
          isDefault: Boolean(b.isDefault),
        }));
    } catch (err) {
      throw this.alegraError(err, 'No se pudieron traer las bodegas de Alegra');
    }
  }

  /**
   * Fija (o quita, con null) la bodega desde la que factura la sede. Solo
   * admin. Se valida contra Alegra que la bodega exista y este activa: un id
   * que no es de esta empresa haria fallar todas las facturas de la sede.
   */
  async setBodega(
    warehouseId: string,
    bodega: AlegraBodega | null,
    auth: AuthContext,
  ): Promise<AlegraBodega | null> {
    if (!isAdmin(auth)) {
      throw new ForbiddenException('Solo administradores cambian la bodega de la sede');
    }
    let saved: AlegraBodega | null = null;
    if (bodega) {
      const options = await this.listBodegas(warehouseId, auth);
      const match = options.find((o) => o.id === bodega.id);
      if (!match) {
        throw new BadRequestException(
          'Esa bodega no existe o está inactiva en el Alegra de la sede',
        );
      }
      saved = { id: match.id, name: match.name };
    } else {
      await this.assertWarehouseAccess(warehouseId, auth);
    }
    const { prisma } = getTenantContext();
    await prisma.warehouse.update({
      where: { id: warehouseId },
      data: { alegraBodega: saved ? (saved as unknown as Prisma.InputJsonValue) : Prisma.DbNull },
    });
    return saved;
  }

  /**
   * Busca contactos en la cuenta de Alegra de la sede (selector del cliente
   * fijo). Se re-filtra en memoria: si Alegra ignorara el parametro `query`
   * devolveria los primeros sin filtrar y el buscador mentiria.
   */
  async searchContacts(
    warehouseId: string,
    query: string,
    auth: AuthContext,
  ): Promise<AlegraContact[]> {
    if (!isAdmin(auth)) {
      throw new ForbiddenException('Solo administradores gestionan la facturación de la sede');
    }
    await this.assertWarehouseAccess(warehouseId, auth);
    const { tenantId } = getTenantContext();
    const http = await this.client.forWarehouse(tenantId, warehouseId);
    const rows = await this.client.searchContacts(http, query);

    const fold = (v: string): string => v.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    const term = fold(query.trim());

    return rows
      .map((r) => toContact(r))
      .filter((c): c is AlegraContact => c !== null)
      .filter((c) => !term || fold(`${c.name} ${c.identification ?? ''}`).includes(term))
      .slice(0, 30);
  }

  /**
   * Crea la factura de venta en Alegra. Solo admin.
   *
   * - Pedidos de marketplace (default): PAGADA con la cuenta "MARKETPLACE ADDI"
   *   (balance 0 -> queda cerrada/cobrada) y anotacion "ADDI".
   * - Pedidos MONTADOS a mano (`opts.manualPayments`): pagos elegidos por el
   *   usuario (hasta 3 cuentas de Alegra); si la suma no llega al total, la
   *   factura queda ABIERTA por el resto (p. ej. recaudo contraentrega). Su
   *   anotacion es la plataforma del pedido (`opts.anotation`: KREDIYA...).
   */
  async createInvoiceForWarehouse(
    warehouseId: string,
    client: InvoiceClient,
    lines: CreateInvoiceLine[],
    auth: AuthContext,
    opts?: { manualPayments?: InvoicePaymentInput[]; anotation?: string | null },
  ): Promise<{
    result: InvoiceResult;
    /** Forma/medio de pago REALES de la factura (ya traducidos), para el Certificado. */
    payment: { formaPago: string; medioPago: string };
  }> {
    // FACTURAR es trabajo de pedido, no configuracion: aqui SI entra un gestor
    // (a diferencia del resto de metodos, que gestionan la conexion contable y
    // siguen en assertAdmin). El acceso a la sede lo sigue validando la linea
    // siguiente.
    if (!canManageOrders(auth)) {
      throw new ForbiddenException('No tienes permiso para facturar');
    }
    await this.assertWarehouseAccess(warehouseId, auth);
    const { tenantId } = getTenantContext();
    const http = await this.client.forWarehouse(tenantId, warehouseId);
    const manual = opts?.manualPayments != null;

    try {
      // 1. Contacto + cuenta "MARKETPLACE ADDI": son independientes -> en paralelo.
      //    (En pedidos montados a mano no hay ADDI: las cuentas ya las eligio el
      //    usuario, solo se valida que existan.)
      // CLIENTE FIJO de la sede: si esta puesto, la factura contable sale a su
      // nombre y NO se busca ni se crea el contacto del comprador (de paso se
      // ahorra la llamada lenta a la IA que formatea la direccion para la DIAN).
      const fixed = await this.getFixedClient(warehouseId);
      const identification = (client.identification ?? '').trim();
      const [existing, accounts] = await Promise.all([
        !fixed && identification
          ? this.client.findContactByIdentification(http, identification)
          : null,
        this.listBankAccountsCached(warehouseId, http),
      ]);

      const addi = manual
        ? null
        : accounts.find((a) => AlegraService.ADDI_ACCOUNT_MATCH.test(a.name ?? ''));
      if (!manual && !addi) {
        throw new BadRequestException('No se encontro la cuenta "MARKETPLACE ADDI" en tu Alegra');
      }
      if (manual) {
        const known = new Set(accounts.map((a) => String(a.id)));
        const missing = (opts?.manualPayments ?? []).find((p) => !known.has(p.accountId));
        if (missing) {
          throw new BadRequestException('Una de las cuentas de pago ya no existe en Alegra');
        }
      }

      // 2. Contacto: si ya existe (por cedula) se usa tal cual (ya tiene su data);
      //    si no, se crea con todos los datos. Alegra exige nameObject + kindOfPerson.
      let clientId: number | string;
      if (fixed) {
        clientId = Number(fixed.id) || fixed.id;
      } else if (existing?.id != null) {
        clientId = existing.id;
      } else {
        // La direccion en nomenclatura DIAN (llamada a la IA, lenta) SOLO hace
        // falta para crear el contacto: el que ya existe conserva la suya. Por
        // eso va aqui dentro y no en el camino critico de toda factura.
        const dianStreet = client.address?.street
          ? await this.ai.formatAddressDian(client.address.street)
          : null;
        const contactAddress = client.address
          ? {
              address: dianStreet,
              city: client.address.city,
              department: titleCase(client.address.department),
              country: 'Colombia',
              zipCode: client.address.zipCode,
            }
          : null;

        const idNumber = identification || '222222222222';
        clientId = (
          await this.client.createContact(http, {
            name: client.name || 'CONSUMIDOR FINAL',
            nameObject: buildNameObject(client.firstName, client.lastName, client.name),
            identification: idNumber,
            identificationObject: { type: 'CC', number: idNumber },
            kindOfPerson: 'PERSON_ENTITY',
            regime: 'SIMPLIFIED_REGIME',
            type: ['client'],
            email: client.email,
            phonePrimary: client.phone,
            address: contactAddress,
          })
        ).id;
      }

      // 3. Total + fecha + vendedor del usuario (si eligio uno para esta sede).
      // Precios SIEMPRE en pesos ENTEROS: cualquier decimal que se cuele haria
      // que Alegra recorte centavos y la factura salga con pesos de menos.
      const priced = lines.map((l) => ({ ...l, price: Math.round(l.price) }));
      const total = priced.reduce((s, l) => s + l.price * l.quantity, 0);
      const today = new Date().toISOString().slice(0, 10);
      const [sellerPref, bodega] = await Promise.all([
        getTenantContext()
          .prisma.alegraSellerPref.findUnique({
            where: { warehouseId_userId: { warehouseId, userId: auth.userId } },
          })
          .catch(() => null),
        this.getBodega(warehouseId),
      ]);
      if (sellerPref) await this.assertSellerStillValid(warehouseId, http, sellerPref);

      // 4. Pagos: ADDI por el total (marketplace) o los elegidos por el usuario
      //    (montado a mano; la suma no puede superar el total, y puede ser menor
      //    -> la factura queda abierta por el resto).
      const manualPayments = opts?.manualPayments ?? [];
      if (manual) {
        const paid = manualPayments.reduce((s, p) => s + p.amount, 0);
        if (paid > total + 0.01) {
          throw new BadRequestException('Los pagos suman mas que el total de la factura');
        }
      }
      const payments = manual
        ? manualPayments.map((p) => ({
            date: today,
            account: { id: Number(p.accountId) || p.accountId },
            amount: p.amount,
            paymentMethod: p.method,
          }))
        : [{ date: today, account: { id: addi!.id }, amount: total, paymentMethod: 'transfer' }];

      // IDEMPOTENCIA (2026-11-03). Si un intento anterior se corto —Alegra tardo
      // mas que nuestro limite— pero Alegra SI la creo, reintentar emitia OTRA
      // factura del mismo equipo (quedaron duplicados vigentes). La "gemela"
      // —mismo cliente, mismo total, mismos IMEI/seriales, no anulada— se ADOPTA.
      const twinQuery = {
        clientId,
        total,
        codes: invoiceCodes(priced.map((l) => l.description)),
      };
      if (twinQuery.codes.length > 0) {
        const twin = await this.findTwinInvoice(http, twinQuery).catch((err: unknown) => {
          this.logger.warn(
            `No se pudo buscar la factura gemela: ${err instanceof Error ? err.message : err}`,
          );
          return null;
        });
        if (twin) return this.adoptTwin(http, twin, 'antes de emitir');
      }

      let created: AlegraInvoiceResult;
      try {
        created = await this.client.createInvoice(http, {
          date: today,
          dueDate: today,
          client: { id: clientId },
          // "Anotaciones": en marketplace siempre ADDI; montado a mano, la
          // plataforma que se eligio al montarlo (sin plataforma, nada).
          ...(manual
            ? opts?.anotation
              ? { anotation: opts.anotation }
              : {}
            : { anotation: 'ADDI' }),
          ...(sellerPref ? { seller: Number(sellerPref.sellerId) || sellerPref.sellerId } : {}),
          // La bodega va en la RAIZ de la factura: verificado con borradores,
          // Alegra ignora la que viaja en cada item y rechaza igual (code 3095).
          ...(bodega ? { warehouse: { id: Number(bodega.id) || bodega.id } } : {}),
          items: priced.map((l) => ({
            id: l.itemId,
            price: l.price,
            quantity: l.quantity,
            ...(l.description ? { description: l.description } : {}),
          })),
          ...(payments.length > 0 ? { payments } : {}),
        });
      } catch (err) {
        // SIN respuesta (tiempo agotado / red) o 5xx: Alegra pudo crearla igual.
        // Se busca la gemela unas veces antes de dar el error.
        const ambiguous = isAxiosError(err) && (!err.response || err.response.status >= 500);
        if (!ambiguous) throw err;
        if (twinQuery.codes.length > 0) {
          const twin = await this.awaitTwin(http, twinQuery);
          if (twin) return this.adoptTwin(http, twin, 'tras un corte');
          throw new BadRequestException(
            'Alegra no respondió a tiempo y la factura no aparece creada. Intenta de nuevo en ' +
              'un momento: si Alegra alcanzó a crearla, la plataforma la reconoce y no emite otra.',
          );
        }
        throw new BadRequestException(
          'Alegra no respondió a tiempo. Antes de reintentar, revisa en Alegra si la factura ' +
            'quedó creada: este pedido no tiene IMEI ni serial para reconocerla.',
        );
      }

      // VERIFICACION del peso perdido: si Alegra registro un total distinto al
      // enviado, que quede LOGUEADO y visible (el caller lo anota en el chat).
      const emitted = Number(created.total);
      if (Number.isFinite(emitted) && Math.abs(emitted - total) >= 0.5) {
        this.logger.warn(
          `Factura ${created.numberTemplate?.fullNumber ?? created.id}: Alegra registro ${emitted} pero se enviaron ${total} (dif ${emitted - total})`,
        );
      }

      // El PDF ya NO se descarga aqui: alarga el boton ~1-2s y solo se usa
      // para adjuntar al chat. Se trae en background con invoicePdf().
      return {
        result: {
          id: String(created.id),
          number: created.numberTemplate?.fullNumber ?? String(created.id),
          status: created.status ?? 'unknown',
          total: created.total != null ? String(created.total) : String(total),
          balance: created.balance != null ? String(created.balance) : '0',
        },
        payment: {
          formaPago: paymentFormLabel(created.paymentForm),
          medioPago: paymentMethodLabel(created.paymentMethod),
        },
      };
    } catch (err) {
      if (
        err instanceof BadRequestException ||
        err instanceof ForbiddenException ||
        err instanceof NotFoundException
      ) {
        throw err;
      }
      throw this.alegraError(err, 'No se pudo crear la factura en Alegra');
    }
  }

  /**
   * La GEMELA entre las facturas mas recientes de la cuenta (~el ultimo dia):
   * mismo cliente, mismo total, mismos IMEI/seriales y no anulada. Un IMEI es
   * de un solo equipo, asi que no hay dos ventas legitimas con la misma huella.
   */
  private async findTwinInvoice(
    http: AxiosInstance,
    q: { clientId: number | string; total: number; codes: string[] },
  ): Promise<AlegraInvoiceSummary | null> {
    const want = q.codes.join('|');
    const recent = await this.client.listRecentInvoices(http);
    return (
      recent.find(
        (inv) =>
          inv.status !== 'void' &&
          String(inv.client?.id ?? '') === String(q.clientId) &&
          Math.abs(Number(inv.total) - q.total) < 1 &&
          invoiceCodes((inv.items ?? []).map((i) => i.description)).join('|') === want,
      ) ?? null
    );
  }

  /** Tras un corte, Alegra puede tardar en dejar visible la factura: se reintenta. */
  private async awaitTwin(
    http: AxiosInstance,
    q: { clientId: number | string; total: number; codes: string[] },
  ): Promise<AlegraInvoiceSummary | null> {
    for (const waitMs of [2_000, 4_000, 8_000]) {
      await new Promise((r) => setTimeout(r, waitMs));
      const twin = await this.findTwinInvoice(http, q).catch(() => null);
      if (twin) return twin;
    }
    return null;
  }

  /** La gemela, devuelta como si se acabara de emitir (con su forma y medio de pago). */
  private async adoptTwin(
    http: AxiosInstance,
    twin: AlegraInvoiceSummary,
    when: string,
  ): Promise<{ result: InvoiceResult; payment: { formaPago: string; medioPago: string } }> {
    const full = (await this.client.getInvoice(http, String(twin.id))) ?? twin;
    const number = full.numberTemplate?.fullNumber ?? String(full.id);
    this.logger.warn(
      `Factura ${number} ADOPTADA (${when}): ya existia en Alegra con el mismo cliente, ` +
        `total e IMEI; no se emitio otra.`,
    );
    return {
      result: {
        id: String(full.id),
        number,
        status: full.status ?? 'unknown',
        total: full.total != null ? String(full.total) : '0',
        balance: full.balance != null ? String(full.balance) : '0',
      },
      payment: {
        formaPago: paymentFormLabel(full.paymentForm),
        medioPago: paymentMethodLabel(full.paymentMethod),
      },
    };
  }

  /**
   * PDF de una factura ya emitida (para adjuntarlo al chat EN BACKGROUND, sin
   * frenar el boton de facturar). Sin guardas de rol: se llama tras una accion
   * ya autorizada.
   */
  async invoicePdf(warehouseId: string, invoiceId: string): Promise<Buffer | null> {
    const { tenantId } = getTenantContext();
    const http = await this.client.forWarehouse(tenantId, warehouseId);
    return this.client.getInvoicePdf(http, invoiceId).catch(() => null);
  }

  /**
   * ANULA DE VERDAD en Alegra una factura de venta y los pagos que la cobraron
   * (Anulados -> "Anular en Alegra", solo contabilidad; el permiso lo revisa
   * quien llama).
   *
   * Orden: primero los pagos y despues la factura (una factura cobrada no se
   * deja anular con su pago vivo). Es REPETIBLE: si se corta a mitad, el
   * siguiente intento salta lo que ya quedo anulado.
   *
   * Frenos antes de escribir nada:
   *  - La factura se lee de la cuenta de la sede y su numero tiene que ser el
   *    del pedido (nunca anular otra por un id cruzado).
   *  - Ya anulada en Alegra (alguien lo hizo a mano): no se toca, se informa.
   *  - Un pago que cubre OTRAS facturas no se anula: se pide hacerlo a mano.
   *  - Al final se vuelve a leer: solo cuenta si Alegra dice "void".
   */
  async voidInvoiceInAlegra(
    warehouseId: string,
    invoice: { id: string; number: string },
    cause: string,
  ): Promise<AlegraVoidResult> {
    const { tenantId } = getTenantContext();
    const step = { label: 'leer la factura' };
    try {
      const http = await this.client.forWarehouse(tenantId, warehouseId).catch(() => {
        throw new BadRequestException(
          'La sede del pedido ya no tiene Alegra conectado: conéctalo en los Ajustes de la sede.',
        );
      });
      const inv = await this.client.getInvoiceForVoid(http, invoice.id);
      const number = inv.numberTemplate?.fullNumber ?? String(inv.id);
      if (invoice.number && number !== invoice.number) {
        throw new BadRequestException(
          `En el Alegra de la sede, la factura ${invoice.id} es la ${number} y no la ${invoice.number} del pedido: no se anuló nada. Anúlala a mano en Alegra.`,
        );
      }
      if (inv.status === 'void') {
        return { invoiceNumber: number, alreadyVoid: true, payments: [] };
      }

      const payments = (inv.payments ?? []).filter((p) => p.status !== 'void');
      // Revisar TODOS antes de anular el primero: si uno no se puede, no se
      // deja la factura a medias.
      step.label = 'revisar los pagos';
      for (const p of payments) {
        const detail = await this.client.getPayment(http, String(p.id));
        const others = (detail.invoices ?? []).filter((i) => String(i.id) !== String(inv.id));
        if (others.length > 0) {
          throw new BadRequestException(
            `El pago ${p.number ?? p.id} también cubre otras facturas en Alegra: anúlalo a mano y vuelve a intentar.`,
          );
        }
      }

      const voided: AlegraVoidResult['payments'] = [];
      for (const p of payments) {
        step.label = `anular el pago ${p.number ?? p.id}`;
        await this.client.voidPayment(http, String(p.id));
        voided.push({
          id: String(p.id),
          number: p.number != null ? String(p.number) : null,
          amount: String(p.amount ?? ''),
        });
      }

      step.label = 'anular la factura';
      await this.client.voidInvoice(http, invoice.id, cause.slice(0, 250));

      step.label = 'confirmar la anulación';
      const after = await this.client.getInvoiceForVoid(http, invoice.id);
      if (after.status !== 'void') {
        throw new BadRequestException(
          `Alegra respondió, pero la factura ${number} sigue en estado «${after.status ?? '?'}». Revísala en Alegra antes de reintentar.`,
        );
      }
      return { invoiceNumber: number, alreadyVoid: false, payments: voided };
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      // Ambiente de pruebas: la escritura se frena antes de salir (y se dice).
      if (err instanceof Error && err.name === 'SandboxBlockedError') {
        throw new BadRequestException(err.message);
      }
      throw this.alegraError(err, `No se pudo ${step.label} en Alegra`);
    }
  }

  private toItem(raw: {
    id: number | string;
    name?: string;
    reference?: string | null;
    price?:
      | number
      | string
      | Array<{ price?: number | string; idPriceList?: number | string }>
      | null;
  }): AlegraItem {
    return {
      id: String(raw.id),
      name: raw.name ?? '',
      price: this.itemSalePrice(raw),
      reference: raw.reference ?? null,
    };
  }

  private itemSalePrice(raw: {
    price?:
      | number
      | string
      | Array<{ price?: number | string; idPriceList?: number | string }>
      | null;
  }): string | null {
    const p = raw.price;
    if (p == null) return null;
    if (Array.isArray(p)) {
      const chosen = p.find((x) => String(x.idPriceList) === '1') ?? p[0];
      return chosen?.price != null ? String(chosen.price) : null;
    }
    return String(p);
  }

  private alegraError(err: unknown, fallback: string): BadRequestException {
    if (isAxiosError(err)) {
      const status = err.response?.status ?? '?';
      // QUE llamada fallo (GET /contacts, POST /invoices...): el mismo mensaje
      // de Alegra puede salir de pasos distintos de la factura, y sin esto un
      // "unauthorized" no decia si era el contacto, la factura o la DIAN.
      const where =
        `${(err.config?.method ?? '').toUpperCase()} ${(err.config?.url ?? '').split('?')[0]}`.trim();
      this.logger.warn(
        `${fallback} · Alegra ${where} -> HTTP ${status}: ` +
          `${JSON.stringify(err.response?.data ?? err.message).slice(0, 1000)}`,
      );
      const data = err.response?.data as { message?: string } | string | undefined;
      const msg =
        data && typeof data === 'object' && typeof data.message === 'string'
          ? data.message
          : typeof data === 'string'
            ? data
            : null;
      return new BadRequestException(
        msg
          ? `Alegra: ${msg} (${where}, HTTP ${status})`
          : `${fallback} (${where}, HTTP ${status})`,
      );
    }
    this.logger.warn(`${fallback}: ${err instanceof Error ? err.message : String(err)}`);
    return new BadRequestException(fallback);
  }

  // === Helpers ===

  /**
   * Gate de la CONEXION contable (probar/conectar/desconectar/sincronizar). NO
   * ampliar a GESTOR: por aqui pasa la pantalla de credenciales de Alegra.
   * Facturar (createInvoiceForWarehouse) usa canManageOrders aparte.
   */
  private assertAdmin(auth: AuthContext): void {
    if (!isAdmin(auth)) {
      throw new ForbiddenException('Solo administradores pueden gestionar la conexion contable');
    }
  }

  /** Verifica que la sede existe y que el usuario tiene acceso a ella. */
  private async assertWarehouseAccess(warehouseId: string, auth: AuthContext): Promise<void> {
    const { prisma } = getTenantContext();
    const wh = await prisma.warehouse.findUnique({ where: { id: warehouseId } });
    if (!wh || wh.archived) throw new NotFoundException('Sede no encontrada');
    const allowed = await this.warehouses.accessibleWarehouseIds(auth);
    if (allowed && !allowed.includes(warehouseId)) {
      throw new ForbiddenException('Sin acceso a esta sede');
    }
  }

  private toSummary(row: AlegraConnectionRow): AlegraConnectionSummary {
    return {
      warehouseId: row.warehouseId,
      email: row.email,
      companyName: row.companyName,
      status: (row.status as AlegraConnectionSummary['status']) ?? 'connected',
      lastError: row.lastError,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private translateError(err: unknown, fallback: string): BadRequestException {
    if (isAxiosError(err)) {
      const status = err.response?.status;
      if (status === 401 || status === 403) {
        return new BadRequestException('Credenciales de Alegra rechazadas (401/403)');
      }
      if (status === 404) {
        return new BadRequestException('Endpoint de Alegra no encontrado (404)');
      }
      return new BadRequestException(`${fallback}: HTTP ${status ?? 'desconocido'}`);
    }
    return new BadRequestException(fallback);
  }
}

/**
 * Normaliza un contacto crudo de Alegra. Su API devuelve `name` como string o
 * como {firstName,lastName}, e `identification` como string o {type,number} —
 * las dos formas conviven segun el tipo de contacto.
 */
function toContact(raw: Record<string, unknown>): AlegraContact | null {
  const id = raw.id;
  if (id == null) return null;

  const rawName = raw.name;
  let name = '';
  if (typeof rawName === 'string') name = rawName;
  else if (rawName && typeof rawName === 'object') {
    const n = rawName as { firstName?: unknown; lastName?: unknown };
    name = [n.firstName, n.lastName].filter((v) => typeof v === 'string' && v).join(' ');
  }
  if (!name.trim()) return null;

  const rawId = raw.identification;
  let identification: string | null = null;
  if (typeof rawId === 'string' && rawId.trim()) identification = rawId.trim();
  else if (rawId && typeof rawId === 'object') {
    const o = rawId as { number?: unknown };
    if (typeof o.number === 'string' && o.number.trim()) identification = o.number.trim();
  }

  return { id: String(id), name: name.trim(), identification };
}
