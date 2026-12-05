'use client';

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, Tag } from 'lucide-react';
import { toast } from 'sonner';
import {
  WARRANTY_FILE_TAG_LABEL,
  type WarrantyFileTag,
  type WarrantyMessage,
} from '@smartlogistica/shared';

import { ApiError, api } from '@/lib/api-client';
import { cn } from '@/lib/utils';

const OPTIONS: { value: WarrantyFileTag | null; label: string }[] = [
  { value: null, label: 'General' },
  { value: 'recepcion', label: WARRANTY_FILE_TAG_LABEL.recepcion },
  { value: 'proveedor', label: WARRANTY_FILE_TAG_LABEL.proveedor },
  { value: 'cierre', label: WARRANTY_FILE_TAG_LABEL.cierre },
];

export function fileTagLabel(tag: WarrantyFileTag | null | undefined): string {
  return tag ? WARRANTY_FILE_TAG_LABEL[tag] : 'General';
}

const MENU_WIDTH = 232;
const MENU_HEIGHT = 230;

type Variant = 'media' | 'file' | 'lightbox';

export interface FileTagMenuHandle {
  /** La etiqueta que tiene ahora el archivo (null = General). */
  current: WarrantyFileTag | null;
  open: boolean;
  /** La pastilla de la etiqueta: el menu se abre pegado a ella. */
  anchorRef: RefObject<HTMLButtonElement | null>;
  /** Abre (o cierra) el menu bajo la pastilla. */
  toggle: () => void;
  /**
   * Para `onContextMenu`: CLIC DERECHO sobre el archivo abre el menu donde
   * esta el cursor (en Android, dejar el dedo sobre el archivo).
   */
  onContextMenu: (e: ReactMouseEvent) => void;
  /** El menu flotante (va en un portal); se pinta junto al archivo. */
  menu: ReactNode;
}

/**
 * Cambiar la etiqueta de un archivo YA ENVIADO (Recepción, Entrega a
 * proveedor, Soporte de cierre o General). Se abre con CLIC DERECHO sobre el
 * archivo o tocando su pastilla. El cambio se ve al instante y queda en la
 * actividad de la garantia (quien, cuando, de cual a cual).
 */
export function useFileTagMenu(
  warrantyId: string,
  message: Pick<WarrantyMessage, 'id' | 'tag'>,
): FileTagMenuHandle {
  const qc = useQueryClient();
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const key = ['warranty-messages', warrantyId];

  const change = useMutation({
    mutationFn: (tag: WarrantyFileTag | null) =>
      api.patch<WarrantyMessage>(`/v1/warranties/${warrantyId}/messages/${message.id}/tag`, {
        tag,
      }),
    // Al instante en la conversacion; si el API dice que no, se devuelve.
    onMutate: (tag) => {
      const prev = qc.getQueryData<WarrantyMessage[]>(key);
      qc.setQueryData<WarrantyMessage[]>(key, (old) =>
        old?.map((m) => (m.id === message.id ? { ...m, tag } : m)),
      );
      return { prev };
    },
    onError: (err, _tag, ctx) => {
      if (ctx?.prev) qc.setQueryData(key, ctx.prev);
      toast.error(err instanceof ApiError ? err.message : 'No se pudo cambiar la etiqueta');
    },
    onSuccess: (_msg, tag) => {
      // La actividad (y el Detalle, que agrupa por etiqueta) se refrescan.
      void qc.invalidateQueries({ queryKey: ['warranty', warrantyId] });
      toast.success(`Etiqueta: ${fileTagLabel(tag)}`, {
        description: 'El cambio queda en la actividad de la garantía.',
      });
    },
  });

  const open = pos !== null;

  // Clic afuera, Esc o scroll cierran. Esc se toma en la CAPTURA de window (lo
  // primero que corre) y se detiene: asi no cierra tambien el visor de fotos
  // ni el panel de la garantia que estan detras.
  useEffect(() => {
    if (!open) return;
    const close = () => setPos(null);
    const onDown = (e: MouseEvent | TouchEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || anchorRef.current?.contains(t)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      close();
    };
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      close();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  /** Coloca el menu en (x, y): abajo si cabe, si no hacia arriba. */
  const placeAt = (x: number, top: number, bottomEdge: number) => {
    const left = Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8));
    setPos(
      top + MENU_HEIGHT < window.innerHeight - 8
        ? { left, top }
        : { left, bottom: Math.max(8, window.innerHeight - bottomEdge) },
    );
  };

  const toggle = () => {
    if (open) {
      setPos(null);
      return;
    }
    const r = anchorRef.current?.getBoundingClientRect();
    if (!r) return;
    placeAt(r.left, r.bottom + 6, r.top - 6);
  };

  const onContextMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    placeAt(e.clientX, e.clientY + 2, e.clientY - 2);
  };

  const current = message.tag ?? null;

  const menu =
    open && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{ ...pos, width: MENU_WIDTH }}
            // El menu va en un portal, pero en React los eventos siguen
            // subiendo al archivo: que no abran el visor ni lo muevan.
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            className="fixed z-[130] overflow-hidden rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg"
          >
            <p className="px-2.5 pb-1 pt-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              Etiqueta del archivo
            </p>
            {OPTIONS.map((o) => {
              const active = o.value === current;
              return (
                <button
                  key={o.value ?? 'general'}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  onClick={() => {
                    setPos(null);
                    if (!active) change.mutate(o.value);
                  }}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors hover:bg-muted',
                    active && 'font-medium',
                  )}
                >
                  <span className="flex w-4 shrink-0 justify-center">
                    {active ? <Check className="h-3.5 w-3.5 text-accent" /> : null}
                  </span>
                  {o.label}
                </button>
              );
            })}
            <p className="mt-1 border-t border-border px-2.5 pb-1 pt-1.5 text-[10.5px] text-muted-foreground">
              El cambio queda en la actividad.
            </p>
          </div>,
          document.body,
        )
      : null;

  return { current, open, anchorRef, toggle, onContextMenu, menu };
}

/** La pastilla con la etiqueta del archivo; tocarla abre el menu. */
export function FileTagChip({
  handle,
  variant,
  className,
}: {
  handle: FileTagMenuHandle;
  /** media: sobre una foto/video · file: en la tarjeta de un PDF · lightbox: en el visor. */
  variant: Variant;
  className?: string;
}) {
  const { current } = handle;
  return (
    <button
      ref={handle.anchorRef}
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        handle.toggle();
      }}
      onContextMenu={(e) => {
        // Clic derecho sobre la pastilla: el mismo menu, pegado a ella.
        e.preventDefault();
        e.stopPropagation();
        if (!handle.open) handle.toggle();
      }}
      aria-haspopup="menu"
      aria-expanded={handle.open}
      title={
        variant === 'lightbox'
          ? 'Cambiar la etiqueta'
          : 'Cambiar la etiqueta (también con clic derecho sobre el archivo)'
      }
      className={cn(
        'inline-flex max-w-full items-center gap-1 whitespace-nowrap transition-colors',
        variant === 'media' &&
          cn(
            'rounded-full px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur-sm',
            current ? 'bg-black/60 hover:bg-black/75' : 'bg-black/35 hover:bg-black/60',
          ),
        variant === 'file' &&
          'rounded-md px-1 py-0.5 text-[11px] font-medium opacity-80 hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10',
        variant === 'lightbox' &&
          'h-9 rounded-full bg-white/10 px-3 text-[12.5px] font-medium text-white/90 hover:bg-white/20 hover:text-white',
        className,
      )}
    >
      <Tag className={cn('shrink-0', variant === 'lightbox' ? 'h-3.5 w-3.5' : 'h-2.5 w-2.5')} />
      <span className="truncate">{fileTagLabel(current)}</span>
      <ChevronDown
        className={cn('shrink-0', variant === 'lightbox' ? 'h-3.5 w-3.5' : 'h-2.5 w-2.5')}
      />
    </button>
  );
}

/** Pastilla + menu en uno (para el visor de fotos). */
export function FileTagMenu({
  warrantyId,
  message,
  variant,
  className,
}: {
  warrantyId: string;
  message: Pick<WarrantyMessage, 'id' | 'tag'>;
  variant: Variant;
  className?: string;
}) {
  const handle = useFileTagMenu(warrantyId, message);
  return (
    <>
      <FileTagChip handle={handle} variant={variant} className={className} />
      {handle.menu}
    </>
  );
}
