import { Injectable, Logger } from '@nestjs/common';
import type {
  WarrantyAlegraCatalog,
  WarrantyCustomer,
  WarrantyCustomerInvoices,
  WarrantyInvoice,
  WarrantyInvoiceItem,
} from '@smartlogistica/shared';

import { getTenantContext } from '../../infrastructure/tenant-context';
import {
  AlegraAccountsService,
  foldName,
  type AlegraAccount,
} from '../marketplaces/alegra/alegra-accounts.service';
import {
  AlegraClient,
  type AlegraInvoiceListRow,
} from '../marketplaces/alegra/alegra-client.service';
import {
  AlegraMirrorService,
  cleanProviderName,
} from '../marketplaces/alegra/alegra-mirror.service';
import { toWarrantyRef } from './warranties.service';
import {
  cleanItemName,
  detectBrand,
  detectDeviceType,
  imeisAndSerial,
  modelFrom,
} from './warranty-device.util';

/** Buscar al cliente es al escribir la cedula: si una empresa tarda, se sigue sin ella. */
const CONTACT_TIMEOUT_MS = 9_000;
const INVOICES_TIMEOUT_MS = 20_000;
/** El mismo documento se consulta varias veces seguidas (escribir, traer facturas). */
const CUSTOMER_CACHE_MS = 2 * 60_000;
/** Alegra dijo "ocupado" (429/5xx): una sola segunda oportunidad, tras esta pausa. */
const BUSY_RETRY_MS = 1_500;

/**
 * Una consulta a Alegra con UNA segunda oportunidad si responde ocupado (429 o
 * 5xx). Las esperas agotadas no se repiten: ya se espero lo suficiente.
 */
async function onceMoreIfBusy<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const status = (err as { response?: { status?: number } })?.response?.status ?? 0;
    if (status !== 429 && status < 500) throw err;
    await new Promise<void>((resolve) => setTimeout(resolve, BUSY_RETRY_MS));
    return fn();
  }
}

const EMPTY_CUSTOMER: WarrantyCustomer = {
  found: false,
  source: null,
  company: null,
  name: null,
  phone: null,
  email: null,
  city: null,
};

/** Cedula o NIT como lo busca Alegra: sin puntos ni espacios y sin digito de verificacion. */
export function normalizeDocument(raw: string): string {
  return (raw.trim().split('-')[0] ?? '').replace(/[^0-9a-zA-Z]/g, '');
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

/** Celular colombiano de 10 digitos (quita el 57 de adelante); otro numero, tal cual. */
function cleanPhone(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  if (/^57(3\d{9})$/.test(digits)) return digits.slice(2);
  return digits.length >= 7 ? digits : null;
}

function cleanEmail(value: string): string | null {
  const v = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

/** "Bogotá, D.c." -> "BOGOTA"; "Medellín" -> "MEDELLIN". */
/**
 * Solo la ciudad: Alegra la guarda con el departamento pegado ("Bogotá, D.C.",
 * "BOGOTA (C/MARCA)", "VILLAVICENCIO (META)") y la garantia lleva "BOGOTA".
 */
export function cleanCity(value: string | null | undefined): string | null {
  const head = (value ?? '').split(/[,(]/)[0] ?? '';
  const v = foldName(head)
    .replace(/\s+D\.?\s?C\.?$/, '')
    .trim();
  return v.length >= 2 ? v : null;
}

/** IMEI y serial de una linea de factura, como se guardan en la garantia (mayusculas). */
function itemIds(item: Pick<WarrantyInvoiceItem, 'serial' | 'imeis'>): string[] {
  const out = new Set<string>();
  if (item.serial) out.add(item.serial.trim().toUpperCase());
  for (const imei of item.imeis) out.add(imei.trim().toUpperCase());
  return [...out].filter(Boolean);
}

const sameText = (a: string | null | undefined, b: string | null | undefined): boolean =>
  (a ?? '').replace(/\s+/g, ' ').trim().toUpperCase() ===
  (b ?? '').replace(/\s+/g, ' ').trim().toUpperCase();

interface WarrantyMatchRow {
  id: string;
  number: number;
  status: string;
  serial: string;
  invoiceNumber: string | null;
  model: string;
}

/**
 * La garantia de un producto facturado. Si la linea trae IMEI o serial se
 * compara SOLO por eso (una factura con dos equipos iguales no marca los
 * dos); si no trae, por numero de factura y referencia. Gana la abierta; si
 * no hay, la mas reciente. `rows` viene de la mas nueva a la mas vieja.
 */
export function matchWarranty<T extends WarrantyMatchRow>(
  rows: T[],
  invoiceNumber: string,
  item: Pick<WarrantyInvoiceItem, 'serial' | 'imeis' | 'model'>,
): T | null {
  const ids = new Set(itemIds(item));
  const matches = rows.filter((r) =>
    ids.size > 0
      ? ids.has(r.serial.trim().toUpperCase())
      : sameText(r.invoiceNumber, invoiceNumber) && sameText(r.model, item.model),
  );
  return matches.find((r) => r.status !== 'closed') ?? matches[0] ?? null;
}

function filled(c: WarrantyCustomer): number {
  return [c.name, c.phone, c.email, c.city].filter(Boolean).length;
}

function describe(err: unknown): string {
  const e = err as { response?: { status?: number }; code?: string; message?: string };
  if (e?.response?.status) return `HTTP ${e.response.status}`;
  return e?.code ?? e?.message ?? String(err);
}

/**
 * Lo que sabe la plataforma de un cliente y sus compras, para RADICAR una
 * garantia sin digitar: su contacto de Alegra (o de una garantia anterior) y
 * sus facturas de venta en TODAS las empresas, cada producto con su IMEI y el
 * proveedor al que se le compro (indice de compras del espejo de Alegra).
 */
@Injectable()
export class WarrantyLookupService {
  private readonly logger = new Logger(WarrantyLookupService.name);
  private readonly customerCache = new Map<string, { at: number; value: WarrantyCustomer }>();
  private readonly refreshingProviders = new Set<string>();

  constructor(
    private readonly alegra: AlegraClient,
    private readonly accounts: AlegraAccountsService,
    private readonly mirror: AlegraMirrorService,
  ) {}

  // === Cliente ===

  async customer(raw: string): Promise<WarrantyCustomer> {
    const doc = normalizeDocument(raw);
    if (doc.length < 5) return EMPTY_CUSTOMER;
    const { tenantId } = getTenantContext();
    const cacheKey = `${tenantId}:${doc}`;
    const hit = this.customerCache.get(cacheKey);
    if (hit && Date.now() - hit.at < CUSTOMER_CACHE_MS) return hit.value;

    const [fromAlegra, fromWarranty] = await Promise.all([
      this.customerFromAlegra(doc),
      this.customerFromWarranties(doc, raw.trim()),
    ]);
    let value: WarrantyCustomer = EMPTY_CUSTOMER;
    if (fromAlegra) {
      // Alegra manda (es con lo que se factura); lo que no tenga, de la garantia.
      value = {
        ...fromAlegra,
        name: fromAlegra.name ?? fromWarranty?.name ?? null,
        phone: fromAlegra.phone ?? fromWarranty?.phone ?? null,
        email: fromAlegra.email ?? fromWarranty?.email ?? null,
        city: fromAlegra.city ?? fromWarranty?.city ?? null,
      };
    } else if (fromWarranty) {
      value = fromWarranty;
    }

    this.customerCache.set(cacheKey, { at: Date.now(), value });
    if (this.customerCache.size > 500) {
      const oldest = this.customerCache.keys().next().value;
      if (oldest) this.customerCache.delete(oldest);
    }
    return value;
  }

  private async customerFromAlegra(doc: string): Promise<WarrantyCustomer | null> {
    const accounts = await this.accounts.list();
    const found = await Promise.all(
      accounts.map(async (account): Promise<WarrantyCustomer | null> => {
        try {
          const http = await this.accounts.http(account);
          const rows = await onceMoreIfBusy(() =>
            this.alegra.findContactsByIdentification(http, doc, CONTACT_TIMEOUT_MS),
          );
          const contact = rows.find((r) => {
            const ident =
              str(r.identification) ||
              str((r.identificationObject as { number?: unknown } | undefined)?.number);
            return normalizeDocument(ident) === doc;
          });
          return contact ? this.toCustomer(contact, account) : null;
        } catch (err) {
          this.logger.debug(`Contacto en ${account.companyName}: ${describe(err)}`);
          return null;
        }
      }),
    );
    const hits = found.filter((c): c is WarrantyCustomer => c !== null);
    if (hits.length === 0) return null;
    // El contacto mas completo; a igualdad, el de la primera empresa.
    return hits.reduce((best, c) => (filled(c) > filled(best) ? c : best));
  }

  private toCustomer(contact: Record<string, unknown>, account: AlegraAccount): WarrantyCustomer {
    const address = contact.address as { city?: unknown } | null | undefined;
    const phone = str(contact.phonePrimary) || str(contact.mobile) || str(contact.phoneSecondary);
    return {
      found: true,
      source: 'alegra',
      company: account.companyName,
      name: str(contact.name).replace(/\s+/g, ' ') || null,
      phone: cleanPhone(phone),
      email: cleanEmail(str(contact.email)),
      city: cleanCity(str(address?.city)),
    };
  }

  private async customerFromWarranties(doc: string, raw: string): Promise<WarrantyCustomer | null> {
    const { prisma } = getTenantContext();
    const last = await prisma.warranty.findFirst({
      where: { customerDocument: { in: [...new Set([doc, raw])] } },
      orderBy: { createdAt: 'desc' },
      select: { customerName: true, customerPhone: true, customerEmail: true, city: true },
    });
    if (!last) return null;
    return {
      found: true,
      source: 'warranty',
      company: null,
      name: last.customerName,
      phone: last.customerPhone,
      email: last.customerEmail,
      city: last.city,
    };
  }

  // === Facturas del cliente ===

  async invoices(raw: string): Promise<WarrantyCustomerInvoices> {
    const doc = normalizeDocument(raw);
    if (doc.length < 5) return { customer: EMPTY_CUSTOMER, invoices: [], failedCompanies: [] };

    const accounts = await this.accounts.list();
    const failed: string[] = [];
    const [perAccount, customer] = await Promise.all([
      Promise.all(
        accounts.map(async (account, idx) => {
          try {
            const http = await this.accounts.http(account);
            const rows = await onceMoreIfBusy(() =>
              this.alegra.listInvoicesByClientIdentification(http, doc, INVOICES_TIMEOUT_MS),
            );
            // Solo las de ESTE cliente (por si acaso) y no las anuladas.
            return rows
              .filter((r) => r.status !== 'void')
              .filter(
                (r) =>
                  !r.client?.identification ||
                  normalizeDocument(String(r.client.identification)) === doc,
              )
              .map((r) => ({ row: r, invoice: this.toInvoice(r, account, idx) }));
          } catch (err) {
            this.logger.warn(`Facturas de ${account.companyName}: ${describe(err)}`);
            failed.push(account.companyName);
            return [];
          }
        }),
      ),
      this.customer(doc),
    ]);

    const all = perAccount.flat();
    const invoices = all
      .map((x) => x.invoice)
      .sort((a, b) => b.date.localeCompare(a.date) || b.number.localeCompare(a.number));
    await Promise.all([this.attachSuppliers(invoices), this.attachWarranties(invoices)]);

    // Sin contacto pero con facturas: el nombre y la ciudad que trae la factura.
    let finalCustomer = customer;
    if (!customer.found && all.length > 0) {
      const client = all[0]!.row.client;
      finalCustomer = {
        ...EMPTY_CUSTOMER,
        found: true,
        source: 'alegra',
        company: all[0]!.invoice.company,
        name: str(client?.name).replace(/\s+/g, ' ') || null,
        city: cleanCity(str(client?.address?.city)),
      };
    }
    return { customer: finalCustomer, invoices, failedCompanies: failed };
  }

  private toInvoice(
    row: AlegraInvoiceListRow,
    account: AlegraAccount,
    idx: number,
  ): WarrantyInvoice {
    const total = row.total != null ? Number(row.total) : NaN;
    return {
      id: `${idx}:${row.id}`,
      number: str(row.numberTemplate?.fullNumber) || String(row.id),
      date: str(row.date).slice(0, 10),
      company: account.companyName,
      store: account.store,
      total: Number.isFinite(total) ? total : null,
      items: (row.items ?? []).map((it, i): WarrantyInvoiceItem => {
        const name = str(it.name);
        const { imeis, serial } = imeisAndSerial(it.description);
        const brand = detectBrand(name);
        const quantity = Number(it.quantity ?? 1);
        return {
          key: `${idx}:${row.id}:${i}`,
          name: cleanItemName(name),
          quantity: Number.isFinite(quantity) ? quantity : 1,
          imeis,
          serial,
          brand,
          model: modelFrom(name, brand),
          deviceType: detectDeviceType(name, imeis.length > 0),
          supplier: null,
          supplierBillDate: null,
          warranty: null,
        };
      }),
    };
  }

  /** Proveedor de cada IMEI desde el indice de compras (local, sin llamar a Alegra). */
  private async attachSuppliers(invoices: WarrantyInvoice[]): Promise<void> {
    const imeis = [...new Set(invoices.flatMap((inv) => inv.items.flatMap((it) => it.imeis)))];
    if (imeis.length === 0) return;
    const { prisma } = getTenantContext();
    const rows = await prisma.alegraImeiIndex.findMany({
      where: { imei: { in: imeis } },
      select: { imei: true, providerName: true, billDate: true },
    });
    const byImei = new Map(rows.map((r) => [r.imei, r]));
    for (const inv of invoices) {
      for (const it of inv.items) {
        const hit = it.imeis.map((i) => byImei.get(i)).find((r) => r?.providerName);
        if (!hit) continue;
        it.supplier = cleanProviderName(hit.providerName);
        it.supplierBillDate = hit.billDate ? hit.billDate.toISOString().slice(0, 10) : null;
      }
    }
  }

  /**
   * Marca los productos que YA tienen garantia (para no radicar dos veces el
   * mismo equipo). Ver matchWarranty.
   */
  private async attachWarranties(invoices: WarrantyInvoice[]): Promise<void> {
    const ids = new Set<string>();
    for (const inv of invoices) {
      for (const it of inv.items) for (const id of itemIds(it)) ids.add(id);
    }
    const numbers = [...new Set(invoices.map((inv) => inv.number.toUpperCase()))];
    if (ids.size === 0 && numbers.length === 0) return;
    const { prisma } = getTenantContext();
    const rows = await prisma.warranty.findMany({
      where: {
        OR: [
          ...(ids.size > 0 ? [{ serial: { in: [...ids] } }] : []),
          ...(numbers.length > 0 ? [{ invoiceNumber: { in: numbers } }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        number: true,
        status: true,
        serial: true,
        invoiceNumber: true,
        model: true,
      },
    });
    if (rows.length === 0) return;
    for (const inv of invoices) {
      for (const it of inv.items) {
        const hit = matchWarranty(rows, inv.number, it);
        it.warranty = hit ? toWarrantyRef(hit) : null;
      }
    }
  }

  // === Seleccionables ===

  /** Proveedores de Alegra (guardados por el espejo) y una tienda por empresa. */
  async catalog(): Promise<WarrantyAlegraCatalog> {
    const [accounts, providers] = await Promise.all([
      this.accounts.list(),
      this.mirror.readProviders(),
    ]);
    // Todavia no se han traido (recien desplegado): se piden por detras y la
    // proxima apertura del seleccionable ya los tiene.
    if (!providers.refreshedAt) this.refreshProvidersInBackground(accounts);
    return {
      suppliers: providers.names,
      stores: [...new Set(accounts.map((a) => a.store))],
      refreshedAt: providers.refreshedAt,
    };
  }

  private refreshProvidersInBackground(accounts: AlegraAccount[]): void {
    const { tenantId } = getTenantContext();
    if (this.refreshingProviders.has(tenantId) || accounts.length === 0) return;
    this.refreshingProviders.add(tenantId);
    void this.mirror
      .refreshProviders(accounts)
      .catch((err: unknown) => this.logger.warn(`Proveedores de Alegra: ${describe(err)}`))
      .finally(() => this.refreshingProviders.delete(tenantId));
  }
}
