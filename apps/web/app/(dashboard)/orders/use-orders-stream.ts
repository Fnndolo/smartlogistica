'use client';

import { useEffect, useRef, useSyncExternalStore } from 'react';

/**
 * Stream SSE de cambios (pedidos, chat, WhatsApp...), UNA conexion por pestaña.
 *
 * Antes cada componente que escuchaba abria su propio EventSource: avisos de
 * chat, super menciones, la barra lateral y la barra movil (las dos montadas
 * aunque una este oculta por CSS) ya sumaban 4 conexiones por pestaña, y 7 en
 * Pedidos o Chats. Cada una pasaba por el proxy del web, ocupaba un listener y
 * un timer en el API y recibia cada evento por separado. Ahora todos se
 * suscriben a la misma conexion; se abre con el primero y se cierra (con una
 * pequeña espera, para no reconectar al navegar) cuando se va el ultimo.
 *
 * Robustez:
 * - Watchdog: el server manda `ping` (evento tipado) cada 25s. Si NO llega
 *   ningun mensaje (ping o dato) en STALE_MS, asumimos conexion muerta, cerramos
 *   y reconectamos — asi el indicador "En vivo" no miente si el server cae sin
 *   cerrar el socket (caso que `onerror` no siempre detecta). Se arma tambien
 *   al conectar: si la conexion nunca abre (EventSource no reintenta ante un
 *   401/429/5xx), se vuelve a intentar en vez de quedarse sin tiempo real.
 * - Un listener que falla no les quita el evento a los demas.
 */
const STALE_MS = 60_000;
/** Al irse el ultimo suscriptor: si otro llega antes (navegacion), se reutiliza. */
const CLOSE_GRACE_MS = 2_000;

/** Evento de tiempo real tal como llega del server (kind + campos extra). */
export interface RealtimeEvent {
  kind: string;
  [key: string]: unknown;
}

type Listener = (event?: RealtimeEvent) => void;

const listeners = new Set<Listener>();
const connectionWatchers = new Set<() => void>();
let source: EventSource | null = null;
let watchdog: ReturnType<typeof setTimeout> | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let connected = false;

function setConnected(next: boolean): void {
  if (connected === next) return;
  connected = next;
  for (const notify of connectionWatchers) notify();
}

function dispatch(event: RealtimeEvent | undefined): void {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch (err) {
      // Que siga llegando a la consola como antes, sin cortar a los demas.
      setTimeout(() => {
        throw err;
      }, 0);
    }
  }
}

function armWatchdog(): void {
  if (watchdog) clearTimeout(watchdog);
  watchdog = setTimeout(() => {
    // Sin ping/dato en STALE_MS -> conexion zombie (o nunca abrio): reconectar.
    setConnected(false);
    source?.close();
    source = null;
    if (listeners.size > 0) connect();
  }, STALE_MS);
}

function parse(data: unknown): RealtimeEvent | undefined {
  try {
    return JSON.parse(data as string) as RealtimeEvent;
  } catch {
    return undefined;
  }
}

function connect(): void {
  // Mismo origen que el web: /v1/orders/stream lo reenvia el proxy de Next al
  // API (asi el EventSource lleva la cookie de sesion sin lios de CORS).
  const apiUrl = process.env.NEXT_PUBLIC_API_URL || window.location.origin;
  const es = new EventSource(`${apiUrl}/v1/orders/stream`, { withCredentials: true });
  source = es;
  armWatchdog();

  es.onopen = () => {
    setConnected(true);
    armWatchdog();
  };
  // Eventos de datos (sin type) -> cada suscriptor decide. Si no parsea, va
  // undefined (los que refrescan la tabla lo toman como "algo cambio").
  es.onmessage = (ev) => {
    setConnected(true);
    armWatchdog();
    dispatch(parse(ev.data));
  };
  // Heartbeat tipado: NO refresca, solo confirma que el server vive.
  es.addEventListener('ping', () => {
    setConnected(true);
    armWatchdog();
  });
  // "Escribiendo..." (WhatsApp y chat interno) llega como evento CON NOMBRE
  // para que los clientes viejos no lo tomen por un cambio de pedidos (ver
  // el endpoint). Aqui se entrega igual que los demas: cada caller filtra.
  es.addEventListener('typing', (ev) => {
    setConnected(true);
    armWatchdog();
    const event = parse((ev as MessageEvent).data);
    if (event) dispatch(event);
  });
  es.onerror = () => {
    // EventSource reintenta solo; el watchdog cubre los stalls silenciosos y
    // las conexiones que el navegador ya dio por perdidas.
    setConnected(false);
  };
}

function disconnect(): void {
  if (watchdog) clearTimeout(watchdog);
  watchdog = null;
  source?.close();
  source = null;
  setConnected(false);
}

/**
 * Escucha el stream compartido sin ser un hook (para logica a nivel de modulo,
 * p. ej. la recarga agrupada de las bandejas). Devuelve la funcion para dejar
 * de escuchar.
 */
export function subscribeOrdersStream(listener: Listener): () => void {
  listeners.add(listener);
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
  if (!source || source.readyState === EventSource.CLOSED) {
    source?.close();
    connect();
  }
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0 || closeTimer) return;
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (listeners.size === 0) disconnect();
    }, CLOSE_GRACE_MS);
  };
}

function watchConnection(notify: () => void): () => void {
  connectionWatchers.add(notify);
  return () => connectionWatchers.delete(notify);
}

/**
 * Suscribe el componente al stream. Cada evento de datos llama `onChange` (el
 * caller filtra y, si recarga, lo hace con debounce). Devuelve si la conexion
 * esta viva.
 */
export function useOrdersStream(onChange: (event?: RealtimeEvent) => void): boolean {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => subscribeOrdersStream((event) => onChangeRef.current(event)), []);

  return useSyncExternalStore(
    watchConnection,
    () => connected,
    () => false,
  );
}
