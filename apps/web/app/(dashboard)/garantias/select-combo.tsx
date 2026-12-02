'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Loader2, Plus, Search, X } from 'lucide-react';

import { cn } from '@/lib/utils';

export interface ComboGroup {
  /** Titulo del grupo ("Proveedores de Alegra"); sin titulo = lista suelta. */
  label?: string;
  options: string[];
}

function fold(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

interface Placement {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

/**
 * SELECCIONABLE de verdad: abre la lista COMPLETA aunque ya haya un valor
 * (cambiarlo es un clic, sin borrar lo escrito), busca por dentro y, si se
 * permite, deja usar un valor nuevo ("Usar «TECNOCELL»"). La lista se pinta en
 * un portal con posicion fija: el scroll del dialogo no la recorta y, si abajo
 * no cabe, abre hacia arriba.
 */
export function SelectCombo({
  value,
  onChange,
  groups,
  placeholder = 'Elegir…',
  searchPlaceholder = 'Buscar…',
  allowCustom = true,
  normalize = (v) => v.trim(),
  clearable = true,
  loading = false,
  footer,
  flash = false,
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  groups: ComboGroup[];
  placeholder?: string;
  searchPlaceholder?: string;
  allowCustom?: boolean;
  /** Como queda un valor escrito a mano (p. ej. en mayusculas). */
  normalize?: (value: string) => string;
  clearable?: boolean;
  /** Muestra un aviso al pie mientras llegan mas opciones. */
  loading?: boolean;
  footer?: React.ReactNode;
  /** Resalta el campo un momento (se acaba de llenar solo). */
  flash?: boolean;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState('');
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<Placement | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();

  const q = fold(term);
  // Grupos filtrados por lo que se busca (NUNCA por el valor elegido) y sin
  // repetir una opcion que ya salio en un grupo anterior.
  const shown = useMemo(() => {
    const seen = new Set<string>();
    return groups
      .map((g) => ({
        label: g.label,
        options: g.options.filter((o) => {
          const k = fold(o);
          if (!k || seen.has(k)) return false;
          seen.add(k);
          return !q || k.includes(q);
        }),
      }))
      .filter((g) => g.options.length > 0);
  }, [groups, q]);
  const flat = useMemo(() => shown.flatMap((g) => g.options), [shown]);
  const exact = flat.some((o) => fold(o) === q);
  const custom = allowCustom && q.length > 0 && !exact ? normalize(term) : null;
  const total = flat.length + (custom ? 1 : 0);

  const reposition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(r.width, 260), vw - 16);
    const left = Math.min(Math.max(8, r.left), vw - width - 8);
    const below = vh - r.bottom - 12;
    const above = r.top - 12;
    if (below >= 300 || below >= above) {
      setPlace({ left, width, top: r.bottom + 4, maxHeight: Math.min(360, Math.max(170, below)) });
    } else {
      setPlace({
        left,
        width,
        bottom: vh - r.top + 4,
        maxHeight: Math.min(360, Math.max(170, above)),
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (open) reposition();
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return;
    const onMove = (e: Event) => {
      if (popRef.current && e.target instanceof Node && popRef.current.contains(e.target)) return;
      reposition();
    };
    const onDown = (e: MouseEvent | TouchEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || popRef.current?.contains(t)) return;
      setOpen(false);
    };
    // Esc cierra SOLO la lista (no el dialogo de atras): captura + stop.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, reposition]);

  // Al abrir: la opcion elegida a la vista y marcada.
  useEffect(() => {
    if (!open) return;
    const idx = flat.findIndex((o) => fold(o) === fold(value));
    setActive(idx >= 0 ? idx : 0);
    requestAnimationFrame(() => {
      const el = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
      el?.scrollIntoView({ block: 'nearest' });
    });
    // Solo al abrir.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // La opcion activa (teclado) siempre visible.
  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-idx="${active}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const choose = (v: string) => {
    onChange(v);
    setOpen(false);
    setTerm('');
    triggerRef.current?.focus();
  };

  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((i) => (total === 0 ? 0 : (i + 1) % total));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => (total === 0 ? 0 : (i - 1 + total) % total));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (active < flat.length) {
        const pick = flat[active];
        if (pick !== undefined) choose(pick);
      } else if (custom) {
        choose(custom);
      }
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  let idx = -1;
  return (
    <>
      <div className="relative">
        <button
          ref={triggerRef}
          type="button"
          role="combobox"
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={() => {
            setTerm('');
            setOpen((o) => !o);
          }}
          onKeyDown={(e) => {
            if (!open && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault();
              setTerm('');
              setOpen(true);
            }
          }}
          className={cn(
            'flex h-10 w-full items-center gap-2 rounded-md border border-input bg-background px-3 text-left text-sm shadow-sm transition-[box-shadow,border-color] duration-300 hover:border-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            open && 'border-accent ring-2 ring-accent/15',
            flash && 'border-accent ring-[3px] ring-accent/25',
            clearable && value && 'pr-9',
          )}
        >
          <span className={cn('min-w-0 flex-1 truncate', !value && 'text-muted-foreground')}>
            {value || placeholder}
          </span>
          <ChevronDown
            aria-hidden
            className={cn(
              'h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150',
              open && 'rotate-180',
              clearable && value && 'hidden',
            )}
          />
        </button>
        {clearable && value ? (
          <button
            type="button"
            onClick={() => onChange('')}
            aria-label="Quitar"
            className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>

      {open && place && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={popRef}
              style={{
                left: place.left,
                width: place.width,
                top: place.top,
                bottom: place.bottom,
                maxHeight: place.maxHeight,
              }}
              className="fixed z-[130] flex flex-col overflow-hidden rounded-[11px] border border-border bg-popover text-popover-foreground shadow-[var(--shadow-float)] animate-in fade-in-0 zoom-in-95"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center gap-2 border-b border-border px-2.5 py-2">
                <Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-hint" />
                <input
                  autoFocus
                  value={term}
                  onChange={(e) => {
                    setTerm(e.target.value);
                    setActive(0);
                  }}
                  onKeyDown={onSearchKey}
                  placeholder={searchPlaceholder}
                  aria-label={searchPlaceholder}
                  aria-controls={listId}
                  className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-hint"
                />
              </div>
              <ul id={listId} ref={listRef} role="listbox" className="min-h-0 flex-1 overflow-y-auto p-1">
                {shown.map((g, gi) => (
                  <li key={g.label ?? `g${gi}`} role="presentation">
                    {g.label ? (
                      <p className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-hint">
                        {g.label}
                      </p>
                    ) : null}
                    <ul role="presentation">
                      {g.options.map((o) => {
                        idx += 1;
                        const i = idx;
                        const selected = fold(o) === fold(value);
                        return (
                          <li key={o} role="presentation">
                            <button
                              type="button"
                              role="option"
                              aria-selected={selected}
                              data-idx={i}
                              onMouseEnter={() => setActive(i)}
                              onClick={() => choose(o)}
                              className={cn(
                                'flex w-full items-center gap-2 rounded-[8px] px-2.5 py-[7px] text-left text-[12.5px] transition-colors duration-100',
                                i === active && 'bg-wash text-accent-ink',
                                selected && 'font-semibold text-accent-ink',
                              )}
                            >
                              <span className="min-w-0 flex-1 break-words">{o}</span>
                              {selected ? <Check aria-hidden className="h-3.5 w-3.5 shrink-0" /> : null}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </li>
                ))}
                {custom ? (
                  <li role="presentation">
                    <button
                      type="button"
                      role="option"
                      aria-selected={false}
                      data-idx={flat.length}
                      onMouseEnter={() => setActive(flat.length)}
                      onClick={() => choose(custom)}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-[8px] px-2.5 py-[7px] text-left text-[12.5px] text-accent-ink transition-colors duration-100',
                        active === flat.length && 'bg-wash',
                      )}
                    >
                      <Plus aria-hidden className="h-3.5 w-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 break-words">
                        Usar «<span className="font-semibold">{custom}</span>»
                      </span>
                    </button>
                  </li>
                ) : null}
                {total === 0 ? (
                  <li className="px-2.5 py-4 text-center text-[12px] text-hint">
                    {q ? `Nada para «${term.trim()}».` : 'Sin opciones todavía.'}
                  </li>
                ) : null}
              </ul>
              {loading || footer ? (
                <div className="flex items-center gap-1.5 border-t border-border px-2.5 py-1.5 text-[11px] text-hint">
                  {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                  {footer}
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
