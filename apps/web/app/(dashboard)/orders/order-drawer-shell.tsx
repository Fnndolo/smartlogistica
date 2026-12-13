'use client';

import { Component, Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, RefreshCw, TriangleAlert } from 'lucide-react';
import type { OrderSummary } from '@smartlogistica/shared';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import type { Tab } from './order-drawer';

/*
 * MARCO del drawer de pedidos: fondo, animacion, boton atras y ancho. El
 * CONTENIDO (conversacion, facturar, guia, WhatsApp...) vive en order-drawer.tsx
 * y pesa mucho, asi que se descarga APARTE: /orders y /chats pintan la lista sin
 * esperarlo, y se baja en cuanto el navegador queda libre (al primer clic ya
 * esta listo). Si alguien abre un pedido antes, el marco entra igual y el
 * contenido aparece al llegar.
 */
const loadContent = () => import('./order-drawer');
const DrawerContent = lazy(() => loadContent().then((m) => ({ default: m.DrawerContent })));

/** Descarga el contenido del drawer sin mostrarlo. Llamarlo de mas no cuesta nada. */
export function preloadOrderDrawer(): void {
  // Si falla (sin red), no pasa nada: el import se reintenta al abrir un pedido.
  loadContent().catch(() => undefined);
}

const CLOSE_MS = 200;

/**
 * Drawer lateral de un pedido: se abre al clickear una fila. Contiene el
 * "chat con todos los detalles" (Detalle / Conversacion / Foto IMEI / Actividad).
 * La Foto IMEI queda visible pero se enciende en el siguiente incremento (storage).
 */
export function OrderDrawer({
  order,
  onClose,
  initialTab,
  focusMessageId,
}: {
  order: OrderSummary | null;
  onClose: () => void;
  initialTab?: Tab;
  /** Mensaje al que saltar al abrir la conversacion (deep-link de mencion). */
  focusMessageId?: string | null;
}) {
  // Mantener el contenido montado durante la animacion de salida.
  const [rendered, setRendered] = useState<OrderSummary | null>(order);
  const [shown, setShown] = useState(false);

  // Bajar el contenido con el navegador libre. Safari no tiene
  // requestIdleCallback: ahi se espera un momento fijo.
  useEffect(() => {
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(preloadOrderDrawer, { timeout: 5000 });
      return () => window.cancelIdleCallback(id);
    }
    const t = window.setTimeout(preloadOrderDrawer, 2000);
    return () => window.clearTimeout(t);
  }, []);

  // BOTON ATRAS (cel): al abrir el drawer se agrega una entrada al historial;
  // "atras" cierra la conversacion y te deja EN la lista de pedidos (antes te
  // sacaba a Sedes/Resumen). Cerrar por otra via consume esa entrada.
  const historyOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (order && !historyOpenRef.current) {
      historyOpenRef.current = true;
      window.history.pushState({ slDrawer: true }, '');
    } else if (!order && historyOpenRef.current) {
      historyOpenRef.current = false;
      if (window.history.state?.slDrawer) window.history.back();
    }
  }, [order]);
  useEffect(() => {
    const onPop = () => {
      if (historyOpenRef.current) {
        historyOpenRef.current = false;
        onCloseRef.current();
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  // Portal a <body>: evita que el drawer herede margenes/containing-block de sus
  // contenedores (el `space-y-6` de la pagina le metia margin-top:24px y por eso
  // el overlay `fixed inset-0` arrancaba 24px mas abajo, dejando ver el fondo).
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // El ancho minimo se mide sobre las pestañas, que vienen con el contenido: la
  // primera vez que este llega tarde hay que volver a medir.
  const [contentReady, setContentReady] = useState(false);
  const markContentReady = useCallback(() => setContentReady(true), []);

  // ===== Ancho REDIMENSIONABLE (solo escritorio) =====
  // Minimo = que las pestañas quepan SIN scroll lateral (se mide el nav real).
  // Maximo = toda la pantalla. Se arrastra desde el borde izquierdo y el ancho
  // elegido queda guardado (localStorage) para las proximas veces.
  const asideRef = useRef<HTMLElement>(null);
  const minWRef = useRef(0);
  const [width, setWidth] = useState<number | null>(() => {
    if (typeof window === 'undefined') return null;
    const saved = Number(window.localStorage.getItem('order-drawer-width'));
    return Number.isFinite(saved) && saved > 0 ? saved : null;
  });
  /**
   * Ancho minimo REAL = lo que ocupan las pestañas + el padding del nav, y
   * nada mas (el numero de pestañas cambia segun el rol y el pedido).
   *
   * OJO: NO sirve `nav.scrollWidth`. El nav tiene overflow-x-auto, asi que
   * cuando las pestañas SI caben su scrollWidth es el ancho del contenedor,
   * o sea el ancho actual del drawer: el minimo se pegaba al ancho de ese
   * momento y ya no se podia encoger nunca mas. Se suman los hijos (que
   * llevan shrink-0, asi que su ancho es el natural) + los gaps.
   */
  const measureMinWidth = (): number | null => {
    const nav = asideRef.current?.querySelector<HTMLElement>('[data-drawer-tabs]');
    if (!nav) return null;
    const kids = Array.from(nav.children) as HTMLElement[];
    if (kids.length === 0) return null;
    const cs = window.getComputedStyle(nav);
    const gap = parseFloat(cs.columnGap) || 0;
    const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const tabs = kids.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0);
    return Math.min(Math.ceil(tabs + gap * (kids.length - 1) + pad), window.innerWidth);
  };
  useEffect(() => {
    if (!rendered) return;
    // Medir DESPUES de pintar (los hijos ya tienen su ancho definitivo).
    const raf = requestAnimationFrame(() => {
      const min = measureMinWidth();
      if (min === null) return;
      minWRef.current = min;
      // Se respeta el ancho guardado; solo se sube si quedo por debajo del
      // minimo, o se baja si ya no cabe en la ventana.
      setWidth((w) => Math.min(Math.max(w ?? min, min), window.innerWidth));
    });
    return () => cancelAnimationFrame(raf);
  }, [rendered, contentReady]);
  // Si la ventana se achica, el drawer se achica con ella (nunca mas ancho
  // que la pantalla, nunca por debajo del minimo de las pestañas).
  useEffect(() => {
    if (!rendered) return;
    const onResize = () => {
      const min = measureMinWidth() ?? minWRef.current;
      minWRef.current = min;
      setWidth((w) => (w === null ? null : Math.min(Math.max(w, min), window.innerWidth)));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [rendered]);
  const onResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const next = Math.min(
        Math.max(window.innerWidth - ev.clientX, minWRef.current),
        window.innerWidth,
      );
      setWidth(next);
    };
    const up = (ev: PointerEvent) => {
      handle.releasePointerCapture(e.pointerId);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      const finalW = Math.min(
        Math.max(window.innerWidth - ev.clientX, minWRef.current),
        window.innerWidth,
      );
      window.localStorage.setItem('order-drawer-width', String(Math.round(finalW)));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  };

  useEffect(() => {
    if (order) {
      setRendered(order);
      const raf = requestAnimationFrame(() => setShown(true));
      return () => cancelAnimationFrame(raf);
    }
    setShown(false);
    const t = setTimeout(() => setRendered(null), CLOSE_MS);
    return () => clearTimeout(t);
  }, [order]);

  useEffect(() => {
    if (!rendered) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [rendered, onClose]);

  if (!rendered || !mounted) return null;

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
        ref={asideRef}
        role="dialog"
        aria-modal="true"
        className={cn(
          // Movil: pantalla completa. Escritorio (md+): panel lateral con ancho
          // AJUSTABLE (arrastrando el borde izquierdo); por defecto, el minimo
          // que deja ver TODAS las pestañas sin scroll.
          // bg-card: el drawer es una SUPERFICIE blanca (el lienzo es gris).
          'shadow-pop absolute right-0 top-0 flex h-full w-full max-w-none flex-col bg-card transition-transform duration-200 ease-out md:w-[var(--drawer-w,640px)] md:border-l md:border-border',
          shown ? 'translate-x-0' : 'translate-x-full',
        )}
        style={width ? ({ '--drawer-w': `${width}px` } as React.CSSProperties) : undefined}
      >
        {/* Agarradera para redimensionar (solo escritorio). */}
        <div
          onPointerDown={onResizeStart}
          className="group absolute left-0 top-0 z-20 hidden h-full w-2 cursor-col-resize touch-none md:block"
          aria-label="Ajustar ancho"
          title="Arrastra para ajustar el ancho"
        >
          {/* El agarre se tiñe de COBALTO (--accent), no de la tinta casi negra
              de --primary: al arrastrar, la linea debe leerse como el acento. */}
          <div className="mx-auto h-full w-[3px] bg-transparent transition-colors group-hover:bg-accent/35 group-active:bg-accent/55" />
        </div>
        <ContentErrorBoundary onClose={onClose}>
          <Suspense fallback={<ContentLoading />}>
            <DrawerContent
              key={rendered.id}
              order={rendered}
              onClose={onClose}
              initialTab={initialTab ?? 'conversacion'}
              focusMessageId={focusMessageId ?? null}
            />
            <OnMount run={markContentReady} />
          </Suspense>
        </ContentErrorBoundary>
      </aside>
    </div>,
    document.body,
  );
}

/** Corre `run` al montarse: dentro del Suspense, eso es cuando el contenido ya llego. */
function OnMount({ run }: { run: () => void }) {
  useEffect(() => run(), [run]);
  return null;
}

function ContentLoading() {
  return (
    <div role="status" className="flex flex-1 items-center justify-center">
      <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      <span className="sr-only">Cargando pedido</span>
    </div>
  );
}

/**
 * Si el contenido no se puede descargar (sin red, o un deploy nuevo cambio los
 * archivos mientras la pagina seguia abierta) o revienta al pintar, el fallo se
 * queda DENTRO del drawer en vez de tumbar la pagina entera. Recargar es lo
 * unico que lo arregla en ambos casos: trae los archivos de la version actual.
 */
class ContentErrorBoundary extends Component<
  { onClose: () => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <span className="grid h-11 w-11 place-items-center rounded-full bg-amber-500/10 text-amber-600 dark:bg-amber-400/15 dark:text-amber-400">
          <TriangleAlert className="h-5 w-5" />
        </span>
        <div>
          <p className="text-[15px] font-extrabold">No se pudo abrir el pedido</p>
          <p className="mx-auto mt-1 max-w-[40ch] text-[12.5px] text-muted-foreground">
            Puede ser la conexión o una versión nueva de la app. Recarga la página para intentarlo
            de nuevo.
          </p>
        </div>
        <div className="mt-1 flex gap-2">
          <Button variant="outline" onClick={this.props.onClose}>
            Cerrar
          </Button>
          <Button onClick={() => window.location.reload()} className="gap-2">
            <RefreshCw className="h-4 w-4" />
            Recargar
          </Button>
        </div>
      </div>
    );
  }
}
