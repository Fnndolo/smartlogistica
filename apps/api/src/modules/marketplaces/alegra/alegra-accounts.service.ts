import { Injectable } from '@nestjs/common';
import type { AxiosInstance } from 'axios';

import { getTenantContext } from '../../../infrastructure/tenant-context';
import { AlegraClient } from './alegra-client.service';

/**
 * Una EMPRESA de Alegra. Varias sedes comparten empresa (ELEVEN PASTO 16, la
 * SEDE CENTRAL y PEDIDOS PEREIRA facturan todas en SMART GADGETS PASTO), asi
 * que para leer clientes, facturas o compras se consulta cada empresa UNA vez.
 */
export interface AlegraAccount {
  /** El correo de la conexion: una cuenta = una empresa. */
  key: string;
  companyName: string;
  /** La sede cuya conexion se usa para hablarle a la empresa. */
  warehouseId: string;
  warehouseNames: string[];
  /** Tienda que se sugiere para lo que facturo esta empresa ("SMART PASTO"). */
  store: string;
}

/** Ciudades donde hay (o puede haber) tienda: de aqui sale "SMART <CIUDAD>". */
const STORE_CITIES = [
  'MEDELLIN',
  'PASTO',
  'PEREIRA',
  'ARMENIA',
  'BOGOTA',
  'CALI',
  'MANIZALES',
  'IPIALES',
  'POPAYAN',
  'BUCARAMANGA',
  'BARRANQUILLA',
  'CARTAGENA',
  'IBAGUE',
  'NEIVA',
  'TUNJA',
  'CUCUTA',
  'VILLAVICENCIO',
  'MONTERIA',
  'SANTA MARTA',
];

/** Mayusculas, sin tildes y sin espacios dobles (Alegra trae "SMART  GADGETS"). */
export function foldName(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * La tienda de una empresa: la ciudad de su razon social ("SMART GADGETS PASTO"
 * -> SMART PASTO) o, si no la dice (KUPOCELL SAS), la de sus sedes
 * ("ELEVEN PEREIRA" -> SMART PEREIRA).
 */
export function storeForCompany(companyName: string, warehouseNames: string[]): string {
  for (const text of [companyName, ...warehouseNames]) {
    const folded = foldName(text);
    const city = STORE_CITIES.find((c) => new RegExp(`(^|\\s)${c}(\\s|$)`).test(folded));
    if (city) return `SMART ${city}`;
  }
  return foldName(companyName || warehouseNames[0] || 'TIENDA');
}

@Injectable()
export class AlegraAccountsService {
  constructor(private readonly client: AlegraClient) {}

  /** Las empresas conectadas del tenant actual (sedes archivadas no cuentan). */
  async list(): Promise<AlegraAccount[]> {
    const { prisma } = getTenantContext();
    const rows = await prisma.alegraConnection.findMany({
      where: { warehouse: { archived: false } },
      select: {
        email: true,
        companyName: true,
        warehouseId: true,
        warehouse: { select: { name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const byKey = new Map<string, Omit<AlegraAccount, 'store'>>();
    for (const r of rows) {
      const key = r.email.trim().toLowerCase();
      const found = byKey.get(key);
      if (found) {
        found.warehouseNames.push(r.warehouse.name);
        if (!found.companyName && r.companyName) found.companyName = r.companyName;
      } else {
        byKey.set(key, {
          key,
          companyName: r.companyName ?? '',
          warehouseId: r.warehouseId,
          warehouseNames: [r.warehouse.name],
        });
      }
    }
    return [...byKey.values()].map((a) => ({
      ...a,
      companyName: a.companyName.replace(/\s+/g, ' ').trim() || a.warehouseNames[0] || a.key,
      store: storeForCompany(a.companyName, a.warehouseNames),
    }));
  }

  /** Cliente HTTP autenticado de la empresa. */
  async http(account: AlegraAccount): Promise<AxiosInstance> {
    const { tenantId } = getTenantContext();
    return this.client.forWarehouse(tenantId, account.warehouseId);
  }
}
