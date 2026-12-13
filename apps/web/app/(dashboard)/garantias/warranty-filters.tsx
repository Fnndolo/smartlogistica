'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { Check, CircleDot, Search, X, type LucideIcon } from 'lucide-react';
import {
  WARRANTY_STATUS_FILTER_ALL,
  WARRANTY_STATUS_FILTER_OPEN,
  type WarrantyFacetOption,
  type WarrantyListResponse,
} from '@smartlogistica/shared';

import { Button } from '@/components/ui/button';
import { cn, replaceUrlParams } from '@/lib/utils';

import { statusIcon } from './warranty-ui';

/**
 * Filtros de la lista de garantias, con el MISMO diseño que los de Pedidos:
 * boton "Campo: valor" (con X para quitarlo) que abre una lista. Todo vive en
 * la URL (se comparte y sobrevive a recargar) y en español:
 *   ?estado=recibida&estado=en-reparacion&responsable=<id>&tienda=...&desde...
 */

/** Los parametros de filtro de la URL (para "Limpiar filtros" y la consulta). */
export const WARRANTY_FILTER_PARAMS = [
  'estado',
  'q',
  'from',
  'to',
  'responsable',
  'tienda',
  'proveedor',
  'marca',
  'cierre',
] as const;

/** Filtros de estado de URLs viejas (?estado=open...): se leen igual. */
const LEGACY_STATUS: Record<string, string> = {
  open: WARRANTY_STATUS_FILTER_OPEN,
  all: WARRANTY_STATUS_FILTER_ALL,
};
/** El viejo filtro "En proceso" (la tarjeta de arriba lo ponia en la URL). */
const LEGACY_IN_PROGRESS = 'in_progress';

function legacyStatus(v: string): string {
  return Object.prototype.hasOwnProperty.call(LEGACY_STATUS, v) ? LEGACY_STATUS[v]! : v;
}

/** Para buscar dentro de una lista sin importar mayusculas ni tildes. */
function fold(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

/** Lee y escribe un filtro de varios valores (?tienda=A&tienda=B). */
function useFilterParam(param: string) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const values = searchParams.getAll(param);
  const set = (next: string[]) => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete(param);
    for (const v of next) params.append(param, v);
    params.delete('page');
    replaceUrlParams(pathname, params);
  };
  return { values, set };
}

/** ¿Hay algun filtro puesto (ademas del estado por defecto)? */
export function hasWarrantyFilters(searchParams: URLSearchParams): boolean {
  return WARRANTY_FILTER_PARAMS.some((p) =>
    p === 'estado'
      ? searchParams.getAll(p).some((v) => legacyStatus(v) !== WARRANTY_STATUS_FILTER_OPEN)
      : searchParams.getAll(p).some((v) => v.trim() !== ''),
  );
}

/** Quita todos los filtros (vuelve a "En trámite", sin busqueda). */
export function ClearWarrantyFilters() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  if (!hasWarrantyFilters(new URLSearchParams(searchParams.toString()))) return null;
  return (
    <button
      type="button"
      onClick={() => {
        const params = new URLSearchParams(searchParams.toString());
        for (const p of WARRANTY_FILTER_PARAMS) params.delete(p);
        params.delete('page');
        replaceUrlParams(pathname, params);
      }}
      className="inline-flex h-[34px] items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      <X className="h-3.5 w-3.5" />
      Limpiar filtros
    </button>
  );
}

/**
 * El boton + la lista que abre (cierra con clic afuera o Esc). La lista se
 * ancla a la derecha si no cabe (celular, botones al final de la fila).
 */
function FilterShell({
  icon: Icon,
  label,
  value,
  active,
  onClear,
  width = 288,
  children,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  active: boolean;
  onClear: () => void;
  width?: number;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <Button
        variant="outline"
        size="sm"
        onClick={(e) => {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setAlignRight(r.left + width > window.innerWidth - 12);
          setOpen((s) => !s);
        }}
        aria-expanded={open}
        className={cn(
          'h-[34px] rounded-lg font-normal text-muted-foreground',
          active && 'border-accent/40',
        )}
      >
        <Icon className="h-3.5 w-3.5 text-muted-foreground/70" />
        <span className="text-xs">
          {label}:{' '}
          <span className="inline-block max-w-[150px] truncate align-bottom font-semibold text-foreground">
            {value}
          </span>
        </span>
        {active ? (
          <span
            role="button"
            tabIndex={0}
            aria-label={`Quitar el filtro de ${label.toLowerCase()}`}
            onClick={(e) => {
              e.stopPropagation();
              onClear();
              setOpen(false);
            }}
            className="ml-0.5 flex h-4 w-4 items-center justify-center rounded-sm hover:bg-muted"
          >
            <X className="h-3 w-3" />
          </span>
        ) : null}
      </Button>

      {open ? (
        <div
          style={{ width }}
          className={cn(
            'absolute top-full z-20 mt-2 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-border bg-popover shadow-lg',
            alignRight ? 'right-0' : 'left-0',
          )}
        >
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  );
}

/** Fila de radio (una opcion que excluye a las demas: "Todos", "En trámite"). */
function RadioRow({
  active,
  label,
  count,
  onClick,
}: {
  active: boolean;
  label: string;
  count?: number;
  onClick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors hover:bg-muted"
      >
        <span
          className={cn(
            'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
            active ? 'border-foreground' : 'border-muted-foreground/40',
          )}
        >
          {active ? <span className="h-2 w-2 rounded-full bg-foreground" /> : null}
        </span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count !== undefined ? <Count n={count} /> : null}
      </button>
    </li>
  );
}

/** Fila con casilla (se pueden marcar varias). */
function CheckRow({
  active,
  label,
  count,
  icon: Icon,
  onClick,
}: {
  active: boolean;
  label: string;
  count?: number;
  icon?: LucideIcon;
  onClick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors hover:bg-muted"
      >
        <span
          className={cn(
            'flex h-4 w-4 shrink-0 items-center justify-center rounded border',
            active
              ? 'border-foreground bg-foreground text-background'
              : 'border-muted-foreground/40',
          )}
        >
          {active ? <Check className="h-3 w-3" /> : null}
        </span>
        {Icon ? <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : null}
        <span className="min-w-0 flex-1 truncate" title={label}>
          {label}
        </span>
        {count !== undefined ? <Count n={count} /> : null}
      </button>
    </li>
  );
}

function Count({ n }: { n: number }) {
  return (
    <span
      className={cn(
        'shrink-0 font-mono text-[11px] tabular-nums',
        n === 0 ? 'text-muted-foreground/50' : 'text-muted-foreground',
      )}
    >
      {n}
    </span>
  );
}

type StatusOption = WarrantyListResponse['counts']['statuses'][number];

/**
 * ESTADO: "En trámite" (por defecto: lo que no esta cerrado), "Todas", o uno
 * o varios estados puntuales (Recibida, En proveedor, los que agrego el
 * equipo, Cerrada), cada uno con cuantas tiene con los demas filtros puestos.
 */
export function WarrantyStatusFilter({ statuses }: { statuses: StatusOption[] | undefined }) {
  const { values: raw, set } = useFilterParam('estado');
  const values = raw.map(legacyStatus);
  const all = values.includes(WARRANTY_STATUS_FILTER_ALL);
  const picked = all
    ? []
    : values.filter((v) => v !== WARRANTY_STATUS_FILTER_OPEN && v !== WARRANTY_STATUS_FILTER_ALL);
  const list = statuses ?? [];
  const labelOf = (slug: string) =>
    list.find((s) => s.value === slug)?.label ??
    (slug === LEGACY_IN_PROGRESS ? 'En proceso' : slug);

  // URLs de antes (?estado=open | all | in_progress, el viejo "En proceso"):
  // se reescriben solas al formato en español; in_progress = los estados del
  // medio (En proveedor y los creados), en cuanto se conoce la lista.
  const rawKey = raw.join('&');
  useEffect(() => {
    if (!raw.some((v) => legacyStatus(v) !== v || v === LEGACY_IN_PROGRESS)) return;
    if (raw.includes(LEGACY_IN_PROGRESS) && !statuses) return;
    const middle = (statuses ?? [])
      .filter((s) => s.status !== 'received' && s.status !== 'closed')
      .map((s) => s.value);
    const next = raw.flatMap((v) =>
      v === LEGACY_IN_PROGRESS ? middle : v === 'open' ? [] : [legacyStatus(v)],
    );
    set([...new Set(next)]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- solo al cambiar la URL o llegar los estados
  }, [rawKey, statuses]);

  const value = all
    ? 'Todas'
    : picked.length === 0
      ? 'En trámite'
      : picked.length === 1
        ? labelOf(picked[0]!)
        : `${picked.length} estados`;

  const openCount = list.filter((s) => s.status !== 'closed').reduce((n, s) => n + s.count, 0);
  const allCount = list.reduce((n, s) => n + s.count, 0);
  // Un estado que se quito de la lista pero sigue en la URL: que se pueda desmarcar.
  const stale = picked.filter((v) => !list.some((s) => s.value === v));

  const toggle = (slug: string) => {
    const next = picked.includes(slug) ? picked.filter((v) => v !== slug) : [...picked, slug];
    // Ordenado como la lista: URLs estables.
    const order = list.map((s) => s.value);
    next.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    set(next);
  };

  return (
    <FilterShell
      icon={CircleDot}
      label="Estado"
      value={value}
      active={all || picked.length > 0}
      onClear={() => set([])}
      width={272}
    >
      {(close) => (
        <>
          <ul className="max-h-[min(70vh,26rem)] overflow-auto p-1.5">
            <RadioRow
              active={!all && picked.length === 0}
              label="En trámite"
              count={statuses ? openCount : undefined}
              onClick={() => {
                set([]);
                close();
              }}
            />
            <RadioRow
              active={all}
              label="Todas"
              count={statuses ? allCount : undefined}
              onClick={() => {
                set([WARRANTY_STATUS_FILTER_ALL]);
                close();
              }}
            />
            <li className="mx-2.5 my-1 h-px bg-border" aria-hidden />
            {!statuses
              ? Array.from({ length: 4 }).map((_, i) => (
                  <li key={i} className="mx-2.5 my-2 h-4 animate-pulse rounded bg-muted" />
                ))
              : list.map((s) => (
                  <CheckRow
                    key={s.value}
                    active={picked.includes(s.value)}
                    label={s.label}
                    count={s.count}
                    icon={statusIcon(s.status)}
                    onClick={() => toggle(s.value)}
                  />
                ))}
            {stale.map((v) => (
              <CheckRow key={v} active label={labelOf(v)} onClick={() => toggle(v)} />
            ))}
          </ul>
          <div className="border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
            Puedes marcar varios estados a la vez
          </div>
        </>
      )}
    </FilterShell>
  );
}

/**
 * Filtro de VARIOS valores con lo que de verdad hay en las garantias
 * (responsable, tienda, proveedor, marca, motivo de cierre), cada uno con
 * cuantas tiene. Con muchas opciones aparece un buscador arriba.
 */
export function WarrantyMultiFilter({
  param,
  icon,
  label,
  allLabel = 'Todos',
  options,
  format,
  manyLabel,
}: {
  param: string;
  icon: LucideIcon;
  label: string;
  allLabel?: string;
  options: WarrantyFacetOption[] | undefined;
  /** Como se muestra cada opcion (p. ej. tiendas en "Smart Medellín"). */
  format?: (option: WarrantyFacetOption) => string;
  /** "3 tiendas", "2 proveedores"... */
  manyLabel: (n: number) => string;
}) {
  const { values, set } = useFilterParam(param);
  const [term, setTerm] = useState('');
  const list = options ?? [];
  const show = (o: WarrantyFacetOption) => (format ? format(o) : o.label);
  const labelOf = (v: string) => {
    const o = list.find((x) => x.value === v);
    return o ? show(o) : v;
  };

  const t = fold(term);
  const shown = t ? list.filter((o) => fold(show(o)).includes(t)) : list;
  // Lo marcado que ya no aparece en las opciones (p. ej. alguien cambio el dato).
  const stale = values.filter((v) => !list.some((o) => o.value === v));

  const value =
    values.length === 0
      ? allLabel
      : values.length === 1
        ? labelOf(values[0]!)
        : manyLabel(values.length);

  const toggle = (v: string) =>
    set(values.includes(v) ? values.filter((x) => x !== v) : [...values, v]);

  return (
    <FilterShell
      icon={icon}
      label={label}
      value={value}
      active={values.length > 0}
      onClear={() => set([])}
    >
      {(close) => (
        <>
          {list.length > 7 ? (
            <div className="flex items-center gap-2 border-b border-border px-3 py-2">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <input
                autoFocus
                value={term}
                onChange={(e) => setTerm(e.target.value)}
                placeholder={`Buscar ${label.toLowerCase()}…`}
                className="h-7 flex-1 bg-transparent text-sm outline-none"
              />
            </div>
          ) : null}
          <ul className="max-h-72 overflow-auto p-1.5">
            {!term ? (
              <RadioRow
                active={values.length === 0}
                label={allLabel}
                onClick={() => {
                  set([]);
                  close();
                }}
              />
            ) : null}
            {!options ? (
              Array.from({ length: 4 }).map((_, i) => (
                <li key={i} className="mx-2.5 my-2 h-4 animate-pulse rounded bg-muted" />
              ))
            ) : shown.length === 0 && stale.length === 0 ? (
              <li className="px-2.5 py-2 text-xs text-muted-foreground">
                {term ? 'Nada coincide.' : 'Todavía no hay datos para filtrar.'}
              </li>
            ) : (
              shown.map((o) => (
                <CheckRow
                  key={o.value}
                  active={values.includes(o.value)}
                  label={show(o)}
                  count={o.count}
                  onClick={() => toggle(o.value)}
                />
              ))
            )}
            {stale.map((v) => (
              <CheckRow key={v} active label={v} onClick={() => toggle(v)} />
            ))}
          </ul>
          {values.length > 0 ? (
            <div className="border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
              Puedes marcar varios
            </div>
          ) : null}
        </>
      )}
    </FilterShell>
  );
}
