/**
 * Importa las GARANTIAS historicas de la hoja de AppSheet al modulo de
 * Garantias: cada fila queda como una garantia con su ciclo (recibida -> en
 * proveedor -> cerrada), su linea de tiempo y sus fotos/videos en la
 * conversacion, etiquetados como en la app (Recepcion, Entrega a proveedor,
 * Soporte de cierre).
 *
 * Dos fases, porque los archivos estan en este computador (descargados del
 * Drive de AppSheet) y la base de produccion solo se alcanza desde adentro de
 * Railway:
 *
 *   1) archivos — LOCAL, con las credenciales del storage del servicio:
 *        railway run --service api-pruebas --environment pruebas -- \
 *          node scripts/import-warranties-appsheet.mjs archivos \
 *          --hoja <enlace CSV> --dir <carpeta con GARANTIAS_Images y GARANTIAS_Files_> \
 *          --tenant <tenantId> [--aplicar]
 *      Sube cada archivo a R2 con una clave FIJA (sale del radicado de la hoja y
 *      de la ruta del archivo): repetirlo no duplica nada. Pruebas y produccion
 *      comparten el bucket, asi que se sube una sola vez.
 *
 *   2) base — DENTRO del contenedor del api (lee la hoja, el equipo y el bucket):
 *        node scripts/import-warranties-appsheet.mjs base --hoja <enlace CSV> [--aplicar] [--renumerar-existentes] [--permitir-faltantes]
 *      Sin --aplicar solo muestra el plan. Con --aplicar, en UNA transaccion:
 *      borra las importadas antes (si nadie las ha trabajado en la app) y las
 *      vuelve a crear con la hoja del momento. Asi el dia del cambio se corre
 *      otra vez y trae lo que se haya agregado a la hoja.
 *
 * Radicados: los de la hoja son texto libre ("UNO", ".", 134159656), asi que
 * las importadas se numeran 1..N por fecha de recepcion y el radicado viejo
 * queda en los comentarios (la busqueda lo encuentra). Si la base ya tiene
 * garantias radicadas en la app con esos numeros, el script se detiene; con
 * --renumerar-existentes las corre despues de las importadas (N+1...) y deja
 * el cambio escrito en su conversacion.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import pg from 'pg';

/** Autor de todo lo importado (no es un usuario: asi se reconocen y se pueden rehacer). */
const IMPORT_ID = 'appsheet-import';
const IMPORT_NAME = 'Hoja de AppSheet';
const UNCLASSIFIED = 'Sin clasificar (hoja)';

const args = process.argv.slice(2);
const phase = args[0];
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const APPLY = flag('aplicar');

// === Utilidades ===

const fold = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
const clean = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const sha1 = (s) => createHash('sha1').update(s).digest('hex');

/** CSV (RFC 4180): comillas, comas y saltos de linea dentro de un campo. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** dd/mm/aaaa -> aaaa-mm-dd (null si no es una fecha). */
function sheetDate(value) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(clean(value));
  if (!m) return null;
  const [, d, mo, y] = m;
  const iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  return Number.isNaN(new Date(`${iso}T12:00:00Z`).getTime()) ? null : iso;
}
/** Fecha sin hora a una hora UTC fija (las de la app van a mediodia UTC). */
const at = (iso, hourUtc, extraMs = 0) =>
  new Date(new Date(`${iso}T${String(hourUtc).padStart(2, '0')}:00:00.000Z`).getTime() + extraMs);
const shortDate = (iso) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('es-CO', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });

/** Id con forma de cuid, FIJO para una fila de la hoja (claves de R2 repetibles). */
function stableId(seed) {
  return `c${BigInt(`0x${sha1(seed)}`)
    .toString(36)
    .padStart(31, '0')
    .slice(0, 24)}`;
}
function randomId() {
  return `c${BigInt(`0x${randomBytes(16).toString('hex')}`)
    .toString(36)
    .padStart(25, '0')
    .slice(0, 24)}`;
}

function slugForKey(name) {
  return (
    name
      .replace(/\.[a-z0-9]+$/i, '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'archivo'
  );
}
function contentDisposition(fileName) {
  const ascii = fileName
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/"/g, '');
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
const MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
};

/** Igual que la app: un IMEI/serial de verdad (no "N/A" ni "000"). */
function looksLikeDeviceId(serial) {
  const s = serial.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length >= 6 && /\d/.test(s) && !/^(\w)\1+$/.test(s);
}

// === La hoja ===

const COLUMNS = {
  receivedAt: 'FECHA DE RECEPCION',
  radicado: 'NUMERO DE RADICADO',
  customerName: 'NOMBRE DEL CLIENTE',
  customerDocument: 'DOCUMENTO DE IDENTIDAD',
  customerPhone: 'TELEFONO',
  customerEmail: 'CORREO CLIENTE',
  city: 'CIUDAD',
  deviceType: 'TIPO DE DISPOSITIVO',
  brand: 'MARCA',
  model: 'REFERENCIA',
  serial: 'IMEI/SERIAL',
  purchaseDate: 'FECHA DE COMPRA',
  invoiceNumber: 'FACTURA NO.',
  store: 'SEDE',
  physicalCondition: 'ESTADO FISICO AL RECIBIR',
  reason: 'MOTIVO DE LA GARANTIA',
  accessories: 'INCLUYE ACCESORIOS',
  photo1: 'FOTO DE RECEPCION',
  photo2: 'FOTO DE RECEPCION 2',
  photo3: 'FOTO DE RECEPCION 3',
  video: 'VIDEO DE RECEPCION',
  comments: 'COMENTARIOS',
  sheetStatus: 'ESTADO DE GARANTIA',
  closure: 'ESTADO DE CIERRE',
  closureFile: 'SOPORTE DE CIERRE',
  assignee: 'RESPONSABLE SEGUIMIENTO',
  supplier: 'PROVEEDOR',
  supplierSentAt: 'FECHA DE ENTREGA A PROVEEDOR',
  supplierFile: 'SOPORTE DE ENTREGA A PROVEEDOR',
};

/** Columnas de archivos: etiqueta de la app y nombre visible del archivo. */
const FILE_COLUMNS = [
  { col: 'photo1', tag: 'recepcion', name: 'Foto de recepción 1' },
  { col: 'photo2', tag: 'recepcion', name: 'Foto de recepción 2' },
  { col: 'photo3', tag: 'recepcion', name: 'Foto de recepción 3' },
  { col: 'video', tag: 'recepcion', name: 'Video de recepción' },
  { col: 'supplierFile', tag: 'proveedor', name: 'Soporte de entrega a proveedor' },
  { col: 'closureFile', tag: 'cierre', name: 'Soporte de cierre' },
];

async function loadSheet() {
  // El enlace de la hoja NO va en el repo (la hoja tiene cedulas y telefonos
  // de clientes): se pasa al correrlo, o un CSV ya descargado.
  const local = opt('csv');
  const url = opt('hoja') ?? process.env.GARANTIAS_HOJA_CSV;
  let text;
  if (local) text = readFileSync(local, 'utf8');
  else if (!url)
    throw new Error('Falta la hoja: --hoja <enlace CSV de exportacion> o --csv <archivo>.');
  else {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`La hoja respondio HTTP ${res.status}`);
    text = await res.text();
  }
  text = text.replace(/^﻿/, '');
  const [header, ...body] = parseCsv(text);
  const index = {};
  const folded = header.map(fold);
  for (const [key, name] of Object.entries(COLUMNS)) {
    const i = folded.indexOf(name);
    if (i < 0)
      throw new Error(`La hoja ya no tiene la columna «${name}»: revisar antes de importar.`);
    index[key] = i;
  }
  const rows = body
    .filter((r) => r.some((c) => c.trim()))
    .map((r, i) => {
      const row = { sheetRow: i + 2 };
      for (const [key, idx] of Object.entries(index)) row[key] = r[idx] ?? '';
      return row;
    });
  const seen = new Map();
  for (const r of rows) {
    const k = clean(r.radicado);
    if (!k) throw new Error(`Fila ${r.sheetRow}: sin radicado.`);
    if (seen.has(k))
      throw new Error(`Radicado «${k}» repetido (filas ${seen.get(k)} y ${r.sheetRow}).`);
    seen.set(k, r.sheetRow);
  }
  return rows;
}

/** Archivos de una fila: clave de R2 fija + de donde sale en el disco. */
function rowFiles(row, warrantyId, tenantId) {
  const out = [];
  for (const fc of FILE_COLUMNS) {
    const ref = clean(row[fc.col]);
    if (!ref) continue;
    if (/unable to load image data/i.test(ref)) {
      out.push({ ...fc, ref, broken: true });
      continue;
    }
    const ext = (/\.([a-z0-9]{1,5})$/i.exec(ref)?.[1] ?? '').toLowerCase();
    const mime = MIME[ext];
    if (!mime) {
      out.push({ ...fc, ref, broken: true });
      continue;
    }
    const fileName = `${fc.name}.${ext}`;
    const key = `tenants/${tenantId}/warranties/${warrantyId}/${slugForKey(fileName)}-${sha1(ref).slice(0, 12)}.${ext}`;
    out.push({ ...fc, ref, ext, mime, fileName, key, broken: false });
  }
  return out;
}

// === Mapeo de valores ===

const DEVICE = {
  CELULAR: 'celular',
  COMPUTADOR: 'computador',
  TABLET: 'tablet',
  ACCESORIO: 'accesorio',
  OTRO: 'otro',
};
const ACCESSORY = {
  CAJA: 'caja',
  CARGADOR: 'cargador',
  'CABLE USB': 'cable',
  ESTUCHE: 'estuche',
  OTRO: 'otro',
};
const NO_ACCESSORIES = /^(NINGUNO|NIGUNO|NO|NO INCLUYE|NO TRAE NADA|N\/?A|ND)$/;

function mapAccessories(raw) {
  const keys = new Set();
  const extras = [];
  for (const part of clean(raw).split(',')) {
    const t = fold(part);
    if (!t || NO_ACCESSORIES.test(t)) continue;
    if (ACCESSORY[t]) keys.add(ACCESSORY[t]);
    else if (/ESTUCHE/.test(t)) keys.add('estuche');
    else {
      keys.add('otro');
      extras.push(clean(part));
    }
  }
  return { accessories: [...keys], extras };
}

/**
 * Motivo de cierre a partir del texto libre de la hoja. Solo lo claro: lo
 * demas queda "Sin clasificar (hoja)" y el texto completo va en la nota.
 */
function classifyClosure(text) {
  // "...entra el mismo equipo sin novedad de cambio de IMEI" no es un cambio.
  const t = fold(text).replace(/SIN NOVEDAD DE CAMBIO DE IMEI/g, '');
  if (!t) return UNCLASSIFIED;
  if (
    /NO (TIENE|TUVO|TENIA|CUMPLE|APLICA|PROCEDE)( LA| CON)? GARANTI|NO SE PUDO DAR GARANTI|SIN GARANTI|POR GOLPE/.test(
      t,
    )
  )
    return 'denied';
  if (
    /DEVOLUCION (DEL? )?(PAGO|DINERO)|DEVUELVE (EL )?DINERO|EFECTIVO|CANCELO|CANCELACION|REEMBOLS/.test(
      t,
    )
  )
    return 'refunded';
  if (
    /CAMBI\w* (DE |EL |POR |DEL |A )?(OTRO |UN )?(EQUIPO|DISPOSITIVO|CELULAR|CONSOLA|IMEI)|(EQUIPO|DISPOSITIVO|TELEFONO|CELULAR) NUEVO|NUEVO (EQUIPO|DISPOSITIVO)|ENVIAREMOS (UNA NUEVA|UNOS? NUEVOS?)|CONSOLA NUEVA|IMEI NUEVO|NUEVO IMEI|POR UNO NUEVO|CARGADOR NUEVO|CABEZOTE|REPOSICION|SE LE ENTR\w* UN EQUIPO/.test(
      t,
    )
  )
    return 'replaced';
  if (
    /REPAR|ARREGL|ACTUALIZACI|SOFTWARE|SISTEMA OPERATIVO|PEGA LA PANTALLA|BATERIA|CAMBIA PIEZA|BOARD|REALIZA (LA|SU RESPECTIVA)|CUBRE LA GARANTIA|SOLUCION/.test(
      t,
    )
  )
    return 'repaired';
  return UNCLASSIFIED;
}
const RESOLUTION_LABEL = {
  repaired: 'Reparada',
  replaced: 'Cambio de equipo',
  refunded: 'Devolución de dinero',
  denied: 'No procede',
};
const resolutionLabel = (r) => RESOLUTION_LABEL[r] ?? r;

/** Valores escritos de varias formas ("Teinnova", "TEINNOVA ") -> la mas usada. */
function canonicalizer(values, keyOf, aliases = {}) {
  const counts = new Map();
  for (const v of values) {
    const shown = clean(v).toUpperCase();
    if (!shown) continue;
    const k = aliases[keyOf(shown)] ?? keyOf(shown);
    const byShown = counts.get(k) ?? new Map();
    byShown.set(shown, (byShown.get(shown) ?? 0) + 1);
    counts.set(k, byShown);
  }
  const best = new Map();
  for (const [k, byShown] of counts) {
    best.set(
      k,
      [...byShown.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0],
    );
  }
  return (v) => {
    const shown = clean(v).toUpperCase();
    if (!shown) return null;
    return best.get(aliases[keyOf(shown)] ?? keyOf(shown)) ?? shown;
  };
}
const SUPPLIER_NONE = /^(N\/?A|NA|ND|NINGUNO|NO APLICA|-|\.)$/;

/** Responsable de la hoja -> miembro del equipo (todas sus palabras en el nombre). */
const ASSIGNEE_ALIASES = { 'GERALDIN ORDONEZ': ['YERALDIN', 'ORDONEZ'] };
function assigneeMatcher(users) {
  const people = users.map((u) => ({
    id: u.id,
    name: clean(u.name) || u.email,
    words: new Set(fold(u.name || '').split(' ')),
  }));
  return (raw) => {
    const sheetName = fold(raw);
    if (!sheetName) return null;
    const words = ASSIGNEE_ALIASES[sheetName] ?? sheetName.split(' ');
    const hits = people.filter((p) => words.every((w) => p.words.has(w)));
    if (hits.length === 1) return { id: hits[0].id, name: hits[0].name, matched: true };
    const titled = clean(raw)
      .toLowerCase()
      .replace(/(^|\s)\S/g, (c) => c.toUpperCase());
    return { id: null, name: titled, matched: false };
  };
}

// === Plan: cada fila como quedara en la app ===

function buildPlan(rows, { tenantId, users }) {
  const supplierOf = canonicalizer(
    rows.map((r) => r.supplier).filter((s) => !SUPPLIER_NONE.test(fold(s))),
    (s) => fold(s).replace(/[^A-Z0-9]/g, ''),
    { TEINOVA: 'TEINNOVA' },
  );
  const cityOf = canonicalizer(
    rows.map((r) => r.city),
    (s) => fold(s),
  );
  const assigneeOf = assigneeMatcher(users);
  const problems = [];

  const items = rows.map((r) => {
    const radicado = clean(r.radicado);
    const id = stableId(`appsheet-garantia:${radicado}`);
    const receivedAt = sheetDate(r.receivedAt);
    if (!receivedAt)
      problems.push(
        `Fila ${r.sheetRow} (radicado ${radicado}): fecha de recepcion «${r.receivedAt}» invalida.`,
      );
    const supplierSentAt = sheetDate(r.supplierSentAt);
    const closedInSheet = fold(r.sheetStatus) === 'CUMPLIDA';
    const supplierRaw = SUPPLIER_NONE.test(fold(r.supplier)) ? '' : r.supplier;
    const supplier = supplierOf(supplierRaw);
    const status = closedInSheet ? 'closed' : supplierSentAt ? 'at_supplier' : 'received';
    const closureText = clean(r.closure);

    // Cerrada: la hoja no guarda cuando; la ultima fecha que se conoce.
    const lastKnown = [receivedAt, supplierSentAt].filter(Boolean).sort().at(-1) ?? receivedAt;
    const resolution = closedInSheet ? classifyClosure(closureText) : null;
    const closureNote = closedInSheet
      ? closureText || 'Cumplida en la hoja (sin nota de cierre).'
      : null;

    const { accessories, extras } = mapAccessories(r.accessories);
    const email = clean(r.customerEmail).toLowerCase();
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    const assignee = assigneeOf(r.assignee);

    const original = clean(r.comments);
    const commentLines = [];
    if (original && !/^(ND|N\/?A|NA|\.|-|NINGUNO)$/i.test(original))
      commentLines.push(original.slice(0, 900));
    if (extras.length) commentLines.push(`Accesorios (hoja): ${extras.join(', ')}`);
    if (email && !emailOk) commentLines.push(`Correo en la hoja: ${email}`);
    commentLines.push(`Radicado en la hoja: ${radicado}`);

    const files = rowFiles(r, id, tenantId);
    return {
      id,
      radicado,
      sheetRow: r.sheetRow,
      number: 0,
      status,
      resolution,
      receivedAt,
      supplierSentAt: status === 'received' ? null : supplierSentAt,
      closedDay: closedInSheet ? lastKnown : null,
      store: clean(r.store).toUpperCase(),
      customerName: clean(r.customerName).toUpperCase(),
      customerDocument: clean(r.customerDocument),
      customerPhone: clean(r.customerPhone),
      customerEmail: emailOk ? email : null,
      city: cityOf(r.city) ?? '',
      deviceType: DEVICE[fold(r.deviceType)] ?? 'otro',
      brand: clean(r.brand).toUpperCase(),
      model: clean(r.model).toUpperCase(),
      serial: clean(r.serial).toUpperCase(),
      purchaseDate: sheetDate(r.purchaseDate),
      invoiceNumber: clean(r.invoiceNumber).toUpperCase() || null,
      physicalCondition: clean(r.physicalCondition) || 'Sin dato en la hoja',
      reason: clean(r.reason) || 'Sin dato en la hoja',
      accessories,
      comments: commentLines.join('\n'),
      assignee,
      supplier,
      closureNote,
      openNote: !closedInSheet && closureText ? closureText : null,
      files,
    };
  });

  // Radicados nuevos: por fecha de recepcion (y el orden de la hoja si empatan).
  items.sort(
    (a, b) => (a.receivedAt ?? '').localeCompare(b.receivedAt ?? '') || a.sheetRow - b.sheetRow,
  );
  items.forEach((it, i) => (it.number = i + 1));
  return { items, problems };
}

function summarize(items) {
  const count = (f) =>
    Object.entries(
      items.reduce((acc, it) => {
        const k = f(it);
        acc[k] = (acc[k] ?? 0) + 1;
        return acc;
      }, {}),
    )
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k}: ${n}`)
      .join(' · ');
  console.log(`Garantias: ${items.length}`);
  console.log(`  Estado      ${count((it) => it.status)}`);
  console.log(
    `  Cierre      ${count((it) => (it.resolution ? resolutionLabel(it.resolution) : '(abierta)'))}`,
  );
  console.log(`  Tienda      ${count((it) => it.store)}`);
  const unmatched = [
    ...new Set(
      items.filter((it) => it.assignee && !it.assignee.matched).map((it) => it.assignee.name),
    ),
  ];
  const matched = [
    ...new Set(items.filter((it) => it.assignee?.matched).map((it) => it.assignee.name)),
  ];
  console.log(`  Responsables enlazados al equipo (${matched.length}): ${matched.join(', ')}`);
  console.log(
    `  Responsables que ya no estan en el equipo (${unmatched.length}): ${unmatched.join(', ')}`,
  );
  const openUnmatched = items.filter(
    (it) => it.status !== 'closed' && it.assignee && !it.assignee.matched,
  ).length;
  console.log(`  Abiertas con responsable que ya no esta: ${openUnmatched}`);
  const files = items.flatMap((it) => it.files);
  console.log(
    `  Archivos    ${files.filter((f) => !f.broken).length} (+${files.filter((f) => f.broken).length} danados en AppSheet)`,
  );
  console.log(
    `  Radicados   #1 = ${items[0]?.receivedAt} (hoja ${items[0]?.radicado}) ... #${items.length} = ${items.at(-1)?.receivedAt} (hoja ${items.at(-1)?.radicado})`,
  );
  // Un mismo equipo abierto dos veces: la app no lo deja, aqui se avisa.
  const openBySerial = new Map();
  for (const it of items.filter((x) => x.status !== 'closed' && looksLikeDeviceId(x.serial))) {
    openBySerial.set(it.serial, [...(openBySerial.get(it.serial) ?? []), it.number]);
  }
  for (const [serial, nums] of openBySerial) {
    if (nums.length > 1)
      console.log(`  ⚠ ${serial} queda abierto en ${nums.map((n) => `#${n}`).join(' y ')}`);
  }
}

// === Storage ===

function storageClient() {
  const { STORAGE_ENDPOINT, STORAGE_ACCESS_KEY_ID, STORAGE_SECRET_ACCESS_KEY, STORAGE_BUCKET } =
    process.env;
  if (
    !STORAGE_ENDPOINT ||
    !STORAGE_ACCESS_KEY_ID ||
    !STORAGE_SECRET_ACCESS_KEY ||
    !STORAGE_BUCKET
  ) {
    throw new Error(
      'Faltan las variables STORAGE_* (correr con railway run / dentro del servicio).',
    );
  }
  return {
    bucket: STORAGE_BUCKET,
    s3: new S3Client({
      region: process.env.STORAGE_REGION || 'auto',
      endpoint: STORAGE_ENDPOINT,
      forcePathStyle: true,
      credentials: {
        accessKeyId: STORAGE_ACCESS_KEY_ID,
        secretAccessKey: STORAGE_SECRET_ACCESS_KEY,
      },
    }),
  };
}

async function listKeys({ s3, bucket }, prefix) {
  const keys = new Map();
  let token;
  do {
    const res = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
    );
    for (const o of res.Contents ?? []) keys.set(o.Key, o.Size);
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

async function phaseFiles() {
  const dir = opt('dir');
  const tenantId = opt('tenant');
  if (!dir || !tenantId)
    throw new Error('Uso: archivos --dir <carpeta> --tenant <tenantId> [--aplicar]');
  const rows = await loadSheet();
  const storage = storageClient();
  const existing = await listKeys(storage, `tenants/${tenantId}/warranties/`);

  const jobs = [];
  const missing = [];
  let broken = 0;
  for (const r of rows) {
    const id = stableId(`appsheet-garantia:${clean(r.radicado)}`);
    for (const f of rowFiles(r, id, tenantId)) {
      if (f.broken) {
        broken++;
        continue;
      }
      const path = join(dir, ...f.ref.split('/'));
      if (!existsSync(path)) {
        missing.push(`radicado ${clean(r.radicado)} · ${f.name}: ${f.ref}`);
        continue;
      }
      const size = statSync(path).size;
      if (existing.get(f.key) === size) continue;
      jobs.push({ ...f, path, size });
    }
  }
  const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;
  console.log(
    `Hoja: ${rows.length} filas · por subir: ${jobs.length} (${mb(jobs.reduce((a, j) => a + j.size, 0))}) · ya en R2: ${existing.size} · danados en AppSheet: ${broken} · sin archivo local: ${missing.length}`,
  );
  for (const m of missing) console.log(`  ✗ ${m}`);
  if (!APPLY) {
    console.log('\n(Simulacion: nada subido. Repetir con --aplicar.)');
    return;
  }

  let done = 0;
  let failed = 0;
  const queue = [...jobs].sort((a, b) => a.size - b.size);
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      try {
        await storage.s3.send(
          new PutObjectCommand({
            Bucket: storage.bucket,
            Key: job.key,
            Body: createReadStream(job.path),
            ContentLength: job.size,
            ContentType: job.mime,
            ContentDisposition: contentDisposition(job.fileName),
          }),
        );
        await storage.s3.send(new HeadObjectCommand({ Bucket: storage.bucket, Key: job.key }));
        done++;
        if (done % 50 === 0 || job.size > 5e6) console.log(`  ${done}/${jobs.length} · ${job.ref}`);
      } catch (err) {
        failed++;
        console.error(`  ✗ ${job.ref}: ${err.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  console.log(`\nSubidos ${done}, fallaron ${failed}.`);
  if (failed) process.exit(1);
}

// === Base ===

const strip = (u) => {
  const x = new URL(u);
  x.searchParams.delete('sslmode');
  return x.toString();
};
const sslFor = (url) =>
  /\.railway\.internal$/i.test(new URL(url).hostname) ||
  (process.env.TENANT_DB_SSLMODE ?? 'require') === 'disable'
    ? undefined
    : { rejectUnauthorized: false };
const tenantDbUrl = (u, db) => {
  const x = new URL(u);
  x.pathname = `/${db}`;
  if (process.env.TENANT_DB_HOST) x.host = process.env.TENANT_DB_HOST;
  return strip(x.toString());
};

async function phaseDb() {
  const env = process.env.RAILWAY_ENVIRONMENT_NAME ?? '(local)';
  const controlUrl = strip(process.env.CONTROL_PLANE_DATABASE_URL);
  const control = new pg.Client({ connectionString: controlUrl, ssl: sslFor(controlUrl) });
  await control.connect();
  const { rows: tenants } = await control.query(
    `SELECT id, slug, "dbName" FROM "Tenant" WHERE status='ACTIVE' AND slug = $1`,
    [opt('tenant-slug') ?? 'smart-gadgets'],
  );
  if (tenants.length !== 1) throw new Error('No encontre el tenant smart-gadgets activo.');
  const tenant = tenants[0];
  const { rows: users } = await control.query(
    `SELECT u.id, u.name, u.email FROM "Membership" m JOIN "User" u ON u.id = m."userId" WHERE m."tenantId" = $1`,
    [tenant.id],
  );
  await control.end();

  const rows = await loadSheet();
  const { items, problems } = buildPlan(rows, { tenantId: tenant.id, users });
  console.log(
    `Ambiente: ${env} · tenant ${tenant.slug} (${tenant.id}) · equipo: ${users.length}\n`,
  );
  summarize(items);
  for (const p of problems) console.log(`  ✗ ${p}`);

  // Los archivos tienen que estar ya en R2 (fase "archivos").
  const storage = storageClient();
  const inBucket = await listKeys(storage, `tenants/${tenant.id}/warranties/`);
  const absent = items.flatMap((it) =>
    it.files
      .filter((f) => !f.broken && !inBucket.has(f.key))
      .map((f) => `radicado ${it.radicado} · ${f.ref}`),
  );
  console.log(
    `  En R2       ${items.flatMap((it) => it.files).filter((f) => !f.broken).length - absent.length} de los archivos`,
  );
  for (const a of absent.slice(0, 20)) console.log(`  ✗ falta en R2: ${a}`);

  const dbUrl = tenantDbUrl(process.env.TENANT_DB_ADMIN_URL, tenant.dbName);
  const db = new pg.Client({ connectionString: dbUrl, ssl: sslFor(dbUrl) });
  await db.connect();
  try {
    const { rows: existing } = await db.query(
      `SELECT id, number, serial, "receivedAt", "createdById" FROM "Warranty" ORDER BY number`,
    );
    const imported = existing.filter((w) => w.createdById === IMPORT_ID);
    const own = existing.filter((w) => w.createdById !== IMPORT_ID);

    // Ya importadas y trabajadas en la app: no se rehacen (se perderia ese trabajo).
    let touched = [];
    if (imported.length) {
      const ids = imported.map((w) => w.id);
      const { rows: t } = await db.query(
        `SELECT DISTINCT w.number FROM "Warranty" w
           LEFT JOIN "WarrantyMessage" m ON m."warrantyId" = w.id AND m."authorId" <> $2
           LEFT JOIN "WarrantyEvent" e ON e."warrantyId" = w.id AND e."actorId" <> $2
          WHERE w.id = ANY($1) AND (m.id IS NOT NULL OR e.id IS NOT NULL)`,
        [ids, IMPORT_ID],
      );
      touched = t.map((x) => x.number);
    }

    // La misma garantia ya radicada en la app (mismo equipo, +-30 dias): gana la de la app.
    const skipped = [];
    const keep = items.filter((it) => {
      if (!looksLikeDeviceId(it.serial) || !it.receivedAt) return true;
      const twin = own.find(
        (w) =>
          w.serial === it.serial &&
          Math.abs(w.receivedAt.getTime() - at(it.receivedAt, 12).getTime()) <= 30 * 86_400_000,
      );
      if (twin) skipped.push(`hoja ${it.radicado} = #${twin.number} de la app (${it.serial})`);
      return !twin;
    });
    keep.forEach((it, i) => (it.number = i + 1));
    const total = keep.length;
    const clash = own.filter((w) => w.number <= total);

    console.log(
      `\nEn la base: ${imported.length} importadas antes · ${own.length} radicadas en la app`,
    );
    for (const s of skipped) console.log(`  = ya radicada en la app, no se importa: ${s}`);
    if (clash.length) {
      console.log(
        `  Radicadas en la app con numero <= ${total}: ${clash.map((w) => `#${w.number}`).join(', ')} -> ` +
          (flag('renumerar-existentes')
            ? `pasan a #${total + 1}...#${total + own.length}`
            : 'hay que pasar --renumerar-existentes'),
      );
    }

    // Fotos que se subieron a AppSheet DESPUES de bajar los zips: con
    // --permitir-faltantes se importa igual. Su mensaje ya apunta a la clave
    // fija, asi que aparecen solas en la conversacion cuando la fase
    // "archivos" las suba (sin volver a correr esta fase).
    const pending = keep
      .map((it) => ({
        it,
        n: it.files.filter((f) => !f.broken && !inBucket.has(f.key)).length,
      }))
      .filter((x) => x.n > 0);
    if (pending.length) {
      console.log(
        `  Archivos por subir despues: ${pending
          .map((x) => `#${x.it.number} (hoja ${x.it.radicado}): ${x.n}`)
          .join(' · ')}`,
      );
    }

    const blockers = [];
    if (problems.length) blockers.push('hay filas con errores');
    if (absent.length && !flag('permitir-faltantes'))
      blockers.push(
        `${absent.length} archivos no estan en R2 (correr la fase "archivos" o pasar --permitir-faltantes)`,
      );
    if (touched.length)
      blockers.push(
        `importadas ya trabajadas en la app: ${touched.map((n) => `#${n}`).join(', ')}`,
      );
    if (clash.length && !flag('renumerar-existentes')) blockers.push('choque de radicados');
    if (blockers.length) {
      console.log(`\nNo se puede aplicar: ${blockers.join('; ')}.`);
      process.exitCode = 1;
      return;
    }
    if (!APPLY) {
      console.log('\n(Simulacion: nada escrito. Repetir con --aplicar.)');
      return;
    }

    await db.query('BEGIN');
    if (imported.length) {
      await db.query(`DELETE FROM "Warranty" WHERE "createdById" = $1`, [IMPORT_ID]);
    }
    if (clash.length) {
      // Dos pasos para no chocar con el unique mientras se corren.
      const ordered = [...own].sort((a, b) => a.number - b.number);
      for (const w of ordered)
        await db.query(`UPDATE "Warranty" SET number = -number WHERE id = $1`, [w.id]);
      for (const [i, w] of ordered.entries()) {
        const next = total + 1 + i;
        await db.query(`UPDATE "Warranty" SET number = $2 WHERE id = $1`, [w.id, next]);
        await insertMessage(db, {
          warrantyId: w.id,
          kind: 'system',
          body: `Radicado cambiado de #${String(w.number).padStart(4, '0')} a #${String(next).padStart(4, '0')}: las garantías de la hoja de AppSheet se importaron con los primeros números.`,
          createdAt: new Date(),
        });
      }
    }
    for (const it of keep) await insertWarranty(db, it);
    await db.query('COMMIT');
    console.log(`\n✓ Importadas ${keep.length} garantias (${env}).`);
  } catch (err) {
    await db.query('ROLLBACK').catch(() => null);
    throw err;
  } finally {
    await db.end().catch(() => null);
  }
}

async function insertMessage(db, m) {
  await db.query(
    `INSERT INTO "WarrantyMessage" (id, "warrantyId", kind, body, tag, "attachmentKey", "attachmentMime", "attachmentName", "authorId", "authorName", "createdAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      randomId(),
      m.warrantyId,
      m.kind,
      m.body ?? null,
      m.tag ?? null,
      m.key ?? null,
      m.mime ?? null,
      m.name ?? null,
      IMPORT_ID,
      IMPORT_NAME,
      m.createdAt,
    ],
  );
}
async function insertEvent(db, e) {
  await db.query(
    `INSERT INTO "WarrantyEvent" (id, "warrantyId", type, "fromStatus", "toStatus", note, data, "actorId", "actorName", "createdAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      randomId(),
      e.warrantyId,
      e.type,
      e.fromStatus ?? null,
      e.toStatus ?? null,
      e.note ?? null,
      e.data ? JSON.stringify(e.data) : null,
      IMPORT_ID,
      IMPORT_NAME,
      e.createdAt,
    ],
  );
}

async function insertWarranty(db, it) {
  // Horas fijas para que la linea de tiempo quede en orden dentro del mismo dia.
  const createdAt = at(it.receivedAt, 12);
  const sentAt = it.supplierSentAt ? at(it.supplierSentAt, 15) : null;
  const closedAt = it.closedDay ? at(it.closedDay, 22) : null;
  const updatedAt = closedAt ?? sentAt ?? createdAt;
  const label = `#${String(it.number).padStart(4, '0')}`;

  await db.query(
    `INSERT INTO "Warranty" (id, number, status, resolution, "receivedAt", store, "customerName", "customerDocument",
       "customerPhone", "customerEmail", city, "deviceType", brand, model, serial, "purchaseDate", "invoiceNumber",
       "physicalCondition", reason, accessories, comments, "assigneeId", "assigneeName", supplier, "supplierSentAt",
       "closureNote", "closedAt", "createdById", "createdByName", "createdAt", "updatedAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31)`,
    [
      it.id,
      it.number,
      it.status,
      it.resolution,
      at(it.receivedAt, 12),
      it.store,
      it.customerName,
      it.customerDocument,
      it.customerPhone,
      it.customerEmail,
      it.city,
      it.deviceType,
      it.brand,
      it.model,
      it.serial,
      it.purchaseDate ? at(it.purchaseDate, 12) : null,
      it.invoiceNumber,
      it.physicalCondition,
      it.reason,
      it.accessories,
      it.comments,
      it.assignee?.id ?? null,
      it.assignee?.name ?? null,
      it.supplier,
      it.supplierSentAt ? at(it.supplierSentAt, 12) : null,
      it.closureNote,
      closedAt,
      IMPORT_ID,
      IMPORT_NAME,
      createdAt,
      updatedAt,
    ],
  );

  await insertEvent(db, { warrantyId: it.id, type: 'created', toStatus: 'received', createdAt });
  await insertMessage(db, {
    warrantyId: it.id,
    kind: 'system',
    body:
      `Garantía ${label} recibida en ${it.store}` +
      (it.assignee ? ` · seguimiento: ${it.assignee.name}` : '') +
      `. Importada de la hoja de AppSheet (radicado ${it.radicado}).`,
    createdAt,
  });

  let step = 0;
  const filesFor = async (tag, when) => {
    for (const f of it.files.filter((x) => x.tag === tag)) {
      step++;
      if (f.broken) {
        await insertMessage(db, {
          warrantyId: it.id,
          kind: 'system',
          body: `${f.name}: AppSheet no lo guardó bien y no se pudo recuperar.`,
          createdAt: new Date(when.getTime() + step * 1000),
        });
        continue;
      }
      await insertMessage(db, {
        warrantyId: it.id,
        kind: 'file',
        tag,
        key: f.key,
        mime: f.mime,
        name: f.fileName,
        createdAt: new Date(when.getTime() + step * 1000),
      });
    }
  };
  await filesFor('recepcion', createdAt);

  let from = 'received';
  if (sentAt) {
    await insertEvent(db, {
      warrantyId: it.id,
      type: 'status',
      fromStatus: 'received',
      toStatus: 'at_supplier',
      data: { supplier: it.supplier },
      createdAt: sentAt,
    });
    await insertMessage(db, {
      warrantyId: it.id,
      kind: 'system',
      body: `Enviada al proveedor ${it.supplier ?? '(sin proveedor en la hoja)'} (${shortDate(it.supplierSentAt)}).`,
      createdAt: sentAt,
    });
    await filesFor('proveedor', sentAt);
    from = 'at_supplier';
  } else {
    // Soporte de entrega sin fecha de entrega: igual se conserva.
    await filesFor('proveedor', createdAt);
  }

  if (it.status === 'closed') {
    await insertEvent(db, {
      warrantyId: it.id,
      type: 'status',
      fromStatus: from,
      toStatus: 'closed',
      note: it.closureNote,
      data: { resolution: it.resolution },
      createdAt: closedAt,
    });
    await insertMessage(db, {
      warrantyId: it.id,
      kind: 'system',
      body: `Cerrada · ${resolutionLabel(it.resolution)}.\n${it.closureNote}`,
      createdAt: closedAt,
    });
    await filesFor('cierre', closedAt);
  } else {
    await filesFor('cierre', updatedAt);
    if (it.openNote) {
      await insertMessage(db, {
        warrantyId: it.id,
        kind: 'system',
        body: `Estado en la hoja: ${it.openNote}`,
        createdAt: new Date(updatedAt.getTime() + 60_000),
      });
    }
  }
}

// === Plan sin base (para revisar el mapeo en local) ===

async function phasePlan() {
  const rows = await loadSheet();
  const users = opt('usuarios') ? JSON.parse(readFileSync(opt('usuarios'), 'utf8')) : [];
  const { items, problems } = buildPlan(rows, { tenantId: opt('tenant') ?? 'TENANT', users });
  summarize(items);
  for (const p of problems) console.log(`  ✗ ${p}`);
  if (flag('detalle')) {
    for (const it of items.filter((x) => x.status === 'closed')) {
      console.log(
        `#${it.number} ${resolutionLabel(it.resolution).padEnd(22)} ${it.closureNote.slice(0, 90)}`,
      );
    }
  }
}

const phases = { archivos: phaseFiles, base: phaseDb, plan: phasePlan };
if (!phases[phase]) {
  console.error('Uso: import-warranties-appsheet.mjs <archivos|base|plan> [--aplicar] ...');
  process.exit(1);
}
phases[phase]().catch((err) => {
  console.error(err);
  process.exit(1);
});
