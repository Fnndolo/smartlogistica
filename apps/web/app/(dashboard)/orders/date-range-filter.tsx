'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { usePathname, useSearchParams } from 'next/navigation';
import { ArrowRight, Calendar, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  RangeCalendar,
  addMonths,
  daysBetween,
  monthIndex,
  monthOf,
  type MonthRef,
  type Ymd,
} from '@/components/ui/range-calendar';
import { cn, replaceUrlParams } from '@/lib/utils';
import {
  PRESETS,
  buildCustomRange,
  computeRange,
  customRangeLabel,
  isoToYmdInColombia,
  presetLabel,
  resolvePreset,
  todayYmdInColombia,
  ymdLabel,
  ymdRangeLabel,
} from '@/lib/date-presets';

type Layout = 'sheet' | 'one' | 'two';
type QuickPreset = Exclude<(typeof PRESETS)[number]['value'], 'custom'>;

interface Draft {
  start: Ymd | null;
  end: Ymd | null;
}

/** Los dos meses a la vista (izquierda, derecha); cada uno con sus flechas. */
type Views = [MonthRef, MonthRef];

/** Al abrir: el final (o hoy) a la derecha; el inicio a la izquierda si cae antes. */
function viewsFor(start: Ymd | null, end: Ymd | null, today: Ymd): Views {
  const right = monthOf(end ?? today);
  const left = start ? monthOf(start) : null;
  return [left && monthIndex(left) < monthIndex(right) ? left : addMonths(right, -1), right];
}

/** Cel: hoja inferior con un mes grande · tablet: un mes · pc: dos meses. */
function usePickerLayout(): Layout {
  const [layout, setLayout] = useState<Layout>('two');
  useEffect(() => {
    const sm = window.matchMedia('(max-width: 639px)');
    const lg = window.matchMedia('(min-width: 900px)');
    const update = () => setLayout(sm.matches ? 'sheet' : lg.matches ? 'two' : 'one');
    update();
    sm.addEventListener('change', update);
    lg.addEventListener('change', update);
    return () => {
      sm.removeEventListener('change', update);
      lg.removeEventListener('change', update);
    };
  }, []);
  return layout;
}

/**
 * Filtro de fecha de las vistas (Pedidos, Garantias, Registros). Atajos a un
 * toque (Hoy, Ayer, 7 dias...) y un rango propio eligiendo en el calendario:
 * primer clic el inicio, segundo el final, "Aplicar". Vive en la URL
 * (?from=&to=, ISO UTC calculado en hora Colombia).
 *
 * `label`: que fecha filtra ("Creado" en pedidos, "Recibida" en garantias).
 */
export function DateRangeFilter({ label: fieldLabel = 'Creado' }: { label?: string } = {}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const layout = usePickerLayout();

  const from = searchParams.get('from');
  const to = searchParams.get('to');
  const activePreset = resolvePreset(from, to);
  const hasFilter = Boolean(from && to);

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>({ start: null, end: null });
  const [hover, setHover] = useState<Ymd | null>(null);
  const [views, setViews] = useState<Views>(() => viewsFor(null, null, todayYmdInColombia()));
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const today = todayYmdInColombia();
  const complete = Boolean(draft.start && draft.end);

  const close = useCallback(() => {
    setOpen(false);
    setPos(null);
    setHover(null);
  }, []);

  /** Abre con el rango que ya esta aplicado (y sus meses a la vista). */
  const openPanel = () => {
    const start = from ? isoToYmdInColombia(from) : null;
    const end = to ? isoToYmdInColombia(to) : null;
    setDraft({ start, end });
    setViews(viewsFor(start, end, todayYmdInColombia()));
    setHover(null);
    setOpen(true);
  };

  const setRange = (range: { from: string; to: string } | null) => {
    const params = new URLSearchParams(searchParams.toString());
    if (range) {
      params.set('from', range.from);
      params.set('to', range.to);
    } else {
      params.delete('from');
      params.delete('to');
    }
    params.delete('page');
    replaceUrlParams(pathname, params);
  };

  const applyPreset = (value: QuickPreset) => {
    setRange(computeRange(value));
    close();
  };

  const applyDraft = () => {
    if (!draft.start || !draft.end) return;
    const range = buildCustomRange(draft.start, draft.end);
    if (!range) return;
    setRange(range);
    close();
  };

  const clearFilter = () => {
    setRange(null);
    close();
  };

  // Enter aplica el rango ya elegido (el listener lee siempre la version viva).
  const applyRef = useRef<(() => void) | null>(null);
  applyRef.current = complete ? applyDraft : null;

  const pick = (day: Ymd) =>
    setDraft((d) =>
      !d.start || d.end
        ? { start: day, end: null }
        : day < d.start
          ? { start: day, end: d.start }
          : { start: d.start, end: day },
    );

  // Popover (pc/tablet): pegado al boton, sin salirse de la pantalla y por
  // encima de todo (portal: ningun contenedor lo recorta).
  const place = useCallback(() => {
    const t = triggerRef.current?.getBoundingClientRect();
    const p = panelRef.current;
    if (!t || !p) return;
    const w = p.offsetWidth;
    const h = p.offsetHeight;
    const left = Math.max(8, Math.min(t.left, window.innerWidth - w - 8));
    const below = t.bottom + 8;
    const fitsBelow = below + h <= window.innerHeight - 8;
    const top = fitsBelow || t.top - 8 - h < 8 ? below : t.top - 8 - h;
    setPos({ left, top });
  }, []);

  useLayoutEffect(() => {
    if (!open || layout === 'sheet') return;
    place();
  }, [open, layout, views, place]);

  useEffect(() => {
    if (!open) return;
    // Clic afuera cierra el popover. La hoja del cel se cierra con el clic de
    // su fondo (cerrar en el toque dejaba "atravesar" el dedo a lo de atras).
    const onDown = (e: MouseEvent) => {
      if (layout === 'sheet') return;
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      } else if (e.key === 'Enter' && applyRef.current) {
        e.preventDefault();
        applyRef.current();
      }
    };
    const onMove = () => {
      if (layout !== 'sheet') place();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    // La hoja del celular tapa la pagina: que lo de atras no se mueva.
    const prevOverflow = document.body.style.overflow;
    if (layout === 'sheet') document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, layout, close, place]);

  const label =
    activePreset === 'custom'
      ? customRangeLabel(from, to)
      : activePreset
        ? presetLabel(activePreset)
        : 'Todas las fechas';

  const panel = (
    <DateRangePanel
      variant={layout === 'sheet' ? 'sheet' : 'popover'}
      months={layout === 'two' ? 2 : 1}
      fieldLabel={fieldLabel}
      draft={draft}
      hover={hover}
      onHover={setHover}
      onPick={pick}
      views={views}
      onViews={setViews}
      today={today}
      onPreset={applyPreset}
      onApply={applyDraft}
      onClear={hasFilter ? clearFilter : null}
      onClose={close}
      panelRef={panelRef}
    />
  );

  return (
    <div className="relative">
      <Button
        ref={triggerRef}
        variant="outline"
        size="sm"
        onClick={() => (open ? close() : openPanel())}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={cn(
          'h-[34px] rounded-lg font-normal text-muted-foreground',
          hasFilter && 'border-accent/40',
          open && 'border-accent/50 ring-2 ring-accent/15',
        )}
      >
        <Calendar className="h-3.5 w-3.5 text-muted-foreground/70" />
        <span className="text-xs">
          {fieldLabel}: <span className="font-semibold text-foreground">{label}</span>
        </span>
        {hasFilter ? (
          <span
            role="button"
            tabIndex={0}
            aria-label="Limpiar filtro"
            onClick={(e) => {
              e.stopPropagation();
              clearFilter();
            }}
            className="ml-0.5 flex h-4 w-4 items-center justify-center rounded-sm hover:bg-muted"
          >
            <X className="h-3 w-3" />
          </span>
        ) : null}
      </Button>

      {open && typeof document !== 'undefined'
        ? createPortal(
            layout === 'sheet' ? (
              <div className="fixed inset-0 z-[80]">
                <div className="absolute inset-0 bg-scrim/50" onClick={close} />
                {panel}
              </div>
            ) : (
              <div
                className="fixed z-[60]"
                // Se mide antes de mostrarlo (para ubicarlo sin salirse).
                style={pos ?? { left: 0, top: 0, visibility: 'hidden' }}
              >
                {panel}
              </div>
            ),
            document.body,
          )
        : null}
    </div>
  );
}

const QUICK: QuickPreset[] = PRESETS.map((p) => p.value).filter(
  (v): v is QuickPreset => v !== 'custom',
);

/**
 * El panel: atajos + "Desde → Hasta" + calendario + Aplicar. Sin estado
 * propio (lo maneja DateRangeFilter), asi se puede pintar igual en el
 * popover del pc y en la hoja del celular.
 */
export function DateRangePanel({
  variant,
  months,
  fieldLabel,
  draft,
  hover,
  onHover,
  onPick,
  views,
  onViews,
  today,
  onPreset,
  onApply,
  onClear,
  onClose,
  panelRef,
}: {
  variant: 'popover' | 'sheet';
  months: 1 | 2;
  fieldLabel: string;
  draft: Draft;
  hover: Ymd | null;
  onHover: (day: Ymd | null) => void;
  onPick: (day: Ymd) => void;
  views: Views;
  onViews: (v: Views) => void;
  today: Ymd;
  onPreset: (value: QuickPreset) => void;
  onApply: () => void;
  /** null = no hay filtro que quitar. */
  onClear: (() => void) | null;
  onClose: () => void;
  panelRef?: RefObject<HTMLDivElement | null>;
}) {
  const sheet = variant === 'sheet';
  const presets = QUICK.map((value) => {
    const r = computeRange(value);
    const a = isoToYmdInColombia(r.from);
    const b = isoToYmdInColombia(r.to);
    return {
      value,
      label: presetLabel(value),
      hint: ymdRangeLabel(a, b),
      active: draft.start === a && draft.end === b,
    };
  });
  const complete = Boolean(draft.start && draft.end);
  const count = draft.start && draft.end ? daysBetween(draft.start, draft.end) : 0;

  const fields = (
    <div className="flex items-center gap-2">
      <DayField label="Desde" value={draft.start} active={!draft.start} placeholder="Inicio" />
      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
      <DayField
        label="Hasta"
        value={draft.end}
        active={Boolean(draft.start && !draft.end)}
        placeholder="Final"
      />
    </div>
  );

  // Con dos meses, el de la izquierda SIEMPRE antes que el de la derecha (si
  // el cel movio el unico mes hacia atras, aqui se reacomoda).
  const [l, r] = views;
  const left = monthIndex(l) < monthIndex(r) ? l : addMonths(r, -1);
  const calendar = (
    <RangeCalendar
      months={months === 2 ? [left, r] : [r]}
      onMonthChange={(idx, m) => onViews(months === 2 ? (idx === 0 ? [m, r] : [left, m]) : [l, m])}
      start={draft.start}
      end={draft.end}
      hover={hover}
      onHover={onHover}
      onPick={onPick}
      today={today}
      max={today}
      large={sheet}
    />
  );

  const summary = (
    <p className="min-w-0 truncate text-[11.5px] text-muted-foreground">
      {count > 0 ? (
        <>
          <span className="font-medium text-foreground">
            {count} {count === 1 ? 'día' : 'días'}
          </span>
          <span className="mx-1.5 text-border">•</span>
        </>
      ) : draft.start ? (
        <span className="mr-1.5">{sheet ? 'Toca' : 'Elige'} el día final ·</span>
      ) : null}
      Hora de Colombia
    </p>
  );

  if (sheet) {
    return (
      <div
        ref={panelRef}
        role="dialog"
        aria-label={`Filtrar por fecha: ${fieldLabel}`}
        className="shadow-pop absolute inset-x-0 bottom-0 max-h-[92dvh] overflow-y-auto rounded-t-2xl bg-popover pb-[max(env(safe-area-inset-bottom),12px)] text-popover-foreground"
      >
        <div className="mx-auto mb-1 mt-2 h-1.5 w-12 rounded-full bg-muted-foreground/25" />
        <div className="flex items-center justify-between px-4 pb-2 pt-1">
          <p className="text-[15px] font-semibold tracking-[-0.01em]">{fieldLabel}</p>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="-mr-1.5 flex h-9 w-9 items-center justify-center rounded-full text-muted-foreground hover:bg-muted"
          >
            <X className="h-[18px] w-[18px]" />
          </button>
        </div>
        <div className="scrollbar-none flex gap-2 overflow-x-auto px-4 pb-3">
          {presets.map((p) => (
            <button
              key={p.value}
              type="button"
              onClick={() => onPreset(p.value)}
              className={cn(
                'h-9 shrink-0 rounded-full border px-3.5 text-[13.5px] transition-colors',
                p.active
                  ? 'border-accent bg-accent font-medium text-accent-foreground'
                  : 'border-border bg-background text-foreground/85',
              )}
            >
              {p.label}
            </button>
          ))}
        </div>
        <div className="px-4">{fields}</div>
        <div className="px-3 pt-3">{calendar}</div>
        <div className="mt-2 flex items-center gap-2 border-t border-border px-4 pt-3">
          <div className="min-w-0 flex-1">{summary}</div>
          {onClear ? (
            <Button variant="ghost" onClick={onClear} className="h-11 px-3">
              Quitar
            </Button>
          ) : null}
          <Button onClick={onApply} disabled={!complete} className="h-11 px-6">
            Aplicar
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={`Filtrar por fecha: ${fieldLabel}`}
      className="shadow-pop flex w-max overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground"
    >
      {/* Atajos: a un toque y se aplican de una. */}
      <div className="flex w-[228px] shrink-0 flex-col border-r border-border bg-muted/40 p-2">
        <p className="px-2.5 pb-1.5 pt-1 text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
          Atajos
        </p>
        {presets.map((p) => (
          <button
            key={p.value}
            type="button"
            onClick={() => onPreset(p.value)}
            className={cn(
              'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-[7px] text-left text-[13px] transition-colors',
              p.active
                ? 'bg-background font-medium text-foreground shadow-[0_0_0_1px_hsl(var(--border)),0_1px_2px_rgba(0,0,0,0.04)]'
                : 'text-foreground/80 hover:bg-background/70 hover:text-foreground',
            )}
          >
            <span className="truncate">{p.label}</span>
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
              {p.hint}
            </span>
          </button>
        ))}
      </div>

      <div className="flex flex-col">
        <div className="space-y-4 p-4">
          {fields}
          {calendar}
        </div>
        <div className="mt-auto flex items-center gap-2 border-t border-border px-4 py-3">
          <div className="min-w-0 flex-1">{summary}</div>
          {onClear ? (
            <Button variant="ghost" size="sm" onClick={onClear}>
              Quitar filtro
            </Button>
          ) : null}
          <Button size="sm" onClick={onApply} disabled={!complete} className="px-4">
            Aplicar
          </Button>
        </div>
      </div>
    </div>
  );
}

/** "Desde" / "Hasta": lo elegido, y cual de los dos toca elegir ahora. */
function DayField({
  label,
  value,
  active,
  placeholder,
}: {
  label: string;
  value: Ymd | null;
  active: boolean;
  placeholder: string;
}) {
  return (
    <div
      className={cn(
        'min-w-0 flex-1 rounded-lg border px-3 py-1.5 transition-[border-color,box-shadow]',
        active
          ? 'border-accent/60 bg-background shadow-[0_0_0_3px_hsl(var(--accent)/0.12)]'
          : 'border-border bg-background',
      )}
    >
      <p className="text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
        {label}
      </p>
      <p
        className={cn(
          'truncate text-[13px] tabular-nums leading-5',
          value ? 'font-medium text-foreground' : 'text-muted-foreground/70',
        )}
      >
        {value ? ymdLabel(value) : placeholder}
      </p>
    </div>
  );
}
