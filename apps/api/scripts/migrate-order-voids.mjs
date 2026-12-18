/**
 * ANULADOS: la marca de venta anulada en Order (y la anulacion real en Alegra).
 *
 *   voidRequestedAt / voidRequestedById / voidRequestedByName / voidReason
 *     -> quien factura MARCO el pedido como anulado y por que (no toca Alegra).
 *   alegraVoidedAt / alegraVoidedById / alegraVoidedByName
 *     -> contabilidad lo anulo DE VERDAD en Alegra (factura + pagos).
 *   alegraVoidError -> el ultimo intento fallido (se limpia al lograrlo).
 *
 * Columnas propias, fuera de `status`: ese campo lo pisa la sincronizacion de
 * VTEX (mismo motivo que packedAt).
 *
 * ADITIVA: columnas que admiten null, nada que rellenar. Se corre ANTES de
 * desplegar el codigo que las lee.
 *
 *   node --env-file=.env.local scripts/migrate-order-voids.mjs           -> SECO
 *   node --env-file=.env.local scripts/migrate-order-voids.mjs --apply
 * Dentro del contenedor (Railway): node apps/api/scripts/migrate-order-voids.mjs --apply
 */
import pg from 'pg';

const { Client } = pg;
const stripSsl = (u) => {
  const x = new URL(u);
  x.searchParams.delete('sslmode');
  return x.toString();
};
const sslFor = (url) =>
  /\.railway\.internal$/i.test(new URL(url).hostname) ||
  (process.env.TENANT_DB_SSLMODE ?? 'require') === 'disable'
    ? undefined
    : { rejectUnauthorized: false };
const tenantDb = (u, db) => {
  const x = new URL(u);
  x.pathname = `/${db}`;
  if (process.env.TENANT_DB_HOST) x.host = process.env.TENANT_DB_HOST;
  return stripSsl(x.toString());
};

const COLUMNAS = [
  ['voidRequestedAt', 'TIMESTAMP(3)'],
  ['voidRequestedById', 'TEXT'],
  ['voidRequestedByName', 'TEXT'],
  ['voidReason', 'TEXT'],
  ['alegraVoidedAt', 'TIMESTAMP(3)'],
  ['alegraVoidedById', 'TEXT'],
  ['alegraVoidedByName', 'TEXT'],
  ['alegraVoidError', 'TEXT'],
];

async function main() {
  const apply = process.argv.includes('--apply');
  const controlUrl = stripSsl(process.env.CONTROL_PLANE_DATABASE_URL);
  const control = new Client({ connectionString: controlUrl, ssl: sslFor(controlUrl) });
  await control.connect();
  const tenants = (
    await control.query(
      `SELECT slug, "dbName" FROM "Tenant" WHERE status='ACTIVE' ORDER BY "createdAt" ASC`,
    )
  ).rows;
  await control.end();
  console.log(`Ambiente: ${process.env.RAILWAY_ENVIRONMENT_NAME ?? '(local)'}`);

  for (const t of tenants) {
    console.log(`\n=== ${t.slug} ===`);
    const url = tenantDb(process.env.TENANT_DB_ADMIN_URL, t.dbName);
    const db = new Client({ connectionString: url, ssl: sslFor(url) });
    await db.connect();
    for (const [col, tipo] of COLUMNAS) {
      const hay =
        (
          await db.query(
            `SELECT 1 FROM information_schema.columns WHERE table_name='Order' AND column_name=$1`,
            [col],
          )
        ).rowCount > 0;
      if (hay) {
        console.log(`  ${col}: ya existe`);
        continue;
      }
      if (!apply) {
        console.log(`  ${col}: se crearia (${tipo})`);
        continue;
      }
      await db.query(`ALTER TABLE "Order" ADD COLUMN "${col}" ${tipo}`);
      console.log(`  + ${col} creada`);
    }
    if (apply) {
      // CONCURRENTLY: la tabla de pedidos se lee sin parar y un indice normal
      // la bloquearia mientras se construye.
      await db.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Order_voidRequestedAt_idx" ON "Order" ("voidRequestedAt")`,
      );
      console.log('  + indice listo');
    } else {
      console.log('  SECO — usa --apply para escribir.');
    }
    await db.end();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
