import type { WarrantyDeviceType } from '@smartlogistica/shared';

import { extractValidImeis } from '../ai/imei.util';

/**
 * Lee un PRODUCTO de factura de venta de Alegra para llenar la garantia:
 * marca, referencia, tipo de equipo y el IMEI/serial de la descripcion.
 * Los nombres vienen como los escribe la tienda: "SAMSUNG GALAXY A17 8-256GB",
 * "IPHONE 17 PRO MAX 256GB", "(P) MOTO G17 POWER 256GB 4RAM".
 */

/** Marca por palabras del nombre (la primera regla que encaje). */
const BRAND_RULES: Array<[RegExp, string]> = [
  [/\b(IPHONE|IPAD|MACBOOK|IMAC|AIRPODS?|APPLE|IWATCH)\b/, 'APPLE'],
  [/\b(SAMSUNG|GALAXY)\b/, 'SAMSUNG'],
  [/\b(MOTOROLA|MOTO)\b/, 'MOTOROLA'],
  [/\b(XIAOMI|REDMI|POCO)\b/, 'XIAOMI'],
  [/\bINFINIX\b/, 'INFINIX'],
  [/\bTECNO\b/, 'TECNO'],
  [/\bHONOR\b/, 'HONOR'],
  [/\bHUAWEI\b/, 'HUAWEI'],
  [/\bOPPO\b/, 'OPPO'],
  [/\bVIVO\b/, 'VIVO'],
  [/\bREALME\b/, 'REALME'],
  [/\bNOKIA\b/, 'NOKIA'],
  [/\bZTE\b/, 'ZTE'],
  [/\bALCATEL\b/, 'ALCATEL'],
  [/\b(GOOGLE|PIXEL)\b/, 'GOOGLE'],
  [/\bLENOVO\b/, 'LENOVO'],
  [/\bASUS\b/, 'ASUS'],
  [/\bACER\b/, 'ACER'],
  [/\bDELL\b/, 'DELL'],
  [/\bHP\b/, 'HP'],
  [/\bJBL\b/, 'JBL'],
  [/\bSONY\b/, 'SONY'],
  [/\bLG\b/, 'LG'],
];

const ACCESSORY =
  /\b(CARGADOR|CABLE|ESTUCHE|FORRO|FUNDA|CASE|PROTECTOR|VIDRIO|AUDIFONOS?|AIRPODS?|BUDS|RELOJ|WATCH|SMARTWATCH|BAND|PENCIL|LAPIZ|PARLANTE|BAFLE|MOUSE|TECLADO|ADAPTADOR|POWERBANK|BATERIA|SOPORTE|MEMORIA|DIADEMA|CONTROL)\b/;
const TABLET = /\b(IPAD|TABLET|TAB)\b/;
const COMPUTER = /\b(MACBOOK|IMAC|PORTATIL|LAPTOP|COMPUTADOR|NOTEBOOK)\b/;
const PHONE = /\b(IPHONE|GALAXY|MOTO|REDMI|POCO|CELULAR|SMARTPHONE)\b/;

function fold(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** "(P) MOTO G17 POWER" -> "MOTO G17 POWER": quita la marca de promo del inicio. */
export function cleanItemName(name: string): string {
  return fold(name).replace(/^\(\s*[A-Z0-9]{1,3}\s*\)\s*/, '');
}

export function detectBrand(name: string): string | null {
  const n = cleanItemName(name);
  return BRAND_RULES.find(([re]) => re.test(n))?.[1] ?? null;
}

export function detectDeviceType(name: string, hasImei: boolean): WarrantyDeviceType {
  const n = cleanItemName(name);
  // Accesorios primero: "CARGADOR IPHONE" no es un celular.
  if (ACCESSORY.test(n)) return 'accesorio';
  if (TABLET.test(n)) return 'tablet';
  if (COMPUTER.test(n)) return 'computador';
  if (hasImei || PHONE.test(n)) return 'celular';
  return 'otro';
}

/** La referencia: el nombre sin la marca al inicio ("SAMSUNG GALAXY A17" -> "GALAXY A17"). */
export function modelFrom(name: string, brand: string | null): string {
  const n = cleanItemName(name);
  if (brand && n.startsWith(`${brand} `)) return n.slice(brand.length + 1).trim();
  return n;
}

/**
 * IMEI de la descripcion (validados con Luhn; dos si es doble SIM). Si no hay
 * IMEI valido, el serial: la descripcion si es UNA palabra alfanumerica, o el
 * primer numero de 15 digitos aunque no pase Luhn (digitado con un error).
 */
export function imeisAndSerial(description: string | null | undefined): {
  imeis: string[];
  serial: string | null;
} {
  const text = (description ?? '').trim();
  const imeis = extractValidImeis(text);
  if (imeis.length > 0) return { imeis, serial: imeis[0]! };
  const loose = /\d{15}/.exec(text);
  if (loose) return { imeis: [], serial: loose[0] };
  if (/^[A-Z0-9-]{5,30}$/i.test(text) && /\d/.test(text)) {
    return { imeis: [], serial: text.toUpperCase() };
  }
  return { imeis: [], serial: null };
}
