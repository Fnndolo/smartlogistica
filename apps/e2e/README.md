# Pruebas de punta a punta (multinavegador)

Recorren las pantallas reales del web en los tres motores que usa el equipo, en escritorio y celular:

| Proyecto | Motor | Cubre |
|---|---|---|
| `chrome` | Chromium | Chrome, Edge y Opera en Windows y Mac |
| `firefox` | Firefox | Firefox |
| `safari` | WebKit | Safari en Mac |
| `android` | Chromium móvil (Pixel 7) | Chrome en Android |
| `iphone` | WebKit móvil (iPhone 15) | Safari y cualquier navegador del iPhone |

Corren contra el build de **producción** del web (`next build` + `next start`). El API es un servidor simulado (`mock-api/server.ts`), así que no tocan ninguna base de datos ni el entorno `pruebas`, y no necesitan usuario.

Los datos simulados pasan por los esquemas de `@smartlogistica/shared`. Si el contrato del API cambia, el servidor simulado no arranca y hay que actualizar `mock-api/fixtures.ts`.

## Correrlas

Necesitas Node 22.18 o superior (el servidor simulado es TypeScript que Node corre directo).

```sh
# Una sola vez por equipo: descargar los navegadores (~500 MB)
pnpm --filter @smartlogistica/e2e e2e:navegadores

# Todas (compila el web apuntando al API simulado; tarda unos minutos la primera vez)
pnpm --filter @smartlogistica/e2e e2e

# Solo un navegador, o solo un archivo
pnpm --filter @smartlogistica/e2e e2e --project=iphone
pnpm --filter @smartlogistica/e2e e2e tests/pedidos.spec.ts

# Ver el reporte (con capturas y trazas de lo que falló)
pnpm --filter @smartlogistica/e2e e2e:reporte
```

`E2E_SIN_BUILD=1` reusa el build anterior del web. Sirve solo si ese build se hizo con `API_INTERNAL_URL=http://127.0.0.1:3911`, porque la dirección del API queda fija en el build.

Para mirar el web a mano con los datos simulados, deja corriendo `pnpm --filter @smartlogistica/e2e mock-api` y arranca el web con `API_INTERNAL_URL=http://127.0.0.1:3911`. Entra con `e2e@smartlogistica.test` / `clave-de-prueba-e2e`.

## Qué verifican

- **En todas las pruebas:** la página no tira errores sin capturar, y el HTML del servidor coincide con el del navegador (sin avisos de hidratación).
- **Sesión:**
  - Sin sesión se va al login; con clave mala avisa; al entrar vuelve a la página pedida.
  - Con red lenta, lo que se escribe (o el navegador autocompleta) antes de que cargue el JavaScript no se borra.
  - Si se pulsa "Iniciar sesión" antes de que cargue el JavaScript, la contraseña no queda en la URL.
- **App instalable:** manifest con ícono adaptable de Android, íconos disponibles, área segura del notch y service worker activo.
- **Pedidos:**
  - La lista carga sin scroll horizontal.
  - La barra de navegación correcta según el tamaño de pantalla.
  - El buscador filtra.
- **Conversación del pedido:**
  - Abre y se cierra con Escape o con el botón Atrás del celular.
  - Shift+Enter hace salto de línea y Enter envía.
  - Las tildes y la ñ llegan intactas al API.
- **Chats:** la bandeja abre la conversación del pedido.

## Límites

- Corren 4 navegadores a la vez contra un solo `next start`. Con más, el servidor se satura (el JavaScript tarda 5-14 s en llegar) y fallan por la máquina, no por la app. En una máquina grande se puede subir con `--workers=8`.
- El servidor de pruebas corre en hora UTC, como producción, y el navegador en hora de Colombia, para que salten las fechas que se pintan distinto en el servidor y en el navegador. `E2E_TZ=America/Bogota` lo cambia.
- WebKit en Windows y Linux es el motor de Safari, pero no es Safari. Los fallos de motor (CSS, eventos, APIs del navegador) sí aparecen; los de fuentes, del sistema operativo o de permisos del iPhone real no.
- El teclado y el toque son simulados. Un teclado en pantalla o un método de entrada (IME) real pueden comportarse distinto.
- Si una prueba nueva necesita una ruta que el servidor simulado no tiene, la responde con 404 y la anota en su consola (`sin simular: ...`).
