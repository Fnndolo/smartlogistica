import { Injectable, Logger } from '@nestjs/common';
import type { AxiosInstance } from 'axios';
import { Prisma } from '.prisma/tenant-client';

import { getTenantContext } from '../../../infrastructure/tenant-context';
import { extractValidImeis } from '../../ai/imei.util';
import { AlegraAccountsService, foldName, type AlegraAccount } from './alegra-accounts.service';
import {
  AlegraClient,
  ALEGRA_MAX_LIMIT,
  rateRemaining,
  type AlegraBillDetail,
} from './alegra-client.service';

/** Estado del espejo por empresa, en AppSetting (sobrevive reinicios). */
const STATE_KEY = 'alegraImeiSync';
/** Catalogo de proveedores de Alegra (para el seleccionable de garantias). */
const PROVIDERS_KEY = 'alegraProviders';
/** Los proveedores casi no cambian: se vuelven a traer cada 12 h. */
const PROVIDERS_TTL_MS = 12 * 3_600_000;

/*
 * El espejo NO debe competir con la facturacion: usa las mismas cuentas de
 * Alegra. Medido el 2026-12-02: cada pagina de compras es una consulta pesada
 * (5-12 s) y, pidiendolas seguidas, Alegra empezo a responder 429 a esa
 * empresa durante la pasada (con el cupo de 150/min lejos de agotarse). Por
 * eso: el historial solo de noche, pausa entre peticiones, se para si a la
 * empresa le queda poco cupo y, ante un 429 o una espera agotada, descansa.
 */

/** Lo nuevo de cada pasada (y ponerse al dia si estuvo apagado): hasta 5 paginas. */
const FORWARD_MAX_PAGES = 5;
/** Historial por tramos, SOLO de noche: 5 paginas (150 compras) por empresa y pasada. */
const BACKFILL_PAGES_PER_RUN = 5;
const PAGE_TIMEOUT_MS = 45_000;
/** Pausa entre peticiones del espejo: nunca rafagas contra Alegra. */
const PAGE_GAP_MS = 2_500;
/** Si a la empresa le quedan menos peticiones en el minuto, sigue en la proxima pasada. */
const RATE_FLOOR = 75;
/** Tras un 429, un 5xx o una espera agotada, esa empresa descansa media hora. */
const COOLDOWN_MS = 30 * 60_000;
/** De dia solo lo nuevo, y como mucho cada media hora por empresa. */
const DAY_FORWARD_EVERY_MS = 30 * 60_000;
/** Noche en Colombia ("desde-hasta", hora local UTC-5). ALEGRA_MIRROR_NIGHT la cambia. */
const DEFAULT_NIGHT = '21-6';

interface AccountState {
  /** Mayor id de compra ya visto: lo nuevo es lo que pasa de aqui. */
  maxBillId: number | null;
  /** Por donde va el historial (desplazamiento en el orden por id desc). */
  backfillStart: number;
  backfillDone: boolean;
  lastRunAt: string | null;
  /** Ultima vez que se leyo lo nuevo hasta topar con lo ya visto. */
  lastForwardAt?: string | null;
  /** Alegra respondio ocupado: no se le pide nada hasta esta hora. */
  cooldownUntil?: string | null;
}

/** ¿Es de noche en Colombia (UTC-5, sin horario de verano)? "21-6" = 9 p. m. a 6 a. m. */
export function isNightInColombia(
  now: Date,
  spec: string = process.env.ALEGRA_MIRROR_NIGHT ?? DEFAULT_NIGHT,
): boolean {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(spec);
  const from = m ? Number(m[1]) : 21;
  const to = m ? Number(m[2]) : 6;
  const hour = (now.getUTCHours() + 24 - 5) % 24;
  return from <= to ? hour >= from && hour < to : hour >= from || hour < to;
}

/** Alegra no da abasto: 429, 5xx o la espera se agoto. Hay que soltarla un rato. */
export function alegraBusy(err: unknown): boolean {
  const e = err as { response?: { status?: number }; code?: string };
  const status = e?.response?.status ?? 0;
  return status === 429 || status >= 500 || e?.code === 'ECONNABORTED' || e?.code === 'ETIMEDOUT';
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  /** Pausa entre peticiones (las pruebas la ponen en 0). */
  protected pageGapMs = PAGE_GAP_MS;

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
      const now = new Date();
      const night = isNightInColombia(now);

      // Sin catalogo se trae ya (el seleccionable lo necesita); vencido, de noche.
      const catalog = await this.readProviders();
      const stale =
        !catalog.refreshedAt || now.getTime() - Date.parse(catalog.refreshedAt) > PROVIDERS_TTL_MS;
      if (!catalog.refreshedAt || (stale && night)) {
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
        const st: AccountState = state[account.key] ?? {
          maxBillId: null,
          backfillStart: 0,
          backfillDone: false,
          lastRunAt: null,
        };
        state[account.key] = st;
        if (st.cooldownUntil && Date.parse(st.cooldownUntil) > Date.now()) continue;
        try {
          const r = await this.syncAccount(account, st, sisters, night, now);
          bills += r.bills;
          imeis += r.imeis;
        } catch (err) {
          if (alegraBusy(err)) {
            // Alegra no da abasto: esta empresa descansa y la pasada se corta
            // aqui (lo que falte sigue en la proxima, sin perder nada).
            st.cooldownUntil = new Date(Date.now() + COOLDOWN_MS).toISOString();
            this.logger.warn(
              `Indice IMEI de ${account.companyName}: Alegra ocupado (${describe(err)}); descansa 30 min`,
            );
            await this.writeState(state);
            break;
          }
          this.logger.warn(`Indice IMEI de ${account.companyName}: ${describe(err)}`);
        }
        await this.writeState(state);
      }
      return { accounts: accounts.length, bills, imeis };
    } finally {
      this.running.delete(tenantId);
    }
  }

  /**
   * Una empresa en una pasada. De dia: solo lo nuevo, cada media hora. De
   * noche: lo nuevo y un tramo del historial. Siempre una peticion a la vez,
   * con pausa entre ellas, y se para si a la empresa le queda poco cupo.
   */
  private async syncAccount(
    account: AlegraAccount,
    st: AccountState,
    sisters: Set<string>,
    night: boolean,
    now: Date,
  ): Promise<{ bills: number; imeis: number }> {
    const forwardDue =
      night ||
      !st.lastForwardAt ||
      now.getTime() - Date.parse(st.lastForwardAt) >= DAY_FORWARD_EVERY_MS;
    const bootstrap = st.maxBillId === null;
    const backfillDue = !st.backfillDone && (night || bootstrap);
    if (!(forwardDue && !bootstrap) && !backfillDue) return { bills: 0, imeis: 0 };

    const http = await this.accounts.http(account);
    let bills = 0;
    let imeis = 0;
    let requests = 0;
    let lowQuota = false;
    const page = async (start: number) => {
      if (requests++ > 0) await sleep(this.pageGapMs);
      const res = await this.client.listBillsById(http, start, PAGE_TIMEOUT_MS);
      if (res.rateRemaining !== null && res.rateRemaining < RATE_FLOOR) lowQuota = true;
      return res.bills;
    };
    const maxId = (batch: AlegraBillDetail[]) =>
      batch.reduce((m, b) => Math.max(m, Number(b.id) || 0), 0);

    // 1. LO NUEVO: paginas por id desc hasta topar con lo ya visto. Si se corta
    // antes (poco cupo), maxBillId no se mueve y la proxima pasada repite.
    if (forwardDue && !bootstrap) {
      const seen = st.maxBillId!;
      let newest = seen;
      let reached = false;
      let pages = 0;
      while (pages < FORWARD_MAX_PAGES && !reached && !lowQuota) {
        const batch = await page(pages * ALEGRA_MAX_LIMIT);
        pages++;
        const fresh = batch.filter((b) => Number(b.id) > seen);
        bills += fresh.length;
        imeis += await this.indexBills(fresh, account, sisters);
        newest = Math.max(newest, maxId(batch));
        reached = fresh.length < batch.length || batch.length < ALEGRA_MAX_LIMIT;
      }
      if (reached) {
        st.maxBillId = newest;
        st.lastForwardAt = now.toISOString();
      } else if (pages >= FORWARD_MAX_PAGES) {
        // Estuvo apagado mucho tiempo y lo nuevo no cupo: el historial vuelve a
        // empezar desde arriba (lento pero sin huecos) en vez de saltarse compras.
        st.maxBillId = newest;
        st.lastForwardAt = now.toISOString();
        st.backfillStart = 0;
        st.backfillDone = false;
      }
    }

    // 2. EL HISTORIAL: un tramo por pasada, de noche (la primera vez, una
    // pagina para arrancar). Las compras nuevas que llegan entre pasadas corren
    // el desplazamiento: a lo sumo se re-lee alguna, nunca se salta ninguna.
    if (backfillDue && !lowQuota) {
      const pagesThisRun = night ? BACKFILL_PAGES_PER_RUN : 1;
      for (let p = 0; p < pagesThisRun && !lowQuota; p++) {
        const batch = await page(st.backfillStart);
        bills += batch.length;
        imeis += await this.indexBills(batch, account, sisters);
        if (st.maxBillId === null && batch.length > 0) {
          // La primera pagina del historial ES lo mas nuevo.
          st.maxBillId = maxId(batch);
          st.lastForwardAt = now.toISOString();
        }
        st.backfillStart += batch.length;
        if (batch.length < ALEGRA_MAX_LIMIT) {
          st.backfillDone = true;
          this.logger.log(`Indice IMEI de ${account.companyName}: historial completo`);
          break;
        }
      }
    }

    if (lowQuota) {
      this.logger.log(`Indice IMEI de ${account.companyName}: Alegra con poco cupo; sigue luego`);
    }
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
      const billNumber = bill.numberTemplate?.fullNumber ?? bill.billNumber ?? String(bill.id);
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
    for (const [i, account] of list.entries()) {
      if (i > 0) await sleep(this.pageGapMs);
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
  const e = err as {
    response?: { status?: number; data?: unknown; headers?: unknown };
    code?: string;
    message?: string;
  };
  if (e?.response?.status) {
    // El cupo y el cuerpo dicen POR QUE Alegra rechazo (para no adivinar).
    const left = rateRemaining(e.response.headers);
    const body = e.response.data ? JSON.stringify(e.response.data).slice(0, 160) : '';
    return `HTTP ${e.response.status}${left !== null ? ` (cupo ${left})` : ''}${body ? ` ${body}` : ''}`;
  }
  return e?.code ?? e?.message ?? String(err);
}
