'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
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

/**
 * La etiqueta de un archivo YA ENVIADO, como boton: se toca y se elige otra
 * (Recepción, Entrega a proveedor, Soporte de cierre o General). El cambio se
 * ve al instante y queda en la actividad de la garantia (quien, cuando, de
 * cual a cual). Va sobre la foto/video, en la tarjeta del archivo y en el
 * visor de fotos.
 */
export function FileTagMenu({
  warrantyId,
  message,
  variant,
  className,
}: {
  warrantyId: string;
  message: Pick<WarrantyMessage, 'id' | 'tag'>;
  /** media: sobre una foto/video · file: en la tarjeta de un PDF · lightbox: en el visor. */
  variant: 'media' | 'file' | 'lightbox';
  className?: string;
}) {
  const qc = useQueryClient();
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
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
      if (menuRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      close();
      btnRef.current?.focus();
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

  const toggle = () => {
    if (open) {
      setPos(null);
      return;
    }
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - MENU_WIDTH - 8));
    // Abajo si cabe; si no, arriba del boton.
    setPos(
      r.bottom + 6 + MENU_HEIGHT < window.innerHeight
        ? { left, top: r.bottom + 6 }
        : { left, bottom: window.innerHeight - r.top + 6 },
    );
  };

  const current = message.tag ?? null;
  const label = fileTagLabel(current);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          toggle();
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Cambiar la etiqueta"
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
        <span className="truncate">{label}</span>
        <ChevronDown
          className={cn('shrink-0', variant === 'lightbox' ? 'h-3.5 w-3.5' : 'h-2.5 w-2.5')}
        />
      </button>

      {open && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              style={{ ...pos, width: MENU_WIDTH }}
              onClick={(e) => e.stopPropagation()}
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
        : null}
    </>
  );
}
