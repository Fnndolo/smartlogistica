'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Clock3, FileX2, Undo2 } from 'lucide-react';
import { toast } from 'sonner';
import type { AlegraVoidResult, OrderVoidInfo } from '@smartlogistica/shared';

import { Button } from '@/components/ui/button';
import { ApiError, api } from '@/lib/api-client';
import { cn } from '@/lib/utils';

/**
 * ANULADOS — piezas compartidas por el panel de la factura (drawer) y la
 * pagina de Anulados.
 *
 * Dos pasos, y la UI los distingue SIEMPRE:
 *  1. "Anular venta": quien factura marca el pedido como anulado (motivo
 *     obligatorio). No toca Alegra.
 *  2. "Anular en Alegra": contabilidad anula de verdad la factura y sus pagos.
 */

/** Estado en Alegra de un pedido marcado como anulado. */
export type VoidState = 'pending' | 'error' | 'voided';

export function voidStateOf(info: OrderVoidInfo): VoidState {
  if (info.alegraVoidedAt) return 'voided';
  if (info.alegraError) return 'error';
  return 'pending';
}

const STATE_LOOK: Record<VoidState, { label: string; cls: string; icon: typeof Clock3 }> = {
  pending: {
    label: 'Por anular en Alegra',
    cls: 'bg-amber-500/10 text-amber-700 ring-amber-500/25 dark:text-amber-300',
    icon: Clock3,
  },
  error: {
    label: 'Falló en Alegra',
    cls: 'bg-destructive/10 text-destructive ring-destructive/25',
    icon: AlertTriangle,
  },
  voided: {
    label: 'Anulada en Alegra',
    cls: 'bg-emerald-500/10 text-emerald-700 ring-emerald-500/25 dark:text-emerald-300',
    icon: CheckCircle2,
  },
};

/** La pastilla que distingue lo anulado DE VERDAD de lo que falta. */
export function VoidStateBadge({ info, className }: { info: OrderVoidInfo; className?: string }) {
  const state = voidStateOf(info);
  const look = STATE_LOOK[state];
  const Icon = look.icon;
  return (
    <span
      title={state === 'error' ? (info.alegraError ?? undefined) : undefined}
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-[3px] text-[11.5px] font-bold ring-1 ring-inset',
        look.cls,
        className,
      )}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{look.label}</span>
    </span>
  );
}

/** Todo lo que cambia cuando un pedido se anula, se restaura o se anula en Alegra. */
function useVoidInvalidation(orderId: string): () => void {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['invoice-preview', orderId] });
    void qc.invalidateQueries({ queryKey: ['order-detail', orderId] });
    void qc.invalidateQueries({ queryKey: ['order-messages', orderId] });
    void qc.invalidateQueries({ queryKey: ['order-events', orderId] });
    void qc.invalidateQueries({ queryKey: ['orders'] });
    void qc.invalidateQueries({ queryKey: ['orders-pulse'] });
    void qc.invalidateQueries({ queryKey: ['warehouses'] });
    void qc.invalidateQueries({ queryKey: ['voided-orders'] });
  };
}

export function useRestoreVoid(orderId: string, onDone?: () => void) {
  const invalidate = useVoidInvalidation(orderId);
  return useMutation({
    mutationKey: ['op-void-restore', orderId],
    mutationFn: () => api.post<{ ok: true }>(`/v1/orders/${orderId}/void/restore`, {}),
    onSuccess: () => {
      toast.success('Pedido restaurado: volvió a su sede');
      invalidate();
      onDone?.();
    },
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.message : 'No se pudo restaurar el pedido'),
  });
}

export function useVoidInAlegra(orderId: string, onDone?: () => void) {
  const invalidate = useVoidInvalidation(orderId);
  return useMutation({
    mutationKey: ['op-void-alegra', orderId],
    mutationFn: () => api.post<AlegraVoidResult>(`/v1/orders/${orderId}/void/alegra`, {}),
    onSuccess: (r) => {
      if (r.alreadyVoid) {
        toast.success(
          `La factura ${r.invoiceNumber} ya estaba anulada en Alegra: quedó registrada`,
        );
      } else {
        const pays = r.payments.length;
        toast.success(
          `Factura ${r.invoiceNumber} anulada en Alegra${pays ? ` con ${pays === 1 ? 'su pago' : `${pays} pagos`}` : ''}`,
        );
      }
      invalidate();
      onDone?.();
    },
    onError: (err) => {
      // El error queda guardado en el pedido: la lista lo muestra en rojo.
      invalidate();
      toast.error(err instanceof ApiError ? err.message : 'No se pudo anular en Alegra');
    },
  });
}

/* --------------------------------- modales --------------------------------- */

/** Marco comun: portal a <body>, Esc y clic afuera cierran (salvo en curso). */
function ModalFrame({
  busy,
  onClose,
  children,
}: {
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Fase de captura: que el Esc no cierre tambien el drawer de abajo.
      e.stopPropagation();
      if (!busy) onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onClose]);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-scrim/55 p-4 backdrop-blur-[2px]"
      onClick={() => (busy ? null : onClose())}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="shadow-pop w-full max-w-md rounded-2xl border border-border bg-card p-5"
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

const GHOST_BTN =
  'h-auto rounded-[11px] border-input bg-card px-[18px] py-2.5 text-[13.5px] font-extrabold text-muted-foreground shadow-none hover:border-accent hover:bg-card hover:text-accent';
const DANGER_BTN =
  'h-auto rounded-[11px] px-[18px] py-2.5 text-[13.5px] font-extrabold shadow-[0_6px_18px_-6px_hsl(var(--destructive)/0.55),inset_0_1px_0_rgba(255,255,255,0.18)] transition-[transform,box-shadow,background] [transition-duration:120ms] hover:-translate-y-px hover:shadow-[0_10px_24px_-8px_hsl(var(--destructive)/0.6),inset_0_1px_0_rgba(255,255,255,0.18)] motion-reduce:transition-none motion-reduce:hover:translate-y-0';

/**
 * Paso 1: marcar la venta como anulada, con el motivo (lo lee el contador).
 * No toca Alegra.
 */
export function RequestVoidDialog({
  orderId,
  externalId,
  invoiceNumber,
  onClose,
}: {
  orderId: string;
  externalId: string;
  invoiceNumber: string;
  onClose: () => void;
}) {
  const invalidate = useVoidInvalidation(orderId);
  const [reason, setReason] = useState('');
  const valid = reason.trim().length >= 3;
  const mark = useMutation({
    mutationKey: ['op-void', orderId],
    mutationFn: () =>
      api.post<{ ok: true }>(`/v1/orders/${orderId}/void`, { reason: reason.trim() }),
    onSuccess: () => {
      toast.success('Venta anulada: quedó en Anulados para contabilidad');
      invalidate();
      onClose();
    },
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.message : 'No se pudo anular la venta'),
  });

  return (
    <ModalFrame busy={mark.isPending} onClose={onClose}>
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive">
          <FileX2 className="h-[18px] w-[18px]" />
        </span>
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold leading-tight">
            ¿Anular la venta del pedido {externalId}?
          </h3>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted-foreground">
            El pedido pasa a <b className="text-foreground">Anulados</b>. La factura{' '}
            <span className="font-mono text-foreground">{invoiceNumber}</span>{' '}
            <b className="text-foreground">no se anula todavía en Alegra</b>: eso lo hace
            contabilidad desde Anulados.
          </p>
        </div>
      </div>
      <label className="mt-4 block text-[12px] font-semibold text-foreground" htmlFor="void-reason">
        Motivo
      </label>
      <textarea
        id="void-reason"
        autoFocus
        rows={3}
        maxLength={500}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && valid && !mark.isPending) {
            mark.mutate();
          }
        }}
        placeholder="Ej.: el cliente canceló la compra, se facturó con el producto equivocado…"
        className="mt-1.5 w-full resize-none rounded-[11px] border border-input bg-background px-3 py-2 text-[13px] leading-relaxed outline-none transition-colors placeholder:text-hint focus:border-accent focus:ring-2 focus:ring-ring/30"
      />
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={onClose}
          disabled={mark.isPending}
          className={GHOST_BTN}
        >
          Cancelar
        </Button>
        <Button
          variant="destructive"
          size="sm"
          onClick={() => mark.mutate()}
          loading={mark.isPending}
          disabled={!valid || mark.isPending}
          className={DANGER_BTN}
        >
          <FileX2 className="h-3.5 w-3.5" />
          Anular venta
        </Button>
      </div>
    </ModalFrame>
  );
}

/** Paso 2: anular DE VERDAD en Alegra (factura + pagos). Solo contabilidad. */
export function VoidInAlegraDialog({
  orderId,
  externalId,
  invoiceNumber,
  onClose,
}: {
  orderId: string;
  externalId: string;
  invoiceNumber: string;
  onClose: () => void;
}) {
  const run = useVoidInAlegra(orderId, onClose);
  return (
    <ModalFrame busy={run.isPending} onClose={onClose}>
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive">
          <AlertTriangle className="h-[18px] w-[18px]" />
        </span>
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold leading-tight">
            ¿Anular en Alegra la factura{' '}
            <span className="font-mono text-[0.95em]">{invoiceNumber}</span>?
          </h3>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted-foreground">
            Se anulan en Alegra <b className="text-foreground">la factura y los pagos</b> que la
            cobraron (pedido {externalId}). Después ya no se puede restaurar el pedido desde aquí.
          </p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={onClose}
          disabled={run.isPending}
          className={GHOST_BTN}
        >
          Cancelar
        </Button>
        <Button
          variant="destructive"
          size="sm"
          onClick={() => run.mutate()}
          loading={run.isPending}
          disabled={run.isPending}
          className={DANGER_BTN}
        >
          <FileX2 className="h-3.5 w-3.5" />
          Sí, anular en Alegra
        </Button>
      </div>
    </ModalFrame>
  );
}

/** Confirmacion corta para restaurar (deshacer la marca). */
export function RestoreVoidDialog({
  orderId,
  externalId,
  onClose,
}: {
  orderId: string;
  externalId: string;
  onClose: () => void;
}) {
  const run = useRestoreVoid(orderId, onClose);
  return (
    <ModalFrame busy={run.isPending} onClose={onClose}>
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent/10 text-accent">
          <Undo2 className="h-[18px] w-[18px]" />
        </span>
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold leading-tight">
            ¿Restaurar el pedido {externalId}?
          </h3>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted-foreground">
            Deja de estar anulado y vuelve a su sede con la factura como estaba.
          </p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={onClose}
          disabled={run.isPending}
          className={GHOST_BTN}
        >
          Cancelar
        </Button>
        <Button size="sm" onClick={() => run.mutate()} loading={run.isPending}>
          <Undo2 className="h-3.5 w-3.5" />
          Restaurar
        </Button>
      </div>
    </ModalFrame>
  );
}

/** ¿Quien consulta puede restaurar? (espejo del API: admin, contabilidad o quien lo marco). */
export function canRestoreVoid(
  info: OrderVoidInfo,
  me: { id: string; isAdmin: boolean; canVoid: boolean } | null,
): boolean {
  if (!me || info.alegraVoidedAt) return false;
  return me.isAdmin || me.canVoid || info.requestedById === me.id;
}
