import { SESSION_COOKIE, SESSION_VALUE } from '../mock-api/fixtures.ts';
import { expect, test as setup } from '@playwright/test';

/**
 * Primera visita a cada pantalla antes de las pruebas. Recien arrancado, el
 * servidor carga sus modulos con la primera peticion de cada ruta; si esa
 * primera vez coincide con ocho navegadores abriendo a la vez, las primeras
 * pruebas fallan por tiempo, no por la app.
 */
setup('calentar el servidor', async ({ request }) => {
  const headers = { cookie: `${SESSION_COOKIE}=${SESSION_VALUE}` };
  for (const path of ['/login', '/orders', '/orders/facturados', '/chats']) {
    const res = await request.get(path, { headers });
    expect(res.status(), path).toBeLessThan(500);
  }
});
