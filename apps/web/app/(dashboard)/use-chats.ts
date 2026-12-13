'use client';

import { useQuery } from '@tanstack/react-query';
import type { ChatInboxItem } from '@smartlogistica/shared';

import { api } from '@/lib/api-client';

import { useChatFeedRefresh } from './chat-feed-refresh';

// Se mudo a chat-feed-refresh; se re-exporta para quien aun lo importe de aqui.
export { CHAT_FEED_EVENTS } from './chat-feed-refresh';

/**
 * La BANDEJA del chat interno + refresco en vivo (SSE, agrupado por pestaña:
 * ver chat-feed-refresh).
 *
 * A diferencia de `useMentions`, esta NO lanza avisos: de una mencion avisan ya
 * la campana y la propia pagina de Menciones, y un tercer aviso por cada
 * mensaje de cada hilo en el que uno participa seria ruido constante.
 */
export function useChats(): { items: ChatInboxItem[]; unread: number; loading: boolean } {
  const { data, isLoading } = useQuery({
    queryKey: ['chats-inbox'],
    queryFn: () => api.get<ChatInboxItem[]>('/v1/orders/chats'),
    staleTime: 10_000,
  });

  useChatFeedRefresh();

  const items = data ?? [];
  // Se cuentan CONVERSACIONES con algo sin leer, no mensajes: el numero del
  // menu responde a "cuantos chats me esperan", que es lo que se va a abrir.
  return { items, unread: items.filter((c) => c.unreadCount > 0).length, loading: isLoading };
}
