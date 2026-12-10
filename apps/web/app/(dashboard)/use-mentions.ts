'use client';

import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { MentionItem } from '@smartlogistica/shared';

import { api } from '@/lib/api-client';

import { useChatFeedRefresh } from './chat-feed-refresh';

// Dedupe de toasts a nivel de MODULO: el hook se monta en varios sitios
// (sidebar + top bar movil) y cada mencion debe avisar UNA sola vez.
let seen: Set<string> | null = null;

/**
 * Menciones a mi + refresco en tiempo real (SSE, agrupado por pestaña: ver
 * chat-feed-refresh) + toast cuando llega una nueva. Lo usan la pagina Chats
 * (contador de la pestaña Menciones) y la lista de Menciones.
 */
export function useMentions(): { items: MentionItem[]; unread: number; loading: boolean } {
  const { data, isLoading } = useQuery({
    queryKey: ['mentions'],
    queryFn: () => api.get<MentionItem[]>('/v1/orders/mentions'),
    staleTime: 10_000,
  });

  useChatFeedRefresh();

  useEffect(() => {
    if (!data) return;
    if (seen === null) {
      // Primera carga: no avisar de lo ya existente.
      seen = new Set(data.map((m) => m.messageId));
      return;
    }
    for (const m of data) {
      if (!seen.has(m.messageId)) {
        seen.add(m.messageId);
        if (m.unread) toast(`${m.author} te mencionó · ${m.externalId}`, { icon: '@' });
      }
    }
  }, [data]);

  const items = data ?? [];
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
