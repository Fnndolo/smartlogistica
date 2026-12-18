import { PERMISSION_VOID_INVOICES } from '@smartlogistica/shared';

import type { AuthContext } from './types/authenticated-request';

/**
 * Permisos de SmartLogistica. Cuatro roles, de mas a menos:
 *
 * - OWNER   = el PROPIETARIO, el rol de arriba: todo lo de un admin y ademas
 *             el UNICO que ve los registros (bitacora, actividad de los
 *             pedidos, historial de ediciones, mensajes eliminados). Solo otro
 *             propietario lo crea, lo edita o lo retira.
 * - ADMIN   = administrador: ve y gestiona TODO lo demas (pedidos generales,
 *             sedes, conexiones, equipo, transferencias, facturar, guias).
 * - GESTOR  = entra a TODAS las sedes y hace todo el trabajo de PEDIDOS (ver
 *             generales, tomar, chatear, subir fotos, facturar en Alegra,
 *             generar guias, montar pedidos). NO gestiona equipo, NO entra a
 *             conexiones y NO transfiere pedidos entre sedes ni toca ninguna
 *             configuracion (sedes, plantillas, plataformas, tarifas, IA).
 * - OPERATOR= usuario de sede: solo ve sus sedes y la conversacion/detalle de
 *             los pedidos (sube fotos, chatea).
 *
 * Los predicados van nombrados por INTENCION, no por rol: cada gate declara que
 * esta protegiendo de verdad. Regla de oro al agregar un gate nuevo: si dudas,
 * usa isAdmin() — es el default seguro.
 */

/**
 * ADMINISTRACION: configuracion del workspace (sedes, conexiones, plantillas,
 * catalogos, tarifas), gestion del equipo y transferencia de pedidos.
 * Un GESTOR NO pasa por aqui.
 */
export function isAdmin(auth: AuthContext): boolean {
  return auth.role === 'OWNER' || auth.role === 'ADMIN';
}

/**
 * El PROPIETARIO, el rol de arriba. Ojo: los gates de administracion siguen
 * siendo isAdmin() (que ya lo incluye) — por instruccion del propietario, un
 * admin hace TODO lo demas. Esto es solo para lo que el propietario ve o toca
 * y nadie mas (canSeeAudit y nombrar/retirar propietarios).
 */
export function isOwner(auth: AuthContext): boolean {
  return auth.role === 'OWNER';
}

/**
 * RASTRO: la bitacora (Registros), la pestaña Actividad del pedido, el
 * historial de ediciones de un mensaje y los mensajes eliminados (que el
 * propietario sigue viendo en rojo dentro del chat). Nadie mas, ni los admins:
 * es control sobre el equipo, y el equipo incluye a los admins.
 */
export function canSeeAudit(auth: AuthContext): boolean {
  return isOwner(auth);
}

/**
 * Ve TODAS las sedes sin necesidad de filas en WarehouseMember. El GESTOR si
 * pasa: "tendra acceso a todas las sedes normal". Es la llave de
 * WarehousesService.accessibleWarehouseIds() -> null = todas.
 */
export function canSeeAllWarehouses(auth: AuthContext): boolean {
  return isAdmin(auth) || auth.role === 'GESTOR';
}

/**
 * TRABAJO DE PEDIDOS: pedidos generales (sin asignar), tomar/soltar el propio,
 * chat, fotos, facturar en Alegra, generar guias (Coordinadora/Skydropx) y el
 * ciclo de vida normal. El GESTOR si pasa.
 *
 * OJO: esto NO incluye mover pedidos entre sedes (canTransferOrders), ni
 * moderar contenido de otros, ni nada de configuracion (isAdmin).
 */
export function canManageOrders(auth: AuthContext): boolean {
  return isAdmin(auth) || auth.role === 'GESTOR';
}

/**
 * WHATSAPP: bandeja, hilo del pedido, enviar, plantillas y confirmacion de
 * direccion. El GESTOR SI pasa: atender al cliente es parte del trabajo de
 * pedidos, no configuracion. (Configurar la conexion de 360dialog es otra
 * cosa y sigue siendo de administradores, por la via de las conexiones.)
 */
export function canUseWhatsapp(auth: AuthContext): boolean {
  return isAdmin(auth) || auth.role === 'GESTOR';
}

/**
 * ANULAR DE VERDAD en Alegra (la factura y sus pagos) un pedido que alguien
 * marco como anulado. Es trabajo de CONTABILIDAD: el propietario siempre, y
 * quien el propietario autorice uno por uno (permiso 'invoices.void' de la
 * membresia, se da en Equipo). Ni los admins pasan por su rol.
 *
 * OJO: MARCAR un pedido como anulado (que no toca Alegra) es otra cosa: lo
 * hace quien factura (canManageOrders).
 */
export function canVoidInAlegra(auth: AuthContext): boolean {
  return isOwner(auth) || auth.permissions.includes(PERMISSION_VOID_INVOICES);
}

/**
 * TRANSFERIR pedidos: asignar un pedido sin asignar a una sede, moverlo entre
 * sedes o devolverlo a generales. Por instruccion expresa del propietario, la
 * transferencia SOLO la hace un admin — el GESTOR no pasa.
 * (Mismo resultado que isAdmin; existe aparte para que el gate diga que protege.)
 */
export function canTransferOrders(auth: AuthContext): boolean {
  return isAdmin(auth);
}
