'use client';

import { useCallback, useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { MentionItem } from '@smartlogistica/shared';

import { useCurrentUser } from '@/components/providers/current-user-provider';
import { api } from '@/lib/api-client';

import { useOrdersStream } from './orders/use-orders-stream';
import { CHAT_FEED_EVENTS } from './use-chats';

// Dedupe de toasts a nivel de MODULO: el hook se monta en varios sitios
// (sidebar + top bar movil) y cada mencion debe avisar UNA sola vez.
let seen: Set<string> | null = null;

/**
 * Menciones a mi (pedidos + garantias) + refresco en tiempo real (SSE) +
 * toast cuando llega una nueva. Lo usan la pagina Menciones, el item del
 * sidebar y el icono del top bar movil.
 *
 * Las de GARANTIAS van en su propia consulta y solo se recargan cuando el
 * mensaje nuevo me toca (el evento trae `feedUserIds`): asi un mensaje de una
 * garantia no pone a recargar a todas las pestañas abiertas (ver el incidente
 * de carga de la base).
 */
export function useMentions(): { items: MentionItem[]; unread: number; loading: boolean } {
  const qc = useQueryClient();
  const me = useCurrentUser();
  const myId = me?.id ?? '';

  const { data: orderItems, isLoading } = useQuery({
    queryKey: ['mentions'],
    queryFn: () => api.get<MentionItem[]>('/v1/orders/mentions'),
    staleTime: 10_000,
  });
  const { data: warrantyItems } = useQuery({
    queryKey: ['warranty-mentions'],
    // Si las garantias no responden (p. ej. aun no existen), las menciones de
    // los pedidos siguen funcionando.
    queryFn: () => api.get<MentionItem[]>('/v1/warranties/mentions').catch(() => []),
    staleTime: 10_000,
  });

  useOrdersStream(
    useCallback(
      (event?: {
        kind: string;
        feedUserIds?: unknown;
        warrantyId?: unknown;
        deleted?: unknown;
      }) => {
        if (!event) return;
        if (CHAT_FEED_EVENTS.has(event.kind)) {
          qc.invalidateQueries({ queryKey: ['mentions'] });
          return;
        }
        if (event.kind === 'warranty.message') {
          const ids = Array.isArray(event.feedUserIds) ? event.feedUserIds.map(String) : [];
          if (myId && ids.includes(myId)) {
            qc.invalidateQueries({ queryKey: ['warranty-mentions'] });
          }
          return;
        }
        // Eliminaron una garantia: sus menciones se van, pero solo recarga
        // quien tenia alguna de ella (no todas las pestañas abiertas).
        if (event.kind === 'warranty.changed' && event.deleted === true) {
          const mine = qc.getQueryData<MentionItem[]>(['warranty-mentions']) ?? [];
          if (mine.some((m) => m.warrantyId === event.warrantyId)) {
            qc.invalidateQueries({ queryKey: ['warranty-mentions'] });
          }
        }
      },
      [qc, myId],
    ),
  );

  const items = useMemo(
    () =>
      [...(orderItems ?? []), ...(warrantyItems ?? [])].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      ),
    [orderItems, warrantyItems],
  );

  useEffect(() => {
    // Las dos listas cargadas: si no, las de garantias que llegan despues se
    // tomarian por nuevas y avisaria de menciones viejas al entrar.
    if (!orderItems || !warrantyItems) return;
    if (seen === null) {
      // Primera carga: no avisar de lo ya existente.
      seen = new Set(items.map((m) => m.messageId));
      return;
    }
    for (const m of items) {
      if (!seen.has(m.messageId)) {
        seen.add(m.messageId);
        if (m.unread) {
          const where = m.source === 'warranty' ? `garantía ${m.externalId}` : m.externalId;
          toast(`${m.author} te mencionó · ${where}`, { icon: '@' });
        }
      }
    }
  }, [items, orderItems, warrantyItems]);

  return { items, unread: items.filter((m) => m.unread).length, loading: isLoading };
}

/**
 * A donde navega una mencion o un resultado de busqueda (abre el drawer via
 * ?order=). Si trae messageId, ademas salta a ESE mensaje dentro del chat.
 */
export function orderTarget(item: {
  orderId: string;
  warehouseId: string | null;
  stage: 'general' | 'pending' | 'invoiced';
  messageId?: string;
}): string {
  const base = !item.warehouseId
    ? '/orders'
    : item.stage === 'invoiced'
      ? `/warehouses/${item.warehouseId}/facturados`
      : `/warehouses/${item.warehouseId}`;
  const msg = item.messageId ? `&msg=${encodeURIComponent(item.messageId)}` : '';
  return `${base}?order=${encodeURIComponent(item.orderId)}${msg}`;
}

/** A donde navega una mencion de GARANTIA: abre su panel y salta al mensaje. */
export function warrantyTarget(warrantyId: string, messageId?: string): string {
  const msg = messageId ? `&msg=${encodeURIComponent(messageId)}` : '';
  return `/garantias?g=${encodeURIComponent(warrantyId)}${msg}`;
}
