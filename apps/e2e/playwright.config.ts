import path from 'node:path';

import { defineConfig, devices } from '@playwright/test';

import { SESSION_COOKIE, SESSION_VALUE } from './mock-api/fixtures.ts';

/**
 * Pruebas de punta a punta en los motores de los navegadores que usa el equipo:
 * Chromium (Chrome, Edge, Opera), Firefox y WebKit (el motor de Safari en Mac y
 * de TODOS los navegadores del iPhone), en escritorio y celular.
 *
 * Corren contra el build de PRODUCCION del web (next build + next start) y un
 * API simulado (mock-api/server.ts): no tocan ninguna base de datos ni el
 * entorno de pruebas, y no necesitan usuario.
 */
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 3910);
const API_PORT = Number(process.env.MOCK_API_PORT ?? 3911);
const HOST = '127.0.0.1';
const baseURL = `http://${HOST}:${WEB_PORT}`;
const apiURL = `http://${HOST}:${API_PORT}`;
const CI = Boolean(process.env.CI);

// El web hornea la direccion del API en el build (rewrites de next.config), asi
// que se construye apuntando al simulado. E2E_SIN_BUILD=1 reusa el build
// anterior (solo si se hizo con este mismo API_INTERNAL_URL).
// Se llama a tsc y next directo (no a pnpm): funciona igual con pnpm global o
// con corepack, y en Windows, Mac o Linux.
const WEB_DIR = path.resolve(import.meta.dirname, '../web');
const tsc = 'node ../../packages/shared/node_modules/typescript/bin/tsc -p ../../packages/shared/tsconfig.json';
const next = 'node node_modules/next/dist/bin/next';
const build = process.env.E2E_SIN_BUILD ? '' : `${tsc} && ${next} build && `;

/** Sesion lista para las pruebas que no son del login (el API simulado la acepta). */
export const LOGGED_IN = {
  cookies: [
    {
      name: SESSION_COOKIE,
      value: SESSION_VALUE,
      domain: HOST,
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: 'Lax' as const,
    },
  ],
  origins: [],
};

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  // Todos los navegadores le piden al mismo `next start`; con mas de 4 a la vez
  // el servidor se satura (JS de 5-14 s) y las fallas son de la maquina, no de
  // la app. Se puede subir con --workers en una maquina mas grande.
  workers: 4,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  timeout: 30_000,
  expect: { timeout: 7_000 },
  use: {
    baseURL,
    locale: 'es-CO',
    timezoneId: 'America/Bogota',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    storageState: LOGGED_IN,
  },
  metadata: { apiURL },
  projects: [
    { name: 'calentar', testMatch: /calentar\.setup\.ts/ },
    { name: 'chrome', use: { ...devices['Desktop Chrome'] }, dependencies: ['calentar'] },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] }, dependencies: ['calentar'] },
    { name: 'safari', use: { ...devices['Desktop Safari'] }, dependencies: ['calentar'] },
    { name: 'android', use: { ...devices['Pixel 7'] }, dependencies: ['calentar'] },
    { name: 'iphone', use: { ...devices['iPhone 15'] }, dependencies: ['calentar'] },
  ],
  webServer: [
    {
      command: 'node mock-api/server.ts',
      url: `${apiURL}/health`,
      env: { MOCK_API_PORT: String(API_PORT) },
      reuseExistingServer: !CI,
      stdout: 'pipe',
      timeout: 20_000,
    },
    {
      command: `${build}${next} start -H ${HOST} -p ${WEB_PORT}`,
      url: `${baseURL}/login`,
      // TZ=UTC como el servidor de produccion: si algo se pinta con la hora del
      // servidor y luego con la del navegador, salta el aviso de hidratacion.
      env: { API_INTERNAL_URL: apiURL, NEXT_TELEMETRY_DISABLED: '1', TZ: process.env.E2E_TZ ?? 'UTC' },
      reuseExistingServer: !CI,
      // El build de produccion tarda un par de minutos.
      timeout: 6 * 60_000,
      cwd: WEB_DIR,
    },
  ],
});
