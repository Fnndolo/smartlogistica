'use client';

import { useCallback, useMemo, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Flag,
  Paperclip,
  ShieldCheck,
  ShieldPlus,
  Store,
  Tag,
  Truck,
  UserRound,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  WARRANTY_STATUS_FILTER_ALL,
  type WarrantyFacets,
  type WarrantyListResponse,
  type WarrantySummary,
} from '@smartlogistica/shared';

import { useCurrentUser } from '@/components/providers/current-user-provider';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api-client';
import { cn, replaceUrlParams, titleCaseName } from '@/lib/utils';

import { ClaimChip } from '../orders/claim-chip';
import { DateRangeFilter } from '../orders/date-range-filter';
import { SearchFilter } from '../orders/search-filter';
import { useOrdersStream } from '../orders/use-orders-stream';
import { UploadTray } from './upload-queue';
import { WarrantyDrawer } from './warranty-drawer';
import {
  ClearWarrantyFilters,
  WarrantyMultiFilter,
  WarrantyStatusFilter,
  hasWarrantyFilters,
} from './warranty-filters';
import { WarrantyFormDialog } from './warranty-form';
import { WarrantyStatusBadge, formatDay, radicado } from './warranty-ui';

const PAGE_SIZE = 50;

type Counts = WarrantyListResponse['counts'];
type Tint = 'accent' | 'info' | 'warn' | 'bad';

const TINT: Record<Tint, string> = {
  accent: 'bg-accent/10 text-accent',
  info: 'bg-sky-500/10 text-sky-600 dark:text-sky-400',
  warn: 'bg-amber-500/12 text-amber-600 dark:text-amber-400',
  bad: 'bg-destructive/10 text-destructive',
};

/** El pulso: 4 metricas (como en Pedidos), con los filtros puestos menos el de estado. */
const TILES: {
  icon: LucideIcon;
  tint: Tint;
  label: string;
  sub: string;
  value: (c: Counts) => number;
}[] = [
  {
    icon: ShieldCheck,
    tint: 'accent',
    label: 'En trámite',
    sub: 'sin cerrar',
    value: (c) => c.received + c.inProgress,
  },
  { icon: Clock, tint: 'info', label: 'Recibidas', sub: 'en la tienda', value: (c) => c.received },
  {
    icon: Wrench,
    tint: 'warn',
    label: 'En proceso',
    sub: 'proveedor, reparación…',
    value: (c) => c.inProgress,
  },
  {
    icon: AlertTriangle,
    tint: 'bad',
    label: 'Más de 15 días',
    sub: 'abiertas, hay que moverlas',
    value: (c) => c.overdue,
  },
];

/** De la URL (español) a la consulta del API: ?responsable=x -> assignee=x. */
const URL_TO_API: [string, string][] = [
  ['estado', 'status'],
  ['q', 'q'],
  ['from', 'from'],
  ['to', 'to'],
  ['responsable', 'assignee'],
  ['tienda', 'store'],
  ['proveedor', 'supplier'],
  ['marca', 'brand'],
  ['cierre', 'resolution'],
  ['dir', 'dir'],
];

/**
 * GARANTIAS: la hoja de calculo hecha vista. Arriba el pulso, luego la
 * busqueda (mira todos los campos) y los filtros con el diseño de Pedidos
 * (estado, fecha de recepcion, responsable, tienda, proveedor, marca, motivo
 * de cierre), y la lista por fecha de recepcion: por defecto la mas reciente
 * arriba; la columna Fecha la invierte (?dir=asc).
 */
export function WarrantiesClient() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const qc = useQueryClient();
  const me = useCurrentUser();

  const page = Math.max(1, Number(searchParams.get('page')) || 1);
  const openId = searchParams.get('g');
  const [creating, setCreating] = useState(false);
  const filtered = hasWarrantyFilters(new URLSearchParams(searchParams.toString()));
  const statusValues = searchParams.getAll('estado');
  // Orden por fecha de recepcion: la mas reciente arriba salvo ?dir=asc.
  const dir: 'asc' | 'desc' = searchParams.get('dir') === 'asc' ? 'asc' : 'desc';
  // "Motivo de cierre" solo tiene sentido si se estan viendo cerradas.
  const seesClosed = statusValues.some(
    (v) => v === 'cerrada' || v === 'closed' || v === WARRANTY_STATUS_FILTER_ALL || v === 'all',
  );

  const setParams = useCallback(
    (patch: Record<string, string | null>) => {
      const params = new URLSearchParams(searchParams.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v) params.set(k, v);
        else params.delete(k);
      }
      replaceUrlParams(pathname, params);
    },
    [pathname, searchParams],
  );
  // Invertir el orden vuelve a la pagina 1 (la 3 de otro orden no es nada).
  const toggleDir = useCallback(
    () => setParams({ dir: dir === 'desc' ? 'asc' : null, page: null }),
    [dir, setParams],
  );

  const apiQuery = useMemo(() => {
    const p = new URLSearchParams();
    for (const [from, to] of URL_TO_API) {
      for (const v of searchParams.getAll(from)) if (v.trim()) p.append(to, v.trim());
    }
    p.set('page', String(page));
    p.set('limit', String(PAGE_SIZE));
    return p.toString();
  }, [searchParams, page]);

  const { data, isLoading, isPlaceholderData } = useQuery({
    queryKey: ['warranties', apiQuery],
    queryFn: () => api.get<WarrantyListResponse>(`/v1/warranties?${apiQuery}`),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const { data: facets } = useQuery({
    queryKey: ['warranty-facets'],
    queryFn: () => api.get<WarrantyFacets>('/v1/warranties/facets'),
    staleTime: 60_000,
  });

  // En vivo: otra persona radica, cambia un estado, sube un archivo o elimina.
  useOrdersStream(
    useCallback(
      (event) => {
        if (event?.kind !== 'warranty.changed') return;
        void qc.invalidateQueries({ queryKey: ['warranties'] });
        void qc.invalidateQueries({ queryKey: ['warranty-facets'] });
        const wid = typeof event.warrantyId === 'string' ? event.warrantyId : null;
        if (!wid) return;
        if (event.deleted === true) {
          // Su detalle ya no existe: no se recarga (seria un 404). Si estaba
          // abierta aqui, se cierra; quien la elimino ya cerro su panel.
          if (wid === openId) {
            setParams({ g: null, msg: null });
            if (event.actorId !== me?.id) {
              const who = typeof event.actorName === 'string' ? event.actorName : 'Alguien';
              toast(`${who} eliminó esta garantía`);
            }
          }
          return;
        }
        void qc.invalidateQueries({ queryKey: ['warranty', wid] });
        void qc.invalidateQueries({ queryKey: ['warranty-messages', wid] });
      },
      [qc, openId, setParams, me?.id],
    ),
  );

  const items = data?.items ?? [];
  const counts = data?.counts;
  const openCount = counts ? counts.received + counts.inProgress : null;
  const totalPages = data?.totalPages ?? 1;

  // Miga: el estado que se esta viendo.
  const statusCrumb = (() => {
    const v = statusValues.filter((x) => x !== 'tramite' && x !== 'open');
    if (v.length === 0) return 'En trámite';
    if (v.includes(WARRANTY_STATUS_FILTER_ALL) || v.includes('all')) return 'Todas';
    if (v.length > 1) return `${v.length} estados`;
    return counts?.statuses.find((s) => s.value === v[0])?.label ?? 'Filtradas';
  })();

  return (
    <div className="space-y-5">
      {/* Encabezado */}
      <div className="relative">
        <div
          aria-hidden
          className="pointer-events-none absolute -top-8 left-0 h-40 w-full max-w-[540px] rounded-full bg-accent/[0.07] blur-3xl"
        />
        <nav className="relative mb-1.5 flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          <span className="font-medium">Garantías</span>
          <span aria-hidden>·</span>
          <span>{statusCrumb}</span>
        </nav>
        <div className="relative flex flex-wrap items-center gap-3">
          <h1 className="text-[19px] font-semibold leading-tight tracking-[-0.02em]">Garantías</h1>
          {openCount !== null ? (
            <span className="rounded-full bg-accent/10 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-accent">
              {openCount} en trámite
            </span>
          ) : null}
          {data && filtered ? (
            <span className="text-[12px] text-muted-foreground">
              {data.total} {data.total === 1 ? 'coincide' : 'coinciden'}
            </span>
          ) : null}
          <div className="ml-auto">
            <Button onClick={() => setCreating(true)}>
              <ShieldPlus className="h-4 w-4" />
              Nueva garantía
            </Button>
          </div>
        </div>
      </div>

      {/* Pulso: 4 metricas (no filtran; los filtros estan abajo, como en Pedidos) */}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
        {TILES.map((t) => {
          const Icon = t.icon;
          const v = counts ? t.value(counts) : null;
          return (
            <div
              key={t.label}
              className="shadow-card flex flex-col items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-3 text-center transition-all hover:-translate-y-px hover:shadow-float"
            >
              <div className="flex items-center justify-center gap-2 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
                <span
                  className={cn(
                    'flex h-6 w-6 items-center justify-center rounded-md',
                    TINT[t.tint],
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                </span>
                {t.label}
              </div>
              {v === null ? (
                <div className="h-7 w-10 animate-pulse rounded bg-muted" />
              ) : (
                <div
                  className={cn(
                    'text-2xl font-semibold leading-none tracking-tight tabular-nums',
                    t.tint === 'bad' && v > 0 && 'text-destructive',
                  )}
                >
                  {v}
                </div>
              )}
              <div className="text-[11.5px] text-muted-foreground">{t.sub}</div>
            </div>
          );
        })}
      </div>

      {/* Busqueda + filtros (mismo diseño que Pedidos) */}
      <div className="flex flex-wrap items-center gap-2">
        <SearchFilter
          wide
          label="Buscar garantías"
          placeholder="Buscar cliente, cédula, IMEI, factura, proveedor, motivo…"
        />
        <WarrantyStatusFilter statuses={counts?.statuses} />
        <DateRangeFilter label="Recibida" />
        <WarrantyMultiFilter
          param="responsable"
          icon={UserRound}
          label="Responsable"
          options={facets?.assignees}
          format={(o) => (o.value === 'ninguno' ? o.label : titleCaseName(o.label))}
          manyLabel={(n) => `${n} personas`}
        />
        <WarrantyMultiFilter
          param="tienda"
          icon={Store}
          label="Tienda"
          allLabel="Todas"
          options={facets?.stores}
          format={(o) => titleCaseName(o.label)}
          manyLabel={(n) => `${n} tiendas`}
        />
        <WarrantyMultiFilter
          param="proveedor"
          icon={Truck}
          label="Proveedor"
          options={facets?.suppliers}
          manyLabel={(n) => `${n} proveedores`}
        />
        <WarrantyMultiFilter
          param="marca"
          icon={Tag}
          label="Marca"
          allLabel="Todas"
          options={facets?.brands}
          manyLabel={(n) => `${n} marcas`}
        />
        {seesClosed || searchParams.getAll('cierre').length > 0 ? (
          <WarrantyMultiFilter
            param="cierre"
            icon={Flag}
            label="Motivo de cierre"
            options={facets?.resolutions}
            manyLabel={(n) => `${n} motivos`}
          />
        ) : null}
        <ClearWarrantyFilters />
      </div>

      {/* Lista */}
      <div className={cn('transition-opacity', isPlaceholderData && 'opacity-60')}>
        {isLoading ? (
          <div className="space-y-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="h-16 animate-pulse rounded-xl bg-muted/60" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <EmptyState filtered={filtered} onCreate={() => setCreating(true)} />
        ) : (
          <>
            <WarrantyTable
              items={items}
              meId={me?.id ?? ''}
              dir={dir}
              onToggleDir={toggleDir}
              onOpen={(id) => setParams({ g: id })}
            />
            <div className="space-y-2 md:hidden">
              <div className="flex justify-end">
                <DateSortButton dir={dir} onToggle={toggleDir} verbose />
              </div>
              {items.map((w) => (
                <Card key={w.id} w={w} meId={me?.id ?? ''} onOpen={() => setParams({ g: w.id })} />
              ))}
            </div>
          </>
        )}
      </div>

      {totalPages > 1 ? (
        <div className="flex items-center justify-end gap-2 text-[12.5px] text-muted-foreground">
          <span className="font-mono">
            {page} / {totalPages}
          </span>
          <Button
            size="icon"
            variant="outline"
            disabled={page <= 1}
            onClick={() => setParams({ page: page - 1 > 1 ? String(page - 1) : null })}
            aria-label="Anterior"
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button
            size="icon"
            variant="outline"
            disabled={page >= totalPages}
            onClick={() => setParams({ page: String(page + 1) })}
            aria-label="Siguiente"
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      ) : null}

      {creating ? (
        <WarrantyFormDialog
          onClose={() => setCreating(false)}
          onSaved={(detail) => {
            setCreating(false);
            void qc.invalidateQueries({ queryKey: ['warranties'] });
            void qc.invalidateQueries({ queryKey: ['warranty-suggestions'] });
            setParams({ g: detail.id });
          }}
          onOpenWarranty={(id) => {
            setCreating(false);
            setParams({ g: id });
          }}
        />
      ) : null}
      {openId ? (
        <WarrantyDrawer
          id={openId}
          // Desde una mencion: &msg= salta a ese mensaje de la conversacion.
          focusMessageId={searchParams.get('msg')}
          onClose={() => setParams({ g: null, msg: null })}
        />
      ) : null}
      {/* Archivos subiendo por detras: el aviso, solo con el panel cerrado. */}
      {!openId ? <UploadTray onOpen={(id) => setParams({ g: id })} /> : null}
    </div>
  );
}

/**
 * La tabla de escritorio. Anchos FIJOS por columna (table-fixed + colgroup):
 * Motivo, el texto largo, se queda con lo que sobra. Por debajo de ~1180 px
 * (portatiles de 1440 o menos) desliza DENTRO de su tarjeta en vez de aplastar
 * Motivo o cortar el estado, como la tabla de la sede.
 */
function WarrantyTable({
  items,
  meId,
  dir,
  onToggleDir,
  onOpen,
}: {
  items: WarrantySummary[];
  meId: string;
  dir: 'asc' | 'desc';
  onToggleDir: () => void;
  onOpen: (id: string) => void;
}) {
  return (
    <div className="shadow-card hidden overflow-x-auto rounded-xl border border-border bg-card md:block">
      <table className="w-full min-w-[1180px] table-fixed text-left">
        <colgroup>
          <col className="w-[80px]" />
          <col className="w-[100px]" />
          <col className="w-[168px]" />
          <col className="w-[176px]" />
          <col />
          <col className="w-[96px]" />
          <col className="w-[120px]" />
          <col className="w-[124px]" />
          <col className="w-[200px]" />
        </colgroup>
        <thead className="border-b border-border bg-muted/30 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
          <tr>
            <th className="px-4 py-2.5">Radicado</th>
            <th className="px-3 py-2.5" aria-sort={dir === 'asc' ? 'ascending' : 'descending'}>
              <DateSortButton dir={dir} onToggle={onToggleDir} />
            </th>
            <th className="px-3 py-2.5">Cliente</th>
            <th className="px-3 py-2.5">Equipo</th>
            <th className="px-3 py-2.5">Motivo</th>
            <th className="px-3 py-2.5">Tienda</th>
            <th className="px-3 py-2.5">Proveedor</th>
            <th className="px-3 py-2.5">Responsable</th>
            <th className="px-3 py-2.5">Estado</th>
          </tr>
        </thead>
        <tbody>
          {items.map((w) => (
            <Row key={w.id} w={w} meId={meId} onOpen={() => onOpen(w.id)} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Row({ w, meId, onOpen }: { w: WarrantySummary; meId: string; onOpen: () => void }) {
  return (
    <tr
      onClick={onOpen}
      className="group cursor-pointer border-b border-border/70 transition-colors last:border-0 hover:bg-accent/[0.04]"
    >
      <td className="px-4 py-3 align-top">
        <span className="font-mono text-[12px] font-semibold text-accent-ink">
          {radicado(w.number)}
        </span>
      </td>
      <td className="whitespace-nowrap px-3 py-3 align-top text-[12.5px] tabular-nums text-muted-foreground">
        {formatDay(w.receivedAt)}
      </td>
      <td className="px-3 py-3 align-top">
        <p className="truncate text-[13px] font-medium">{titleCaseName(w.customerName)}</p>
        <p className="font-mono text-[11px] text-muted-foreground">{w.customerDocument}</p>
      </td>
      <td className="px-3 py-3 align-top">
        <p className="truncate text-[13px]">
          {w.brand} {w.model}
        </p>
        <p className="flex items-center gap-1.5 truncate font-mono text-[11px] text-muted-foreground">
          {w.serial}
          {w.fileCount > 0 ? (
            <span
              className="inline-flex items-center gap-0.5 font-sans"
              title={`${w.fileCount} archivos`}
            >
              <Paperclip className="h-3 w-3" />
              {w.fileCount}
            </span>
          ) : null}
        </p>
      </td>
      <td className="px-3 py-3 align-top">
        <p className="line-clamp-2 text-[12.5px] text-foreground/85">{w.reason}</p>
      </td>
      <td className="px-3 py-3 align-top text-[12.5px] text-muted-foreground">
        {titleCaseName(w.store)}
      </td>
      <td className="px-3 py-3 align-top">
        <SupplierCell w={w} />
      </td>
      <td className="px-3 py-3 align-top">
        <AssigneeCell w={w} meId={meId} />
      </td>
      <td className="px-3 py-3 align-top">
        <WarrantyStatusBadge status={w.status} resolution={w.resolution} className="max-w-full" />
      </td>
    </tr>
  );
}

function Card({ w, meId, onOpen }: { w: WarrantySummary; meId: string; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="shadow-card w-full rounded-xl border border-border bg-card p-3.5 text-left transition active:scale-[0.99]"
    >
      <div className="flex items-center gap-2">
        <span className="font-mono text-[12px] font-semibold text-accent-ink">
          {radicado(w.number)}
        </span>
        <WarrantyStatusBadge status={w.status} resolution={w.resolution} />
        <span className="ml-auto flex items-center gap-2">
          <span className="text-[11.5px] tabular-nums text-muted-foreground">
            {formatDay(w.receivedAt)}
          </span>
          {w.assigneeName ? (
            <ClaimChip
              userId={w.assigneeId ?? w.assigneeName}
              name={w.assigneeName}
              mine={!!w.assigneeId && w.assigneeId === meId}
            />
          ) : null}
        </span>
      </div>
      <p className="mt-2 truncate text-[14px] font-medium">{titleCaseName(w.customerName)}</p>
      <p className="truncate text-[12.5px] text-muted-foreground">
        {w.brand} {w.model} · <span className="font-mono">{w.serial}</span>
      </p>
      <p className="mt-1.5 line-clamp-2 text-[12.5px] text-foreground/80">{w.reason}</p>
      {w.supplier ? (
        <div className="mt-2">
          <SupplierCell w={w} />
        </div>
      ) : null}
    </button>
  );
}

/**
 * "Fecha" con su flecha (como en Pedidos): por defecto la mas reciente arriba,
 * un clic la invierte. En movil, sin encabezado de tabla, dice el orden en
 * palabras.
 */
function DateSortButton({
  dir,
  onToggle,
  verbose = false,
}: {
  dir: 'asc' | 'desc';
  onToggle: () => void;
  verbose?: boolean;
}) {
  const tip =
    dir === 'desc'
      ? 'Más recientes primero · clic para ver las más antiguas'
      : 'Más antiguas primero · clic para ver las más recientes';
  return (
    <button
      type="button"
      onClick={onToggle}
      title={tip}
      aria-label={tip}
      className={cn(
        // text-transform/letter-spacing no se heredan en <button>: se repiten.
        'inline-flex items-center gap-1 rounded font-semibold transition-colors hover:text-foreground',
        verbose
          ? 'text-[12px] text-muted-foreground'
          : 'text-[10.5px] uppercase tracking-wider text-foreground',
      )}
    >
      {verbose ? (dir === 'desc' ? 'Más recientes' : 'Más antiguas') : 'Fecha'}
      <ChevronDown className={cn('h-3 w-3 transition-transform', dir === 'asc' && 'rotate-180')} />
    </button>
  );
}

/**
 * Responsable: su ficha (iniciales en su color personal, la mia solida) y el
 * primer nombre; el completo al pasar el mouse. Los de la hoja que ya no estan
 * en el equipo (sin id) salen tenues.
 */
function AssigneeCell({ w, meId }: { w: WarrantySummary; meId: string }) {
  if (!w.assigneeName) return <span className="text-[12.5px] text-muted-foreground/50">—</span>;
  const full = titleCaseName(w.assigneeName);
  const gone = !w.assigneeId;
  return (
    <span
      className="flex min-w-0 items-center gap-2"
      title={gone ? `${full} · ya no está en el equipo` : full}
    >
      <ClaimChip
        userId={w.assigneeId ?? w.assigneeName}
        name={w.assigneeName}
        mine={!gone && w.assigneeId === meId}
      />
      <span className={cn('truncate text-[12.5px]', gone && 'text-muted-foreground')}>
        {full.split(/\s+/)[0]}
      </span>
    </span>
  );
}

/**
 * Proveedor de la garantia. Si el equipo ESTA alla ahora se resalta en ambar
 * (es lo que hay que perseguir); si ya volvio queda en gris como referencia.
 */
function SupplierCell({ w }: { w: WarrantySummary }) {
  if (!w.supplier) return <span className="text-[12.5px] text-muted-foreground/50">—</span>;
  const there = w.status === 'at_supplier';
  return (
    <span
      title={there ? `El equipo está en ${w.supplier}` : w.supplier}
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 truncate text-[12.5px]',
        there ? 'font-medium text-amber-700 dark:text-amber-400' : 'text-muted-foreground',
      )}
    >
      <Truck className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{w.supplier}</span>
    </span>
  );
}

function EmptyState({ filtered, onCreate }: { filtered: boolean; onCreate: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-card/50 px-6 py-14 text-center">
      <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-accent/10 text-accent">
        <ShieldPlus className="h-5 w-5" />
      </span>
      <div>
        <p className="text-[14px] font-medium">
          {filtered ? 'Ninguna garantía coincide' : 'No hay garantías en trámite'}
        </p>
        <p className="mt-0.5 text-[12.5px] text-muted-foreground">
          {filtered
            ? 'Prueba con otra búsqueda o quita algún filtro.'
            : 'Cuando un cliente traiga un equipo, radícalo aquí.'}
        </p>
      </div>
      {filtered ? (
        <ClearWarrantyFilters />
      ) : (
        <Button variant="outline" onClick={onCreate}>
          <ShieldPlus className="h-4 w-4" />
          Nueva garantía
        </Button>
      )}
    </div>
  );
}
