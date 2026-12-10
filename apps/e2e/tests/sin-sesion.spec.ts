import { E2E_EMAIL, E2E_PASSWORD } from '../mock-api/fixtures.ts';
import { expect, test, visible } from './base.ts';

test.use({ storageState: { cookies: [], origins: [] } });

test('sin sesión, Pedidos lleva al login y vuelve ahí al entrar', async ({ page }) => {
  await page.goto('/orders');
  await expect(page).toHaveURL(/\/login\?next=%2Forders$/);

  await page.getByLabel('Correo electronico').fill(E2E_EMAIL);
  await page.getByLabel('Contrasena').fill('clave-equivocada');
  await page.getByRole('button', { name: 'Iniciar sesion' }).click();
  await expect(page.getByText('Correo o contraseña incorrectos')).toBeVisible();

  await page.getByLabel('Contrasena').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Iniciar sesion' }).click();
  await expect(page).toHaveURL(/\/orders$/);
  await expect(visible(page.getByText('Laura Gómez'))).toBeVisible();
});

// Con red lenta (celular, 3G) el formulario se ve antes de que llegue el
// JavaScript, y la gente escribe (o el navegador autocompleta) en ese rato.
test('lo escrito antes de que cargue la página no se borra', async ({ page }) => {
  let soltarJS!: () => void;
  const jsRetenido = new Promise<void>((r) => (soltarJS = r));
  await page.route('**/_next/static/chunks/**', async (route) => {
    await jsRetenido;
    await route.continue();
  });
  await page.goto('/login?next=%2Forders', { waitUntil: 'domcontentloaded' });

  const correo = page.getByLabel('Correo electronico');
  const clave = page.getByLabel('Contrasena');
  await correo.fill(E2E_EMAIL);
  await clave.fill(E2E_PASSWORD);

  soltarJS();
  // React marca cada nodo al hidratarlo; luego dos cuadros para que termine de
  // montar el formulario (ahi es donde antes se vaciaban los campos).
  await page.waitForFunction(() => {
    const form = document.querySelector('form');
    return !!form && Object.keys(form).some((k) => k.startsWith('__reactProps'));
  });
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );

  await expect(correo).toHaveValue(E2E_EMAIL);
  await expect(clave).toHaveValue(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Iniciar sesion' }).click();
  await expect(page).toHaveURL(/\/orders$/);
});

test('si se envía antes de que cargue el JS, la contraseña no queda en la URL', async ({ page }) => {
  await page.route('**/_next/static/chunks/**', (route) => route.abort()); // el JS nunca llega
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Correo electronico').fill(E2E_EMAIL);
  await page.getByLabel('Contrasena').fill(E2E_PASSWORD);

  const [envio] = await Promise.all([
    page.waitForRequest((r) => r.isNavigationRequest()),
    page.getByRole('button', { name: 'Iniciar sesion' }).click(),
  ]);
  // El envio nativo va por POST: ni el historial, ni los registros del
  // servidor, ni la barra de direcciones ven la contraseña.
  expect(envio.method()).toBe('POST');
  expect(new URL(envio.url()).search).toBe('');
});

test('se puede instalar como app: manifest, íconos y service worker', async ({ page, request }) => {
  await page.goto('/login');

  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(href).toBeTruthy();
  const manifest = (await (await request.get(href!)).json()) as {
    display: string;
    start_url: string;
    icons: { src: string; purpose?: string }[];
  };
  expect(manifest.display).toBe('standalone');
  expect(manifest.icons.some((i) => i.purpose === 'maskable')).toBe(true); // icono adaptable de Android
  for (const icon of manifest.icons) {
    expect((await request.get(icon.src)).status(), icon.src).toBe(200);
  }

  const viewport = await page.locator('meta[name="viewport"]').getAttribute('content');
  expect(viewport).toContain('viewport-fit=cover'); // respeta el notch del iPhone

  // El navegador registra el service worker (sin el, no se puede instalar).
  const registered = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return 'sin soporte';
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((r) => setTimeout(() => r(null), 10_000)),
    ]);
    return reg?.active ? 'activo' : 'no se activo';
  });
  expect(registered).toBe('activo');
});
