'use client';

import { ChevronLeft, ChevronRight } from 'lucide-react';

import { cn } from '@/lib/utils';

/**
 * Calendario de RANGO (uno o dos meses) para los filtros de fecha. Trabaja con
 * dias 'YYYY-MM-DD' (ya en hora Colombia): sin zonas horarias aqui adentro.
 *  - Cada mes se mueve SOLO con sus flechas (el otro se queda quieto); el de
 *    la izquierda siempre va antes que el de la derecha.
 *  - Primer clic: inicio. Segundo: fin (si es anterior, se invierten).
 *  - Mientras se elige el fin, el pase del mouse ya pinta el rango.
 *  - Los dias despues de `max` (hoy) no se pueden elegir.
 */

export type Ymd = string;

export interface MonthRef {
  year: number;
  /** 0-11 */
  month: number;
}

const MONTH_NAMES = [
  'Enero',
  'Febrero',
  'Marzo',
  'Abril',
  'Mayo',
  'Junio',
  'Julio',
  'Agosto',
  'Septiembre',
  'Octubre',
  'Noviembre',
  'Diciembre',
];
const MONTH_LONG = MONTH_NAMES.map((m) => m.toLowerCase());
/** La semana arranca el domingo, como el calendario de pared en Colombia. */
const WEEKDAYS = ['Do', 'Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sá'];

const pad = (n: number) => String(n).padStart(2, '0');

export function toYmd(year: number, month: number, day: number): Ymd {
  return `${year}-${pad(month + 1)}-${pad(day)}`;
}

export function monthOf(day: Ymd): MonthRef {
  return { year: Number(day.slice(0, 4)), month: Number(day.slice(5, 7)) - 1 };
}

/** Meses como numero corrido, para compararlos. */
export function monthIndex(ref: MonthRef): number {
  return ref.year * 12 + ref.month;
}

export function addMonths(ref: MonthRef, n: number): MonthRef {
  const total = ref.year * 12 + ref.month + n;
  return { year: Math.floor(total / 12), month: ((total % 12) + 12) % 12 };
}

/** Dias entre dos fechas, ambas incluidas ("1 al 3" = 3). */
export function daysBetween(a: Ymd, b: Ymd): number {
  const t = (d: Ymd) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  return Math.round(Math.abs(t(b) - t(a)) / 86_400_000) + 1;
}

/** "5 de diciembre de 2026" (para lectores de pantalla). */
function longLabel(day: Ymd): string {
  return `${Number(day.slice(8, 10))} de ${MONTH_LONG[Number(day.slice(5, 7)) - 1]} de ${day.slice(0, 4)}`;
}

/** 42 casillas (6 semanas, alto fijo): null = casilla vacia. */
function monthCells(ref: MonthRef): (Ymd | null)[] {
  const first = new Date(Date.UTC(ref.year, ref.month, 1)).getUTCDay();
  const days = new Date(Date.UTC(ref.year, ref.month + 1, 0)).getUTCDate();
  const cells: (Ymd | null)[] = Array.from({ length: first }, () => null);
  for (let d = 1; d <= days; d++) cells.push(toYmd(ref.year, ref.month, d));
  while (cells.length < 42) cells.push(null);
  return cells;
}

export interface RangeCalendarProps {
  /** Los meses a la vista, de izquierda a derecha (1 o 2, en orden). */
  months: MonthRef[];
  /** Una flecha movio el mes de la posicion `index`. */
  onMonthChange: (index: number, month: MonthRef) => void;
  start: Ymd | null;
  end: Ymd | null;
  /** Dia bajo el puntero mientras se elige el fin (vista previa del rango). */
  hover: Ymd | null;
  onHover: (day: Ymd | null) => void;
  onPick: (day: Ymd) => void;
  today: Ymd;
  /** Ultimo dia elegible (incluido). */
  max: Ymd;
  /** Casillas grandes (hoja del celular). */
  large?: boolean;
}

export function RangeCalendar({
  months,
  onMonthChange,
  start,
  end,
  hover,
  onHover,
  onPick,
  today,
  max,
  large = false,
}: RangeCalendarProps) {
  // Ninguno pasa del mes de `max` (hoy): despues no hay nada que filtrar.
  const maxIdx = monthIndex(monthOf(max));

  // Rango a pintar: el elegido, o la vista previa mientras se busca el fin.
  let lo: Ymd | null = null;
  let hi: Ymd | null = null;
  let preview = false;
  if (start && end) {
    lo = start;
    hi = end;
  } else if (start) {
    const other = hover && hover <= max ? hover : start;
    lo = other < start ? other : start;
    hi = other < start ? start : other;
    preview = other !== start;
  }

  return (
    <div className={cn('flex gap-6', large && 'w-full')} onMouseLeave={() => onHover(null)}>
      {months.map((ref, idx) => {
        const cells = monthCells(ref);
        const here = monthIndex(ref);
        // Sin chocar con el vecino: asi nunca se ven dos veces el mismo mes.
        const prevBlocked = idx > 0 && here - 1 <= monthIndex(months[idx - 1]!);
        const nextBlocked =
          here + 1 > maxIdx ||
          (idx < months.length - 1 && here + 1 >= monthIndex(months[idx + 1]!));
        return (
          <div key={`${ref.year}-${ref.month}`} className={cn(large ? 'w-full' : 'w-[252px]')}>
            <div className="mb-2 flex h-8 items-center">
              <NavButton
                dir="prev"
                disabled={prevBlocked}
                onClick={() => onMonthChange(idx, addMonths(ref, -1))}
              />
              <p className="flex-1 text-center text-[13px] font-semibold tracking-[-0.01em]">
                {MONTH_NAMES[ref.month]} <span className="text-muted-foreground">{ref.year}</span>
              </p>
              <NavButton
                dir="next"
                disabled={nextBlocked}
                onClick={() => onMonthChange(idx, addMonths(ref, 1))}
              />
            </div>
            <div className="grid grid-cols-7">
              {WEEKDAYS.map((w) => (
                <span
                  key={w}
                  className="flex h-7 items-center justify-center text-[10.5px] font-medium uppercase tracking-[0.06em] text-muted-foreground/80"
                >
                  {w}
                </span>
              ))}
              {cells.map((day, i) => {
                if (!day) return <span key={i} className={large ? 'h-11' : 'h-9'} />;
                const col = i % 7;
                const dayNum = Number(day.slice(8, 10));
                const lastOfMonth = !cells[i + 1];
                const disabled = day > max;
                const inRange = lo !== null && hi !== null && day >= lo && day <= hi;
                const isLo = day === lo;
                const isHi = day === hi;
                const endpoint = (isLo || isHi) && (!preview || day === start);
                const hoverEnd = preview && (isLo || isHi) && day !== start;
                const single = isLo && isHi;
                const isToday = day === today;
                return (
                  <div key={day} className={cn('relative', large ? 'h-11' : 'h-9')}>
                    {/* La banda del rango: une los dias de punta a punta. */}
                    {inRange && !single ? (
                      <span
                        aria-hidden
                        className={cn(
                          'absolute inset-y-[3px]',
                          preview ? 'bg-accent/[0.07]' : 'bg-accent/[0.11]',
                          isLo ? 'left-1/2' : 'left-0',
                          isHi ? 'right-1/2' : 'right-0',
                          !isLo && (col === 0 || dayNum === 1) && 'rounded-l-lg',
                          !isHi && (col === 6 || lastOfMonth) && 'rounded-r-lg',
                        )}
                      />
                    ) : null}
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => onPick(day)}
                      onMouseEnter={() => onHover(day)}
                      aria-label={longLabel(day)}
                      aria-pressed={endpoint}
                      className={cn(
                        'relative mx-auto flex flex-col items-center justify-center rounded-full tabular-nums transition-colors',
                        large ? 'h-11 w-11 text-[15px]' : 'h-9 w-9 text-[13px]',
                        endpoint
                          ? 'bg-accent font-semibold text-accent-foreground shadow-[0_1px_2px_rgba(0,0,0,0.12)]'
                          : hoverEnd
                            ? 'font-medium text-foreground ring-1 ring-inset ring-accent/60'
                            : disabled
                              ? 'cursor-not-allowed text-muted-foreground/35'
                              : inRange
                                ? 'text-foreground hover:bg-accent/15'
                                : 'text-foreground/90 hover:bg-muted',
                        isToday && !endpoint && 'font-semibold text-accent-ink',
                      )}
                    >
                      {dayNum}
                      {isToday ? (
                        <span
                          aria-hidden
                          className={cn(
                            'absolute bottom-[5px] h-[3px] w-[3px] rounded-full',
                            endpoint ? 'bg-accent-foreground' : 'bg-accent',
                          )}
                        />
                      ) : null}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function NavButton({
  dir,
  disabled,
  onClick,
}: {
  dir: 'prev' | 'next';
  disabled?: boolean;
  onClick: () => void;
}) {
  const Icon = dir === 'prev' ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={dir === 'prev' ? 'Mes anterior' : 'Mes siguiente'}
      className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
    >
      <Icon className="h-4 w-4" />
    </button>
  );
}
