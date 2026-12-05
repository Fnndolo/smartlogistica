'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { Calendar, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { cn, replaceUrlParams } from '@/lib/utils';
import {
  PRESETS,
  type PresetValue,
  buildCustomRange,
  computeRange,
  customRangeLabel,
  isoToYmdInColombia,
  presetLabel,
  resolvePreset,
  todayYmdInColombia,
} from '@/lib/date-presets';

/** `label`: que fecha filtra ("Creado" en pedidos, "Recibida" en garantias). */
export function DateRangeFilter({ label: fieldLabel = 'Creado' }: { label?: string } = {}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const from = searchParams.get('from');
  const to = searchParams.get('to');
  const activePreset = resolvePreset(from, to);

  const [open, setOpen] = useState(false);
  // "Personalizado" elegido: abre las dos fechas (antes no pasaba nada al
  // tocarlo, porque el panel solo salia si YA habia un rango propio aplicado).
  const [customOpen, setCustomOpen] = useState(false);
  const [customFrom, setCustomFrom] = useState(isoToYmdInColombia(from));
  const [customTo, setCustomTo] = useState(isoToYmdInColombia(to));
  const popoverRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fromInputRef = useRef<HTMLInputElement>(null);

  // Cerrar al click afuera
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  // Cerrar con Escape
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open]);

  // Sync inputs custom con la URL cuando cambia
  useEffect(() => {
    setCustomFrom(isoToYmdInColombia(from));
    setCustomTo(isoToYmdInColombia(to));
  }, [from, to]);

  // Al abrir el panel de fechas propias, el cursor queda en "Desde".
  useEffect(() => {
    if (open && customOpen) fromInputRef.current?.focus();
  }, [open, customOpen]);

  const customShown = customOpen || activePreset === 'custom';

  function toggleOpen() {
    // Cada vez que se abre: las fechas propias solo si ya hay un rango propio.
    if (!open) setCustomOpen(activePreset === 'custom');
    setOpen(!open);
  }

  function applyPreset(value: PresetValue) {
    if (value === 'custom') {
      // Las dos fechas; si no hay nada, "Hasta" arranca en hoy.
      setCustomOpen(true);
      if (!customTo) setCustomTo(todayYmdInColombia());
      return;
    }
    setCustomOpen(false);
    const params = new URLSearchParams(searchParams.toString());
    const range = computeRange(value);
    params.set('from', range.from);
    params.set('to', range.to);
    params.delete('page');
    replaceUrlParams(pathname, params);
    setOpen(false);
  }

  const customRange = buildCustomRange(customFrom, customTo);
  const customInvalid = Boolean(customFrom && customTo && !customRange);

  function applyCustom() {
    if (!customRange) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set('from', customRange.from);
    params.set('to', customRange.to);
    params.delete('page');
    replaceUrlParams(pathname, params);
    setOpen(false);
  }

  function clearFilter() {
    const params = new URLSearchParams(searchParams.toString());
    params.delete('from');
    params.delete('to');
    params.delete('page');
    replaceUrlParams(pathname, params);
    setCustomOpen(false);
    setOpen(false);
  }

  // Un rango propio se lee tal cual ("12 nov – 30 nov"), no "Personalizado".
  const label =
    activePreset === 'custom'
      ? customRangeLabel(from, to)
      : activePreset
        ? presetLabel(activePreset)
        : 'Todas las fechas';
  const hasFilter = Boolean(from && to);

  const onDateKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && customRange) {
      e.preventDefault();
      applyCustom();
    }
  };

  return (
    <div className="relative">
      <Button
        ref={triggerRef}
        variant="outline"
        size="sm"
        onClick={toggleOpen}
        className={cn(
          'h-[34px] rounded-lg font-normal text-muted-foreground',
          hasFilter && 'border-accent/40',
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

      {open ? (
        <div
          ref={popoverRef}
          className="absolute left-0 top-full z-20 mt-2 w-72 overflow-hidden rounded-xl border border-border bg-popover shadow-lg"
        >
          <ul className="p-1.5">
            {PRESETS.map((preset) => {
              const isActive =
                preset.value === 'custom'
                  ? customShown
                  : !customOpen && activePreset === preset.value;
              return (
                <li key={preset.value}>
                  <button
                    type="button"
                    onClick={() => applyPreset(preset.value)}
                    aria-pressed={isActive}
                    className={cn(
                      'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors',
                      'hover:bg-muted',
                    )}
                  >
                    <span
                      className={cn(
                        'flex h-4 w-4 items-center justify-center rounded-full border',
                        isActive ? 'border-foreground' : 'border-muted-foreground/40',
                      )}
                    >
                      {isActive ? <span className="h-2 w-2 rounded-full bg-foreground" /> : null}
                    </span>
                    {preset.label}
                  </button>
                </li>
              );
            })}
          </ul>

          {customShown ? (
            <div className="border-t border-border bg-muted/30 p-3">
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1 text-xs text-muted-foreground">
                  Desde
                  <input
                    ref={fromInputRef}
                    type="date"
                    value={customFrom}
                    onChange={(e) => setCustomFrom(e.target.value)}
                    onKeyDown={onDateKey}
                    className="block h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                    max={customTo || undefined}
                  />
                </label>
                <label className="space-y-1 text-xs text-muted-foreground">
                  Hasta
                  <input
                    type="date"
                    value={customTo}
                    onChange={(e) => setCustomTo(e.target.value)}
                    onKeyDown={onDateKey}
                    className="block h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                    min={customFrom || undefined}
                  />
                </label>
              </div>
              {customInvalid ? (
                <p className="mt-2 text-[11px] text-destructive">
                  &quot;Desde&quot; tiene que ser antes de &quot;Hasta&quot;.
                </p>
              ) : null}
              <Button
                onClick={applyCustom}
                disabled={!customRange}
                size="sm"
                className="mt-3 w-full"
              >
                {customRange
                  ? `Aplicar · ${customRangeLabel(customRange.from, customRange.to)}`
                  : 'Aplicar'}
              </Button>
            </div>
          ) : null}

          <div className="border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
            Zona horaria: Colombia (GMT-5)
          </div>
        </div>
      ) : null}
    </div>
  );
}
