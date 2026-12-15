'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  ArrowRightLeft,
  Download,
  FileText,
  History,
  ImageIcon,
  Info,
  Loader2,
  MessageSquare,
  Paperclip,
  Pencil,
  Plus,
  RotateCcw,
  RotateCw,
  SendHorizontal,
  ShieldCheck,
  Trash2,
  Truck,
  Undo2,
  Video,
  Wrench,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  WARRANTY_ACCESSORY_LABEL,
  WARRANTY_DEVICE_LABEL,
  WARRANTY_FILE_TAG_LABEL,
  isIntermediateStatus,
  warrantyResolutionLabel,
  warrantyStatusLabel,
  type MemberSummary,
  type MentionItem,
  type WarrantyAlegraCatalog,
  type WarrantyDetail,
  type WarrantyEvent,
  type WarrantyFileTag,
  type WarrantyMessage,
  type WarrantyResolutionOption,
  type WarrantyStageOption,
  type WarrantySuggestions,
} from '@smartlogistica/shared';

import { useCurrentUser } from '@/components/providers/current-user-provider';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError, api } from '@/lib/api-client';
import { compressImage } from '@/lib/compress-image';
import { isAdmin } from '@/lib/rbac';
import { cn, titleCaseName } from '@/lib/utils';

import { setActiveChat } from '../orders/active-chat';
import { ImageLightbox } from '../orders/image-lightbox';
import { MentionDropdown, MentionText } from '../orders/mention-ui';
import {
  SUPER_MENTION_MARK,
  activeMention,
  matchMembers,
  mentionName,
  mentionsEveryone,
  mentionsInText,
  superMentionsInText,
} from '../orders/mention-utils';
import { FileTagChip, FileTagMenu, fileTagLabel, useFileTagMenu } from './file-tag-menu';
import {
  discardWarrantyUpload,
  enqueueWarrantyUploads,
  retryWarrantyUpload,
  useWarrantyUploads,
  type WarrantyUpload,
} from './upload-queue';
import {
  Pill,
  SupplierSelect,
  TextArea,
  WarrantyFormDialog,
  fileSize,
  keepUploadable,
  supplierOptionGroups,
} from './warranty-form';
import {
  AgeChip,
  WarrantyStatusBadge,
  WarrantyStepper,
  formatDay,
  formatMoment,
  radicado,
  todayIso,
} from './warranty-ui';

type Tab = 'conversacion' | 'detalle' | 'actividad';

/**
 * Los tres cambios de estado: CERRAR (desde cualquier estado abierto),
 * CAMBIAR a un estado del medio (proveedor, reparacion, uno nuevo... o de
 * vuelta a la tienda) y REABRIR una cerrada (admins).
 */
type DialogMode = 'close' | 'move' | 'reopen';

export function WarrantyDrawer({
  id,
  onClose,
  focusMessageId = null,
}: {
  id: string;
  onClose: () => void;
  /** Al abrir, saltar a ESTE mensaje (viene de una mencion) y resaltarlo. */
  focusMessageId?: string | null;
}) {
  const [shown, setShown] = useState(false);

  // Entrada con transicion + Esc cierra + scroll de atras bloqueado.
  useEffect(() => {
    const raf = requestAnimationFrame(() => setShown(true));
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = prev;
    };
  }, []);

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div className="fixed inset-0 z-40">
      <div
        className={cn(
          'absolute inset-0 bg-scrim/55 backdrop-blur-[2px] transition-opacity duration-200',
          shown ? 'opacity-100' : 'opacity-0',
        )}
        onClick={onClose}
      />
      <aside
        role="dialog"
        aria-modal="true"
        className={cn(
          'shadow-pop absolute right-0 top-0 flex h-full w-full flex-col bg-card transition-transform duration-200 ease-out md:w-[640px] md:border-l md:border-border',
          shown ? 'translate-x-0' : 'translate-x-full',
        )}
      >
        <DrawerContent key={id} id={id} onClose={onClose} focusMessageId={focusMessageId} />
      </aside>
    </div>,
    document.body,
  );
}

function DrawerContent({
  id,
  onClose,
  focusMessageId,
}: {
  id: string;
  onClose: () => void;
  focusMessageId: string | null;
}) {
  const me = useCurrentUser();
  const [tab, setTab] = useState<Tab>('conversacion');
  const [dialog, setDialog] = useState<DialogMode | null>(null);
  const [editing, setEditing] = useState(false);
  const qc = useQueryClient();

  const { data: w, error } = useQuery({
    queryKey: ['warranty', id],
    queryFn: () => api.get<WarrantyDetail>(`/v1/warranties/${id}`),
  });
  const { data: messages = [], isLoading: loadingMessages } = useQuery({
    queryKey: ['warranty-messages', id],
    queryFn: () => api.get<WarrantyMessage[]>(`/v1/warranties/${id}/messages`),
    staleTime: 0,
  });

  // Llega una mencion de ESTA garantia con el panel abierto en otra pestaña:
  // se vuelve a la conversacion para saltar al mensaje.
  useEffect(() => {
    if (focusMessageId) setTab('conversacion');
  }, [focusMessageId]);

  // Esc: primero cierra el dialogo de estado/edicion; si no hay, el panel.
  // defaultPrevented = ya lo uso el visor de fotos (o un menu) de adentro.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || dialog || editing) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, dialog, editing]);

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm text-muted-foreground">
          {error instanceof ApiError ? error.message : 'No se pudo abrir la garantía.'}
        </p>
        <Button variant="outline" onClick={onClose}>
          Cerrar
        </Button>
      </div>
    );
  }
  if (!w) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-hint" />
      </div>
    );
  }

  // Reabrir una cerrada es de administradores (el API tambien lo exige).
  const closed = w.status === 'closed';
  const canReopen = closed && isAdmin(me?.role);

  return (
    <>
      {/* Cabecera */}
      <div className="border-b border-border">
        <div className="relative overflow-hidden px-4 pb-4 pt-4 md:px-5">
          <div
            aria-hidden
            className="pointer-events-none absolute -top-10 left-0 h-32 w-full max-w-[420px] rounded-full bg-accent/[0.07] blur-3xl"
          />
          <div className="relative flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[12px] font-semibold text-accent-ink">
                  {radicado(w.number)}
                </span>
                <WarrantyStatusBadge status={w.status} resolution={w.resolution} />
                <AgeChip
                  receivedAt={w.receivedAt}
                  closedAt={w.closedAt}
                  closed={w.status === 'closed'}
                />
              </div>
              <h2 className="mt-1.5 truncate text-[17px] font-semibold leading-tight tracking-[-0.01em]">
                {titleCaseName(w.customerName)}
              </h2>
              <p className="mt-0.5 truncate text-[12.5px] text-muted-foreground">
                {w.brand} {w.model}
                <span className="mx-1.5 text-border">•</span>
                <span className="font-mono text-[11.5px]">{w.serial}</span>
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

          <div className="relative mt-4">
            <WarrantyStepper status={w.status} events={w.events} />
          </div>

          {!closed ? (
            <div className="relative mt-4 flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => setDialog('close')}>
                <ShieldCheck className="h-4 w-4" />
                Cerrar garantía
              </Button>
              <Button size="sm" variant="outline" onClick={() => setDialog('move')}>
                <ArrowRightLeft className="h-4 w-4" />
                Cambiar estado
              </Button>
            </div>
          ) : canReopen ? (
            <div className="relative mt-4 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => setDialog('reopen')}>
                <RotateCcw className="h-4 w-4" />
                Reabrir
              </Button>
            </div>
          ) : null}
        </div>

        {/* Pestañas */}
        <div className="flex gap-1 px-3 md:px-4">
          {(
            [
              { id: 'conversacion', label: 'Conversación', icon: MessageSquare },
              { id: 'detalle', label: 'Detalle', icon: Info },
              { id: 'actividad', label: 'Actividad', icon: History },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={cn(
                'relative flex items-center gap-1.5 px-3 py-2.5 text-[13px] font-medium transition-colors',
                tab === t.id ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <t.icon className="h-3.5 w-3.5" />
              {t.label}
              {t.id === 'conversacion' && w.fileCount > 0 ? (
                <span className="rounded-full bg-muted px-1.5 font-mono text-[10px] text-muted-foreground">
                  {w.fileCount}
                </span>
              ) : null}
              {tab === t.id ? (
                <span className="absolute inset-x-2 -bottom-px h-[2px] rounded-full bg-accent" />
              ) : null}
            </button>
          ))}
        </div>
      </div>

      {/* Contenido: las pestañas quedan montadas (borradores y scroll se conservan). */}
      <div className="relative min-h-0 flex-1">
        <div
          className={cn('absolute inset-0 flex flex-col', tab !== 'conversacion' && 'invisible')}
        >
          <Conversation
            warranty={w}
            messages={messages}
            loading={loadingMessages}
            meId={me?.id ?? ''}
            active={tab === 'conversacion'}
            focusMessageId={focusMessageId}
          />
        </div>
        <div className={cn('absolute inset-0 overflow-y-auto', tab !== 'detalle' && 'invisible')}>
          <DetailTab
            warranty={w}
            messages={messages}
            onEdit={() => setEditing(true)}
            // Eliminar es de administradores (el API tambien lo exige).
            onDeleted={isAdmin(me?.role) ? onClose : null}
          />
        </div>
        <div className={cn('absolute inset-0 overflow-y-auto', tab !== 'actividad' && 'invisible')}>
          <ActivityTab events={w.events} />
        </div>
      </div>

      {dialog ? (
        <StatusDialog
          warranty={w}
          mode={dialog}
          onClose={() => setDialog(null)}
          onDone={(detail) => {
            setDialog(null);
            qc.setQueryData(['warranty', id], detail);
            void qc.invalidateQueries({ queryKey: ['warranty', id] });
            void qc.invalidateQueries({ queryKey: ['warranty-messages', id] });
            void qc.invalidateQueries({ queryKey: ['warranties'] });
          }}
        />
      ) : null}
      {editing ? (
        <WarrantyFormDialog
          initial={w}
          onClose={() => setEditing(false)}
          onSaved={(detail) => {
            setEditing(false);
            qc.setQueryData(['warranty', id], detail);
            void qc.invalidateQueries({ queryKey: ['warranties'] });
            void qc.invalidateQueries({ queryKey: ['warranty-messages', id] });
          }}
        />
      ) : null}
    </>
  );
}

// === Cambio de estado ===

/** Que archivo se pide en cada paso (va a la conversacion con esa etiqueta). */
function transitionTag(from: string, to: string): WarrantyFileTag | null {
  if (to === 'at_supplier') return 'proveedor';
  if (to === 'closed') return 'cierre';
  // Regreso del proveedor: como volvio el equipo.
  if (to === 'received' && from === 'at_supplier') return 'proveedor';
  return null;
}

interface PickedFile {
  key: string;
  file: File;
}

/** Una pastilla para elegir: un motivo de cierre o un estado. */
interface ChoiceOption {
  value: string;
  label: string;
  /** null = de los fijos (no se puede quitar). */
  id: string | null;
  icon?: typeof Truck;
}

function StatusDialog({
  warranty,
  mode,
  onClose,
  onDone,
}: {
  warranty: WarrantyDetail;
  mode: DialogMode;
  onClose: () => void;
  onDone: (detail: WarrantyDetail) => void;
}) {
  const me = useCurrentUser();
  const qc = useQueryClient();
  const from = warranty.status;
  const admin = isAdmin(me?.role);
  const reopen = mode === 'reopen';
  const [to, setTo] = useState<string | null>(
    mode === 'close' ? 'closed' : reopen ? 'received' : null,
  );
  const [supplier, setSupplier] = useState(warranty.supplier ?? '');
  const [sentAt, setSentAt] = useState(todayIso());
  const [resolution, setResolution] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [files, setFiles] = useState<PickedFile[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);

  const tag = to ? transitionTag(from, to) : null;
  const toLabel = to ? warrantyStatusLabel(to) : '';
  const needsResolution = to === 'closed';
  const needsNote = to === 'closed' || to === 'received';

  const { data: suggestions } = useQuery({
    queryKey: ['warranty-suggestions'],
    queryFn: () => api.get<WarrantySuggestions>('/v1/warranties/suggestions'),
    staleTime: 5 * 60_000,
    enabled: to === 'at_supplier',
  });
  const { data: catalog, isLoading: loadingCatalog } = useQuery({
    queryKey: ['warranty-alegra-catalog'],
    queryFn: () => api.get<WarrantyAlegraCatalog>('/v1/warranties/alegra-catalog'),
    staleTime: 10 * 60_000,
    enabled: to === 'at_supplier',
  });
  const supplierGroups = useMemo(
    () => supplierOptionGroups(suggestions?.suppliers ?? [], catalog?.suppliers ?? []),
    [suggestions?.suppliers, catalog?.suppliers],
  );

  // --- Motivos de cierre (los fijos + los que agrego el equipo) ---
  const { data: resolutions = [], isLoading: loadingResolutions } = useQuery({
    queryKey: ['warranty-resolutions'],
    queryFn: () => api.get<WarrantyResolutionOption[]>('/v1/warranties/resolutions'),
    staleTime: 5 * 60_000,
    enabled: needsResolution,
  });
  const addResolution = useMutation({
    mutationFn: (label: string) =>
      api.post<WarrantyResolutionOption>('/v1/warranties/resolutions', { label }),
    onSuccess: (opt) => {
      qc.setQueryData<WarrantyResolutionOption[]>(['warranty-resolutions'], (old = []) =>
        old.some((o) => o.value === opt.value) ? old : [...old, opt],
      );
      setResolution(opt.value);
    },
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.message : 'No se pudo agregar el motivo'),
  });
  const removeResolution = useMutation({
    mutationFn: (opt: ChoiceOption) =>
      api.delete(`/v1/warranties/resolutions/${opt.id}`).then(() => opt),
    onSuccess: (opt) => {
      qc.setQueryData<WarrantyResolutionOption[]>(['warranty-resolutions'], (old = []) =>
        old.filter((o) => o.id !== opt.id),
      );
      if (resolution === opt.value) setResolution(null);
      toast.success(`Se quitó «${opt.label}» (las cerradas con ese motivo lo conservan)`);
    },
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.message : 'No se pudo quitar el motivo'),
  });

  // --- Estados del medio ("En proveedor" + los que agrego el equipo) ---
  const { data: stages = [], isLoading: loadingStages } = useQuery({
    queryKey: ['warranty-stages'],
    queryFn: () => api.get<WarrantyStageOption[]>('/v1/warranties/stages'),
    staleTime: 5 * 60_000,
    enabled: mode === 'move',
  });
  const addStage = useMutation({
    mutationFn: (label: string) =>
      api.post<WarrantyStageOption>('/v1/warranties/stages', { label }),
    onSuccess: (opt) => {
      qc.setQueryData<WarrantyStageOption[]>(['warranty-stages'], (old = []) =>
        old.some((o) => o.value === opt.value) ? old : [...old, opt],
      );
      if (opt.value !== from) setTo(opt.value);
      // El chip del filtro aparece en la lista (aunque aun este en 0).
      void qc.invalidateQueries({ queryKey: ['warranties'] });
    },
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.message : 'No se pudo agregar el estado'),
  });
  const removeStage = useMutation({
    mutationFn: (opt: ChoiceOption) =>
      api.delete(`/v1/warranties/stages/${opt.id}`).then(() => opt),
    onSuccess: (opt) => {
      qc.setQueryData<WarrantyStageOption[]>(['warranty-stages'], (old = []) =>
        old.filter((o) => o.id !== opt.id),
      );
      if (to === opt.value) setTo(null);
      void qc.invalidateQueries({ queryKey: ['warranties'] });
      toast.success(`Se quitó «${opt.label}» (las garantías que están ahí lo conservan)`);
    },
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.message : 'No se pudo quitar el estado'),
  });

  const stageOptions: ChoiceOption[] = [
    // Desde un estado del medio tambien se puede volver a la tienda.
    ...(isIntermediateStatus(from)
      ? [{ value: 'received', label: 'Volvió a la tienda', id: null, icon: Undo2 }]
      : []),
    ...stages.map((s) => ({ ...s, icon: s.value === 'at_supplier' ? Truck : Wrench })),
  ];

  const canSubmit =
    to !== null &&
    to !== from &&
    (to !== 'at_supplier' || supplier.trim().length > 0) &&
    (!needsResolution || resolution !== null) &&
    (!needsNote || note.trim().length > 0);

  const submit = useMutation({
    mutationFn: () =>
      api.post<WarrantyDetail>(`/v1/warranties/${warranty.id}/status`, {
        to,
        supplier: to === 'at_supplier' ? supplier.trim() : null,
        supplierSentAt: to === 'at_supplier' ? sentAt : null,
        resolution: needsResolution ? resolution : null,
        note: note.trim() || null,
      }),
    onSuccess: (detail) => {
      // El estado ya cambio; los archivos suben por detras y la conversacion
      // muestra cada uno con su progreso (si uno falla, ahi esta "Reintentar").
      enqueueWarrantyUploads(
        qc,
        warranty,
        files.map((f) => f.file),
        tag,
      );
      toast.success(
        reopen
          ? 'Garantía reabierta'
          : to === 'closed'
            ? 'Garantía cerrada'
            : to === 'received'
              ? 'Garantía de vuelta en tienda'
              : `Garantía: ${toLabel}`,
        files.length > 0
          ? {
              description: `${files.length} archivo${files.length === 1 ? '' : 's'} subiendo: lo ves en la conversación.`,
            }
          : undefined,
      );
      onDone(detail);
    },
    onError: (err) => {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo cambiar el estado');
    },
  });

  // Esc cierra el dialogo. Las listas abiertas y el campo "Agregar" lo
  // atienden antes y lo marcan (preventDefault): ahi solo se cierran ellos.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !submit.isPending) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, submit.isPending]);

  const copy =
    mode === 'close'
      ? {
          title: 'Cerrar garantía',
          hint: 'El cliente ya tiene su solución (o se le explicó que no procede).',
          icon: ShieldCheck,
          action: 'Cerrar garantía',
        }
      : reopen
        ? {
            title: 'Reabrir garantía',
            hint: 'Vuelve a quedar en trámite como Recibida.',
            icon: RotateCcw,
            action: 'Reabrir',
          }
        : {
            title: 'Cambiar estado',
            hint: 'No todo va al proveedor: elige en qué va el equipo o agrega un estado nuevo.',
            icon: ArrowRightLeft,
            action: !to
              ? 'Elige el estado'
              : to === 'at_supplier'
                ? 'Enviar a proveedor'
                : to === 'received'
                  ? 'Volver a Recibida'
                  : `Pasar a ${toLabel}`,
          };

  const noteLabel =
    to === 'closed'
      ? 'Nota de cierre'
      : to === 'received'
        ? reopen
          ? 'Por qué se reabre'
          : from === 'at_supplier'
            ? 'Qué dijo el proveedor'
            : 'Qué pasó'
        : 'Nota (opcional)';
  const notePlaceholder =
    to === 'closed'
      ? 'Se realiza cambio de dispositivo, IMEI nuevo 353754681052374'
      : to === 'received'
        ? reopen
          ? 'El cliente volvió con la misma falla'
          : from === 'at_supplier'
            ? 'El proveedor devolvió el equipo sin revisar'
            : 'No se pudo resolver en tienda; se revisa de nuevo'
        : to === 'at_supplier'
          ? 'Guía o radicado del proveedor, observaciones…'
          : 'Qué se le está haciendo, quién lo tiene, cuándo vuelve…';

  return createPortal(
    <div
      className="fixed inset-0 z-[95] flex items-end justify-center bg-black/40 backdrop-blur-[2px] md:items-center md:p-6"
      onClick={submit.isPending ? undefined : onClose}
    >
      <div
        className="shadow-pop flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-border bg-card md:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3 border-b border-border px-4 py-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
            <copy.icon className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] font-semibold leading-tight">{copy.title}</h3>
            <p className="text-[11.5px] text-muted-foreground">{copy.hint}</p>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {mode === 'move' ? (
            <div className="space-y-1.5">
              <Label>
                Nuevo estado{' '}
                <span className="font-normal text-muted-foreground">
                  · ahora: {warrantyStatusLabel(from)}
                </span>
              </Label>
              <ChoicePills
                options={stageOptions}
                value={to}
                onChange={setTo}
                loading={loadingStages}
                currentValue={from}
                canRemove={admin}
                onRemove={(opt) => removeStage.mutate(opt)}
                removing={removeStage.isPending}
                addLabel="Agregar estado"
                addPlaceholder="Ej: En reparación, Esperando repuesto"
                addHint="Queda en la lista para todos y se puede filtrar en Garantías."
                onAdd={(label) => addStage.mutateAsync(label)}
                adding={addStage.isPending}
              />
            </div>
          ) : null}

          {to === 'at_supplier' ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5 sm:col-span-2">
                <Label>Proveedor</Label>
                <SupplierSelect
                  value={supplier}
                  onChange={setSupplier}
                  groups={supplierGroups}
                  loading={loadingCatalog}
                />
              </div>
              <div className="space-y-1.5">
                <Label>Fecha de entrega</Label>
                <Input
                  type="date"
                  value={sentAt}
                  max={todayIso()}
                  onChange={(e) => setSentAt(e.target.value)}
                />
              </div>
            </div>
          ) : null}

          {needsResolution ? (
            <div className="space-y-1.5">
              <Label>Motivo de cierre</Label>
              <ChoicePills
                options={resolutions}
                value={resolution}
                onChange={setResolution}
                loading={loadingResolutions}
                canRemove={admin}
                onRemove={(opt) => removeResolution.mutate(opt)}
                removing={removeResolution.isPending}
                addLabel="Agregar otro"
                addPlaceholder="Ej: Cambio por otra referencia"
                addHint="Queda en la lista para todos los cierres que vengan."
                onAdd={(label) => addResolution.mutateAsync(label)}
                adding={addResolution.isPending}
              />
            </div>
          ) : null}

          {to !== null ? (
            <div className="space-y-1.5">
              <Label>{noteLabel}</Label>
              <TextArea value={note} onChange={setNote} rows={3} placeholder={notePlaceholder} />
            </div>
          ) : null}

          {to !== null && !reopen ? (
            <div className="space-y-1.5">
              <Label>
                {tag ? WARRANTY_FILE_TAG_LABEL[tag] : 'Fotos o soportes'}{' '}
                <span className="font-normal text-muted-foreground">(opcional)</span>
              </Label>
              {files.length > 0 ? (
                <ul className="space-y-1">
                  {files.map((it) => (
                    <li
                      key={it.key}
                      className="flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-[12.5px]"
                    >
                      <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{it.file.name}</span>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {fileSize(it.file.size)}
                      </span>
                      <button
                        type="button"
                        aria-label={`Quitar ${it.file.name}`}
                        disabled={submit.isPending}
                        onClick={() => setFiles((prev) => prev.filter((p) => p.key !== it.key))}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <button
                type="button"
                disabled={submit.isPending}
                onClick={() => fileInput.current?.click()}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-border px-3 py-3 text-[12.5px] text-muted-foreground transition hover:border-accent/50 hover:bg-accent/5 hover:text-foreground disabled:opacity-50"
              >
                <Paperclip className="h-3.5 w-3.5" />
                Adjuntar fotos, videos o PDF
              </button>
              <input
                ref={fileInput}
                type="file"
                multiple
                accept="image/*,video/*,application/pdf"
                className="hidden"
                onChange={(e) => {
                  // Se copian YA: al limpiar el input el FileList se vacia, y si
                  // React corre el updater despues los archivos se pierden.
                  const picked = keepUploadable(Array.from(e.target.files ?? [])).map(
                    (file, i) => ({ key: `${Date.now()}-${i}-${file.name}`, file }),
                  );
                  e.target.value = '';
                  if (picked.length > 0) setFiles((prev) => [...prev, ...picked]);
                }}
              />
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3">
          <span className="min-w-0 truncate text-[11.5px] text-muted-foreground">
            {files.length > 0
              ? `${files.length} archivo${files.length === 1 ? '' : 's'} · suben al guardar`
              : ''}
          </span>
          <div className="flex min-w-0 gap-2">
            <Button variant="ghost" size="sm" onClick={onClose} disabled={submit.isPending}>
              Cancelar
            </Button>
            <Button
              size="sm"
              onClick={() => submit.mutate()}
              loading={submit.isPending}
              disabled={!canSubmit || submit.isPending}
              className="min-w-0"
            >
              <span className="max-w-[14rem] truncate">{copy.action}</span>
              <ArrowRight className="h-4 w-4 shrink-0" />
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Pastillas para elegir (motivos de cierre, estados) con "Agregar" al final:
 * lo agregado queda para todos; un admin puede quitar lo agregado (no lo fijo).
 * `currentValue` se ve marcado como "actual" y no se puede elegir.
 */
function ChoicePills({
  options,
  value,
  onChange,
  loading,
  currentValue,
  canRemove,
  onRemove,
  removing,
  addLabel,
  addPlaceholder,
  addHint,
  onAdd,
  adding,
}: {
  options: ChoiceOption[];
  value: string | null;
  onChange: (value: string) => void;
  loading: boolean;
  currentValue?: string;
  canRemove: boolean;
  onRemove: (option: ChoiceOption) => void;
  removing: boolean;
  addLabel: string;
  addPlaceholder: string;
  addHint: string;
  onAdd: (label: string) => Promise<unknown>;
  adding: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');

  const submitNew = async () => {
    const label = text.replace(/\s+/g, ' ').trim();
    if (label.length < 2 || adding) return;
    try {
      await onAdd(label);
      setOpen(false);
      setText('');
    } catch {
      // El error ya salio en un aviso; el texto queda para corregirlo.
    }
  };

  return (
    <>
      <div className="flex flex-wrap gap-1.5">
        {loading
          ? Array.from({ length: 4 }).map((_, i) => (
              <span key={i} className="h-7 w-24 animate-pulse rounded-full bg-muted" />
            ))
          : options.map((o) => {
              const current = o.value === currentValue;
              return (
                <span key={o.value} className="group relative inline-flex">
                  <Pill
                    active={value === o.value}
                    disabled={current}
                    onClick={() => onChange(o.value)}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {o.icon ? <o.icon className="h-3.5 w-3.5" /> : null}
                      {o.label}
                      {current ? <span className="font-normal opacity-70">· actual</span> : null}
                    </span>
                  </Pill>
                  {canRemove && o.id && !current ? (
                    <button
                      type="button"
                      aria-label={`Quitar «${o.label}» de la lista`}
                      title="Quitar de la lista"
                      disabled={removing}
                      onClick={() => onRemove(o)}
                      className="absolute -right-1.5 -top-1.5 hidden h-4 w-4 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm hover:text-destructive group-hover:flex"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  ) : null}
                </span>
              );
            })}
        {!loading && !open ? (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-2.5 py-1 text-[12px] font-medium text-muted-foreground transition hover:border-accent/60 hover:text-foreground"
          >
            <Plus className="h-3 w-3" />
            {addLabel}
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="flex items-center gap-2 pt-1">
          <Input
            autoFocus
            value={text}
            maxLength={40}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void submitNew();
              } else if (e.key === 'Escape') {
                // Cierra solo el campo, no el dialogo (que mira defaultPrevented).
                e.preventDefault();
                e.stopPropagation();
                setOpen(false);
                setText('');
              }
            }}
            placeholder={addPlaceholder}
            className="h-8 text-[13px]"
          />
          <Button
            size="sm"
            onClick={() => void submitNew()}
            loading={adding}
            disabled={text.trim().length < 2 || adding}
          >
            Agregar
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setOpen(false);
              setText('');
            }}
          >
            Cancelar
          </Button>
        </div>
      ) : null}
      {open ? <p className="text-[11px] text-muted-foreground">{addHint}</p> : null}
    </>
  );
}

// === Conversacion ===

/** Un archivo cargado en la barra, aun sin enviar (como en Pedidos). */
interface StagedFile {
  id: string;
  file: File;
  /** Vista previa local. */
  url: string;
  /** La foto ya achicada (se prepara apenas se carga). */
  compact?: File;
}

/** Tope por envio: mas llena la barra; se mandan estos y se cargan los demas. */
const MAX_STAGED = 20;

function revokeStaged(items: StagedFile[]): void {
  for (const s of items) URL.revokeObjectURL(s.url);
}

/** Lo que se le manda al API para avisar a los mencionados en un texto. */
function mentionPayload(text: string, members: MemberSummary[]) {
  return {
    mentions: mentionsInText(text, members),
    mentionAll: mentionsEveryone(text),
    superMentions: superMentionsInText(text, members),
  };
}

function Conversation({
  warranty,
  messages,
  loading,
  meId,
  active,
  focusMessageId,
}: {
  warranty: WarrantyDetail;
  messages: WarrantyMessage[];
  loading: boolean;
  meId: string;
  /** false cuando otra pestaña esta al frente (la conversacion sigue montada). */
  active: boolean;
  /** Mensaje al que saltar (viene de una mencion). */
  focusMessageId: string | null;
}) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  // Menciones (@Nombre, 📢@Nombre, @todos): la misma logica de los pedidos.
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const { data: members = [] } = useQuery({
    queryKey: ['members'],
    queryFn: () => api.get<MemberSummary[]>('/v1/members'),
    staleTime: 60_000,
  });
  // Mensaje resaltado un momento tras saltar a el desde una mencion.
  const [flashId, setFlashId] = useState<string | null>(null);
  const focusedRef = useRef<string | null>(null);
  // Adjuntos en STAGING: quedan cargados encima de la barra y salen al darle
  // enviar, con lo escrito como pie del ultimo (igual que en Pedidos).
  const [staged, setStaged] = useState<StagedFile[]>([]);
  // Etiqueta de lo cargado; vuelve a General despues de cada envio.
  const [tag, setTag] = useState<WarrantyFileTag | null>(null);
  const [dragging, setDragging] = useState(false);
  const [lightbox, setLightbox] = useState<number | null>(null);
  // Lo que esta subiendo (o fallo) de esta garantia: vive en la cola, asi que
  // sigue aunque se cierre el panel o se cambie de pestaña.
  const uploads = useWarrantyUploads(warranty.id);
  const listRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // Fotos achicandose: arranca al cargarlas; al enviar se espera lo que falte.
  const compressing = useRef(new Map<string, Promise<File>>());
  const stagedRef = useRef<StagedFile[]>([]);

  useEffect(() => {
    stagedRef.current = staged;
  }, [staged]);

  // Al cerrar el panel se sueltan las vistas previas de lo que quedo cargado.
  useEffect(() => {
    const ref = stagedRef;
    return () => revokeStaged(ref.current);
  }, []);

  const images = useMemo(
    () =>
      messages
        .filter((m) => m.attachmentUrl && m.attachmentMime?.startsWith('image/'))
        .map((m) => ({ id: m.id, url: m.attachmentUrl!, name: m.attachmentName, caption: m.body })),
    [messages],
  );

  // Siempre al final cuando llega algo nuevo (como un chat), y cuando la
  // barra crece con lo cargado (si no, tapa los ultimos mensajes).
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, uploads.length, staged.length]);

  // Viniendo de una MENCION: salta a ese mensaje y lo resalta (una vez).
  useEffect(() => {
    if (!active || !focusMessageId || focusedRef.current === focusMessageId) return;
    if (!messages.some((m) => m.id === focusMessageId)) return;
    focusedRef.current = focusMessageId;
    requestAnimationFrame(() => {
      document.getElementById(`wmsg-${focusMessageId}`)?.scrollIntoView({ block: 'center' });
      setFlashId(focusMessageId);
    });
  }, [active, focusMessageId, messages]);
  useEffect(() => {
    if (!flashId) return;
    const t = setTimeout(() => setFlashId(null), 2600);
    return () => clearTimeout(t);
  }, [flashId]);

  // Esta conversacion EN PANTALLA: no suena ni avisa por lo que llega aqui
  // (y una super mencion de esta garantia solo se marca vista).
  useEffect(() => {
    if (!active) return;
    setActiveChat(`warranty:${warranty.id}`);
    return () => setActiveChat(null);
  }, [warranty.id, active]);

  // Al verla (y con cada mensaje nuevo estando abierta): leida. Las menciones
  // de esta garantia dejan de contar como no leidas al instante, sin recargar.
  useEffect(() => {
    if (!active) return;
    api
      .post(`/v1/warranties/${warranty.id}/read`)
      .then(() => {
        qc.setQueryData<MentionItem[]>(['warranty-mentions'], (old) =>
          old?.map((m) => (m.warrantyId === warranty.id ? { ...m, unread: false } : m)),
        );
      })
      .catch(() => {});
  }, [warranty.id, messages.length, active, qc]);

  const send = useMutation({
    mutationFn: (input: {
      body: string;
      mentions: string[];
      mentionAll: boolean;
      superMentions: string[];
    }) =>
      api.post<WarrantyMessage>(`/v1/warranties/${warranty.id}/messages`, {
        body: input.body,
        ...(input.mentions.length ? { mentions: input.mentions } : {}),
        ...(input.mentionAll ? { mentionAll: true } : {}),
        ...(input.superMentions.length ? { superMentions: input.superMentions } : {}),
      }),
    onSuccess: (msg) => {
      setText('');
      setMention(null);
      qc.setQueryData<WarrantyMessage[]>(['warranty-messages', warranty.id], (old) =>
        !old ? [msg] : old.some((m) => m.id === msg.id) ? old : [...old, msg],
      );
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo enviar'),
  });

  // Recalcula si el cursor esta escribiendo una mencion (para la lista).
  const syncMention = () => {
    const el = textareaRef.current;
    if (!el) return;
    setMention(activeMention(el.value, el.selectionStart ?? el.value.length));
  };

  // Pone el texto elegido en lugar del `@...` que se esta escribiendo.
  const insertMention = (inserted: string) => {
    if (!mention) return;
    const before = text.slice(0, mention.start);
    const after = text.slice(mention.start + 1 + mention.query.length);
    setText(`${before}${inserted}${after}`);
    setMention(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      const pos = before.length + inserted.length;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };
  // Con superMention va con el megafono (📢@Nombre): alerta solo a esa persona.
  const pickMention = (member: MemberSummary, superMention = false) =>
    insertMention(`${superMention ? SUPER_MENTION_MARK : ''}@${mentionName(member)} `);
  const pickMentionAll = () => insertMention('@todos ');
  const mentionMatches = mention ? matchMembers(mention.query, members) : [];

  const stageFiles = (list: File[]) => {
    const files = keepUploadable(list);
    if (files.length === 0) return;
    const room = Math.max(0, MAX_STAGED - staged.length);
    if (files.length > room) {
      toast.error(`Máximo ${MAX_STAGED} archivos por envío`, {
        description: 'Envía los que están cargados y luego agrega los demás.',
      });
    }
    const items: StagedFile[] = files.slice(0, room).map((file) => ({
      id: crypto.randomUUID(),
      file,
      url: URL.createObjectURL(file),
    }));
    if (items.length === 0) return;
    setStaged((s) => [...s, ...items]);
    // Las fotos se achican YA, en segundo plano (hasta 2048 px): suben en una
    // fraccion del tiempo y la conversacion carga liviana. Videos y
    // documentos van tal cual.
    for (const it of items) {
      if (!it.file.type.startsWith('image/')) continue;
      const job = compressImage(it.file, 2048, 0.85);
      compressing.current.set(it.id, job);
      void job.then((compact) => {
        compressing.current.delete(it.id);
        if (compact === it.file) return;
        setStaged((s) => s.map((x) => (x.id === it.id ? { ...x, compact } : x)));
      });
    }
  };

  const unstage = (id: string) => {
    const gone = staged.find((x) => x.id === id);
    if (gone) URL.revokeObjectURL(gone.url);
    compressing.current.delete(id);
    setStaged((s) => s.filter((x) => x.id !== id));
  };

  const submit = () => {
    if (staged.length === 0) {
      const body = text.trim();
      if (body && !send.isPending) send.mutate({ body, ...mentionPayload(body, members) });
      return;
    }
    const batch = staged;
    const note = text;
    // Las menciones del comentario viajan con el ultimo archivo (su pie).
    const noteMentions = mentionPayload(note, members);
    const batchTag = tag;
    setStaged([]);
    setText('');
    setTag(null);
    setMention(null);
    // Si alguna foto aun se esta achicando, se espera (es un instante) y la
    // cola las sube por detras: aparecen abajo con su progreso.
    void Promise.all(batch.map((s) => s.compact ?? compressing.current.get(s.id) ?? s.file)).then(
      (files) => {
        for (const s of batch) compressing.current.delete(s.id);
        revokeStaged(batch);
        enqueueWarrantyUploads(qc, warranty, files, batchTag, note, noteMentions);
      },
    );
  };

  const hasFiles = staged.length > 0;

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      // Arrastrar fotos o archivos al panel tambien los carga en la barra.
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        setDragging(false);
        if (e.dataTransfer.files.length === 0) return;
        e.preventDefault();
        stageFiles(Array.from(e.dataTransfer.files));
      }}
    >
      <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4 md:px-5">
        {loading ? (
          <div className="flex justify-center py-10">
            <Loader2 className="h-5 w-5 animate-spin text-hint" />
          </div>
        ) : messages.length === 0 && uploads.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">Sin mensajes todavía.</p>
        ) : (
          messages.map((m) => (
            <MessageRow
              key={m.id}
              warrantyId={warranty.id}
              message={m}
              mine={m.authorId === meId}
              members={members}
              flash={flashId === m.id}
              onOpenImage={(msgId) => setLightbox(images.findIndex((x) => x.id === msgId))}
            />
          ))
        )}
        {uploads.map((u) => (
          <UploadBubble key={u.id} upload={u} members={members} />
        ))}
      </div>

      {/* Compositor */}
      <div className="border-t border-border px-3 pb-3 pt-2 md:px-4">
        {hasFiles ? (
          <div className="mb-2.5">
            <div className="flex max-h-[204px] flex-wrap gap-2.5 overflow-y-auto pr-2 pt-2">
              {staged.map((s) => (
                <StagedThumb key={s.id} item={s} onRemove={() => unstage(s.id)} />
              ))}
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              <span className="mr-0.5 text-[11px] text-muted-foreground">
                {staged.length === 1 ? 'Etiqueta:' : `Etiqueta de los ${staged.length}:`}
              </span>
              <TagChip active={tag === null} onClick={() => setTag(null)}>
                General
              </TagChip>
              {(['recepcion', 'proveedor', 'cierre'] as const).map((t) => (
                <TagChip key={t} active={tag === t} onClick={() => setTag(t)}>
                  {WARRANTY_FILE_TAG_LABEL[t]}
                </TagChip>
              ))}
            </div>
          </div>
        ) : null}
        <div className="relative flex items-end gap-2">
          {/* Lista de mencionar: sobre TODA la fila (en el cel, ancho completo). */}
          {mention ? (
            <MentionDropdown
              query={mention.query}
              matches={mentionMatches}
              onPick={pickMention}
              onPickAll={pickMentionAll}
              className="md:left-12"
            />
          ) : null}
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            aria-label="Adjuntar fotos, videos o archivos"
            title="Adjuntar fotos, videos o archivos (quedan cargados hasta que les des enviar)"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-muted-foreground transition hover:bg-muted hover:text-foreground"
          >
            <Paperclip className="h-[18px] w-[18px]" />
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            accept="image/*,video/*,application/pdf,.doc,.docx,.xls,.xlsx"
            className="hidden"
            onChange={(e) => {
              // Se copian YA: al limpiar el input el FileList se vacia.
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              stageFiles(files);
            }}
          />
          <div className="flex min-w-0 flex-1">
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                syncMention();
              }}
              onKeyUp={syncMention}
              onClick={syncMention}
              // Pegar una foto copiada (Ctrl+V) tambien la carga en la barra.
              onPaste={(e) => {
                const files = Array.from(e.clipboardData?.files ?? []);
                if (files.length === 0) return;
                e.preventDefault();
                stageFiles(files);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && mention) {
                  // Cierra la lista y NO el panel de la garantia.
                  e.preventDefault();
                  setMention(null);
                  return;
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  // Con la lista abierta, Enter elige el primero (o @todos).
                  const first = mentionMatches[0];
                  if (mention && first) {
                    pickMention(first);
                    return;
                  }
                  if (mention && 'todos'.startsWith(mention.query.toLowerCase())) {
                    pickMentionAll();
                    return;
                  }
                  submit();
                }
              }}
              rows={1}
              placeholder={
                hasFiles
                  ? 'Agrega un comentario (opcional)…'
                  : 'Escribe una nota… (@ para mencionar)'
              }
              className="max-h-32 min-h-10 w-full flex-1 resize-none rounded-2xl border border-input bg-background px-3.5 py-2.5 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
          <button
            type="button"
            onClick={submit}
            // Que el boton no le robe el foco al campo (bajaba el teclado en cel).
            onPointerDown={(e) => e.preventDefault()}
            disabled={(!text.trim() && !hasFiles) || send.isPending}
            aria-label={
              hasFiles
                ? `Enviar ${staged.length} archivo${staged.length === 1 ? '' : 's'}`
                : 'Enviar'
            }
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent text-accent-foreground shadow-sm transition hover:brightness-110 disabled:opacity-40"
          >
            {send.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <SendHorizontal className="h-4 w-4" />
            )}
          </button>
        </div>
      </div>

      {dragging ? (
        <div className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center gap-1.5 rounded-2xl border-2 border-dashed border-accent/60 bg-background/90 text-accent">
          <Paperclip className="h-5 w-5" />
          <p className="text-sm font-medium">Suelta para cargar los archivos</p>
          <p className="text-[11.5px] text-muted-foreground">
            Quedan en la barra hasta que les des enviar
          </p>
        </div>
      ) : null}

      {lightbox !== null && lightbox >= 0 ? (
        <ImageLightbox
          images={images}
          index={lightbox}
          onClose={() => setLightbox(null)}
          onNavigate={setLightbox}
          // La etiqueta de la foto que se ve, para cambiarla desde el visor.
          actions={(i) => {
            const msg = messages.find((m) => m.id === images[i]?.id);
            return msg ? (
              <FileTagMenu key={msg.id} warrantyId={warranty.id} message={msg} variant="lightbox" />
            ) : null;
          }}
        />
      ) : null}
    </div>
  );
}

/** Miniatura de un archivo cargado en la barra, con su X para quitarlo. */
function StagedThumb({ item: s, onRemove }: { item: StagedFile; onRemove: () => void }) {
  const mime = s.file.type;
  return (
    <div className="relative" title={`${s.file.name} · ${fileSize(s.file.size)}`}>
      {mime.startsWith('image/') ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={s.url}
          alt={s.file.name}
          decoding="async"
          className="h-20 w-20 rounded-xl border border-border bg-muted object-cover"
        />
      ) : mime.startsWith('video/') ? (
        <div className="relative h-20 w-20 overflow-hidden rounded-xl border border-border bg-black">
          <video
            src={`${s.url}#t=0.1`}
            muted
            playsInline
            preload="metadata"
            className="h-full w-full object-cover"
          />
          <span className="absolute bottom-1 left-1 inline-flex items-center gap-0.5 rounded bg-black/60 px-1 py-px text-[9px] font-medium text-white">
            <Video className="h-2.5 w-2.5" />
            {fileSize(s.file.size)}
          </span>
        </div>
      ) : (
        <div className="flex h-20 w-20 flex-col items-center justify-center gap-1 rounded-xl border border-border bg-muted px-1.5 text-center">
          <FileText className="h-4 w-4 text-muted-foreground" />
          <span className="line-clamp-2 break-all text-[9px] leading-tight text-muted-foreground">
            {s.file.name}
          </span>
        </div>
      )}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Quitar ${s.file.name}`}
        className="absolute -right-1.5 -top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-foreground text-background shadow-md transition hover:scale-105"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/**
 * Un archivo subiendo (o que fallo) al final de la conversacion: en cola,
 * con su barra, "guardando" al llegar a 100, o el error con "Reintentar".
 */
function UploadBubble({
  upload: u,
  members,
}: {
  upload: WarrantyUpload;
  members: MemberSummary[];
}) {
  const mime = u.file.type;
  const isImage = mime.startsWith('image/');
  const Icon = mime.startsWith('video/') ? Video : isImage ? ImageIcon : FileText;
  // La foto se ve mientras sube (vista previa local).
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => {
    if (!isImage) return;
    const url = URL.createObjectURL(u.file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [u.file, isImage]);
  const failed = u.state === 'error';
  const status = failed
    ? (u.error ?? 'No se subió')
    : u.state === 'queued'
      ? 'En cola'
      : u.pct >= 100
        ? 'Guardando…'
        : `Subiendo · ${u.pct}%`;
  return (
    <div className="flex justify-end">
      <div
        className={cn(
          'w-[250px] max-w-full rounded-[14px] rounded-br-sm px-3 py-2.5',
          failed ? 'border border-destructive/30 bg-destructive/[0.06]' : 'bg-accent/10',
        )}
      >
        <div className="flex items-center gap-2.5">
          {preview ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={preview}
              alt=""
              className={cn('h-8 w-8 shrink-0 rounded-md object-cover', failed && 'opacity-60')}
            />
          ) : (
            <span
              className={cn(
                'flex h-8 w-8 shrink-0 items-center justify-center rounded-md',
                failed ? 'bg-destructive/10 text-destructive' : 'bg-accent/15 text-accent',
              )}
            >
              <Icon className="h-4 w-4" />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12.5px] font-medium" title={u.file.name}>
              {u.file.name}
            </p>
            <p
              className={cn(
                'truncate text-[11px]',
                failed ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {fileSize(u.file.size)}
              {u.tag ? ` · ${WARRANTY_FILE_TAG_LABEL[u.tag]}` : ''} · {status}
            </p>
          </div>
        </div>
        {u.caption ? (
          <p className="mt-1.5 line-clamp-3 whitespace-pre-wrap break-words text-[12.5px] leading-snug">
            <MentionText text={u.caption} mine={false} members={members} />
          </p>
        ) : null}
        {failed ? (
          <div className="mt-2 flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => discardWarrantyUpload(u.id)}>
              Quitar
            </Button>
            <Button size="sm" variant="outline" onClick={() => retryWarrantyUpload(u.id)}>
              <RotateCw className="h-3.5 w-3.5" />
              Reintentar
            </Button>
          </div>
        ) : (
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-accent/15">
            <div
              className={cn(
                'h-full rounded-full bg-accent transition-all',
                u.state === 'uploading' && u.pct >= 100 && 'animate-pulse',
              )}
              style={{ width: `${u.state === 'queued' ? 0 : u.pct}%` }}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function TagChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors',
        active
          ? 'bg-accent text-accent-foreground'
          : 'bg-muted text-muted-foreground hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

function MessageRow({
  warrantyId,
  message: m,
  mine,
  members,
  flash,
  onOpenImage,
}: {
  warrantyId: string;
  message: WarrantyMessage;
  mine: boolean;
  members: MemberSummary[];
  /** Recien saltado desde una mencion: destello breve para ubicarlo. */
  flash: boolean;
  onOpenImage: (messageId: string) => void;
}) {
  if (m.kind === 'system') {
    const [first, ...rest] = (m.body ?? '').split('\n');
    return (
      <div id={`wmsg-${m.id}`} className="flex justify-center">
        <div className="max-w-[88%] rounded-xl border border-border bg-muted/40 px-3 py-2 text-center">
          <p className="text-[12px] font-medium text-foreground/85">{first}</p>
          {rest.length > 0 ? (
            <p className="mt-0.5 whitespace-pre-wrap text-[12px] text-muted-foreground">
              {rest.join('\n')}
            </p>
          ) : null}
          <p className="mt-1 text-[10.5px] text-muted-foreground/80">
            {m.authorName} · {formatMoment(m.createdAt)}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      id={`wmsg-${m.id}`}
      className={cn(
        'flex flex-col rounded-xl transition-colors duration-700',
        mine ? 'items-end' : 'items-start',
        flash && 'bg-accent/15',
      )}
    >
      {!mine ? (
        <span className="mb-0.5 px-1 text-[11px] font-medium text-muted-foreground">
          {m.authorName}
        </span>
      ) : null}
      {m.kind === 'file' ? (
        <FileBubble
          warrantyId={warrantyId}
          message={m}
          mine={mine}
          members={members}
          onOpenImage={onOpenImage}
        />
      ) : (
        <div
          className={cn(
            'max-w-[82%] whitespace-pre-wrap break-words rounded-[14px] px-3 py-2 text-[13.5px] leading-snug',
            mine
              ? 'rounded-br-sm bg-accent text-accent-foreground'
              : 'rounded-bl-sm bg-muted text-foreground',
          )}
        >
          <MentionText text={m.body ?? ''} mine={mine} members={members} />
        </div>
      )}
      <span className="mt-0.5 px-1 text-[10.5px] text-muted-foreground/80">
        {formatMoment(m.createdAt)}
      </span>
    </div>
  );
}

/**
 * Un archivo de la conversacion. CLIC DERECHO sobre el (o tocar su pastilla)
 * cambia la etiqueta; el cambio queda en la actividad.
 */
function FileBubble({
  warrantyId,
  message: m,
  mine,
  members,
  onOpenImage,
}: {
  warrantyId: string;
  message: WarrantyMessage;
  mine: boolean;
  members: MemberSummary[];
  onOpenImage: (messageId: string) => void;
}) {
  const tags = useFileTagMenu(warrantyId, m);
  const mime = m.attachmentMime ?? '';
  const tone = mine
    ? 'rounded-br-sm bg-accent text-accent-foreground'
    : 'rounded-bl-sm bg-muted text-foreground';
  const caption = m.body ? (
    <p className="whitespace-pre-wrap break-words px-3 py-2 text-[13px] leading-snug">
      <MentionText text={m.body} mine={mine} members={members} />
    </p>
  ) : null;
  const ring = tags.open && 'ring-2 ring-accent/60';

  if (m.attachmentUrl && mime.startsWith('image/')) {
    return (
      <div
        onContextMenu={tags.onContextMenu}
        className={cn('relative w-[230px] max-w-full overflow-hidden rounded-[14px]', tone, ring)}
      >
        <button
          type="button"
          onClick={() => onOpenImage(m.id)}
          className="block w-full cursor-zoom-in bg-muted"
          title={m.attachmentName ?? undefined}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={m.attachmentUrl}
            alt={m.attachmentName ?? 'Foto'}
            decoding="async"
            className="h-auto max-h-64 w-full object-cover"
          />
        </button>
        <FileTagChip handle={tags} variant="media" className="absolute left-2 top-2" />
        {caption}
        {tags.menu}
      </div>
    );
  }
  if (m.attachmentUrl && mime.startsWith('video/')) {
    return (
      <div
        onContextMenu={tags.onContextMenu}
        className={cn('relative w-[230px] max-w-full overflow-hidden rounded-[14px]', tone, ring)}
      >
        <video
          src={m.attachmentUrl}
          controls
          preload="metadata"
          className="max-h-64 w-full bg-black"
        />
        <FileTagChip handle={tags} variant="media" className="absolute left-2 top-2" />
        {caption}
        {tags.menu}
      </div>
    );
  }
  const name = m.attachmentName ?? 'archivo';
  const ext = (/\.([a-z0-9]{1,6})$/i.exec(name)?.[1] ?? 'file').toUpperCase();
  const href = m.attachmentUrl ?? undefined;
  return (
    <div
      onContextMenu={tags.onContextMenu}
      className={cn('w-[230px] max-w-full overflow-hidden rounded-[14px]', tone, ring)}
    >
      <div className="flex items-center gap-3 px-3 py-2.5">
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          tabIndex={-1}
          aria-hidden
          className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[9px] font-bold tracking-wide',
            mine ? 'bg-accent-foreground/20' : 'bg-muted-foreground/15 text-muted-foreground',
          )}
        >
          {ext.slice(0, 4)}
        </a>
        <div className="min-w-0 flex-1">
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            title={name}
            className="block truncate text-sm font-medium hover:underline"
          >
            {name}
          </a>
          <FileTagChip handle={tags} variant="file" className="-ml-1 mt-0.5" />
        </div>
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          aria-label={`Abrir ${name}`}
          title="Abrir"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full opacity-80 transition hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10"
        >
          <Download className="h-4 w-4" />
        </a>
      </div>
      {caption}
      {tags.menu}
    </div>
  );
}

// === Detalle ===

function DetailTab({
  warranty: w,
  messages,
  onEdit,
  onDeleted,
}: {
  warranty: WarrantyDetail;
  messages: WarrantyMessage[];
  onEdit: () => void;
  /** null = no puede eliminarla (no es administrador): no se muestra la zona. */
  onDeleted: (() => void) | null;
}) {
  const files = messages.filter((m) => m.kind === 'file');
  const [lightbox, setLightbox] = useState<number | null>(null);
  const images = files
    .filter((m) => m.attachmentUrl && m.attachmentMime?.startsWith('image/'))
    .map((m) => ({ id: m.id, url: m.attachmentUrl!, name: m.attachmentName, caption: m.body }));

  return (
    <div className="space-y-6 px-4 py-5 md:px-5">
      <div className="flex justify-end">
        <Button size="sm" variant="outline" onClick={onEdit}>
          <Pencil className="h-3.5 w-3.5" />
          Editar datos
        </Button>
      </div>

      <DetailSection title="Recepción">
        <Item label="Radicado" value={radicado(w.number)} mono />
        <Item label="Fecha de recepción" value={formatDay(w.receivedAt)} />
        <Item label="Tienda" value={w.store} />
        <Item label="Radicó" value={w.createdByName} />
      </DetailSection>

      <DetailSection title="Cliente">
        <Item label="Nombre" value={titleCaseName(w.customerName)} />
        <Item label="Documento" value={w.customerDocument} mono />
        <Item label="Teléfono" value={w.customerPhone} mono />
        <Item label="Correo" value={w.customerEmail} />
        <Item label="Ciudad" value={w.city} />
      </DetailSection>

      <DetailSection title="Equipo">
        <Item label="Tipo" value={WARRANTY_DEVICE_LABEL[w.deviceType]} />
        <Item label="Marca" value={w.brand} />
        <Item label="Referencia" value={w.model} />
        <Item label="IMEI / serial" value={w.serial} mono />
        <Item label="Fecha de compra" value={w.purchaseDate ? formatDay(w.purchaseDate) : null} />
        <Item label="Factura No." value={w.invoiceNumber} mono />
      </DetailSection>

      <DetailSection title="Cómo llegó">
        <Item label="Motivo de la garantía" value={w.reason} wide />
        <Item label="Estado físico al recibir" value={w.physicalCondition} wide />
        <Item
          label="Incluye accesorios"
          value={
            w.accessories.length > 0
              ? w.accessories.map((a) => WARRANTY_ACCESSORY_LABEL[a]).join(', ')
              : 'Ninguno'
          }
          wide
        />
        <Item label="Comentarios" value={w.comments} wide />
      </DetailSection>

      <DetailSection title="Seguimiento">
        <Item label="Estado" value={warrantyStatusLabel(w.status)} />
        <Item label="Responsable" value={w.assigneeName} />
        <Item label="Proveedor" value={w.supplier} />
        <Item
          label="Entrega a proveedor"
          value={w.supplierSentAt ? formatDay(w.supplierSentAt) : null}
        />
        <Item label="Resolución" value={warrantyResolutionLabel(w.resolution)} />
        <Item label="Nota de cierre" value={w.closureNote} wide />
      </DetailSection>

      <section className="space-y-2.5">
        <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Archivos ({files.length})
        </h3>
        {files.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-[12.5px] text-muted-foreground">
            Sin archivos. Súbelos desde la conversación.
          </p>
        ) : (
          (['recepcion', 'proveedor', 'cierre', null] as const).map((t) => {
            const group = files.filter((f) => f.tag === t);
            if (group.length === 0) return null;
            return (
              <div key={t ?? 'general'} className="space-y-1.5">
                <p className="text-[12px] font-medium text-foreground/80">
                  {t ? WARRANTY_FILE_TAG_LABEL[t] : 'Otros'}{' '}
                  <span className="text-muted-foreground">· {group.length}</span>
                </p>
                <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-5">
                  {group.map((f) => (
                    <DetailFileThumb
                      key={f.id}
                      warrantyId={w.id}
                      file={f}
                      onOpenImage={() => setLightbox(images.findIndex((x) => x.id === f.id))}
                    />
                  ))}
                </div>
              </div>
            );
          })
        )}
      </section>

      {onDeleted ? <DeleteWarrantyZone warranty={w} onDeleted={onDeleted} /> : null}

      {lightbox !== null && lightbox >= 0 ? (
        <ImageLightbox
          images={images}
          index={lightbox}
          onClose={() => setLightbox(null)}
          onNavigate={setLightbox}
          // Cambiar la etiqueta desde el visor la mueve de grupo aqui mismo.
          actions={(i) => {
            const msg = files.find((f) => f.id === images[i]?.id);
            return msg ? (
              <FileTagMenu key={msg.id} warrantyId={w.id} message={msg} variant="lightbox" />
            ) : null;
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * Zona de peligro (solo administradores): ELIMINAR la garantia — radicada por
 * error, repetida o de prueba. Se va con su conversacion, archivos y
 * actividad; en Registros queda una copia completa para recuperarla a mano.
 * Mismo diseño que eliminar un pedido montado a mano.
 */
function DeleteWarrantyZone({
  warranty: w,
  onDeleted,
}: {
  warranty: WarrantyDetail;
  onDeleted: () => void;
}) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const label = radicado(w.number);

  const del = useMutation({
    mutationKey: [`op-warranty-delete-${w.id}`],
    mutationFn: () => api.delete(`/v1/warranties/${w.id}`),
    onSuccess: () => {
      toast.success(`Garantía ${label} eliminada`);
      setConfirming(false);
      onDeleted();
      void qc.invalidateQueries({ queryKey: ['warranties'] });
      void qc.invalidateQueries({ queryKey: ['warranty-facets'] });
      void qc.invalidateQueries({ queryKey: ['warranty-mentions'] });
    },
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.message : 'No se pudo eliminar la garantía'),
  });

  // Esc cierra SOLO la confirmacion (no el panel): se atiende antes que el
  // del panel (captura) y se marca como usado.
  useEffect(() => {
    if (!confirming) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (!del.isPending) setConfirming(false);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [confirming, del.isPending]);

  return (
    <section className="space-y-2.5">
      <h3 className="text-[11px] font-medium uppercase tracking-wide text-destructive/80">
        Zona de peligro
      </h3>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/25 bg-destructive/[0.04] px-3.5 py-3">
        <p className="min-w-[min(100%,180px)] flex-1 text-[12.5px] leading-relaxed text-muted-foreground">
          ¿Se radicó por error o está repetida? Puedes eliminarla del todo.
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setConfirming(true)}
          className="shrink-0 border-destructive/40 bg-card text-destructive shadow-none hover:border-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          <Trash2 className="h-3.5 w-3.5" />
          Eliminar garantía
        </Button>
      </div>

      {confirming && typeof document !== 'undefined'
        ? createPortal(
            <div
              className="fixed inset-0 z-[120] flex items-center justify-center bg-scrim/55 p-4 backdrop-blur-[2px]"
              onClick={() => (del.isPending ? null : setConfirming(false))}
            >
              <div
                role="alertdialog"
                aria-modal="true"
                aria-labelledby="warranty-delete-title"
                className="shadow-pop w-full max-w-sm rounded-2xl border border-border bg-card p-5"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive">
                    <AlertTriangle className="h-[18px] w-[18px]" />
                  </span>
                  <div className="min-w-0">
                    <h3
                      id="warranty-delete-title"
                      className="text-[15px] font-semibold leading-tight"
                    >
                      ¿Eliminar la garantía {label}?
                    </h3>
                    <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted-foreground">
                      La de <b className="text-foreground">{titleCaseName(w.customerName)}</b> (
                      {w.brand} {w.model}) desaparece con su conversación, sus archivos y su
                      actividad. En Registros queda una copia por si hay que recuperarla.
                    </p>
                  </div>
                </div>
                <div className="mt-4 flex flex-wrap justify-end gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setConfirming(false)}
                    disabled={del.isPending}
                  >
                    Cancelar
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    onClick={() => del.mutate()}
                    loading={del.isPending}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Sí, eliminar
                  </Button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </section>
  );
}

/**
 * Un archivo en la galeria del Detalle. CLIC DERECHO cambia su etiqueta (y
 * pasa al grupo nuevo al instante).
 */
function DetailFileThumb({
  warrantyId,
  file: f,
  onOpenImage,
}: {
  warrantyId: string;
  file: WarrantyMessage;
  onOpenImage: () => void;
}) {
  const tags = useFileTagMenu(warrantyId, f);
  const ring = tags.open && 'ring-2 ring-accent/60';
  const hint = `${f.attachmentName ?? 'Archivo'} · clic derecho para cambiar la etiqueta`;
  return (
    <>
      {f.attachmentMime?.startsWith('image/') && f.attachmentUrl ? (
        <button
          type="button"
          onClick={onOpenImage}
          onContextMenu={tags.onContextMenu}
          title={hint}
          className={cn(
            'aspect-square cursor-zoom-in overflow-hidden rounded-lg border border-border bg-muted',
            ring,
          )}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={f.attachmentUrl}
            alt={f.attachmentName ?? ''}
            className="h-full w-full object-cover"
          />
        </button>
      ) : (
        <a
          href={f.attachmentUrl ?? undefined}
          target="_blank"
          rel="noreferrer"
          onContextMenu={tags.onContextMenu}
          title={hint}
          className={cn(
            'flex aspect-square flex-col items-center justify-center gap-1 rounded-lg border border-border bg-muted px-1.5 text-center text-muted-foreground hover:text-foreground',
            ring,
          )}
        >
          <FileText className="h-4 w-4" />
          <span className="line-clamp-2 break-all text-[9.5px]">{f.attachmentName}</span>
        </a>
      )}
      {tags.menu}
    </>
  );
}

function DetailSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2.5">
      <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl border border-border bg-card p-3.5">
        {children}
      </dl>
    </section>
  );
}

function Item({
  label,
  value,
  mono,
  wide,
}: {
  label: string;
  value: string | null | undefined;
  mono?: boolean;
  wide?: boolean;
}) {
  return (
    <div className={cn('min-w-0', wide && 'col-span-2')}>
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          'mt-0.5 whitespace-pre-wrap break-words text-[13px]',
          mono && 'font-mono text-[12.5px]',
          !value && 'text-muted-foreground/60',
        )}
      >
        {value || '—'}
      </dd>
    </div>
  );
}

// === Actividad ===

const FIELD_LABEL: Record<string, string> = {
  receivedAt: 'Fecha de recepción',
  store: 'Tienda',
  customerName: 'Nombre',
  customerDocument: 'Documento',
  customerPhone: 'Teléfono',
  customerEmail: 'Correo',
  city: 'Ciudad',
  deviceType: 'Tipo de equipo',
  brand: 'Marca',
  model: 'Referencia',
  serial: 'IMEI / serial',
  purchaseDate: 'Fecha de compra',
  invoiceNumber: 'Factura',
  physicalCondition: 'Estado físico',
  reason: 'Motivo',
  accessories: 'Accesorios',
  comments: 'Comentarios',
  assigneeName: 'Responsable',
  supplier: 'Proveedor',
};

function show(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.length ? v.join(', ') : '—';
  return String(v);
}

function asFileTag(v: unknown): WarrantyFileTag | null {
  return v === 'recepcion' || v === 'proveedor' || v === 'cierre' ? v : null;
}

/** Cambio de etiqueta de un archivo: { file, from, to } del evento 'file_tag'. */
function fileTagChange(e: WarrantyEvent): { file: string; from: string; to: string } | null {
  if (e.type !== 'file_tag' || !e.data) return null;
  const d = e.data as Record<string, unknown>;
  return {
    file: typeof d.file === 'string' && d.file ? d.file : 'Archivo',
    from: fileTagLabel(asFileTag(d.from)),
    to: fileTagLabel(asFileTag(d.to)),
  };
}

function ActivityTab({ events }: { events: WarrantyEvent[] }) {
  const ordered = [...events].reverse();
  return (
    <ol className="space-y-0 px-4 py-5 md:px-5">
      {ordered.map((e, i) => {
        const last = i === ordered.length - 1;
        let title: string;
        if (e.type === 'created') title = 'Garantía radicada';
        else if (e.type === 'status')
          title =
            e.fromStatus === 'closed'
              ? 'Reabierta'
              : `${warrantyStatusLabel(e.fromStatus)} → ${warrantyStatusLabel(e.toStatus)}`;
        else if (e.type === 'file_tag') title = 'Etiqueta de archivo cambiada';
        else title = 'Datos editados';
        const retag = fileTagChange(e);
        const changes =
          e.type === 'updated' && e.data
            ? Object.entries(e.data as Record<string, [unknown, unknown]>)
            : [];
        const resolution =
          e.type === 'status' && e.data && typeof e.data.resolution === 'string'
            ? warrantyResolutionLabel(e.data.resolution)
            : null;
        return (
          <li key={e.id} className="relative flex gap-3 pb-5">
            {!last ? (
              <span aria-hidden className="absolute left-[11px] top-6 h-full w-px bg-border" />
            ) : null}
            <span className="relative z-10 mt-0.5 flex h-[23px] w-[23px] shrink-0 items-center justify-center rounded-full border border-border bg-card">
              <span
                className={cn(
                  'h-2 w-2 rounded-full',
                  e.type === 'updated' || e.type === 'file_tag'
                    ? 'bg-muted-foreground/50'
                    : 'bg-accent',
                )}
              />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium">
                {title}
                {resolution ? <span className="text-muted-foreground"> · {resolution}</span> : null}
              </p>
              <p className="text-[11.5px] text-muted-foreground">
                {e.actorName} · {formatMoment(e.createdAt)}
              </p>
              {e.note ? (
                <p className="mt-1.5 whitespace-pre-wrap rounded-lg bg-muted/50 px-2.5 py-1.5 text-[12.5px]">
                  {e.note}
                </p>
              ) : null}
              {retag ? (
                <p className="mt-1.5 text-[12px]">
                  <span className="break-all text-muted-foreground">{retag.file}:</span>{' '}
                  <span className="text-muted-foreground line-through decoration-muted-foreground/40">
                    {retag.from}
                  </span>{' '}
                  → <span className="font-medium">{retag.to}</span>
                </p>
              ) : null}
              {changes.length > 0 ? (
                <ul className="mt-1.5 space-y-1">
                  {changes.map(([field, [before, after]]) => (
                    <li key={field} className="text-[12px]">
                      <span className="text-muted-foreground">{FIELD_LABEL[field] ?? field}:</span>{' '}
                      <span className="text-muted-foreground line-through decoration-muted-foreground/40">
                        {show(before)}
                      </span>{' '}
                      → <span className="font-medium">{show(after)}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
