import { endOfDay, startOfDay, startOfMonth, subDays } from 'date-fns';
import { formatInTimeZone, fromZonedTime, toZonedTime } from 'date-fns-tz';
import { es } from 'date-fns/locale/es';

/**
 * SmartLogistica opera 100% en zona Colombia (sin DST). Todos los filtros de
 * fecha se calculan aqui y devuelven ISO UTC strings para mandar al API.
 */
export const TIMEZONE = 'America/Bogota';

export const PRESETS = [
  { value: 'today', label: 'Hoy' },
  { value: 'yesterday', label: 'Ayer' },
  { value: 'last7', label: 'Últimos 7 días' },
  { value: 'currentMonth', label: 'Mes actual' },
  { value: 'last30', label: 'Últimos 30 días' },
  { value: 'custom', label: 'Personalizado' },
] as const;

export type PresetValue = (typeof PRESETS)[number]['value'];

export interface DateRange {
  from: string; // ISO UTC
  to: string; // ISO UTC
}

/** Calcula el rango UTC ISO equivalente al preset, interpretado en hora Colombia. */
export function computeRange(preset: Exclude<PresetValue, 'custom'>): DateRange {
  const nowLocal = toZonedTime(new Date(), TIMEZONE);

  let startLocal: Date;
  let endLocal: Date;

  switch (preset) {
    case 'today':
      startLocal = startOfDay(nowLocal);
      endLocal = endOfDay(nowLocal);
      break;
    case 'yesterday': {
      const y = subDays(nowLocal, 1);
      startLocal = startOfDay(y);
      endLocal = endOfDay(y);
      break;
    }
    case 'last7':
      startLocal = startOfDay(subDays(nowLocal, 6));
      endLocal = endOfDay(nowLocal);
      break;
    case 'currentMonth':
      startLocal = startOfMonth(nowLocal);
      endLocal = endOfDay(nowLocal);
      break;
    case 'last30':
      startLocal = startOfDay(subDays(nowLocal, 29));
      endLocal = endOfDay(nowLocal);
      break;
  }

  return {
    from: fromZonedTime(startLocal, TIMEZONE).toISOString(),
    to: fromZonedTime(endLocal, TIMEZONE).toISOString(),
  };
}

/** Construye un rango UTC ISO a partir de dos strings YYYY-MM-DD en hora Colombia. */
export function buildCustomRange(fromYmd: string, toYmd: string): DateRange | null {
  if (!fromYmd || !toYmd) return null;
  const fromLocal = startOfDay(toZonedTime(new Date(`${fromYmd}T12:00:00Z`), TIMEZONE));
  const toLocal = endOfDay(toZonedTime(new Date(`${toYmd}T12:00:00Z`), TIMEZONE));
  if (fromLocal > toLocal) return null;
  return {
    from: fromZonedTime(fromLocal, TIMEZONE).toISOString(),
    to: fromZonedTime(toLocal, TIMEZONE).toISOString(),
  };
}

/** Dado from/to UTC actuales, devuelve cual preset matchea (o 'custom' si ninguno). */
export function resolvePreset(from: string | null, to: string | null): PresetValue | null {
  if (!from || !to) return null;
  for (const preset of PRESETS) {
    if (preset.value === 'custom') continue;
    const range = computeRange(preset.value);
    // Tolerancia de 1 minuto para evitar drifts por el segundo del calculo
    if (
      Math.abs(new Date(range.from).getTime() - new Date(from).getTime()) < 60_000 &&
      Math.abs(new Date(range.to).getTime() - new Date(to).getTime()) < 60_000
    ) {
      return preset.value;
    }
  }
  return 'custom';
}

export function presetLabel(preset: PresetValue | null): string {
  if (!preset) return 'Todas las fechas';
  return PRESETS.find((p) => p.value === preset)?.label ?? 'Todas las fechas';
}

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/**
 * Un rango propio como se lee: "12 – 30 nov", "28 nov – 4 dic", "3 dic" (un
 * solo dia) o con año si no es el actual ("28 dic 2025 – 4 ene").
 */
export function customRangeLabel(from: string | null, to: string | null): string {
  return ymdRangeLabel(isoToYmdInColombia(from), isoToYmdInColombia(to));
}

/** Lo mismo que customRangeLabel, con dias 'YYYY-MM-DD' (hora Colombia). */
export function ymdRangeLabel(a: string, b: string): string {
  if (!a || !b) return 'Personalizado';
  const thisYear = todayYmdInColombia().slice(0, 4);
  const fmt = (ymd: string, withMonth = true) => {
    const [y, m, d] = ymd.split('-');
    if (!withMonth) return String(Number(d));
    const base = `${Number(d)} ${MONTHS[Number(m) - 1] ?? ''}`;
    return y === thisYear ? base : `${base} ${y}`;
  };
  if (a === b) return fmt(a);
  // Mismo mes y año: el mes una sola vez ("12 – 30 nov").
  if (a.slice(0, 7) === b.slice(0, 7)) return `${fmt(a, false)} – ${fmt(b)}`;
  return `${fmt(a)} – ${fmt(b)}`;
}

/** Un dia 'YYYY-MM-DD' con su año: "12 nov 2026". */
export function ymdLabel(ymd: string): string {
  const [y, m, d] = ymd.split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1] ?? ''} ${y}`;
}

/** Hoy en Colombia como YYYY-MM-DD (para los inputs `date`). */
export function todayYmdInColombia(): string {
  return isoToYmdInColombia(new Date().toISOString());
}

/** Convierte un ISO UTC en YYYY-MM-DD interpretado en hora Colombia (para inputs `date`). */
export function isoToYmdInColombia(iso: string | null): string {
  if (!iso) return '';
  const zoned = toZonedTime(new Date(iso), TIMEZONE);
  const y = zoned.getFullYear();
  const m = String(zoned.getMonth() + 1).padStart(2, '0');
  const d = String(zoned.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Fecha/hora en hora Colombia, con el MISMO resultado en el servidor y en el
 * navegador. `format()` de date-fns usa la zona de quien lo ejecuta: el
 * servidor de produccion corre en UTC y el navegador en Colombia, asi que una
 * tabla pintada en el servidor mostraba otra hora que la del navegador y React
 * descartaba el HTML y rehacia la pagina entera (error #418 de hidratacion).
 */
export function formatColombia(date: Date | string, pattern: string): string {
  return formatInTimeZone(date, TIMEZONE, pattern, { locale: es });
}
