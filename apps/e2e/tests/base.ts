import { expect, test as base, type Locator, type Page } from '@playwright/test';

export { expect };

/** Direccion del API simulado (para preguntarle que recibio). */
export const API_URL = `http://127.0.0.1:${process.env.MOCK_API_PORT ?? 3911}`;

/**
 * Toda prueba falla si la pagina tira un error sin capturar o si React avisa
 * que el HTML del servidor no coincide con el del navegador (hidratacion): son
 * los fallos que dependen del navegador y que un usuario no reporta con
 * precision ("se puso en blanco", "se ve raro").
 */
export const test = base.extend<{ pageProblems: string[] }>({
  pageProblems: [
    async ({ page }, use) => {
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`error: ${e.message}`));
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /hydrat/i.test(msg.text())) {
          problems.push(`hidratacion: ${msg.text().slice(0, 300)}`);
        }
      });
      await use(problems);
      expect(problems, 'errores en la pagina').toEqual([]);
    },
    { auto: true },
  ],
});

/** El elemento VISIBLE (la tabla de escritorio y las tarjetas del celular conviven en el DOM). */
export const visible = (l: Locator) => l.filter({ visible: true }).first();

/**
 * Abre una pantalla del panel y espera a que React la haya HIDRATADO (la
 * primera consulta del cliente es /v1/auth/me). Antes de eso la lista ya se ve
 * pero los clics no hacen nada todavia: un clic tan rapido se pierde.
 *
 * domcontentloaded y no `load`: las conexiones en vivo (SSE) no terminan nunca
 * y, en HTTP/1.1, pueden dejar recursos de la pagina esperando turno.
 */
export async function abrir(page: Page, path: string): Promise<void> {
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/v1/auth/me'),
    page.goto(path, { waitUntil: 'domcontentloaded' }),
  ]);
}
