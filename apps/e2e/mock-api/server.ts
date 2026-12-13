/**
 * API SIMULADO para las pruebas de punta a punta. El web de produccion (next
 * build + next start) se arranca apuntando aqui con API_INTERNAL_URL, asi que el
 * navegador recorre las pantallas reales sin tocar ninguna base de datos ni el
 * entorno de pruebas.
 *
 * Solo responde lo que usan las pantallas cubiertas por las pruebas (login,
 * pedidos, conversacion del pedido, chats). Lo demas devuelve 404 y queda
 * anotado en la consola, para saber que falta si una prueba nueva lo necesita.
 *
 * Correr suelto (para mirar el web a mano): `pnpm --filter @smartlogistica/e2e mock-api`.
 * Requiere Node 22.18+ (corre TypeScript directo).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  DEFAULT_GUIDE_MODULE,
  DEFAULT_PLATFORMS,
  DEFAULT_VTEX_FEES,
  createOrderMessageSchema,
  ordersPulseSchema,
  type OrderMessage,
} from '@smartlogistica/shared';

import {
  E2E_EMAIL,
  E2E_PASSWORD,
  MEMBERS,
  ME,
  ORDERS,
  SESSION_COOKIE,
  SESSION_VALUE,
  WAREHOUSES,
  chatInbox,
  detailOf,
  initialMessages,
  matches,
  mentions,
  message,
  searchResults,
} from './fixtures.ts';

const PORT = Number(process.env.MOCK_API_PORT ?? 3911);
/**
 * Demora (ms) para las consultas que hace el SERVIDOR del web al pintar una
 * pagina (no las del navegador): simula una red o un API lentos, en los que la
 * lista llega despues de que el resto de la pagina ya cobro vida.
 */
let ssrDelayMs = Number(process.env.MOCK_SSR_DELAY_MS ?? 0);
const fromWebServer = (req: IncomingMessage) => !/Mozilla/.test(req.headers['user-agent'] ?? '');

let messages = initialMessages();
/** Mensajes recibidos por POST, para que las pruebas confirmen lo que se envio. */
const sent: { orderId: string; body: string }[] = [];
const unknownRoutes = new Set<string>();
const streams = new Set<ServerResponse>();

function json(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function hasSession(req: IncomingMessage): boolean {
  const cookie = req.headers.cookie ?? '';
  return cookie.split(/;\s*/).includes(`${SESSION_COOKIE}=${SESSION_VALUE}`);
}

function openStream(req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const ping = () => res.write(`event: ping\ndata: {"t":${Date.now()}}\n\n`);
  ping();
  const timer = setInterval(ping, 20_000);
  streams.add(res);
  req.on('close', () => {
    clearInterval(timer);
    streams.delete(res);
  });
}

/** Avisa a los navegadores conectados que cambio un pedido (como hace el API real). */
function broadcast(event: Record<string, unknown>) {
  for (const s of streams) s.write(`data: ${JSON.stringify(event)}\n\n`);
}

type Handler = (ctx: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: string[];
}) => unknown | Promise<unknown>;

const routes: [method: string, pattern: RegExp, handler: Handler][] = [
  // ---- Herramientas de la prueba (no existen en el API real) ----
  ['GET', /^\/__e2e\/sent$/, ({ res }) => json(res, 200, sent)],
  ['GET', /^\/__e2e\/unknown$/, ({ res }) => json(res, 200, [...unknownRoutes])],
  [
    'POST',
    /^\/__e2e\/reset$/,
    ({ res }) => {
      messages = initialMessages();
      sent.length = 0;
      json(res, 200, { ok: true });
    },
  ],
  [
    'POST',
    /^\/__e2e\/ssr-delay$/,
    ({ res, url }) => {
      ssrDelayMs = Number(url.searchParams.get('ms') ?? 0);
      json(res, 200, { ssrDelayMs });
    },
  ],
  ['GET', /^\/health$/, ({ res }) => json(res, 200, { ok: true })],

  // ---- Sesion ----
  [
    'POST',
    /^\/v1\/auth\/login$/,
    async ({ req, res }) => {
      const body = (await readBody(req)) as { email?: string; password?: string };
      if (body.email?.trim().toLowerCase() !== E2E_EMAIL || body.password !== E2E_PASSWORD) {
        return json(res, 401, { statusCode: 401, message: 'Correo o contraseña incorrectos' });
      }
      json(res, 200, ME, {
        'set-cookie': `${SESSION_COOKIE}=${SESSION_VALUE}; Path=/; HttpOnly; SameSite=Lax`,
      });
    },
  ],
  [
    'POST',
    /^\/v1\/auth\/logout$/,
    ({ res }) =>
      json(res, 200, { ok: true }, { 'set-cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0` }),
  ],
  ['GET', /^\/v1\/auth\/me$/, ({ res }) => json(res, 200, ME)],

  // ---- Catalogos ----
  ['GET', /^\/v1\/warehouses$/, ({ res }) => json(res, 200, WAREHOUSES)],
  ['GET', /^\/v1\/members$/, ({ res }) => json(res, 200, MEMBERS)],
  ['GET', /^\/v1\/platforms$/, ({ res }) => json(res, 200, DEFAULT_PLATFORMS)],
  ['GET', /^\/v1\/guide-module$/, ({ res }) => json(res, 200, DEFAULT_GUIDE_MODULE)],
  ['GET', /^\/v1\/vtex-fees$/, ({ res }) => json(res, 200, DEFAULT_VTEX_FEES)],
  ['GET', /^\/v1\/push\/vapid-key$/, ({ res }) => json(res, 200, { key: '' })],

  // ---- Pedidos (rutas literales antes que /:id, como en el API) ----
  ['GET', /^\/v1\/orders\/stream$/, ({ req, res }) => openStream(req, res)],
  [
    'GET',
    /^\/v1\/orders\/stats$/,
    ({ res }) => json(res, 200, { readyForHandling: ORDERS.filter((o) => o.warehouseId).length }),
  ],
  ['GET', /^\/v1\/orders\/accounts$/, ({ res }) => json(res, 200, [])],
  [
    'GET',
    /^\/v1\/orders\/pulse$/,
    ({ res, url }) => {
      const scope = url.searchParams.get('scope') ?? 'general';
      json(
        res,
        200,
        ordersPulseSchema.parse({ scope, a: 3, b: 2, c: 0, d: 1, deltaToday: scope === 'general' ? 1 : null }),
      );
    },
  ],
  ['GET', /^\/v1\/orders\/chats$/, ({ res }) => json(res, 200, chatInbox(messages))],
  ['GET', /^\/v1\/orders\/mentions$/, ({ res }) => json(res, 200, mentions(messages))],
  [
    'GET',
    /^\/v1\/orders\/search$/,
    ({ res, url }) => json(res, 200, searchResults(url.searchParams.get('q') ?? '')),
  ],
  [
    'GET',
    /^\/v1\/orders$/,
    ({ res, url }) => {
      const q = url.searchParams.get('q') ?? '';
      const items = ORDERS.filter((o) => matches(o, q));
      json(res, 200, { items, total: items.length, page: 1, limit: 50, totalPages: 1 });
    },
  ],
  [
    'GET',
    /^\/v1\/orders\/([^/]+)$/,
    ({ res, params }) => {
      const o = ORDERS.find((x) => x.id === params[0]);
      if (!o) return json(res, 404, { statusCode: 404, message: 'Pedido no encontrado' });
      json(res, 200, detailOf(o));
    },
  ],
  [
    'GET',
    /^\/v1\/orders\/([^/]+)\/messages$/,
    ({ res, params }) => json(res, 200, messages.get(params[0] ?? '') ?? []),
  ],
  [
    'POST',
    /^\/v1\/orders\/([^/]+)\/messages$/,
    async ({ req, res, params }) => {
      const orderId = params[0] ?? '';
      const parsed = createOrderMessageSchema.safeParse(await readBody(req));
      if (!parsed.success) {
        return json(res, 400, { statusCode: 400, message: parsed.error.issues[0]?.message });
      }
      const m: OrderMessage = message({
        orderId,
        authorId: ME.id,
        authorName: ME.name ?? 'Prueba E2E',
        body: parsed.data.body,
        mentions: parsed.data.mentions,
        replyToId: parsed.data.replyToId ?? null,
      });
      messages.set(orderId, [...(messages.get(orderId) ?? []), m]);
      sent.push({ orderId, body: parsed.data.body });
      json(res, 201, m);
      broadcast({ kind: 'order.message', orderId, messageId: m.id, authorId: ME.id });
    },
  ],
  ['GET', /^\/v1\/orders\/([^/]+)\/events$/, ({ res }) => json(res, 200, [])],
  [
    'POST',
    /^\/v1\/orders\/([^/]+)\/typing$/,
    ({ res }) => {
      res.writeHead(204);
      res.end();
    },
  ],
];

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const method = req.method ?? 'GET';
  try {
    const isPublic = url.pathname.startsWith('/__e2e/') || url.pathname === '/health' || url.pathname === '/v1/auth/login';
    if (!isPublic && !hasSession(req)) {
      return json(res, 401, { statusCode: 401, message: 'No autenticado' });
    }
    if (ssrDelayMs > 0 && !isPublic && fromWebServer(req)) {
      await new Promise((r) => setTimeout(r, ssrDelayMs));
    }
    for (const [m, pattern, handler] of routes) {
      if (m !== method) continue;
      const match = pattern.exec(url.pathname);
      if (match) return await handler({ req, res, url, params: match.slice(1) });
    }
    const key = `${method} ${url.pathname.replace(/\/o-\d+/g, '/:id')}`;
    if (!unknownRoutes.has(key)) {
      unknownRoutes.add(key);
      console.warn(`[mock-api] sin simular: ${key}`);
    }
    json(res, 404, { statusCode: 404, message: 'mock-api: ruta no simulada' });
  } catch (err) {
    console.error('[mock-api] error', err);
    if (!res.headersSent) json(res, 500, { statusCode: 500, message: 'mock-api: error interno' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-api] escuchando en http://127.0.0.1:${PORT}`);
});

const shutdown = () => {
  for (const s of streams) s.end();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
