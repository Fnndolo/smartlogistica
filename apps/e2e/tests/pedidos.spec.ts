import { API_URL, abrir, expect, test, visible } from './base.ts';

const drawerOf = (page: import('@playwright/test').Page) => page.locator('aside[role="dialog"]');

test('la lista de pedidos carga y no se desborda a lo ancho', async ({ page }) => {
  await abrir(page, '/orders');
  for (const name of ['Laura Gómez', 'Andrés Rojas', 'Camila Pérez']) {
    await expect(visible(page.getByText(name))).toBeVisible();
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, 'scroll horizontal en la pagina').toBeLessThanOrEqual(1);
});

test('navegación: barra inferior en celular, lateral en escritorio', async ({ page, isMobile }) => {
  await abrir(page, '/orders');
  const bottomNav = page.getByRole('navigation', { name: 'Navegacion principal' });
  if (isMobile) await expect(bottomNav).toBeVisible();
  else await expect(bottomNav).toBeHidden();
});

test('el buscador de la vista filtra los pedidos', async ({ page }) => {
  await abrir(page, '/orders');
  await visible(page.getByRole('textbox', { name: 'Buscar pedidos' })).fill('Rojas');
  await expect(page).toHaveURL(/[?&]q=Rojas/);
  await expect(visible(page.getByText('Andrés Rojas'))).toBeVisible();
  await expect(page.getByText('Laura Gómez').filter({ visible: true })).toHaveCount(0);
});

test('abrir un pedido muestra su conversación; Escape o Atrás lo cierran', async ({
  page,
  isMobile,
}) => {
  await abrir(page, '/orders');
  await visible(page.getByText('Laura Gómez')).click();
  const drawer = drawerOf(page);
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText('Hola, ¿ya está lista la factura?')).toBeVisible();

  // En el celular se cierra con el boton Atras del sistema; en escritorio, con Escape.
  if (isMobile) await page.goBack();
  else await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL(/\/orders$/);
  await expect(visible(page.getByText('Laura Gómez'))).toBeVisible();
});

test('chat del pedido: Shift+Enter hace salto de línea, Enter envía y las tildes llegan', async ({
  page,
  request,
}, testInfo) => {
  const unique = `Prueba ${testInfo.project.name} ${Date.now()}`;
  const text = `Línea uno: ñandú y canción\n${unique}`;

  await abrir(page, '/orders');
  await visible(page.getByText('Camila Pérez')).click();
  const drawer = drawerOf(page);
  const box = drawer.getByPlaceholder(/^(Escribe un mensaje|Mensaje)$/);
  await box.click();
  await page.keyboard.type('Línea uno: ñandú y canción');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type(unique);
  await expect(box).toHaveValue(text);

  await page.keyboard.press('Enter');
  await expect(box).toHaveValue('');
  await expect(drawer.getByText(unique)).toBeVisible();

  const sent = (await (await request.get(`${API_URL}/__e2e/sent`)).json()) as unknown[];
  expect(sent).toContainEqual({ orderId: 'o-1003', body: text });
});

test('Chats: la bandeja abre la conversación del pedido', async ({ page }) => {
  await abrir(page, '/chats');
  await visible(page.getByText('Laura Gómez')).click();
  await expect(drawerOf(page).getByText('Ya casi, la subo en un momento')).toBeVisible();
});
