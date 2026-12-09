'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  FileText,
  ImagePlus,
  Loader2,
  ReceiptText,
  ShieldAlert,
  ShieldPlus,
  UserRound,
  Video,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  WARRANTY_ACCESSORY_LABEL,
  WARRANTY_DEVICE_LABEL,
  warrantyAccessorySchema,
  warrantyDeviceTypeSchema,
  warrantyStatusLabel,
  type MemberSummary,
  type WarrantyAccessory,
  type WarrantyAlegraCatalog,
  type WarrantyCustomer,
  type WarrantyCustomerInvoices,
  type WarrantyDetail,
  type WarrantyDeviceType,
  type WarrantyInvoice,
  type WarrantyInvoiceItem,
  type WarrantySerialCheck,
  type WarrantySuggestions,
} from '@smartlogistica/shared';

import { useCurrentUser } from '@/components/providers/current-user-provider';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError, api } from '@/lib/api-client';
import { cn } from '@/lib/utils';

import { InvoicePicker } from './invoice-picker';
import { SelectCombo, type ComboGroup } from './select-combo';
import { enqueueWarrantyUploads } from './upload-queue';
import { radicado, todayIso } from './warranty-ui';

/** Tiendas y marcas de la hoja: se ofrecen aunque todavia no haya garantias. */
const DEFAULT_STORES = ['SMART MEDELLIN', 'SMART PASTO', 'SMART PEREIRA', 'SMART ARMENIA'];
const DEFAULT_BRANDS = [
  'APPLE',
  'SAMSUNG',
  'XIAOMI',
  'MOTOROLA',
  'INFINIX',
  'OPPO',
  'HONOR',
  'LENOVO',
  'TECNO',
  'VIVO',
  'ZTE',
];

/** Tope por archivo (el mismo del API). */
export const WARRANTY_FILE_MAX_MB = 150;

const DEVICE_TYPES = warrantyDeviceTypeSchema.options;
const ACCESSORIES = warrantyAccessorySchema.options;
const upper = (v: string) => v.trim().toUpperCase();

interface FormState {
  receivedAt: string;
  store: string;
  customerName: string;
  customerDocument: string;
  customerPhone: string;
  customerEmail: string;
  city: string;
  deviceType: WarrantyDeviceType;
  brand: string;
  model: string;
  serial: string;
  purchaseDate: string;
  invoiceNumber: string;
  physicalCondition: string;
  reason: string;
  accessories: WarrantyAccessory[];
  comments: string;
  assigneeId: string;
  supplier: string;
}
type FieldKey = keyof FormState;

/** Lo que se llena solo con los datos del cliente. */
const CUSTOMER_FIELDS = ['customerName', 'customerPhone', 'customerEmail', 'city'] as const;

function emptyForm(meId: string): FormState {
  return {
    receivedAt: todayIso(),
    store: '',
    customerName: '',
    customerDocument: '',
    customerPhone: '',
    customerEmail: '',
    city: '',
    deviceType: 'celular',
    brand: '',
    model: '',
    serial: '',
    purchaseDate: '',
    invoiceNumber: '',
    physicalCondition: '',
    reason: '',
    accessories: [],
    comments: '',
    assigneeId: meId,
    supplier: '',
  };
}

function fromDetail(d: WarrantyDetail): FormState {
  return {
    receivedAt: d.receivedAt,
    store: d.store,
    customerName: d.customerName,
    customerDocument: d.customerDocument,
    customerPhone: d.customerPhone,
    customerEmail: d.customerEmail ?? '',
    city: d.city,
    deviceType: d.deviceType,
    brand: d.brand,
    model: d.model,
    serial: d.serial,
    purchaseDate: d.purchaseDate ?? '',
    invoiceNumber: d.invoiceNumber ?? '',
    physicalCondition: d.physicalCondition,
    reason: d.reason,
    accessories: d.accessories,
    comments: d.comments ?? '',
    assigneeId: d.assigneeId ?? '',
    supplier: d.supplier ?? '',
  };
}

/** Cedula como la busca el API: sin puntos/espacios ni digito de verificacion. */
function normalizeDoc(raw: string): string {
  return (raw.trim().split('-')[0] ?? '').replace(/[^0-9a-zA-Z]/g, '');
}

/** El valor de un campo despues de `ms` sin cambios (para no consultar en cada tecla). */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * Llena los datos del cliente sobre `f`: solo campos vacios o que lleno una
 * busqueda anterior (lo que escribio el usuario no se toca). Con
 * `overwriteAuto` tambien reemplaza lo que lleno otra busqueda (otra cedula).
 */
function withCustomer(
  f: FormState,
  c: WarrantyCustomer,
  overwriteAuto: boolean,
  auto: Set<FieldKey>,
): { next: FormState; changed: FieldKey[] } {
  const values: Record<(typeof CUSTOMER_FIELDS)[number], string | null> = {
    customerName: c.name,
    customerPhone: c.phone,
    customerEmail: c.email,
    city: c.city,
  };
  const next = { ...f };
  const changed: FieldKey[] = [];
  for (const key of CUSTOMER_FIELDS) {
    const v = values[key]?.trim();
    if (!v) continue;
    const current = f[key].trim();
    const typedByUser = current && !auto.has(key);
    if (typedByUser || (current && !overwriteAuto)) continue;
    if (f[key] !== v) changed.push(key);
    next[key] = v;
    auto.add(key);
  }
  return { next, changed };
}

/** Archivo elegido en el formulario (se sube cuando la garantia ya existe). */
interface PickedFile {
  key: string;
  file: File;
  preview: string | null;
}

/** Une listas sin repetir (sin importar mayusculas), en el orden dado. */
function mergeOptions(...lists: string[][]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const v of list) {
      const k = v.trim().toUpperCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(v.trim());
    }
  }
  return out;
}

/**
 * "NUEVA GARANTIA" (y editar una existente). Se arranca por la CEDULA: si el
 * cliente existe (Alegra o una garantia anterior) sus datos se llenan solos;
 * con "Traer facturas" se elige el producto facturado y se llenan tienda,
 * equipo, IMEI, compra y proveedor. Todo queda editable. Las fotos y videos
 * suben DESPUES de radicar, por detras (ver upload-queue): no se espera.
 */
export function WarrantyFormDialog({
  initial,
  onClose,
  onSaved,
  onOpenWarranty,
}: {
  initial?: WarrantyDetail;
  onClose: () => void;
  onSaved: (detail: WarrantyDetail) => void;
  /** Abrir otra garantia (la que ya tiene este equipo). */
  onOpenWarranty?: (id: string) => void;
}) {
  const me = useCurrentUser();
  const qc = useQueryClient();
  const editing = Boolean(initial);
  const [form, setForm] = useState<FormState>(() =>
    initial ? fromDetail(initial) : emptyForm(me?.id ?? ''),
  );
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [picking, setPicking] = useState(false);
  const [flashed, setFlashed] = useState<Set<FieldKey>>(new Set());
  const fileInput = useRef<HTMLInputElement>(null);
  /** Campos que lleno la busqueda (no el usuario): otra busqueda los puede cambiar. */
  const autoFilled = useRef(new Set<FieldKey>());
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * El ultimo estado confirmado: los llenados automaticos calculan el
   * formulario nuevo de una vez sobre el (no dentro de un updater de
   * setState, que React puede correr despues y perder lo que se cambio).
   */
  const formRef = useRef(form);
  formRef.current = form;

  const set = <K extends FieldKey>(key: K, value: FormState[K]) => {
    autoFilled.current.delete(key);
    setForm((f) => ({ ...f, [key]: value }));
  };

  /** Resalta un momento los campos que se acaban de llenar solos. */
  const flash = useCallback((keys: FieldKey[]) => {
    if (keys.length === 0) return;
    setFlashed(new Set(keys));
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashed(new Set()), 1800);
  }, []);
  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    [],
  );

  const { data: suggestions } = useQuery({
    queryKey: ['warranty-suggestions'],
    queryFn: () => api.get<WarrantySuggestions>('/v1/warranties/suggestions'),
    staleTime: 5 * 60_000,
  });
  const { data: catalog, isLoading: loadingCatalog } = useQuery({
    queryKey: ['warranty-alegra-catalog'],
    queryFn: () => api.get<WarrantyAlegraCatalog>('/v1/warranties/alegra-catalog'),
    staleTime: 10 * 60_000,
    // Recien desplegado los proveedores se estan trayendo: se vuelve a mirar.
    refetchInterval: (q) => (q.state.data && !q.state.data.refreshedAt ? 15_000 : false),
  });
  const { data: members = [] } = useQuery({
    queryKey: ['members'],
    queryFn: () => api.get<MemberSummary[]>('/v1/members'),
    staleTime: 60_000,
  });

  const storeGroups = useMemo<ComboGroup[]>(
    () => [
      {
        options: mergeOptions(catalog?.stores ?? [], suggestions?.stores ?? [], DEFAULT_STORES),
      },
    ],
    [catalog?.stores, suggestions?.stores],
  );
  const brandGroups = useMemo<ComboGroup[]>(
    () => [{ options: mergeOptions(suggestions?.brands ?? [], DEFAULT_BRANDS) }],
    [suggestions?.brands],
  );
  const cityGroups = useMemo<ComboGroup[]>(
    () => [{ options: suggestions?.cities ?? [] }],
    [suggestions?.cities],
  );
  const supplierGroups = useMemo<ComboGroup[]>(
    () => supplierOptionGroups(suggestions?.suppliers ?? [], catalog?.suppliers ?? []),
    [suggestions?.suppliers, catalog?.suppliers],
  );

  // === El cliente por su cedula (solo al radicar: editando no se pisa nada) ===
  const doc = normalizeDoc(useDebounced(form.customerDocument, 450));
  const canLookup = doc.length >= 6;
  const customerQuery = useQuery({
    queryKey: ['warranty-customer', doc],
    queryFn: () =>
      api.get<WarrantyCustomer>(
        `/v1/warranties/customer-lookup?document=${encodeURIComponent(doc)}`,
      ),
    enabled: !editing && canLookup,
    staleTime: 2 * 60_000,
    retry: false,
  });
  const appliedDoc = useRef<string | null>(null);

  useEffect(() => {
    if (editing || !customerQuery.data || customerQuery.isFetching) return;
    if (appliedDoc.current === doc) return;
    appliedDoc.current = doc;
    const c = customerQuery.data;
    if (c.found) {
      const { next, changed } = withCustomer(formRef.current, c, true, autoFilled.current);
      setForm(next);
      flash(changed);
      return;
    }
    // Otra cedula y no existe: lo que se habia llenado del cliente anterior sale.
    const next = { ...formRef.current };
    let cleared = false;
    for (const key of CUSTOMER_FIELDS) {
      if (!autoFilled.current.has(key)) continue;
      next[key] = '';
      autoFilled.current.delete(key);
      cleared = true;
    }
    if (cleared) setForm(next);
  }, [customerQuery.data, customerQuery.isFetching, doc, editing, flash]);

  /** Producto elegido en "Traer facturas": equipo, compra, tienda y proveedor. */
  const applyInvoice = (
    data: WarrantyCustomerInvoices,
    inv: WarrantyInvoice,
    item: WarrantyInvoiceItem,
  ) => {
    const patch: Partial<FormState> = {
      store: inv.store,
      deviceType: item.deviceType,
      model: item.model,
      purchaseDate: inv.date,
      invoiceNumber: inv.number,
    };
    if (item.brand) patch.brand = item.brand;
    if (item.serial) patch.serial = item.serial;
    if (item.supplier) patch.supplier = item.supplier;
    const keys = Object.keys(patch) as FieldKey[];
    // Lo del producto lo eligio el usuario: queda como suyo.
    for (const k of keys) autoFilled.current.delete(k);
    let next: FormState = { ...formRef.current, ...patch };
    const changed: FieldKey[] = [...keys];
    if (data.customer.found) {
      const r = withCustomer(next, data.customer, false, autoFilled.current);
      next = r.next;
      changed.push(...r.changed);
    }
    setForm(next);
    flash(changed);
    setPicking(false);
    toast.success(`Datos de la factura ${inv.number}`, {
      description: item.supplier
        ? `${item.name} · proveedor ${item.supplier}`
        : `${item.name}${item.imeis.length > 0 ? ' · el proveedor de este IMEI no está en el índice todavía' : ''}`,
    });
  };

  // === ¿Este IMEI/serial ya tiene garantia? (al escribirlo o elegirlo) ===
  const serialNow = form.serial.trim().toUpperCase();
  const serialKey = useDebounced(serialNow, 450);
  const serialCheck = useQuery({
    queryKey: ['warranty-serial-check', serialKey, initial?.id ?? null],
    queryFn: () =>
      api.get<WarrantySerialCheck>(
        `/v1/warranties/serial-check?serial=${encodeURIComponent(serialKey)}` +
          (initial ? `&exclude=${encodeURIComponent(initial.id)}` : ''),
      ),
    // Editando sin tocar el serial no hay nada que revisar.
    enabled:
      serialKey.replace(/[^A-Z0-9]/g, '').length >= 6 && (!initial || serialKey !== initial.serial),
    staleTime: 30_000,
    retry: false,
  });
  const dupe =
    serialCheck.data?.warranty && serialKey === serialNow ? serialCheck.data.warranty : null;
  const openDupe = dupe?.open ? dupe : null;

  // Esc cierra + scroll del fondo bloqueado mientras el dialogo esta abierto.
  const saving = useRef(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving.current && !picking) onClose();
    };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose, picking]);

  // Las vistas previas de las fotos se liberan al cerrar.
  const filesRef = useRef(files);
  filesRef.current = files;
  useEffect(
    () => () => {
      for (const f of filesRef.current) if (f.preview) URL.revokeObjectURL(f.preview);
    },
    [],
  );

  const missing = requiredMissing(form);
  const canSubmit = missing.length === 0 && !openDupe;

  const save = useMutation({
    mutationFn: async () => {
      const body = {
        receivedAt: form.receivedAt,
        store: form.store.trim(),
        customerName: form.customerName.trim(),
        customerDocument: form.customerDocument.trim(),
        customerPhone: form.customerPhone.trim(),
        customerEmail: form.customerEmail.trim() || null,
        city: form.city.trim(),
        deviceType: form.deviceType,
        brand: form.brand.trim(),
        model: form.model.trim(),
        serial: form.serial.trim(),
        purchaseDate: form.purchaseDate || null,
        invoiceNumber: form.invoiceNumber.trim() || null,
        physicalCondition: form.physicalCondition.trim(),
        reason: form.reason.trim(),
        accessories: form.accessories,
        comments: form.comments.trim() || null,
        assigneeId: form.assigneeId || null,
        supplier: form.supplier.trim() || null,
      };
      saving.current = true;
      try {
        return initial
          ? await api.patch<WarrantyDetail>(`/v1/warranties/${initial.id}`, body)
          : await api.post<WarrantyDetail>('/v1/warranties', body);
      } finally {
        saving.current = false;
      }
    },
    onSuccess: (detail) => {
      // Los archivos de RECEPCION suben por detras: la garantia ya quedo
      // radicada y su conversacion muestra cada uno con su progreso.
      const pending = editing ? [] : files.map((f) => f.file);
      enqueueWarrantyUploads(qc, detail, pending, 'recepcion');
      toast.success(
        editing ? 'Garantía actualizada' : `Garantía ${radicado(detail.number)} radicada`,
        pending.length > 0
          ? {
              description: `${pending.length} archivo${pending.length === 1 ? '' : 's'} subiendo: lo ves en la conversación.`,
            }
          : undefined,
      );
      // Las facturas del cliente ya muestran este equipo como "en garantía".
      void qc.invalidateQueries({ queryKey: ['warranty-invoices'] });
      void qc.invalidateQueries({ queryKey: ['warranty-serial-check'] });
      onSaved(detail);
    },
    onError: (err) => {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo guardar la garantía');
    },
  });

  const addFiles = (list: FileList | File[] | null) => {
    // Se copian YA: el input se limpia apenas vuelve el onChange y su FileList
    // queda vacia (asi se perdian archivos al elegirlos).
    const picked = keepUploadable(list ? Array.from(list) : []).map((file) => ({
      key: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`,
      file,
      preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
    }));
    if (picked.length > 0) setFiles((prev) => [...prev, ...picked]);
  };
  const removeFile = (key: string) =>
    setFiles((prev) => {
      const gone = prev.find((f) => f.key === key);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return prev.filter((f) => f.key !== key);
    });

  if (typeof window === 'undefined') return null;
  const busy = save.isPending;
  const c = customerQuery.data;

  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-end justify-center bg-black/40 backdrop-blur-[2px] md:items-center md:p-6"
      onClick={busy ? undefined : onClose}
    >
      <div
        className="shadow-pop flex max-h-[94dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-border bg-card md:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Encabezado */}
        <div className="flex items-center gap-3 border-b border-border px-4 py-3 md:px-5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
            <ShieldPlus className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold leading-tight">
              {initial ? `Editar garantía ${radicado(initial.number)}` : 'Nueva garantía'}
            </h2>
            <p className="truncate text-[11.5px] text-muted-foreground">
              {initial
                ? 'Corrige los datos de la recepción. Cada cambio queda en la actividad.'
                : 'Empieza por la cédula: si el cliente existe, sus datos se llenan solos.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
            aria-label="Cerrar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-4 md:p-5">
          <Section title="Cliente">
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="wf-doc">Cédula o NIT</Label>
                <div className="flex gap-2">
                  <Input
                    id="wf-doc"
                    inputMode="numeric"
                    autoFocus={!editing}
                    value={form.customerDocument}
                    onChange={(e) => set('customerDocument', e.target.value)}
                    placeholder="1020407471"
                    className="font-mono"
                    autoComplete="off"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className="shrink-0"
                    disabled={normalizeDoc(form.customerDocument).length < 6}
                    onClick={() => setPicking(true)}
                    title="Ver las facturas del cliente y elegir el producto"
                  >
                    <ReceiptText className="h-4 w-4" />
                    <span className="hidden sm:inline">Traer facturas</span>
                    <span className="sm:hidden">Facturas</span>
                  </Button>
                </div>
                {!editing ? (
                  <CustomerStatus
                    loading={canLookup && customerQuery.isFetching}
                    customer={canLookup ? (c ?? null) : null}
                    failed={canLookup && customerQuery.isError}
                    typing={normalizeDoc(form.customerDocument) !== doc}
                  />
                ) : null}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Nombre completo" flash={flashed.has('customerName')}>
                  <Input
                    value={form.customerName}
                    onChange={(e) => set('customerName', e.target.value)}
                    placeholder="Juliana Benítez Londoño"
                  />
                </Field>
                <Field label="Teléfono" flash={flashed.has('customerPhone')}>
                  <Input
                    inputMode="tel"
                    value={form.customerPhone}
                    onChange={(e) => set('customerPhone', e.target.value)}
                    placeholder="3188156528"
                  />
                </Field>
                <Field label="Correo (opcional)" flash={flashed.has('customerEmail')}>
                  <Input
                    type="email"
                    value={form.customerEmail}
                    onChange={(e) => set('customerEmail', e.target.value)}
                    placeholder="cliente@gmail.com"
                  />
                </Field>
                <Field label="Ciudad">
                  <SelectCombo
                    value={form.city}
                    onChange={(v) => set('city', v)}
                    groups={cityGroups}
                    placeholder="Elegir o escribir la ciudad"
                    searchPlaceholder="Buscar o escribir la ciudad…"
                    normalize={upper}
                    flash={flashed.has('city')}
                    ariaLabel="Ciudad"
                  />
                </Field>
              </div>
            </div>
          </Section>

          <Section title="Equipo">
            <div className="space-y-3">
              <div
                className={cn(
                  'flex flex-wrap gap-1.5 rounded-lg transition-shadow duration-300',
                  flashed.has('deviceType') &&
                    'ring-[3px] ring-accent/25 ring-offset-2 ring-offset-card',
                )}
              >
                {DEVICE_TYPES.map((t) => (
                  <Pill key={t} active={form.deviceType === t} onClick={() => set('deviceType', t)}>
                    {WARRANTY_DEVICE_LABEL[t]}
                  </Pill>
                ))}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Marca">
                  <SelectCombo
                    value={form.brand}
                    onChange={(v) => set('brand', v)}
                    groups={brandGroups}
                    placeholder="Elegir la marca"
                    searchPlaceholder="Buscar o escribir la marca…"
                    normalize={upper}
                    flash={flashed.has('brand')}
                    ariaLabel="Marca"
                  />
                </Field>
                <Field label="Referencia" flash={flashed.has('model')}>
                  <Input
                    value={form.model}
                    onChange={(e) => set('model', e.target.value)}
                    placeholder="iPhone 13 Pro 128GB"
                  />
                </Field>
                <div className="space-y-1.5 sm:col-span-2">
                  <Field label="IMEI / serial" flash={flashed.has('serial')}>
                    <Input
                      value={form.serial}
                      onChange={(e) => set('serial', e.target.value)}
                      placeholder="353501497426528"
                      className={cn('font-mono', openDupe && 'border-amber-500/60')}
                    />
                  </Field>
                  {dupe ? (
                    <p
                      className={cn(
                        'flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px]',
                        dupe.open
                          ? 'font-medium text-amber-700 dark:text-amber-400'
                          : 'text-muted-foreground',
                      )}
                    >
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                      {dupe.open
                        ? `Este equipo ya está en la garantía ${radicado(dupe.number)} (${warrantyStatusLabel(dupe.status)}).`
                        : `Ya tuvo la garantía ${radicado(dupe.number)} (cerrada).`}
                      {onOpenWarranty ? (
                        <button
                          type="button"
                          onClick={() => onOpenWarranty(dupe.id)}
                          className="font-medium underline-offset-2 hover:underline"
                        >
                          Abrirla
                        </button>
                      ) : null}
                    </p>
                  ) : null}
                </div>
              </div>
            </div>
          </Section>

          <Section title="Compra">
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Tienda / sede">
                <SelectCombo
                  value={form.store}
                  onChange={(v) => set('store', v)}
                  groups={storeGroups}
                  placeholder="Elegir la tienda"
                  searchPlaceholder="Buscar o escribir la tienda…"
                  normalize={upper}
                  flash={flashed.has('store')}
                  ariaLabel="Tienda"
                />
              </Field>
              <Field label="Fecha de compra" flash={flashed.has('purchaseDate')}>
                <Input
                  type="date"
                  value={form.purchaseDate}
                  max={todayIso()}
                  onChange={(e) => set('purchaseDate', e.target.value)}
                />
              </Field>
              <Field label="Factura No." flash={flashed.has('invoiceNumber')}>
                <Input
                  value={form.invoiceNumber}
                  onChange={(e) => set('invoiceNumber', e.target.value)}
                  placeholder="FEV7170"
                  className="font-mono"
                />
              </Field>
            </div>
          </Section>

          <Section title="Recepción">
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Fecha de recepción">
                  <Input
                    type="date"
                    value={form.receivedAt}
                    max={todayIso()}
                    onChange={(e) => set('receivedAt', e.target.value)}
                  />
                </Field>
              </div>
              <Field label="Motivo de la garantía">
                <TextArea
                  value={form.reason}
                  onChange={(v) => set('reason', v)}
                  placeholder="La batería sube hasta el 80% y se descarga muy rápido"
                />
              </Field>
              <Field label="Estado físico al recibir">
                <TextArea
                  value={form.physicalCondition}
                  onChange={(v) => set('physicalCondition', v)}
                  placeholder="10/10 sin rayones ni golpes"
                  rows={2}
                />
              </Field>
              <div className="space-y-1.5">
                <Label>Incluye accesorios</Label>
                <div className="flex flex-wrap gap-1.5">
                  {ACCESSORIES.map((a) => {
                    const on = form.accessories.includes(a);
                    return (
                      <Pill
                        key={a}
                        active={on}
                        onClick={() =>
                          set(
                            'accessories',
                            on ? form.accessories.filter((x) => x !== a) : [...form.accessories, a],
                          )
                        }
                      >
                        {WARRANTY_ACCESSORY_LABEL[a]}
                      </Pill>
                    );
                  })}
                </div>
              </div>
              <Field label="Comentarios (opcional)">
                <TextArea
                  value={form.comments}
                  onChange={(v) => set('comments', v)}
                  placeholder="El equipo se recibe en su caja original"
                  rows={2}
                />
              </Field>
            </div>
          </Section>

          <Section title="Seguimiento">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Responsable">
                <select
                  value={form.assigneeId}
                  onChange={(e) => set('assigneeId', e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <option value="">Sin responsable</option>
                  {members.map((m) => (
                    <option key={m.userId} value={m.userId}>
                      {m.name?.trim() || m.email}
                      {m.isYou ? ' (tú)' : ''}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Proveedor (si ya se sabe)">
                <SupplierSelect
                  value={form.supplier}
                  onChange={(v) => set('supplier', v)}
                  groups={supplierGroups}
                  loading={loadingCatalog || Boolean(catalog && !catalog.refreshedAt)}
                  flash={flashed.has('supplier')}
                />
              </Field>
            </div>
          </Section>

          {!editing ? (
            <Section title="Fotos y videos de recepción">
              <div className="space-y-2.5">
                {files.length > 0 ? (
                  <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                    {files.map((f) => (
                      <div
                        key={f.key}
                        className="group relative aspect-square overflow-hidden rounded-lg border border-border bg-muted"
                      >
                        {f.preview ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={f.preview}
                            alt={f.file.name}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="flex h-full w-full flex-col items-center justify-center gap-1 px-2 text-center text-muted-foreground">
                            {f.file.type.startsWith('video/') ? (
                              <Video className="h-5 w-5" />
                            ) : (
                              <FileText className="h-5 w-5" />
                            )}
                            <span className="line-clamp-2 break-all text-[10px]">
                              {f.file.name}
                            </span>
                            <span className="font-mono text-[9.5px]">{fileSize(f.file.size)}</span>
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => removeFile(f.key)}
                          disabled={busy}
                          aria-label={`Quitar ${f.file.name}`}
                          className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-full bg-black/55 text-white opacity-100 transition-opacity focus:opacity-100 md:opacity-0 md:group-hover:opacity-100"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
                <button
                  type="button"
                  onClick={() => fileInput.current?.click()}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    addFiles(e.dataTransfer.files);
                  }}
                  disabled={busy}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border px-3 py-5 text-sm text-muted-foreground transition hover:border-accent/50 hover:bg-accent/5 hover:text-foreground"
                >
                  <ImagePlus className="h-4 w-4" />
                  {files.length > 0
                    ? 'Agregar más fotos o videos'
                    : 'Toca o arrastra las fotos y videos del equipo'}
                </button>
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  accept="image/*,video/*,application/pdf"
                  className="hidden"
                  onChange={(e) => {
                    addFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
              </div>
            </Section>
          ) : null}
        </div>

        {/* Pie */}
        <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3 md:px-5">
          <p className="min-w-0 text-[11.5px] text-muted-foreground">
            {missing.length > 0 ? (
              <span className="line-clamp-2">Falta: {missing.join(', ')}</span>
            ) : openDupe ? (
              <span className="line-clamp-2 text-amber-700 dark:text-amber-400">
                El equipo ya está en la garantía {radicado(openDupe.number)}: síguela allá.
              </span>
            ) : !editing && files.length > 0 ? (
              `${files.length} archivo${files.length === 1 ? '' : 's'} de recepción · suben al radicar`
            ) : (
              'Listo para guardar'
            )}
          </p>
          <Button onClick={() => save.mutate()} loading={busy} disabled={!canSubmit || busy}>
            <ShieldPlus className="h-4 w-4" />
            {editing ? 'Guardar cambios' : 'Radicar garantía'}
          </Button>
        </div>
      </div>

      {picking ? (
        <InvoicePicker
          document={normalizeDoc(form.customerDocument)}
          onPick={applyInvoice}
          onClose={() => setPicking(false)}
          onOpenWarranty={onOpenWarranty}
        />
      ) : null}
    </div>,
    document.body,
  );
}

/** Lo que se sabe del cliente mientras se escribe la cedula. */
function CustomerStatus({
  loading,
  customer,
  failed,
  typing,
}: {
  loading: boolean;
  customer: WarrantyCustomer | null;
  failed: boolean;
  typing: boolean;
}) {
  if (typing) return null;
  if (loading) {
    return (
      <p className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" />
        Buscando al cliente en Alegra…
      </p>
    );
  }
  if (failed) {
    return (
      <p className="text-[11.5px] text-muted-foreground">
        No se pudo consultar Alegra: llena los datos a mano.
      </p>
    );
  }
  if (!customer) return null;
  if (!customer.found) {
    return (
      <p className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
        <UserRound className="h-3 w-3" />
        Cliente nuevo: llena sus datos.
      </p>
    );
  }
  return (
    <p className="flex items-center gap-1.5 text-[11.5px] font-medium text-emerald-700 dark:text-emerald-400">
      <CheckCircle2 className="h-3.5 w-3.5" />
      {customer.source === 'alegra'
        ? `Cliente de ${customer.company ?? 'Alegra'}: sus datos quedaron llenos`
        : 'Cliente de una garantía anterior: sus datos quedaron llenos'}
    </p>
  );
}

/** Proveedor: los ya usados en garantias primero y luego los de Alegra. */
export function supplierOptionGroups(used: string[], fromAlegra: string[]): ComboGroup[] {
  const groups: ComboGroup[] = [];
  if (used.length > 0) groups.push({ label: 'Usados en garantías', options: used });
  if (fromAlegra.length > 0) groups.push({ label: 'Proveedores de Alegra', options: fromAlegra });
  return groups;
}

export function SupplierSelect({
  value,
  onChange,
  groups,
  loading,
  flash,
}: {
  value: string;
  onChange: (v: string) => void;
  groups: ComboGroup[];
  loading: boolean;
  flash?: boolean;
}) {
  return (
    <SelectCombo
      value={value}
      onChange={onChange}
      groups={groups}
      placeholder="Elegir el proveedor"
      searchPlaceholder="Buscar o escribir el proveedor…"
      normalize={upper}
      loading={loading}
      footer={loading ? 'Trayendo los proveedores de Alegra…' : undefined}
      flash={flash}
      ariaLabel="Proveedor"
    />
  );
}

/** Deja fuera (con aviso) lo que pase del tope por archivo. */
export function keepUploadable(files: File[]): File[] {
  const max = WARRANTY_FILE_MAX_MB * 1024 * 1024;
  const ok = files.filter((f) => f.size <= max);
  const big = files.filter((f) => f.size > max);
  if (big.length > 0) {
    toast.error(
      big.length === 1
        ? `«${big[0]!.name}» pesa ${fileSize(big[0]!.size)}: el máximo es ${WARRANTY_FILE_MAX_MB} MB.`
        : `${big.length} archivos pasan de ${WARRANTY_FILE_MAX_MB} MB y no se agregaron.`,
    );
  }
  return ok;
}

export function fileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function requiredMissing(f: FormState): string[] {
  const out: string[] = [];
  if (f.customerDocument.trim().length < 3) out.push('documento');
  if (f.customerName.trim().length < 2) out.push('nombre');
  if (f.customerPhone.trim().length < 5) out.push('teléfono');
  if (f.city.trim().length < 2) out.push('ciudad');
  if (!f.brand.trim()) out.push('marca');
  if (!f.model.trim()) out.push('referencia');
  if (f.serial.trim().length < 3) out.push('IMEI/serial');
  if (f.store.trim().length < 2) out.push('tienda');
  if (!f.receivedAt) out.push('fecha de recepción');
  if (f.reason.trim().length < 3) out.push('motivo');
  if (f.physicalCondition.trim().length < 2) out.push('estado físico');
  return out;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

/** Campo con etiqueta; `flash` lo resalta un momento (se acaba de llenar solo). */
function Field({
  label,
  flash,
  children,
}: {
  label: string;
  flash?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      <div
        className={cn(
          'rounded-md transition-shadow duration-500',
          flash && 'shadow-[0_0_0_3px_hsl(var(--accent)/0.25)]',
        )}
      >
        {children}
      </div>
    </div>
  );
}

export function TextArea({
  value,
  onChange,
  placeholder,
  rows = 3,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  rows?: number;
}) {
  return (
    <textarea
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      rows={rows}
      className="flex w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
    />
  );
}

export function Pill({
  active,
  onClick,
  disabled,
  children,
}: {
  active: boolean;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      className={cn(
        'rounded-full border px-3 py-1.5 text-[12px] font-medium transition-all disabled:cursor-default',
        active
          ? 'border-accent bg-accent text-accent-foreground shadow-sm'
          : disabled
            ? 'border-dashed border-border bg-muted/40 text-muted-foreground'
            : 'border-border bg-card text-muted-foreground hover:border-accent/40 hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}
