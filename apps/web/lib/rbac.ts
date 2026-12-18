import { PERMISSION_VOID_INVOICES, type TenantRole } from '@smartlogistica/shared';

/**
 * Permisos en el CLIENTE. Es el espejo exacto de apps/api/src/common/rbac.ts:
 * quien manda es el server (aqui solo decidimos que se muestra, para no
 * ofrecerle a nadie un boton que terminaria en 403).
 *
 * - OWNER (Propietario) = el rol de arriba: todo lo de un admin y ademas el
 *   UNICO que ve los registros (bitacora, actividad de los pedidos, historial
 *   de ediciones, mensajes eliminados). Solo otro propietario nombra uno.
 * - OWNER / ADMIN = todo: configuracion (sedes, conexiones, plantillas,
 *   catalogos, tarifas), equipo y transferencias entre sedes.
 * - GESTOR = entra a TODAS las sedes y hace todo el trabajo de PEDIDOS
 *   (generales, tomar, chatear, subir fotos, facturar en Alegra, generar
 *   guias). NO gestiona equipo, NO entra a conexiones, NO transfiere pedidos
 *   entre sedes y NO toca configuracion.
 * - OPERATOR = solo las sedes que se le asignen: detalle + conversacion.
 *
 * Los predicados se llaman por INTENCION, no por rol: cada gate declara que
 * esta protegiendo. Si dudas al agregar uno nuevo, usa isAdmin() — es el
 * default seguro.
 */

/** El rol del usuario en el workspace activo (null mientras carga /auth/me). */
export type MaybeRole = TenantRole | null | undefined;

/**
 * ADMINISTRACION: configuracion del workspace, equipo y transferencias.
 * Un GESTOR NO pasa por aqui.
 */
export function isAdmin(role: MaybeRole): boolean {
  return role === 'OWNER' || role === 'ADMIN';
}

/** El PROPIETARIO, el rol de arriba (espejo de isOwner() del API). */
export function isOwner(role: MaybeRole): boolean {
  return role === 'OWNER';
}

/**
 * RASTRO: Registros (bitacora), la pestaña Actividad del pedido, el historial
 * de ediciones de un mensaje y los mensajes eliminados en rojo. Solo el
 * propietario — ni los admins (espejo de canSeeAudit() del API).
 */
export function canSeeAudit(role: MaybeRole): boolean {
  return isOwner(role);
}

/** Ve TODAS las sedes y los pedidos generales (no solo las sedes asignadas). */
export function canSeeAllWarehouses(role: MaybeRole): boolean {
  return isAdmin(role) || role === 'GESTOR';
}

/**
 * TRABAJO DE PEDIDOS: generales, tomar/soltar, chat, fotos, facturar en Alegra,
 * generar guias y el ciclo de vida normal. El GESTOR si pasa.
 * NO incluye mover pedidos entre sedes (canTransferOrders) ni moderar mensajes
 * de otros ni nada de configuracion (isAdmin).
 */
export function canManageOrders(role: MaybeRole): boolean {
  return isAdmin(role) || role === 'GESTOR';
}

/**
 * TRANSFERIR pedidos: asignar un pedido sin asignar a una sede, moverlo entre
 * sedes o devolverlo a generales. Por instruccion del propietario esto lo hace
 * SOLO un admin. (Mismo resultado que isAdmin; existe aparte para que el gate
 * diga que protege.)
 */
export function canTransferOrders(role: MaybeRole): boolean {
  return isAdmin(role);
}

/**
 * Bandeja de WhatsApp, pestaña de WhatsApp del pedido y envio manual de la
 * confirmacion de direccion. El GESTOR SI entra: atender al cliente es parte
 * del trabajo de pedidos. Espejo de canUseWhatsapp() del API.
 */
export function canUseWhatsapp(role: MaybeRole): boolean {
  return isAdmin(role) || role === 'GESTOR';
}

/** Equipo: crear, editar o retirar miembros (MembersService.assertAdmin). */
export function canManageMembers(role: MaybeRole): boolean {
  return isAdmin(role);
}

/**
 * Conexiones del workspace (VTEX/Addi, IA, 360dialog, Skydropx) y los Ajustes
 * de cada sede (Alegra, Coordinadora, remitente Skydropx, certificado).
 */
export function canManageConnections(role: MaybeRole): boolean {
  return isAdmin(role);
}

/** Crear, renombrar y archivar sedes (WarehousesService: solo administradores). */
export function canManageWarehouses(role: MaybeRole): boolean {
  return isAdmin(role);
}

/**
 * ANULAR EN ALEGRA (paso 2 de Anulados: factura + pagos). El propietario
 * siempre; los demas solo si el propietario les dio el permiso en Equipo.
 * Espejo de canVoidInAlegra() del API. Marcar un pedido como anulado (paso 1)
 * NO pasa por aqui: lo hace quien factura.
 */
export function canVoidInAlegra(
  user: { role: MaybeRole; permissions?: string[] } | null | undefined,
): boolean {
  if (!user) return false;
  return isOwner(user.role) || (user.permissions ?? []).includes(PERMISSION_VOID_INVOICES);
}

/** Borrar mensajes de OTRAS personas en la conversacion del pedido. */
export function canModerateChat(role: MaybeRole): boolean {
  return isAdmin(role);
}

export const ROLE_LABEL: Record<TenantRole, string> = {
  OWNER: 'Propietario',
  ADMIN: 'Admin',
  GESTOR: 'Gestor',
  OPERATOR: 'Operador',
};

export const ROLE_HELP: Record<TenantRole, string> = {
  OWNER:
    'Por encima del admin: hace todo y es el único que ve los registros (bitácora, actividad, ediciones y mensajes eliminados).',
  ADMIN: 'Ve y gestiona todo: sedes, conexiones, equipo y facturación.',
  GESTOR:
    'Trabaja los pedidos de todas las sedes: factura y genera guías. No gestiona equipo ni conexiones, y no transfiere pedidos entre sedes.',
  OPERATOR: 'Solo ve las sedes que le asignes: detalle y conversación de sus pedidos.',
};

/** Etiqueta del rol para la ficha del usuario ("Sin rol" si todavia no tiene). */
export function roleLabel(role: MaybeRole): string {
  return role ? ROLE_LABEL[role] : 'Sin rol';
}
