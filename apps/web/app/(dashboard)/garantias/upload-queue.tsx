'use client';

import { useMemo, useSyncExternalStore } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { WarrantyFileTag, WarrantyMessage } from '@smartlogistica/shared';

import { ApiError, api } from '@/lib/api-client';
import { cn } from '@/lib/utils';

/**
 * Subidas de archivos de garantias POR DETRAS: radicar o cambiar de estado no
 * espera a que suba un video pesado. Cada archivo queda en esta cola con su
 * progreso; la conversacion lo muestra mientras sube y, si falla, con
 * "Reintentar". La cola vive en el modulo: sigue aunque se cierre el panel, y
 * cerrar la pestaña con algo subiendo pide confirmacion.
 */
export interface WarrantyUpload {
  id: string;
  warrantyId: string;
  /** Radicado, para el aviso de fuera del panel. */
  warrantyNumber: number | null;
  file: File;
  tag: WarrantyFileTag | null;
  /** Lo que se escribio al enviarlo (va como pie del archivo). */
  caption: string | null;
  /** Menciones del pie (@, @todos, 📢@Nombre): avisan como cualquier mensaje. */
  mentions: WarrantyCaptionMentions | null;
  /** 0-100 mientras sube; en 100 el API lo esta guardando. */
  pct: number;
  state: 'queued' | 'uploading' | 'error';
  error: string | null;
}

/** Menciones que viajan con el pie de un archivo. */
export interface WarrantyCaptionMentions {
  mentions: string[];
  mentionAll: boolean;
  superMentions: string[];
}

let uploads: WarrantyUpload[] = [];
const listeners = new Set<() => void>();
const EMPTY: WarrantyUpload[] = [];
let running = false;
let queryClient: QueryClient | null = null;
let guarding = false;

function emit(): void {
  for (const listener of listeners) listener();
}

function patch(id: string, change: Partial<WarrantyUpload>): void {
  uploads = uploads.map((u) => (u.id === id ? { ...u, ...change } : u));
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Sube un archivo a la conversacion de la garantia con su etiqueta. */
export function uploadWarrantyFile(
  warrantyId: string,
  file: File,
  tag: WarrantyFileTag | null,
  onProgress?: (pct: number) => void,
  caption?: string,
  mentions?: WarrantyCaptionMentions | null,
): Promise<WarrantyMessage> {
  const fd = new FormData();
  fd.append('file', file);
  if (tag) fd.append('tag', tag);
  if (caption) {
    fd.append('caption', caption);
    // Multipart solo trae texto: las listas viajan como JSON.
    if (mentions?.mentions.length) fd.append('mentions', JSON.stringify(mentions.mentions));
    if (mentions?.mentionAll) fd.append('mentionAll', 'true');
    if (mentions?.superMentions.length) {
      fd.append('superMentions', JSON.stringify(mentions.superMentions));
    }
  }
  return api.uploadWithProgress<WarrantyMessage>(
    `/v1/warranties/${warrantyId}/attachments`,
    fd,
    onProgress,
  );
}

/**
 * Pone archivos en cola para una garantia. Los livianos primero: las fotos
 * aparecen enseguida en la conversacion y el video llega despues. `caption`
 * (lo escrito al enviar) va con el ULTIMO archivo elegido, como en Pedidos.
 */
export function enqueueWarrantyUploads(
  qc: QueryClient,
  warranty: { id: string; number?: number | null },
  files: File[],
  tag: WarrantyFileTag | null,
  caption?: string | null,
  mentions?: WarrantyCaptionMentions | null,
): void {
  if (files.length === 0) return;
  queryClient = qc;
  const stamp = Date.now();
  const last = files[files.length - 1];
  const note = caption?.trim() || null;
  const added = [...files]
    .sort((a, b) => a.size - b.size)
    .map(
      (file, i): WarrantyUpload => ({
        id: `${stamp}-${i}-${Math.random().toString(36).slice(2, 8)}`,
        warrantyId: warranty.id,
        warrantyNumber: warranty.number ?? null,
        file,
        tag,
        caption: file === last ? note : null,
        mentions: file === last && note ? (mentions ?? null) : null,
        pct: 0,
        state: 'queued',
        error: null,
      }),
    );
  uploads = [...uploads, ...added];
  emit();
  syncLeaveGuard();
  void pump();
}

export function retryWarrantyUpload(id: string): void {
  patch(id, { state: 'queued', pct: 0, error: null });
  syncLeaveGuard();
  void pump();
}

export function discardWarrantyUpload(id: string): void {
  uploads = uploads.filter((u) => u.id !== id);
  emit();
  syncLeaveGuard();
}

/** Uno a la vez (en orden): el ancho de banda es el mismo y no se pisan. */
async function pump(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const next = uploads.find((u) => u.state === 'queued');
      if (!next) break;
      patch(next.id, { state: 'uploading', pct: 0, error: null });
      try {
        const msg = await uploadWarrantyFile(
          next.warrantyId,
          next.file,
          next.tag,
          (pct) => patch(next.id, { pct }),
          next.caption ?? undefined,
          next.mentions,
        );
        uploads = uploads.filter((u) => u.id !== next.id);
        emit();
        landed(next.warrantyId, msg);
      } catch (err) {
        const error =
          err instanceof ApiError && err.status > 0 ? err.message : 'Se cortó la conexión';
        patch(next.id, { state: 'error', error });
        toast.error(`No se subió «${next.file.name}»`, {
          description: error,
          action: { label: 'Reintentar', onClick: () => retryWarrantyUpload(next.id) },
        });
      }
    }
  } finally {
    running = false;
    syncLeaveGuard();
  }
}

/** El archivo ya esta en la conversacion: se muestra sin esperar el refresco. */
function landed(warrantyId: string, msg: WarrantyMessage): void {
  const qc = queryClient;
  if (!qc) return;
  qc.setQueryData<WarrantyMessage[]>(['warranty-messages', warrantyId], (old) =>
    old && !old.some((m) => m.id === msg.id) ? [...old, msg] : old,
  );
  void qc.invalidateQueries({ queryKey: ['warranty', warrantyId] });
  void qc.invalidateQueries({ queryKey: ['warranties'] });
}

function onBeforeUnload(e: BeforeUnloadEvent): void {
  e.preventDefault();
  // Navegadores viejos piden el returnValue para mostrar el aviso.
  e.returnValue = '';
}

/** Cerrar o recargar la pestaña con archivos subiendo pide confirmacion. */
function syncLeaveGuard(): void {
  if (typeof window === 'undefined') return;
  const busy = uploads.some((u) => u.state !== 'error');
  if (busy && !guarding) {
    window.addEventListener('beforeunload', onBeforeUnload);
    guarding = true;
  } else if (!busy && guarding) {
    window.removeEventListener('beforeunload', onBeforeUnload);
    guarding = false;
  }
}

/** Las subidas en curso (o falladas); de una garantia si se da su id. */
export function useWarrantyUploads(warrantyId?: string): WarrantyUpload[] {
  const all = useSyncExternalStore(
    subscribe,
    () => uploads,
    () => EMPTY,
  );
  return useMemo(
    () => (warrantyId ? all.filter((u) => u.warrantyId === warrantyId) : all),
    [all, warrantyId],
  );
}

/**
 * Aviso abajo a la derecha mientras haya archivos subiendo con el panel
 * cerrado; tocarlo abre la garantia (alli esta el detalle y "Reintentar").
 */
export function UploadTray({ onOpen }: { onOpen: (warrantyId: string) => void }) {
  const all = useWarrantyUploads();
  if (all.length === 0) return null;
  const active = all.filter((u) => u.state !== 'error');
  const failed = all.filter((u) => u.state === 'error');
  const current = all.find((u) => u.state === 'uploading');
  const target = (failed[0] ?? current ?? all[0])!;
  const number =
    target.warrantyNumber !== null ? `#${String(target.warrantyNumber).padStart(4, '0')}` : '';

  return (
    <div className="fixed bottom-20 right-4 z-30 md:bottom-6 md:right-6">
      <button
        type="button"
        onClick={() => onOpen(target.warrantyId)}
        className="shadow-pop flex w-[260px] items-center gap-3 rounded-xl border border-border bg-card px-3.5 py-2.5 text-left transition hover:-translate-y-px"
      >
        <span
          className={cn(
            'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg',
            active.length > 0 ? 'bg-accent/10 text-accent' : 'bg-destructive/10 text-destructive',
          )}
        >
          {active.length > 0 ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <AlertTriangle className="h-4 w-4" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] font-medium">
            {active.length > 0
              ? `Subiendo ${active.length} archivo${active.length === 1 ? '' : 's'}`
              : `${failed.length} archivo${failed.length === 1 ? '' : 's'} sin subir`}
          </span>
          <span className="block truncate text-[11px] text-muted-foreground">
            {number ? `Garantía ${number} · ` : ''}
            {active.length > 0
              ? current
                ? current.pct >= 100
                  ? 'guardando…'
                  : `${current.pct}%`
                : 'en cola'
              : 'toca para reintentar'}
          </span>
          {active.length > 0 && current ? (
            <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-accent/15">
              <span
                className="block h-full rounded-full bg-accent transition-all"
                style={{ width: `${current.pct}%` }}
              />
            </span>
          ) : null}
        </span>
      </button>
    </div>
  );
}
