import { Injectable, Logger } from '@nestjs/common';
import axios, { type AxiosInstance } from 'axios';

import { EnvelopeService } from '../../../infrastructure/crypto/envelope.service';
import { TenantConnectionService } from '../../../infrastructure/prisma/tenant-connection.service';
import {
  ALEGRA_BASE_URL,
  ALEGRA_INVOICE_TIMEOUT_MS,
  ALEGRA_REQUEST_TIMEOUT_MS,
} from './alegra.constants';

/**
 * Cuantos registros acepta Alegra por pagina, COMO MAXIMO. Pedir mas no trae
 * mas: responde 400 con
 * {"message":"El limite de consulta debe ser máximo 30","code":903}.
 * Comprobado con scripts/probe-alegra-item-search.mjs.
 */
export const ALEGRA_MAX_LIMIT = 30;

/**
 * Cupo que le queda a la empresa en el minuto (Alegra: 150 peticiones/min por
 * empresa, cabecera x-rate-limit-remaining). null si no vino.
 */
export function rateRemaining(headers: unknown): number | null {
  const raw = (headers as Record<string, unknown> | undefined)?.['x-rate-limit-remaining'];
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export interface AlegraCredentialsRaw {
  email: string;
  token: string;
}

interface AlegraCompanyResponse {
  name?: string;
}

/** Linea de una factura de compra. El/los IMEI viven en observations/description. */
export interface AlegraBillLine {
  name?: string | null;
  price?: number | string | null;
  observations?: string | null;
  description?: string | null;
}

/** Factura de compra (bill). Solo tipamos lo que usamos para el indice. */
export interface AlegraBillDetail {
  id: number | string;
  date?: string | null;
  provider?: { name?: string | null } | null;
  numberTemplate?: { fullNumber?: string | null } | null;
  billNumber?: string | null;
  purchases?: { items?: AlegraBillLine[] } | null;
  items?: AlegraBillLine[];
}

/**
 * Cliente del sistema contable Alegra. Auth = HTTP Basic `email:token`.
 *
 * - `testCredentials()` valida credenciales sin tocar el tenant DB (wizard/conectar).
 * - `forWarehouse()` descifra las credenciales guardadas de una sede y devuelve un
 *   Axios listo (lo usaran los flujos de facturacion mas adelante).
 */
@Injectable()
export class AlegraClient {
  private readonly logger = new Logger(AlegraClient.name);

  constructor(
    private readonly envelope: EnvelopeService,
    private readonly tenants: TenantConnectionService,
  ) {}

  buildHttp({ email, token }: AlegraCredentialsRaw): AxiosInstance {
    const basic = Buffer.from(`${email}:${token}`).toString('base64');
    return axios.create({
      baseURL: ALEGRA_BASE_URL,
      timeout: ALEGRA_REQUEST_TIMEOUT_MS,
      headers: {
        Accept: 'application/json',
        Authorization: `Basic ${basic}`,
      },
    });
  }

  /**
   * Verifica credenciales pegandole a `/company` (endpoint liviano que toda cuenta
   * Alegra expone). 200 => validas; 401 => rechazadas. Devuelve el nombre de la
   * empresa para mostrarlo como confirmacion en la UI.
   */
  async testCredentials(
    creds: AlegraCredentialsRaw,
  ): Promise<{ ok: true; companyName: string | null }> {
    const http = this.buildHttp(creds);
    const res = await http.get<AlegraCompanyResponse>('/company');
    return { ok: true, companyName: res.data?.name ?? null };
  }

  /** Axios autenticado para la conexion Alegra de una sede (descifra el token). */
  async forWarehouse(tenantId: string, warehouseId: string): Promise<AxiosInstance> {
    const { client } = await this.tenants.getForTenant(tenantId);
    const conn = await client.alegraConnection.findUnique({ where: { warehouseId } });
    if (!conn) {
      throw new Error(`No hay conexion Alegra para warehouse=${warehouseId} en tenant=${tenantId}`);
    }
    const token = await this.envelope.decryptField(tenantId, conn.encryptedToken);
    return this.buildHttp({ email: conn.email, token });
  }

  // === Facturas de compra (bills) — para el indice por IMEI ===

  /** Lista facturas de compra, mas nuevas primero. Devuelve el array crudo. */
  async listBills(
    http: AxiosInstance,
    params: { start: number; limit: number },
  ): Promise<AlegraBillDetail[]> {
    const res = await http.get('/bills', {
      params: {
        start: params.start,
        limit: params.limit,
        order_field: 'date',
        order_direction: 'DESC',
      },
    });
    if (Array.isArray(res.data)) return res.data;
    return res.data?.data ?? res.data?.bills ?? [];
  }

  /** Detalle de una factura de compra (incluye purchases.items con las observaciones). */
  async getBill(http: AxiosInstance, id: string): Promise<AlegraBillDetail> {
    const res = await http.get<AlegraBillDetail>(`/bills/${encodeURIComponent(id)}`);
    return res.data;
  }

  /**
   * Facturas de compra por ID, las mas nuevas primero, CON sus lineas (el
   * listado ya trae purchases.items: no hace falta pedir el detalle). Por id y
   * no por fecha: una compra registrada hoy con fecha de la semana pasada tiene
   * id nuevo, asi "lo nuevo" es simplemente lo que pasa del ultimo id visto.
   */
  async listBillsById(
    http: AxiosInstance,
    start: number,
    timeoutMs?: number,
  ): Promise<{ bills: AlegraBillDetail[]; rateRemaining: number | null }> {
    const res = await http.get('/bills', {
      params: { start, limit: ALEGRA_MAX_LIMIT, order_field: 'id', order_direction: 'DESC' },
      ...(timeoutMs ? { timeout: timeoutMs } : {}),
    });
    return {
      bills: Array.isArray(res.data) ? res.data : (res.data?.data ?? []),
      rateRemaining: rateRemaining(res.headers),
    };
  }

  /** Proveedores de la empresa (contactos tipo provider), todas las paginas. */
  async listProviders(http: AxiosInstance): Promise<Array<{ id: number | string; name?: string }>> {
    return this.listAll(http, '/contacts', { type: 'provider' });
  }

  /**
   * Contactos con esa identificacion (cedula, o NIT sin digito de verificacion).
   * Alegra la filtra exacta (comprobado: devuelve solo ese contacto).
   */
  async findContactsByIdentification(
    http: AxiosInstance,
    identification: string,
    timeoutMs?: number,
  ): Promise<Array<Record<string, unknown>>> {
    const res = await http.get('/contacts', {
      params: { identification, limit: 5 },
      ...(timeoutMs ? { timeout: timeoutMs } : {}),
    });
    return Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
  }

  /**
   * Facturas de venta de UN cliente por su identificacion, las mas nuevas
   * primero. `client_identification` si filtra (comprobado en las 4 empresas;
   * `client` a secas lo ignora y devuelve las de todos).
   */
  async listInvoicesByClientIdentification(
    http: AxiosInstance,
    identification: string,
    timeoutMs?: number,
  ): Promise<AlegraInvoiceListRow[]> {
    const res = await http.get('/invoices', {
      params: {
        client_identification: identification,
        limit: ALEGRA_MAX_LIMIT,
        order_field: 'date',
        order_direction: 'DESC',
      },
      ...(timeoutMs ? { timeout: timeoutMs } : {}),
    });
    return Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
  }

  // === Items / contactos / cuentas / facturas de venta (para facturar) ===

  /**
   * Tope DURO de Alegra en cualquier listado. Pedir mas no devuelve mas: devuelve
   * un 400 {"message":"El limite de consulta debe ser máximo 30","code":903}.
   */
  static readonly MAX_LIMIT = ALEGRA_MAX_LIMIT;

  /**
   * Busca items del catalogo de Alegra por texto (nombre/referencia).
   *
   * `query` es una SUBCADENA para Alegra: "15c 256" solo encuentra lo que lleve
   * esas dos cosas PEGADAS y en ese orden (verificado con
   * scripts/probe-alegra-item-search.mjs). Por eso quien llama manda UNA
   * palabra y cruza los resultados el mismo — ver AlegraService.searchItems.
   *
   * `start` es el desplazamiento: como no se pueden pedir mas de 30 de golpe,
   * juntar un grupo decente de candidatos obliga a pedir varias paginas.
   */
  async searchItems(
    http: AxiosInstance,
    query: string,
    limit: number = ALEGRA_MAX_LIMIT,
    start = 0,
  ): Promise<AlegraRawItem[]> {
    const res = await http.get('/items', {
      params: {
        query,
        // Se recorta en vez de confiar en quien llama: pasarse devuelve un 400
        // y la busqueda entera se queda sin resultados.
        limit: Math.min(Math.max(1, limit), ALEGRA_MAX_LIMIT),
        ...(start > 0 ? { start } : {}),
      },
    });
    return Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
  }

  /**
   * TODAS las filas de un listado de Alegra, pagina por pagina.
   *
   * Alegra entrega maximo 30 por pagina (pedir mas = 400 code 903) y sin
   * `start` solo la primera. Asi se perdian cuentas: Pasto tiene 37 y SUMAS
   * PAY quedaba por fuera. Tope de 20 paginas (600 filas) por si acaso.
   *
   * OJO: no todos los listados paginan. /sellers IGNORA start/limit y siempre
   * trae todo (50 en Pasto): por eso se para en cuanto una pagina no trae
   * ningun id nuevo, en vez de repetir la misma lista 20 veces.
   */
  private async listAll<T extends { id: number | string }>(
    http: AxiosInstance,
    path: string,
    extraParams: Record<string, string> = {},
  ): Promise<T[]> {
    const byId = new Map<string, T>();
    for (let page = 0; page < 20; page++) {
      const res = await http.get(path, {
        params: { ...extraParams, start: page * ALEGRA_MAX_LIMIT, limit: ALEGRA_MAX_LIMIT },
      });
      const rows: T[] = Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
      const before = byId.size;
      for (const row of rows) byId.set(String(row.id), row);
      if (rows.length < ALEGRA_MAX_LIMIT || byId.size === before) break;
    }
    return [...byId.values()];
  }

  /**
   * Vendedores guardados en Alegra (para elegir el vendedor de la factura).
   * /sellers no pagina: con esta llamada ya llegan TODOS (50 en Pasto).
   */
  async listSellers(
    http: AxiosInstance,
  ): Promise<Array<{ id: number | string; name: string; status?: string }>> {
    const res = await http.get('/sellers', { params: { limit: 30 } });
    return Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
  }

  /**
   * Un vendedor por id, o null si no existe en ESTA empresa. Sirve para validar
   * la preferencia guardada antes de facturar: los ids son por empresa, y una
   * sede reconectada a otra empresa de Alegra puede tener guardado un id que
   * alla es otra persona (o una inactiva).
   */
  async getSeller(
    http: AxiosInstance,
    id: string,
  ): Promise<{ id: number | string; name: string; status?: string } | null> {
    const res = await http.get(`/sellers/${encodeURIComponent(id)}`, {
      validateStatus: (s) => s < 500,
    });
    if (res.status === 404 || !res.data || typeof res.data !== 'object' || !('id' in res.data)) {
      return null;
    }
    return res.data as { id: number | string; name: string; status?: string };
  }

  /** Bodegas de la empresa (para elegir desde cual factura cada sede). */
  async listBodegas(
    http: AxiosInstance,
  ): Promise<Array<{ id: number | string; name?: string; status?: string; isDefault?: boolean }>> {
    return this.listAll(http, '/warehouses');
  }

  /** Lista facturas de venta, mas nuevas primero (para traer la ultima). */
  async listInvoices(
    http: AxiosInstance,
    params: { limit: number },
  ): Promise<Array<{ id: number | string }>> {
    const res = await http.get('/invoices', {
      params: { limit: params.limit, order_field: 'date', order_direction: 'DESC' },
    });
    return Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
  }

  /** Item por id (para leer el precio de venta). */
  async getItem(http: AxiosInstance, id: string): Promise<AlegraRawItem | null> {
    try {
      const res = await http.get<AlegraRawItem>(`/items/${encodeURIComponent(id)}`);
      return res.data;
    } catch {
      return null;
    }
  }

  /** Busca un contacto por identificacion (cedula/NIT). Devuelve el primero o null. */
  async findContactByIdentification(
    http: AxiosInstance,
    identification: string,
  ): Promise<{ id: number | string } | null> {
    const res = await http.get('/contacts', { params: { identification, limit: 1 } });
    const list = Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
    return list[0] ?? null;
  }

  /**
   * Busca contactos por texto (nombre o identificacion) para el selector del
   * CLIENTE FIJO de la sede. `query` es el mismo parametro que ya usamos con
   * exito en /items; si Alegra lo ignorara en /contacts devolveria los primeros
   * sin filtrar, y el filtro de respaldo del servicio lo corrige.
   */
  async searchContacts(
    http: AxiosInstance,
    query: string,
  ): Promise<Array<Record<string, unknown>>> {
    const res = await http.get('/contacts', {
      params: { ...(query ? { query } : {}), limit: 30, order_direction: 'ASC' },
    });
    return Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
  }

  /** Un contacto por id (para releer el cliente fijo guardado). */
  async getContact(
    http: AxiosInstance,
    id: string | number,
  ): Promise<Record<string, unknown> | null> {
    try {
      const res = await http.get(`/contacts/${encodeURIComponent(String(id))}`);
      return (res.data ?? null) as Record<string, unknown> | null;
    } catch {
      return null;
    }
  }

  async createContact(
    http: AxiosInstance,
    body: AlegraContactPayload,
  ): Promise<{ id: number | string }> {
    const res = await http.post('/contacts', cleanContact(body));
    return res.data;
  }

  /** Actualiza un contacto existente (PUT; solo los campos con valor). */
  async updateContact(
    http: AxiosInstance,
    id: number | string,
    body: AlegraContactPayload,
  ): Promise<void> {
    await http.put(`/contacts/${encodeURIComponent(String(id))}`, cleanContact(body));
  }

  /** Cuentas bancarias (pagos de los pedidos montados a mano y "MARKETPLACE ADDI"). */
  async listBankAccounts(http: AxiosInstance): Promise<AlegraBankAccount[]> {
    return this.listAll(http, '/bank-accounts');
  }

  /** Crea una factura de venta. `body` ya viene con client/items/date/payments. */
  async createInvoice(http: AxiosInstance, body: unknown): Promise<AlegraInvoiceResult> {
    const res = await http.post<AlegraInvoiceResult>('/invoices', body, {
      timeout: ALEGRA_INVOICE_TIMEOUT_MS,
    });
    return res.data;
  }

  /**
   * Las facturas MAS RECIENTES (por id), completas (cliente, items, total,
   * estado): de aqui sale la "gemela" que se busca antes y despues de crear.
   */
  async listRecentInvoices(http: AxiosInstance): Promise<AlegraInvoiceSummary[]> {
    const res = await http.get('/invoices', {
      params: { limit: ALEGRA_MAX_LIMIT, order_field: 'id', order_direction: 'DESC' },
    });
    return Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
  }

  /** Una factura por id, con su forma y medio de pago. null si no se pudo leer. */
  async getInvoice(http: AxiosInstance, id: string): Promise<AlegraInvoiceResult | null> {
    try {
      const res = await http.get<AlegraInvoiceResult>(`/invoices/${encodeURIComponent(id)}`);
      return res.data;
    } catch {
      return null;
    }
  }

  /**
   * Una factura por id CON sus pagos (para anularla). A diferencia de
   * getInvoice, los errores SI suben: anular a ciegas no es opcion.
   */
  async getInvoiceForVoid(http: AxiosInstance, id: string): Promise<AlegraInvoiceForVoid> {
    const res = await http.get<AlegraInvoiceForVoid>(`/invoices/${encodeURIComponent(id)}`);
    return res.data;
  }

  /** Un pago por id: a que facturas se aplico (no anular uno que cubre otras). */
  async getPayment(http: AxiosInstance, id: string): Promise<AlegraPaymentDetail> {
    const res = await http.get<AlegraPaymentDetail>(`/payments/${encodeURIComponent(id)}`);
    return res.data;
  }

  /** Anula un pago recibido (queda en Alegra con estado "void", sin efecto contable). */
  async voidPayment(http: AxiosInstance, id: string): Promise<void> {
    await http.post(`/payments/${encodeURIComponent(id)}/void`, {});
  }

  /** Anula una factura de venta (`cause` = el motivo que queda en Alegra). */
  async voidInvoice(http: AxiosInstance, id: string, cause: string): Promise<void> {
    await http.post(`/invoices/${encodeURIComponent(id)}/void`, { cause });
  }

  /**
   * PDF de una factura. Alegra lo expone en `?fields=pdf` como una URL de CDN
   * (publica); descargamos esa URL y devolvemos el binario. null si no hay PDF.
   */
  async getInvoicePdf(http: AxiosInstance, invoiceId: string): Promise<Buffer | null> {
    const res = await http.get(`/invoices/${encodeURIComponent(invoiceId)}`, {
      params: { fields: 'pdf' },
    });
    const url = (res.data as { pdf?: unknown })?.pdf;
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return null;
    const pdf = await axios.get<ArrayBuffer>(url, { responseType: 'arraybuffer', timeout: 30_000 });
    return Buffer.from(pdf.data);
  }
}

/** Cuenta bancaria de Alegra (se cachea por sede para no pedirla en cada factura). */
export interface AlegraBankAccount {
  id: number | string;
  name?: string;
}

export interface AlegraRawItem {
  id: number | string;
  name?: string;
  reference?: string | null;
  // price puede ser numero, string, o array de listas de precio.
  price?:
    | number
    | string
    | Array<{ price?: number | string; idPriceList?: number | string }>
    | null;
}

export interface AlegraInvoiceResult {
  id: number | string;
  numberTemplate?: { fullNumber?: string } | null;
  status?: string;
  total?: number | string;
  balance?: number | string;
  // Codigos reales de Alegra (para el Certificado): CASH|CREDIT y
  // DEBIT_TRANSFER|CREDIT_TRANSFER|CASH|DEBIT_CARD|... (ver mapeo en alegra.service).
  paymentForm?: string;
  paymentMethod?: string;
}

/** Factura con lo que hace falta para ANULARLA: su estado y los pagos que la cobraron. */
export interface AlegraInvoiceForVoid extends AlegraInvoiceResult {
  payments?: Array<{
    id: number | string;
    number?: string | number | null;
    amount?: number | string;
    status?: string;
  }> | null;
}

/** Pago recibido: a que facturas se aplico. */
export interface AlegraPaymentDetail {
  id: number | string;
  status?: string;
  amount?: number | string;
  invoices?: Array<{ id: number | string; amount?: number | string }> | null;
}

/** Factura tal como viene en el LISTADO (lo que hace falta para reconocer una gemela). */
export interface AlegraInvoiceSummary extends AlegraInvoiceResult {
  date?: string;
  client?: { id?: number | string; name?: string } | null;
  items?: Array<{ id?: number | string; description?: string | null }> | null;
}

/** Factura del listado con lo que usan las GARANTIAS (productos e IMEI por linea). */
export interface AlegraInvoiceListRow extends AlegraInvoiceResult {
  date?: string;
  client?: {
    id?: number | string;
    name?: string;
    identification?: string;
    address?: { address?: string | null; city?: string | null } | null;
  } | null;
  items?: Array<{
    id?: number | string;
    name?: string | null;
    description?: string | null;
    quantity?: number | string | null;
  }> | null;
}

export interface AlegraContactPayload {
  name: string;
  // Alegra exige nameObject para personas (PERSON_ENTITY).
  nameObject?: {
    firstName: string;
    secondName?: string;
    lastName: string;
    secondLastName?: string;
  };
  identification?: string | null;
  identificationObject?: { type: string; number: string };
  kindOfPerson?: string;
  regime?: string;
  type?: string[];
  email?: string | null;
  phonePrimary?: string | null;
  address?: {
    address?: string | null;
    city?: string | null;
    department?: string | null;
    country?: string | null;
    zipCode?: string | null;
  } | null;
}

/** Arma el body quitando nulos/vacios. */
function cleanContact(body: AlegraContactPayload): Record<string, unknown> {
  const out: Record<string, unknown> = { name: body.name };
  if (body.nameObject) out.nameObject = body.nameObject;
  if (body.identification) out.identification = body.identification;
  if (body.identificationObject) out.identificationObject = body.identificationObject;
  if (body.kindOfPerson) out.kindOfPerson = body.kindOfPerson;
  if (body.regime) out.regime = body.regime;
  if (body.type) out.type = body.type;
  if (body.email) out.email = body.email;
  if (body.phonePrimary) out.phonePrimary = body.phonePrimary;
  if (body.address) {
    const a = body.address;
    const addr: Record<string, unknown> = {};
    if (a.address) addr.address = a.address;
    if (a.city) addr.city = a.city;
    if (a.department) addr.department = a.department;
    if (a.country) addr.country = a.country;
    if (a.zipCode) addr.zipCode = a.zipCode;
    if (Object.keys(addr).length > 0) out.address = addr;
  }
  return out;
}
