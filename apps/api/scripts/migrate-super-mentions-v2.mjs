/**
 * Migracion aditiva: SUPER MENCION INDIVIDUAL y desde garantias.
 *  - "SuperMentionAlert"."scope": 'all' (@todos, lo de siempre) | 'personal'
 *    (📢@Nombre: la alerta va solo a esa persona).
 *  - "warrantyId" + "orderId" opcional: la alerta puede venir de la
 *    conversacion de una garantia. La llave foranea a "Warranty" solo se crea
 *    si esa tabla ya existe (migrate-warranties.mjs tambien la crea: da igual
 *    cual corra primero).
 * Idempotente: se puede correr varias veces.
 *
 * Correr desde apps/api:  node --env-file=.env.local scripts/migrate-super-mentions-v2.mjs
 * En un servicio de Railway (sin .env.local): node scripts/migrate-super-mentions-v2.mjs
 */
import pg from 'pg';

const { Client } = pg;
const strip = (u) => {
  try {
    const x = new URL(u);
    x.searchParams.delete('sslmode');
    return x.toString();
  } catch {
    return u;
  }
};
/** Igual que el API: por la red privada de Railway no hay TLS que negociar. */
const ssl = (url) => {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    /* url invalida: se decide por la variable */
  }
  if (/\.railway\.internal$/i.test(host)) return undefined;
  return (process.env.TENANT_DB_SSLMODE ?? 'require') === 'disable'
    ? undefined
    : { rejectUnauthorized: false };
};
/**
 * Base admin del tenant. Si el ambiente fija TENANT_DB_HOST (pruebas), la base
 * sale SOLO de ese host: la copia guarda el de produccion y no se debe tocar.
 */
const adminDb = (u, db) => {
  const x = new URL(u);
  x.pathname = `/${db}`;
  if (process.env.TENANT_DB_HOST) x.host = process.env.TENANT_DB_HOST;
  return x.toString();
};

const DDL = `
ALTER TABLE "SuperMentionAlert" ADD COLUMN IF NOT EXISTS "scope" TEXT NOT NULL DEFAULT 'all';
ALTER TABLE "SuperMentionAlert" ADD COLUMN IF NOT EXISTS "warrantyId" TEXT;
ALTER TABLE "SuperMentionAlert" ALTER COLUMN "orderId" DROP NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'Warranty')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SuperMentionAlert_warrantyId_fkey') THEN
    ALTER TABLE "SuperMentionAlert" ADD CONSTRAINT "SuperMentionAlert_warrantyId_fkey"
      FOREIGN KEY ("warrantyId") REFERENCES "Warranty"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
`;

async function main() {
  const controlUrl = strip(process.env.CONTROL_PLANE_DATABASE_URL);
  const control = new Client({ connectionString: controlUrl, ssl: ssl(controlUrl) });
  await control.connect();
  const { rows: tenants } = await control.query(
    `SELECT slug, "dbName", "dbRole" FROM "Tenant" WHERE status='ACTIVE' ORDER BY "createdAt" ASC`,
  );
  await control.end();

  console.log(`Super menciones v2 en ${tenants.length} tenant(s)...\n`);
  for (const t of tenants) {
    const dbUrl = strip(adminDb(process.env.TENANT_DB_ADMIN_URL, t.dbName));
    const db = new Client({ connectionString: dbUrl, ssl: ssl(dbUrl) });
    try {
      await db.connect();
      await db.query(DDL);
      const { rows } = await db.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'SuperMentionAlert' AND column_name IN ('scope', 'warrantyId')`,
      );
      console.log(`  ✓ ${t.slug} — columnas: ${rows.map((r) => r.column_name).join(', ')}`);
    } catch (err) {
      console.error(`  ✗ ${t.slug}: ${err.message}`);
    } finally {
      await db.end().catch(() => null);
    }
  }
  console.log('\nListo.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
