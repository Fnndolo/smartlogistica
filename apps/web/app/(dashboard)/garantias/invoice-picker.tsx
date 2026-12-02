'use client';

import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ChevronRight,
  Headphones,
  Laptop,
  Package,
  ReceiptText,
  RotateCw,
  Smartphone,
  Tablet,
  Truck,
  X,
} from 'lucide-react';
import type {
  WarrantyCustomerInvoices,
  WarrantyDeviceType,
  WarrantyInvoice,
  WarrantyInvoiceItem,
} from '@smartlogistica/shared';

import { Button } from '@/components/ui/button';
import { ApiError, api } from '@/lib/api-client';
import { cn, titleCaseName } from '@/lib/utils';

import { formatDay } from './warranty-ui';

const DEVICE_ICON: Record<WarrantyDeviceType, typeof Smartphone> = {
  celular: Smartphone,
  computador: Laptop,
  tablet: Tablet,
  accesorio: Headphones,
  otro: Package,
};

const money = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  maximumFractionDigits: 0,
});

/**
 * "TRAER FACTURAS": las facturas del cliente en TODAS las empresas de Alegra,
 * solo con su numero y sus productos. Se toca el producto que entra a garantia
 * y con el se llena el formulario (tienda, equipo, IMEI, compra, proveedor).
 */
export function InvoicePicker({
  document: doc,
  onPick,
  onClose,
}: {
  document: string;
  onPick: (
    data: WarrantyCustomerInvoices,
    invoice: WarrantyInvoice,
    item: WarrantyInvoiceItem,
  ) => void;
  onClose: () => void;
}) {
  const { data, error, isLoading, isFetching, refetch } = useQuery({
    queryKey: ['warranty-invoices', doc],
    queryFn: () =>
      api.get<WarrantyCustomerInvoices>(
        `/v1/warranties/customer-invoices?document=${encodeURIComponent(doc)}`,
      ),
    staleTime: 60_000,
    retry: false,
  });

  // Esc cierra SOLO este dialogo (el formulario de atras sigue abierto).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const invoices = data?.invoices ?? [];
  const name = data?.customer.name ? titleCaseName(data.customer.name) : null;
  const productCount = invoices.reduce((n, inv) => n + inv.items.length, 0);

  if (typeof window === 'undefined') return null;
  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-end justify-center bg-black/40 backdrop-blur-[2px] md:items-center md:p-6"
      onClick={onClose}
    >
      <div
        className="shadow-pop flex max-h-[88dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-2xl border border-border bg-card md:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3 border-b border-border px-4 py-3 md:px-5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
            <ReceiptText className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-[15px] font-semibold leading-tight">
              {name ? `Facturas de ${name}` : 'Facturas del cliente'}
            </h3>
            <p className="text-[11.5px] text-muted-foreground">
              {isLoading
                ? 'Buscando en todas las empresas de Alegra…'
                : invoices.length > 0
                  ? `${invoices.length} factura${invoices.length === 1 ? '' : 's'} · ${productCount} producto${productCount === 1 ? '' : 's'} · toca el que entra a garantía`
                  : 'Documento ' + doc}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-5">
          {isLoading ? (
            <div className="space-y-4">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="space-y-2">
                  <div className="h-3.5 w-48 animate-pulse rounded bg-muted" />
                  <div className="h-14 animate-pulse rounded-xl bg-muted/70" />
                </div>
              ))}
            </div>
          ) : error ? (
            <div className="flex flex-col items-center gap-3 py-10 text-center">
              <p className="text-sm text-muted-foreground">
                {error instanceof ApiError ? error.message : 'No se pudieron traer las facturas.'}
              </p>
              <Button variant="outline" size="sm" onClick={() => void refetch()}>
                <RotateCw className="h-3.5 w-3.5" />
                Reintentar
              </Button>
            </div>
          ) : invoices.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-10 text-center">
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                <ReceiptText className="h-5 w-5" />
              </span>
              <p className="text-[14px] font-medium">Sin facturas para este documento</p>
              <p className="max-w-sm text-[12.5px] text-muted-foreground">
                Revisa la cédula o llena los datos del equipo a mano.
              </p>
            </div>
          ) : (
            <div className="space-y-5">
              {invoices.map((inv) => (
                <section key={inv.id} className="space-y-2">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px]">
                    <span className="font-mono font-semibold text-accent-ink">
                      Factura {inv.number}
                    </span>
                    <span className="text-muted-foreground">· {formatDay(inv.date)}</span>
                    <span className="text-muted-foreground">· {titleCaseName(inv.store)}</span>
                    {inv.total !== null ? (
                      <span className="ml-auto font-mono text-[11.5px] text-muted-foreground">
                        {money.format(inv.total)}
                      </span>
                    ) : null}
                  </div>
                  <ul className="space-y-1.5">
                    {inv.items.map((it) => {
                      const Icon = DEVICE_ICON[it.deviceType];
                      return (
                        <li key={it.key}>
                          <button
                            type="button"
                            onClick={() => data && onPick(data, inv, it)}
                            className="group flex w-full items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-all hover:-translate-y-px hover:border-accent/60 hover:bg-accent/[0.04] hover:shadow-float focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <span
                              className={cn(
                                'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                                it.deviceType === 'celular'
                                  ? 'bg-accent/10 text-accent'
                                  : 'bg-muted text-muted-foreground',
                              )}
                            >
                              <Icon className="h-4 w-4" />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[13px] font-medium">
                                {it.name}
                                {it.quantity > 1 ? (
                                  <span className="ml-1 text-muted-foreground">×{it.quantity}</span>
                                ) : null}
                              </span>
                              <span className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px] text-muted-foreground">
                                {it.serial ? (
                                  <span className="font-mono">
                                    {it.imeis.length > 0 ? 'IMEI ' : 'Serial '}
                                    {it.serial}
                                    {it.imeis.length > 1 ? ` +${it.imeis.length - 1}` : ''}
                                  </span>
                                ) : (
                                  <span>Sin IMEI ni serial</span>
                                )}
                                {it.supplier ? (
                                  <span className="inline-flex items-center gap-1">
                                    <Truck className="h-3 w-3" />
                                    {it.supplier}
                                  </span>
                                ) : null}
                              </span>
                            </span>
                            <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition group-hover:translate-x-0.5 group-hover:text-accent" />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3 md:px-5">
          <p className="min-w-0 text-[11.5px] text-muted-foreground">
            {isFetching && !isLoading ? (
              'Actualizando…'
            ) : data && data.failedCompanies.length > 0 ? (
              <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-amber-700 dark:text-amber-400">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  Alegra no respondió en {data.failedCompanies.map(titleCaseName).join(', ')}.
                </span>
                <button
                  type="button"
                  onClick={() => void refetch()}
                  className="inline-flex items-center gap-1 font-medium underline-offset-2 hover:underline"
                >
                  <RotateCw className="h-3 w-3" />
                  Reintentar
                </button>
              </span>
            ) : (
              ''
            )}
          </p>
          <Button variant="ghost" size="sm" onClick={onClose}>
            No usar ninguna
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
