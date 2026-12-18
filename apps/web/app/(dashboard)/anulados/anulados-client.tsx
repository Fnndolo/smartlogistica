'use client';

import { useCallback, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns/format';
import { es } from 'date-fns/locale/es';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  FileX2,
  Info,
  Layers,
  Loader2,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  OrderSummary,
  VoidedOrderRow,
  VoidedOrdersResponse,
  VoidedOrdersView,
} from '@smartlogistica/shared';

import { useCurrentUser } from '@/components/providers/current-user-provider';
import { Button } from '@/components/ui/button';
import { ApiError, api } from '@/lib/api-client';
import { canManageOrders, canVoidInAlegra, isAdmin } from '@/lib/rbac';
import { cn, replaceUrlParams, titleCaseName } from '@/lib/utils';

import { OrderDrawer } from '../orders/order-drawer';
import { SearchFilter } from '../orders/search-filter';
import { useOrdersStream } from '../orders/use-orders-stream';
import {
  RestoreVoidDialog,
  VoidInAlegraDialog,
  VoidStateBadge,
  canRestoreVoid,
  voidStateOf,
} from '../orders/void-ui';

const VIEWS: { value: VoidedOrdersView; label: string; icon: LucideIcon }[] = [
  { value: 'pendientes', label: 'Por anular en Alegra', icon: Clock3 },
  { value: 'anuladas', label: 'Anuladas en Alegra', icon: CheckCircle2 },
  { value: 'todas', label: 'Todas', icon: Layers },
];

function viewOf(v: string | null): VoidedOrdersView {
  return v === 'anuladas' || v === 'todas' ? v : 'pendientes';
}

type Dialog = { kind: 'alegra' | 'restore'; row: VoidedOrderRow } | null;

export function AnuladosClient() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const qc = useQueryClient();
  const me = useCurrentUser();

  const vista = viewOf(searchParams.get('vista'));
  const q = (searchParams.get('q') ?? '').trim();
  const page = Math.max(1, Number(searchParams.get('page')) || 1);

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

  const apiQuery = (() => {
    const p = new URLSearchParams({ vista, page: String(page) });
    if (q) p.set('q', q);
    return p.toString();
  })();

  const { data, isLoading, isPlaceholderData } = useQuery({
    queryKey: ['voided-orders', apiQuery],
    queryFn: () => api.get<VoidedOrdersResponse>(`/v1/orders/voided?${apiQuery}`),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });

  // En vivo: alguien anula, restaura o contabilidad anula en Alegra.
  useOrdersStream(
    useCallback(
      (event) => {
        if (event?.kind !== 'orders.refresh') return;
        void qc.invalidateQueries({ queryKey: ['voided-orders'] });
      },
      [qc],
    ),
  );

  // El pedido abierto en el drawer (se trae al hacer clic, como en Chats).
  const [openOrder, setOpenOrder] = useState<OrderSummary | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const openRow = async (orderId: string): Promise<void> => {
    setOpening(orderId);
    try {
      setOpenOrder(await api.get<OrderSummary>(`/v1/orders/${orderId}`));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo abrir ese pedido');
    } finally {
      setOpening(null);
    }
  };

  const [dialog, setDialog] = useState<Dialog>(null);

  const canVoid = data?.canVoid ?? canVoidInAlegra(me);
  const meCtx = me ? { id: me.id, isAdmin: isAdmin(me.role), canVoid } : null;
  const items = data?.items ?? [];
  const counts = data?.counts;
  const totalPages = data?.totalPages ?? 1;
  const countOf = (v: VoidedOrdersView): number | null =>
    !counts
      ? null
      : v === 'pendientes'
        ? counts.pending
        : v === 'anuladas'
          ? counts.voided
          : counts.pending + counts.voided;

  return (
    <div className="space-y-5">
      {/* Encabezado */}
      <div className="relative">
        <div
          aria-hidden
          className="pointer-events-none absolute -top-8 left-0 h-40 w-full max-w-[540px] rounded-full bg-destructive/[0.05] blur-3xl"
        />
        <nav className="relative mb-1.5 flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          <span className="font-medium">Anulados</span>
          <span aria-hidden>·</span>
          <span>{VIEWS.find((v) => v.value === vista)?.label}</span>
        </nav>
        <div className="relative flex flex-wrap items-center gap-3">
          <h1 className="text-[19px] font-semibold leading-tight tracking-[-0.02em]">Anulados</h1>
          {counts ? (
            <span
              className={cn(
                'rounded-full px-2.5 py-0.5 font-mono text-[11px] font-semibold',
                counts.pending > 0
                  ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  : 'bg-muted text-muted-foreground',
              )}
            >
              {counts.pending} por anular en Alegra
            </span>
          ) : null}
        </div>
        <p className="relative mt-1 max-w-[680px] text-[12.5px] leading-[1.5] text-muted-foreground">
          Ventas que se anularon desde el pedido. La pastilla dice si la factura{' '}
          <b className="text-foreground">ya se anuló de verdad en Alegra</b> o si todavía falta.
        </p>
      </div>

      {/* Pestañas + busqueda */}
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label="Estado en Alegra"
          className="flex max-w-full items-center gap-1 overflow-x-auto rounded-[12px] border border-border bg-card p-1 shadow-card"
        >
          {VIEWS.map((v) => {
            const active = v.value === vista;
            const n = countOf(v.value);
            const Icon = v.icon;
            return (
              <button
                key={v.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() =>
                  setParams({ vista: v.value === 'pendientes' ? null : v.value, page: null })
                }
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[9px] px-3 py-1.5 text-[12.5px] font-semibold transition-colors',
                  active
                    ? 'bg-wash text-accent-ink'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                {v.label}
                {n !== null ? (
                  <span
                    className={cn(
                      'rounded-full px-1.5 font-mono text-[10.5px] tabular-nums',
                      active ? 'bg-accent/15' : 'bg-muted',
                    )}
                  >
                    {n}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        <SearchFilter
          wide
          label="Buscar anulados"
          placeholder="Buscar pedido, cliente, cédula, factura o motivo…"
        />
      </div>

      {data && !data.canVoid ? (
        <p className="flex items-start gap-2 rounded-[12px] border border-border bg-muted/30 px-3.5 py-2.5 text-[12.5px] leading-[1.45] text-muted-foreground">
          <Info className="mt-px h-3.5 w-3.5 shrink-0 text-accent" />
          Contabilidad anula estas facturas en Alegra. El propietario da ese permiso desde Equipo.
        </p>
      ) : null}

      {/* Lista */}
      <div className={cn('transition-opacity', isPlaceholderData && 'opacity-60')}>
        {isLoading ? (
          <div className="space-y-2">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="h-16 animate-pulse rounded-xl bg-muted/60" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <EmptyState vista={vista} filtered={Boolean(q)} />
        ) : (
          <>
            <div className="shadow-card hidden overflow-x-auto rounded-xl border border-border bg-card md:block">
              <table className="w-full min-w-[1120px] table-fixed text-left">
                <colgroup>
                  <col className="w-[132px]" />
                  <col className="w-[180px]" />
                  <col className="w-[110px]" />
                  <col className="w-[132px]" />
                  <col />
                  <col className="w-[150px]" />
                  <col className="w-[176px]" />
                  <col className="w-[180px]" />
                </colgroup>
                <thead className="border-b border-border bg-muted/30 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5">Pedido</th>
                    <th className="px-3 py-2.5">Cliente</th>
                    <th className="px-3 py-2.5">Sede</th>
                    <th className="px-3 py-2.5">Factura</th>
                    <th className="px-3 py-2.5">Motivo</th>
                    <th className="px-3 py-2.5">Anulada por</th>
                    <th className="px-3 py-2.5">Alegra</th>
                    <th className="px-3 py-2.5" aria-label="Acciones" />
                  </tr>
                </thead>
                <tbody>
                  {items.map((r) => (
                    <tr
                      key={r.orderId}
                      onClick={() => void openRow(r.orderId)}
                      className="group cursor-pointer border-b border-border/70 transition-colors last:border-0 hover:bg-accent/[0.04]"
                    >
                      <td className="px-4 py-3 align-top">
                        <span className="inline-flex items-center gap-1.5 font-mono text-[12px] font-semibold text-accent-ink">
                          {opening === r.orderId ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : null}
                          <span className="truncate">{r.externalId}</span>
                        </span>
                        {r.product ? (
                          <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-[1.35] text-muted-foreground">
                            {r.product}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-3 py-3 align-top">
                        <p className="truncate text-[13px] font-medium">
                          {titleCaseName(r.customerName)}
                        </p>
                        {r.customerDocument ? (
                          <p className="font-mono text-[11px] text-muted-foreground">
                            {r.customerDocument}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-3 py-3 align-top text-[12.5px] text-muted-foreground">
                        {r.warehouseName ?? '—'}
                      </td>
                      <td className="px-3 py-3 align-top">
                        <InvoiceCell row={r} />
                      </td>
                      <td className="px-3 py-3 align-top">
                        <p className="line-clamp-2 text-[12.5px] text-foreground/85">
                          {r.void.reason}
                        </p>
                      </td>
                      <td className="px-3 py-3 align-top text-[12.5px]">
                        <p className="truncate">{r.void.requestedByName ?? '—'}</p>
                        <p className="text-[11.5px] tabular-nums text-muted-foreground">
                          {formatWhen(r.void.requestedAt)}
                        </p>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <AlegraCell row={r} />
                      </td>
                      <td className="px-3 py-3 align-top">
                        <RowActions
                          row={r}
                          canVoid={canVoid}
                          canRestore={canRestoreVoid(r.void, meCtx)}
                          onDialog={setDialog}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Celular: tarjetas */}
            <div className="space-y-2 md:hidden">
              {items.map((r) => (
                <div
                  key={r.orderId}
                  role="button"
                  tabIndex={0}
                  onClick={() => void openRow(r.orderId)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void openRow(r.orderId);
                  }}
                  className="shadow-card rounded-xl border border-border bg-card p-3.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-mono text-[12px] font-semibold text-accent-ink">
                        {r.externalId}
                        {r.warehouseName ? (
                          <span className="font-sans font-normal text-muted-foreground">
                            {' '}
                            · {r.warehouseName}
                          </span>
                        ) : null}
                      </p>
                      <p className="mt-0.5 truncate text-[13px] font-medium">
                        {titleCaseName(r.customerName)}
                      </p>
                    </div>
                    <VoidStateBadge info={r.void} />
                  </div>
                  <div className="mt-2 flex items-center gap-2 text-[12px] text-muted-foreground">
                    <InvoiceCell row={r} inline />
                  </div>
                  <p className="mt-1.5 line-clamp-2 text-[12.5px] text-foreground/85">
                    {r.void.reason}
                  </p>
                  <p className="mt-1 text-[11.5px] text-muted-foreground">
                    {r.void.requestedByName ?? '—'} · {formatWhen(r.void.requestedAt)}
                  </p>
                  <div className="mt-2.5">
                    <RowActions
                      row={r}
                      canVoid={canVoid}
                      canRestore={canRestoreVoid(r.void, meCtx)}
                      onDialog={setDialog}
                    />
                  </div>
                </div>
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

      {dialog?.kind === 'alegra' ? (
        <VoidInAlegraDialog
          orderId={dialog.row.orderId}
          externalId={dialog.row.externalId}
          invoiceNumber={dialog.row.invoice?.number ?? '—'}
          onClose={() => setDialog(null)}
        />
      ) : dialog?.kind === 'restore' ? (
        <RestoreVoidDialog
          orderId={dialog.row.orderId}
          externalId={dialog.row.externalId}
          onClose={() => setDialog(null)}
        />
      ) : null}

      <OrderDrawer
        order={openOrder}
        onClose={() => setOpenOrder(null)}
        // Sin Facturar (operador sin permiso de anular) se abre la conversacion.
        initialTab={canManageOrders(me?.role) || canVoid ? 'facturar' : 'conversacion'}
      />
    </div>
  );
}

function InvoiceCell({ row, inline = false }: { row: VoidedOrderRow; inline?: boolean }) {
  if (!row.invoice) return <span className="text-[12.5px] text-muted-foreground">—</span>;
  const voided = voidStateOf(row.void) === 'voided';
  const number = (
    <span
      className={cn(
        'font-mono text-[12px] font-semibold text-foreground',
        voided && 'line-through decoration-muted-foreground/60',
      )}
    >
      {row.invoice.number}
    </span>
  );
  const total = (
    <span className="text-[11.5px] tabular-nums text-muted-foreground">
      {formatCOP(Number(row.invoice.total))}
    </span>
  );
  return inline ? (
    <>
      {number}
      <span aria-hidden>·</span>
      {total}
    </>
  ) : (
    <>
      <p>{number}</p>
      <p>{total}</p>
    </>
  );
}

function AlegraCell({ row }: { row: VoidedOrderRow }) {
  const state = voidStateOf(row.void);
  return (
    <div className="min-w-0">
      <VoidStateBadge info={row.void} className="max-w-full" />
      {state === 'voided' ? (
        <p className="mt-1 truncate text-[11.5px] text-muted-foreground">
          {row.void.alegraVoidedByName ?? '—'}
          {row.void.alegraVoidedAt ? ` · ${formatWhen(row.void.alegraVoidedAt)}` : ''}
        </p>
      ) : state === 'error' ? (
        <p
          className="mt-1 line-clamp-2 text-[11.5px] leading-[1.35] text-destructive"
          title={row.void.alegraError ?? undefined}
        >
          {row.void.alegraError}
        </p>
      ) : null}
    </div>
  );
}

function RowActions({
  row,
  canVoid,
  canRestore,
  onDialog,
}: {
  row: VoidedOrderRow;
  canVoid: boolean;
  canRestore: boolean;
  onDialog: (d: Dialog) => void;
}) {
  const state = voidStateOf(row.void);
  if (state === 'voided') return null;
  return (
    // Los botones no abren el pedido (la fila si).
    <div
      className="flex flex-wrap items-center justify-end gap-1.5 max-md:justify-start"
      onClick={(e) => e.stopPropagation()}
    >
      {canRestore ? (
        <Button
          variant="outline"
          size="sm"
          onClick={() => onDialog({ kind: 'restore', row })}
          className="h-8 rounded-[9px] px-2.5 text-[12px] font-bold text-muted-foreground shadow-none hover:border-accent hover:text-accent"
          title="Deshacer: el pedido vuelve a su sede"
        >
          <Undo2 className="h-3.5 w-3.5" />
          Restaurar
        </Button>
      ) : null}
      {canVoid && row.invoice ? (
        <Button
          variant="destructive"
          size="sm"
          onClick={() => onDialog({ kind: 'alegra', row })}
          className="h-8 rounded-[9px] px-2.5 text-[12px] font-bold"
        >
          <FileX2 className="h-3.5 w-3.5" />
          {state === 'error' ? 'Reintentar' : 'Anular en Alegra'}
        </Button>
      ) : null}
    </div>
  );
}

function EmptyState({ vista, filtered }: { vista: VoidedOrdersView; filtered: boolean }) {
  const title = filtered
    ? 'Ningún anulado coincide'
    : vista === 'pendientes'
      ? 'No hay facturas por anular en Alegra'
      : vista === 'anuladas'
        ? 'Todavía no se ha anulado ninguna factura en Alegra'
        : 'No hay ventas anuladas';
  const hint = filtered
    ? 'Prueba con otra búsqueda.'
    : 'Cuando alguien anule una venta desde el pedido (pestaña Facturar), aparece aquí.';
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-card/50 px-6 py-14 text-center">
      <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-accent/10 text-accent">
        {vista === 'pendientes' && !filtered ? (
          <CheckCircle2 className="h-5 w-5" />
        ) : (
          <FileX2 className="h-5 w-5" />
        )}
      </span>
      <div>
        <p className="text-[14px] font-medium">{title}</p>
        <p className="mt-0.5 text-[12.5px] text-muted-foreground">{hint}</p>
      </div>
    </div>
  );
}

function formatWhen(iso: string): string {
  try {
    return format(new Date(iso), 'd MMM yyyy, h:mm a', { locale: es });
  } catch {
    return iso;
  }
}

function formatCOP(value: number): string {
  if (Number.isNaN(value)) return '$0';
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'COP',
    maximumFractionDigits: 0,
  }).format(value);
}
