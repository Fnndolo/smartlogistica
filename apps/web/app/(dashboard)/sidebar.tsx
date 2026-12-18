'use client';

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Boxes,
  Building2,
  LayoutDashboard,
  Link2,
  MessageCircle,
  MessagesSquare,
  Plus,
  ScrollText,
  Settings,
  FileX2,
  ShieldCheck,
  Users,
} from 'lucide-react';
import type { WarehouseSummary } from '@smartlogistica/shared';

import { cn } from '@/lib/utils';
import { api } from '@/lib/api-client';
import {
  canManageConnections,
  canManageMembers,
  canManageOrders,
  canSeeAllWarehouses,
  canSeeAudit,
  canUseWhatsapp,
  isAdmin,
  roleLabel,
  type MaybeRole,
} from '@/lib/rbac';
import { useCurrentUser } from '@/components/providers/current-user-provider';

import { LogoutButton } from './_components/logout-button';
import {
  isValidTarget,
  useLastDrop,
  useOrderDrag,
  type DropTarget,
  type OrderDragState,
} from './orders/order-drag';
// import { GlobalSearch } from './global-search';
import { useChats } from './use-chats';

/**
 * Cada item declara QUE permiso lo destapa (no "adminOnly", que solo sabia
 * decir admin/no-admin y dejaba al GESTOR sin pedidos o con Conexiones).
 */
const everyone: (role: MaybeRole) => boolean = () => true;

const NAV_ITEMS = [
  { href: '/dashboard', label: 'Resumen', icon: LayoutDashboard, show: canSeeAllWarehouses },
  { href: '/orders', label: 'Pedidos', icon: Boxes, show: canManageOrders },
  // WhatsApp es de administradores en el API (WhatsappService.assertAdmin).
  { href: '/whatsapp', label: 'WhatsApp', icon: MessageCircle, show: canUseWhatsapp },
  // Menciones NO tiene item propio: vive como pestaña dentro de Chats. Son lo
  // mismo mirado de otra forma, y separadas obligaban a elegir en cual entrar
  // antes de saber que habia en cada una.
  { href: '/chats', label: 'Chats', icon: MessagesSquare, show: everyone },
  // Garantias: todo el equipo las ve y las trabaja.
  { href: '/garantias', label: 'Garantías', icon: ShieldCheck, show: everyone },
  // Anulados: quien factura marca, contabilidad anula en Alegra. Cada quien ve
  // los de sus sedes (contabilidad, todos).
  { href: '/anulados', label: 'Anulados', icon: FileX2, show: everyone },
  // La bitacora: solo el propietario (ni los admins).
  { href: '/registros', label: 'Registros', icon: ScrollText, show: canSeeAudit },
  { href: '/connections', label: 'Conexiones', icon: Link2, show: canManageConnections },
  { href: '/settings/team', label: 'Equipo', icon: Users, show: canManageMembers },
  { href: '/settings', label: 'Ajustes', icon: Settings, show: everyone },
] as const;

/*
 * Lenguaje del rail (mockup "Shell Cobalto"): el rail es CHROME oscuro, no la
 * mesa de trabajo. Por eso su tinta no es foreground/muted sino rail-ink /
 * rail-ink-2, y los estados usan blanco translucido (funciona igual en claro y
 * oscuro porque el fondo del rail es marino en los dos temas).
 */
const ITEM_BASE =
  'group relative flex items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-[13px] font-semibold transition-colors [transition-duration:140ms]';
const ITEM_IDLE = 'text-rail-ink-2 hover:bg-white/[0.06] hover:text-rail-ink';
const ITEM_ACTIVE = 'bg-gradient-to-r from-accent/[0.34] to-accent/[0.14] text-white';

/**
 * Sub-item (.sub .item del mockup): SOLO texto. Sin icono a la izquierda —
 * la jerarquia ya la da el riel vertical del grupo, y meterle iconos volvia a
 * poner tres niveles de simbolo en la misma columna.
 */
const SUB_BASE =
  'flex items-center rounded-[9px] px-[9px] py-1.5 text-[12.5px] font-medium transition-colors [transition-duration:140ms]';

/**
 * Como se ve un destino mientras se ARRASTRAN pedidos: los validos con un
 * contorno punteado (ahi se puede soltar), el que esta bajo el puntero bien
 * encendido, y los que no aplican (la sede de origen) se apagan.
 */
function dropCls(drag: OrderDragState | null, target: DropTarget): string {
  if (!drag) return '';
  if (!isValidTarget(drag.payload, target)) return 'opacity-35';
  return drag.over === target
    ? 'scale-[1.03] bg-accent/[0.42] text-white outline outline-2 -outline-offset-2 outline-accent shadow-[0_6px_22px_-8px_hsl(var(--ring))]'
    : 'outline outline-1 -outline-offset-1 outline-dashed outline-accent/55';
}

/**
 * "+N" que sube y se desvanece sobre el destino que acaba de RECIBIR pedidos:
 * la confirmacion de que el soltar caio donde se queria.
 */
function DropPulse({ target }: { target: DropTarget }) {
  const last = useLastDrop();
  const fresh = last && last.target === target && Date.now() - last.at < 1600 ? last : null;
  return (
    <AnimatePresence>
      {fresh ? (
        <motion.span
          key={fresh.at}
          initial={{ opacity: 0, y: 4, scale: 0.8 }}
          animate={{ opacity: [0, 1, 1, 0], y: [4, -6, -10, -18], scale: [0.8, 1.05, 1, 0.95] }}
          transition={{ duration: 1.3, times: [0, 0.15, 0.7, 1], ease: 'easeOut' }}
          className="pointer-events-none absolute right-2 top-1 z-10 rounded-full bg-accent px-1.5 py-px text-[10.5px] font-extrabold tabular-nums text-white shadow-[0_4px_14px_-4px_hsl(var(--ring))]"
        >
          +{fresh.count}
        </motion.span>
      ) : null}
    </AnimatePresence>
  );
}

/** Riel de 3px pegado al borde IZQUIERDO del rail (el padding es px-3 = 12px). */
function ActiveRail() {
  return (
    <span className="absolute inset-y-1.5 -left-3 w-[3px] rounded-r-[3px] bg-accent" aria-hidden />
  );
}

/** Contador de menciones sin leer (item "Menciones" del sidebar). */
/** Cuantas CONVERSACIONES tienen algo sin leer (no cuantos mensajes). */
function ChatsBadge() {
  const { unread } = useChats();
  if (unread === 0) return null;
  return (
    <span className="ml-auto inline-flex shrink-0 items-center justify-center rounded-full bg-accent px-1.5 py-px text-[10px] font-extrabold tabular-nums leading-[1.4] text-white">
      {unread > 99 ? '99+' : unread}
    </span>
  );
}

/** Iniciales para el avatar (nombre "Ana Pérez" -> "AP"; correo -> primera letra). */
function initials(nameOrEmail: string): string {
  const clean = nameOrEmail.split('@')[0] ?? nameOrEmail;
  const parts = clean.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export function Sidebar() {
  const user = useCurrentUser();
  const pathname = usePathname();
  // El operador solo trabaja sus sedes: nada de pedidos generales, conexiones,
  // equipo ni resumen (cosas que no puede tocar). Ve sus sedes + Ajustes.
  // El gestor trabaja los pedidos de TODAS las sedes, pero sin conexiones,
  // equipo, WhatsApp ni la configuracion de la sede.
  const isAdminUser = isAdmin(user?.role);
  const navItems = NAV_ITEMS.filter((i) => i.show(user?.role));
  const { data: warehouses = [] } = useQuery({
    queryKey: ['warehouses'],
    queryFn: () => api.get<WarehouseSummary[]>('/v1/warehouses'),
    staleTime: 30_000,
  });
  // Contador de "Pedidos" (generales), gemelo del de las sedes: espejo de VTEX
  // esperando sede (sin sede + ready-for-handling), que es exactamente lo que
  // lista /orders y el `unassigned` del Resumen. Sale de /stats (3 conteos que
  // el API comparte entre pestañas) y no del Resumen entero (~10 consultas por
  // un numero); la tabla lo invalida en vivo con cada cambio de pedidos.
  const seesOrders = canManageOrders(user?.role);
  const { data: stats } = useQuery({
    queryKey: ['order-stats'],
    queryFn: () => api.get<{ readyForHandling: number }>('/v1/orders/stats'),
    enabled: seesOrders,
    staleTime: 60_000,
  });
  const generalCount = stats?.readyForHandling ?? 0;
  // Pedidos en vuelo (arrastre desde la tabla): las sedes se vuelven destinos.
  const drag = useOrderDrag();

  // La barra de scroll del rail solo se ve MIENTRAS se scrollea: se enciende
  // con el evento y se apaga sola al segundo de quietud (el hover tambien la
  // muestra, eso lo hace el CSS).
  const [scrolling, setScrolling] = useState(false);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onScroll = useCallback(() => {
    setScrolling(true);
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => setScrolling(false), 900);
  }, []);
  useEffect(() => () => void (idleTimer.current && clearTimeout(idleTimer.current)), []);

  return (
    // sticky + h-screen + overflow-y-auto: el rail queda fijo y con SU propio
    // scroll, independiente del scroll de la pagina. La barra va SUPERPUESTA
    // (scrollbar-overlay): no se ve en reposo y aparece solo al scrollear.
    <aside
      onScroll={onScroll}
      className={cn(
        'scrollbar-overlay sticky top-0 hidden h-screen w-[264px] shrink-0 flex-col gap-3.5 overflow-y-auto border-r border-rail-line bg-gradient-to-b from-rail to-rail-2 px-3 py-3.5 text-rail-ink md:flex',
        scrolling && 'is-scrolling',
      )}
    >
      <Link
        href="/dashboard"
        prefetch={false}
        className="flex min-w-0 items-center gap-2.5 px-1.5 pb-0.5 pt-1"
      >
        <span className="grid h-[30px] w-[30px] shrink-0 place-items-center rounded-[9px] bg-gradient-to-br from-accent to-accent-deep text-white shadow-[0_4px_14px_-4px_hsl(var(--ring))]">
          <svg viewBox="0 0 24 24" fill="none" className="h-[17px] w-[17px]" aria-hidden>
            <path
              d="M4 7l8-4 8 4M4 7v10l8 4 8-4V7M4 7l8 4m0 0l8-4m-8 4v10"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="truncate text-[13px] font-bold tracking-[-0.01em] text-rail-ink">
            SmartLogística
          </span>
          <span className="truncate font-mono text-[11px] text-rail-ink-2">
            {user?.activeTenantSlug ?? '...'}
          </span>
        </span>
      </Link>

      {/* Busqueda global APAGADA por ahora: el buscador de cada vista ya busca
          en todas las sedes (orders/search-elsewhere.tsx), y dos buscadores
          confundian. Para volver a mostrarla, descomentar esto y el import.

          El disparador vive dentro de <GlobalSearch/> (mismo atajo ⌘K); aqui
          solo se le repinta con la tinta del rail: el envoltorio gana por
          especificidad (.wrapper > button) sin tocar el componente.
      <div
        className={cn(
          '[&>button]:mb-0 [&>button]:gap-2 [&>button]:rounded-[10px] [&>button]:border-rail-line [&>button]:bg-white/[0.04] [&>button]:px-2.5 [&>button]:py-[7px] [&>button]:text-rail-ink-2 [&>button]:[transition-duration:140ms]',
          '[&>button:hover]:border-accent [&>button:hover]:bg-accent/[0.12] [&>button:hover]:text-rail-ink',
          '[&>button>span]:text-[12.5px]',
          '[&_kbd]:border-b [&_kbd]:border-rail-line [&_kbd]:bg-transparent [&_kbd]:px-[5px] [&_kbd]:py-px [&_kbd]:font-sans [&_kbd]:text-rail-ink-2',
        )}
      >
        <GlobalSearch variant="sidebar" />
      </div>
      */}

      <nav className="flex flex-col gap-0.5">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive =
            pathname === item.href ||
            (item.href !== '/dashboard' && pathname.startsWith(`${item.href}/`));
          return (
            <Fragment key={item.href}>
              <Link
                href={item.href}
                prefetch={false}
                // El estado activo se comunicaba SOLO por color: sin esto un
                // lector de pantalla no sabe en que pagina estas.
                aria-current={isActive ? 'page' : undefined}
                // Pedidos = generales: soltar aqui DEVUELVE a generales.
                {...(item.href === '/orders' ? { 'data-drop-target': 'general' } : {})}
                className={cn(
                  ITEM_BASE,
                  isActive ? ITEM_ACTIVE : ITEM_IDLE,
                  item.href === '/orders' &&
                    drag &&
                    cn('transition-[transform,background-color,opacity]', dropCls(drag, 'general')),
                )}
              >
                {item.href === '/orders' ? <DropPulse target="general" /> : null}
                {isActive ? <ActiveRail /> : null}
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
                {item.href === '/chats' ? <ChatsBadge /> : null}
                {/* Mismo tratamiento que el conteo de las sedes (se oculta en 0). */}
                {item.href === '/orders' && generalCount > 0 ? (
                  <span className="ml-auto shrink-0 pl-1 text-[10.5px] tabular-nums text-rail-ink-2">
                    {generalCount}
                  </span>
                ) : null}
              </Link>
              {/* Sub-secciones de Pedidos generales, JUSTO debajo de Pedidos
                  (como las sedes): Por preparar y Facturados (por fuera). */}
              {/* Sub-secciones de WhatsApp: la bandeja y su configuracion.
                  Los ajustes solo para administradores — la pagina ademas
                  redirige, esconder el enlace no basta. */}
              {item.href === '/whatsapp' && isActive && isAdminUser ? (
                <div className="my-0.5 ml-[22px] flex flex-col gap-px border-l border-rail-line pl-2.5">
                  {[
                    { href: '/whatsapp', label: 'Bandeja de entrada' },
                    { href: '/whatsapp/ajustes', label: 'Ajustes' },
                  ].map((s) => {
                    const on = pathname === s.href;
                    return (
                      <Link
                        key={s.href}
                        href={s.href}
                        prefetch={false}
                        className={cn(SUB_BASE, on ? ITEM_ACTIVE : ITEM_IDLE)}
                      >
                        <span className="truncate">{s.label}</span>
                      </Link>
                    );
                  })}
                </div>
              ) : null}
              {item.href === '/orders' && isActive ? (
                <div className="my-0.5 ml-[22px] flex flex-col gap-px border-l border-rail-line pl-2.5">
                  {[
                    { href: '/orders', label: 'Por preparar' },
                    { href: '/orders/facturados', label: 'Facturados' },
                  ].map((s) => {
                    const on = pathname === s.href;
                    return (
                      <Link
                        key={s.href}
                        href={s.href}
                        prefetch={false}
                        className={cn(SUB_BASE, on ? ITEM_ACTIVE : ITEM_IDLE)}
                      >
                        <span className="truncate">{s.label}</span>
                      </Link>
                    );
                  })}
                </div>
              ) : null}
            </Fragment>
          );
        })}

        {/* Sedes */}
        <div className="flex items-center px-2 pb-1 pt-2.5 text-[10px] font-extrabold uppercase tracking-[0.09em] text-rail-ink-2">
          {drag ? (
            <motion.span
              initial={{ opacity: 0, x: -4 }}
              animate={{ opacity: 1, x: 0 }}
              className="normal-case tracking-normal text-rail-ink"
            >
              Suelta en una sede
            </motion.span>
          ) : (
            'Sedes'
          )}
          {isAdminUser ? (
            <Link
              href="/warehouses"
              prefetch={false}
              className="ml-auto grid h-[18px] w-[18px] place-items-center rounded-[5px] text-rail-ink-2 transition-colors [transition-duration:140ms] hover:bg-white/[0.08] hover:text-rail-ink"
              aria-label="Gestionar sedes"
              title="Gestionar sedes"
            >
              <Plus className="h-3 w-3" strokeWidth={2.4} />
            </Link>
          ) : null}
        </div>

        {warehouses.length === 0 ? (
          <Link href="/warehouses" prefetch={false} className={cn(SUB_BASE, ITEM_IDLE, 'px-2.5')}>
            Crear primera sede
          </Link>
        ) : (
          warehouses.map((w) => {
            const base = `/warehouses/${w.id}`;
            const active = pathname === base || pathname.startsWith(`${base}/`);
            const subItems = [
              { href: base, label: 'Por preparar' },
              { href: `${base}/facturados`, label: 'Facturados' },
              // Ajustes de la sede = conexiones/config: solo administradores.
              ...(isAdminUser ? [{ href: `${base}/ajustes`, label: 'Ajustes' }] : []),
            ];
            return (
              // El bloque ENTERO de la sede (con sus sub-secciones) es destino.
              <div key={w.id} data-drop-target={w.id} className="relative">
                <DropPulse target={w.id} />
                <Link
                  href={base}
                  prefetch={false}
                  className={cn(
                    ITEM_BASE,
                    active ? ITEM_ACTIVE : ITEM_IDLE,
                    drag &&
                      cn('transition-[transform,background-color,opacity]', dropCls(drag, w.id)),
                  )}
                >
                  {active ? <ActiveRail /> : null}
                  <Building2 className="h-4 w-4 shrink-0" />
                  <span className="truncate">{w.name}</span>
                  {w.orderCount > 0 ? (
                    <span className="ml-auto shrink-0 pl-1 text-[10.5px] tabular-nums text-rail-ink-2">
                      {w.orderCount}
                    </span>
                  ) : null}
                </Link>
                {active ? (
                  <div className="my-0.5 ml-[22px] flex flex-col gap-px border-l border-rail-line pl-2.5">
                    {subItems.map((s) => {
                      const on = pathname === s.href;
                      return (
                        <Link
                          key={s.href}
                          href={s.href}
                          prefetch={false}
                          className={cn(SUB_BASE, on ? ITEM_ACTIVE : ITEM_IDLE)}
                        >
                          <span className="truncate">{s.label}</span>
                        </Link>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </nav>

      <div className="mt-auto flex items-center gap-[9px] border-t border-rail-line pt-[11px]">
        {user ? (
          <>
            {/* .ava del mockup: tinta cobalto CLARA (#c9d6ff) sobre el lavado
                del acento — no el blanco casi puro de rail-ink. Ningun token
                solo sirve en los dos temas (el rail es marino en ambos pero
                wash-strong se hunde en oscuro y accent-ink se hunde en claro),
                asi que se toma de cada tema el que si queda claro y cobalto:
                wash-strong #dfe8ff en claro, accent-ink #b7c8ff en oscuro.
                Los dos bordean el tono del mockup, y el avatar se lee igual. */}
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-accent/[0.28] text-[10.5px] font-extrabold tracking-wide text-wash-strong dark:text-accent-ink">
              {initials(user.name ?? user.email)}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[12px] font-semibold text-rail-ink">
                {user.name ?? user.email}
              </span>
              <span className="block truncate text-[11px] text-rail-ink-2">
                {roleLabel(user.role)}
              </span>
            </span>
          </>
        ) : (
          <>
            <div className="h-7 w-7 shrink-0 animate-pulse rounded-full bg-white/10" />
            <div className="min-w-0 flex-1">
              <div className="h-3 w-28 animate-pulse rounded bg-white/10" />
              <div className="mt-1 h-2.5 w-16 animate-pulse rounded bg-white/10" />
            </div>
          </>
        )}
        {/* Mismo <LogoutButton/> (su POST, su router.refresh y su toast); aqui
            solo se convierte en el boton de 26px del rail. El texto sigue en el
            DOM para los lectores de pantalla, solo se le quita el tamaño. */}
        <div
          className={cn(
            'shrink-0',
            '[&>button]:h-[26px] [&>button]:w-[26px] [&>button]:justify-center [&>button]:gap-0 [&>button]:rounded-[7px] [&>button]:px-0 [&>button]:py-0',
            '[&>button]:text-[length:0px] [&>button]:text-rail-ink-2 [&>button]:[transition-duration:140ms]',
            '[&>button:hover]:bg-white/[0.08] [&>button:hover]:text-rail-ink',
            '[&_svg]:h-[15px] [&_svg]:w-[15px] [&_svg]:shrink-0',
          )}
        >
          <LogoutButton />
        </div>
      </div>
    </aside>
  );
}
