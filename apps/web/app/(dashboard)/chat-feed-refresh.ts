'use client';

import { useEffect } from 'react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';

import { type RealtimeEvent, subscribeOrdersStream } from './orders/use-orders-stream';

/**
 * Eventos que SI cambian las bandejas de Chats y Menciones. Los de WhatsApp
 * (cada "entregado"/"leido"), VTEX, reacciones y "escribiendo" no: recargar con
 * ellos, desde cada pestaña abierta, saturaba la base.
 */
export const CHAT_FEED_EVENTS = new Set([
  'chat.message',
  'chat.edit',
  'orders.refresh',
  'order.removed',
]);

/** Entre dos recargas de las bandejas, como minimo (por pestaña). */
export const FEED_MIN_GAP_MS = 2_000;

const FEED_KEYS = [['chats-inbox'], ['mentions']] as const;

/**
 * Recarga de las bandejas de Chats y Menciones, UNA por pestaña.
 *
 * Antes cada componente que mostraba la bandeja recargaba por su cuenta con
 * cada mensaje de cualquiera: barra lateral + barra movil (montadas las dos)
 * pedian /orders/chats dos veces por evento y por pestaña, tres en la pagina
 * de Chats, y tambien en las pestañas ocultas. Era ~1/3 de todo el trafico
 * del API. Ahora:
 * - Un solo oyente por pestaña, sin importar cuantos componentes la usen.
 * - La primera recarga sale ya; lo que llega en los siguientes 2 s se junta
 *   en UNA recarga al final de ese lapso (siempre con lo ultimo).
 * - Pestaña oculta: solo se marca como vieja; React Query la recarga al volver
 *   (refetchOnWindowFocus). Con la pestaña visible, aunque no tenga el foco
 *   (otra pantalla), se sigue recargando en vivo.
 */
export function startChatFeedRefresh(
  qc: Pick<QueryClient, 'invalidateQueries'>,
  subscribe: typeof subscribeOrdersStream = subscribeOrdersStream,
): () => void {
  let lastRun = 0;
  let trailing: ReturnType<typeof setTimeout> | null = null;

  const refetch = (): void => {
    trailing = null;
    lastRun = Date.now();
    for (const queryKey of FEED_KEYS) void qc.invalidateQueries({ queryKey: [...queryKey] });
  };

  const onEvent = (event?: RealtimeEvent): void => {
    if (!event || !CHAT_FEED_EVENTS.has(event.kind)) return;
    if (document.visibilityState === 'hidden') {
      for (const queryKey of FEED_KEYS) {
        void qc.invalidateQueries({ queryKey: [...queryKey], refetchType: 'none' });
      }
      return;
    }
    if (trailing) return; // ya hay una recarga en camino: vera este cambio
    const wait = lastRun + FEED_MIN_GAP_MS - Date.now();
    if (wait <= 0) refetch();
    else trailing = setTimeout(refetch, wait);
  };

  const unsubscribe = subscribe(onEvent);
  return () => {
    unsubscribe();
    if (trailing) clearTimeout(trailing);
  };
}

let feedUsers = 0;
let stopFeed: (() => void) | null = null;

/** Lo montan useChats y useMentions; el oyente es uno solo por pestaña. */
export function useChatFeedRefresh(): void {
  const qc = useQueryClient();
  useEffect(() => {
    if (feedUsers++ === 0) stopFeed = startChatFeedRefresh(qc);
    return () => {
      if (--feedUsers === 0) {
        stopFeed?.();
        stopFeed = null;
      }
    };
  }, [qc]);
}
