import { Injectable, Logger } from '@nestjs/common';
import type { AxiosInstance } from 'axios';
import { Prisma } from '.prisma/tenant-client';

import { getTenantContext } from '../../../infrastructure/tenant-context';
import { extractValidImeis } from '../../ai/imei.util';
import { AlegraAccountsService, foldName, type AlegraAccount } from './alegra-accounts.service';
import { AlegraClient, ALEGRA_MAX_LIMIT, type AlegraBillDetail } from './alegra-client.service';

/** Estado del espejo por empresa, en AppSetting (sobrevive reinicios). */
const STATE_KEY = 'alegraImeiSync';
/** Catalogo de proveedores de Alegra (para el seleccionable de garantias). */
const PROVIDERS_KEY = 'alegraProviders';
/** Los proveedores casi no cambian: se vuelven a traer cada 12 h. */
const PROVIDERS_TTL_MS = 12 * 3_600_000;

/** Lo nuevo de cada pasada: con 10 min entre pasadas, 1 pagina sobra. */
const FORWARD_MAX_PAGES = 5;
/**
 * Historial por tramos: 10 paginas (300 compras) por empresa y pasada. La mas
 * grande (~6.700 compras) queda completa en unas 4 h, sin cargar a Alegra.
 */
const BACKFILL_PAGES_PER_RUN = 10;
const PAGE_TIMEOUT_MS = 45_000;

interface AccountState {
  /** Mayor id de compra ya visto: lo nuevo es lo que pasa de aqui. */
  maxBillId: number | null;
  /** Por donde va el historial (desplazamiento en el orden por id desc). */
  backfillStart: number;
  backfillDone: boolean;
  lastRunAt: string | null;
}

type SyncState = Record<string, AccountState>;

interface ImeiRecord {
  imei: string;
  billId: string;
  billNumber: string;
  billDate: Date | null;
  providerName: string | null;
  itemName: string | null;
  unitCost: number | null;
  observations: string;
}

export interface ProviderCatalog {
  names: string[];
  refreshedAt: string | null;
}

/** Nombre de proveedor presentable: sin espacios dobles, en mayusculas. */
export function cleanProviderName(value: string | null | undefined): string | null {
  const v = (value ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
  return v || null;
}

async function forEachLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/**
 * ESPEJO de Alegra que usan las garantias:
 *
 * 1. Indice IMEI -> factura de compra (AlegraImeiIndex) de TODAS las empresas.
 *    Alegra no deja buscar por IMEI (vive en el texto de la linea), asi que se
 *    espejan las compras. Cada pasada trae lo nuevo (ids mayores al ultimo
 *    visto) y un tramo del historial, hasta llegar a la primera compra.
 * 2. Catalogo de proveedores (para elegir a quien se envia una garantia).
 *
 * Lo corre AlegraMirrorProcessor cada 10 min, por tenant.
 */
@Injectable()
export class AlegraMirrorService {
  private readonly logger = new Logger(AlegraMirrorService.name);
  /** Una sola pasada a la vez por tenant (en este proceso). */
  private readonly running = new Set<string>();

  constructor(
    private readonly client: AlegraClient,
    private readonly accounts: AlegraAccountsService,
  ) {}

  /** Una pasada para el tenant del contexto. */
  async runOnce(): Promise<{ accounts: number; bills: number; imeis: number }> {
    const { tenantId } = getTenantContext();
    if (this.running.has(tenantId)) return { accounts: 0, bills: 0, imeis: 0 };
    this.running.add(tenantId);
    try {
      const accounts = await this.accounts.list();
      if (accounts.length === 0) return { accounts: 0, bills: 0, imeis: 0 };

      const catalog = await this.readProviders();
      if (!catalog.refreshedAt || Date.now() - Date.parse(catalog.refreshedAt) > PROVIDERS_TTL_MS) {
        await this.refreshProviders(accounts).catch((err: unknown) =>
          this.logger.warn(`Proveedores de Alegra sin actualizar: ${describe(err)}`),
        );
      }

      // Una "sede hermana" (otra empresa conectada) no es el proveedor real.
      const sisters = new Set(accounts.map((a) => foldName(a.companyName)));
      const state = await this.readState();
      let bills = 0;
      let imeis = 0;
      for (const account of accounts) {
        try {
          const r = await this.syncAccount(account, state, sisters);
          bills += r.bills;
          imeis += r.imeis;
        } catch (err) {
          this.logger.warn(`Indice IMEI de ${account.companyName}: ${describe(err)}`);
        }
        await this.writeState(state);
      }
      return { accounts: accounts.length, bills, imeis };
    } finally {
      this.running.delete(tenantId);
    }
  }

  private async syncAccount(
    account: AlegraAccount,
    state: SyncState,
    sisters: Set<string>,
  ): Promise<{ bills: number; imeis: number }> {
    const http = await this.accounts.http(account);
    const st: AccountState = state[account.key] ?? {
      maxBillId: null,
      backfillStart: 0,
      backfillDone: false,
      lastRunAt: null,
    };
    state[account.key] = st;
    let bills = 0;
    let imeis = 0;
    let newest = st.maxBillId;

    // 1. LO NUEVO: paginas por id desc hasta topar con lo ya visto.
    if (st.maxBillId !== null) {
      let reached = false;
      for (let page = 0; page < FORWARD_MAX_PAGES && !reached; page++) {
        const batch = await this.client.listBillsById(http, page * ALEGRA_MAX_LIMIT, PAGE_TIMEOUT_MS);
        const fresh = batch.filter((b) => Number(b.id) > st.maxBillId!);
        bills += fresh.length;
        imeis += await this.indexBills(fresh, account, sisters);
        for (const b of batch) newest = Math.max(newest ?? 0, Number(b.id) || 0);
        reached = fresh.length < batch.length || batch.length < ALEGRA_MAX_LIMIT;
      }
      // Estuvo apagado mucho tiempo y lo nuevo no cupo: el historial vuelve a
      // empezar desde arriba (lento pero sin huecos) en vez de saltarse compras.
      if (!reached) {
        st.backfillStart = 0;
        st.backfillDone = false;
      }
    }

    // 2. EL HISTORIAL: un tramo por pasada. Las compras nuevas que llegan entre
    // pasadas corren el desplazamiento hacia abajo: a lo sumo se re-lee alguna,
    // nunca se salta ninguna.
    if (!st.backfillDone) {
      for (let page = 0; page < BACKFILL_PAGES_PER_RUN; page++) {
        const batch = await this.client.listBillsById(http, st.backfillStart, PAGE_TIMEOUT_MS);
        bills += batch.length;
        imeis += await this.indexBills(batch, account, sisters);
        for (const b of batch) newest = Math.max(newest ?? 0, Number(b.id) || 0);
        st.backfillStart += batch.length;
        if (batch.length < ALEGRA_MAX_LIMIT) {
          st.backfillDone = true;
          this.logger.log(`Indice IMEI de ${account.companyName}: historial completo`);
          break;
        }
      }
    }

    st.maxBillId = newest;
    st.lastRunAt = new Date().toISOString();
    return { bills, imeis };
  }

  /**
   * Indexa los IMEI de unas compras. Si un IMEI ya estaba: gana el proveedor
   * REAL sobre una sede hermana (traslado entre empresas) y, entre iguales, la
   * compra mas reciente (el equipo se pudo comprar, devolver y recomprar).
   */
  async indexBills(
    bills: AlegraBillDetail[],
    account: AlegraAccount,
    sisters: Set<string>,
  ): Promise<number> {
    const records = new Map<string, ImeiRecord>();
    for (const bill of bills) {
      const lines = bill.purchases?.items ?? bill.items ?? [];
      const billNumber =
        bill.numberTemplate?.fullNumber ?? bill.billNumber ?? String(bill.id);
      const billDate = bill.date ? new Date(`${bill.date.slice(0, 10)}T12:00:00.000Z`) : null;
      const providerName = cleanProviderName(bill.provider?.name);
      for (const line of lines) {
        const text = `${line.observations ?? ''}\n${line.description ?? ''}`.trim();
        if (!text) continue;
        const unit = line.price != null ? Number(line.price) : NaN;
        for (const imei of extractValidImeis(text)) {
          const rec: ImeiRecord = {
            imei,
            billId: String(bill.id),
            billNumber,
            billDate,
            providerName,
            itemName: line.name ?? null,
            unitCost: Number.isNaN(unit) ? null : unit,
            observations: text.slice(0, 2000),
          };
          const prev = records.get(imei);
          if (!prev || this.wins(rec, prev, sisters)) records.set(imei, rec);
        }
      }
    }
    if (records.size === 0) return 0;

    const { prisma } = getTenantContext();
    const existing = await prisma.alegraImeiIndex.findMany({
      where: { imei: { in: [...records.keys()] } },
      select: { imei: true, billId: true, billDate: true, providerName: true },
    });
    const byImei = new Map(existing.map((e) => [e.imei, e]));
    const toWrite = [...records.values()].filter((r) => {
      const ex = byImei.get(r.imei);
      return !ex || ex.billId === r.billId || this.wins(r, ex, sisters);
    });

    await forEachLimit(toWrite, 8, async (r) => {
      const data = {
        billId: r.billId,
        billNumber: r.billNumber,
        billDate: r.billDate,
        providerName: r.providerName,
        itemName: r.itemName,
        unitCost: r.unitCost === null ? null : new Prisma.Decimal(r.unitCost),
        sourceWarehouseId: account.warehouseId,
        observations: r.observations,
        syncedAt: new Date(),
      };
      await prisma.alegraImeiIndex.upsert({
        where: { imei: r.imei },
        create: { imei: r.imei, ...data },
        update: data,
      });
    });
    return toWrite.length;
  }

  private wins(
    a: { providerName: string | null; billDate: Date | null },
    b: { providerName: string | null; billDate: Date | null },
    sisters: Set<string>,
  ): boolean {
    const aSister = sisters.has(foldName(a.providerName));
    const bSister = sisters.has(foldName(b.providerName));
    if (aSister !== bSister) return !aSister;
    return (a.billDate?.getTime() ?? 0) >= (b.billDate?.getTime() ?? 0);
  }

  // === Proveedores ===

  /** El catalogo guardado (rapido: no llama a Alegra). */
  async readProviders(): Promise<ProviderCatalog> {
    const { prisma } = getTenantContext();
    const row = await prisma.appSetting.findUnique({ where: { key: PROVIDERS_KEY } });
    const value = (row?.value ?? null) as { names?: unknown; refreshedAt?: unknown } | null;
    const names = Array.isArray(value?.names)
      ? value!.names.filter((n): n is string => typeof n === 'string')
      : [];
    const refreshedAt = typeof value?.refreshedAt === 'string' ? value.refreshedAt : null;
    return { names, refreshedAt };
  }

  /** Trae los proveedores de TODAS las empresas, sin repetir, en orden alfabetico. */
  async refreshProviders(accounts?: AlegraAccount[]): Promise<ProviderCatalog> {
    const list = accounts ?? (await this.accounts.list());
    const names = new Map<string, string>();
    let anyOk = false;
    for (const account of list) {
      try {
        const http: AxiosInstance = await this.accounts.http(account);
        for (const p of await this.client.listProviders(http)) {
          const name = cleanProviderName(p.name);
          if (name) names.set(foldName(name), name);
        }
        anyOk = true;
      } catch (err) {
        this.logger.warn(`Proveedores de ${account.companyName}: ${describe(err)}`);
      }
    }
    if (!anyOk) return this.readProviders();
    const catalog: ProviderCatalog = {
      names: [...names.values()].sort((x, y) => x.localeCompare(y, 'es')),
      refreshedAt: new Date().toISOString(),
    };
    const { prisma } = getTenantContext();
    await prisma.appSetting.upsert({
      where: { key: PROVIDERS_KEY },
      create: { key: PROVIDERS_KEY, value: catalog as unknown as Prisma.InputJsonValue },
      update: { value: catalog as unknown as Prisma.InputJsonValue },
    });
    return catalog;
  }

  // === Estado ===

  private async readState(): Promise<SyncState> {
    const { prisma } = getTenantContext();
    const row = await prisma.appSetting.findUnique({ where: { key: STATE_KEY } });
    const value = row?.value;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as unknown as SyncState)
      : {};
  }

  private async writeState(state: SyncState): Promise<void> {
    const { prisma } = getTenantContext();
    await prisma.appSetting.upsert({
      where: { key: STATE_KEY },
      create: { key: STATE_KEY, value: state as unknown as Prisma.InputJsonValue },
      update: { value: state as unknown as Prisma.InputJsonValue },
    });
  }
}

function describe(err: unknown): string {
  const e = err as { response?: { status?: number }; code?: string; message?: string };
  if (e?.response?.status) return `HTTP ${e.response.status}`;
  return e?.code ?? e?.message ?? String(err);
}
