import { z } from 'zod';

/**
 * Equipo: los usuarios que tienen acceso al workspace (tenant).
 *
 * El rol vive en el control-plane (Membership) y el acceso por sede en la base
 * del tenant (WarehouseMember). OWNER (Propietario) es el rol de arriba: hace
 * todo lo de un admin y ademas es el UNICO que ve los registros (la bitacora,
 * la actividad de los pedidos, el historial de ediciones y los mensajes
 * eliminados); solo otro propietario puede crear, editar o retirar uno. ADMIN
 * ve y hace todo lo demas; un GESTOR entra a TODAS las sedes y hace todo el trabajo de
 * pedidos (generales, tomar, chat, facturar en Alegra, generar guias) pero NO
 * toca configuracion, conexiones, equipo ni transfiere pedidos entre sedes; un
 * OPERATOR solo ve las sedes que se le asignen (detalle + conversacion, sin
 * facturar ni guias).
 */
export const tenantRoleSchema = z.enum(['OWNER', 'ADMIN', 'GESTOR', 'OPERATOR']);

export const memberSummarySchema = z.object({
  userId: z.string(),
  email: z.string(),
  /** Nombre visible (menciones y chat). null si aun no se configura. */
  name: z.string().nullable(),
  role: tenantRoleSchema,
  createdAt: z.string(),
  /** Sedes asignadas. Vacio en OWNER/ADMIN/GESTOR: ven todas por definicion. */
  warehouseIds: z.array(z.string()),
  /** El propio usuario que consulta (para no dejarle quitarse el acceso). */
  isYou: z.boolean(),
  /** Puede anular DE VERDAD en Alegra (Anulados). El propietario siempre;
   *  a los demas se lo da el propietario. */
  canVoidInvoices: z.boolean().default(false),
});
export type MemberSummary = z.infer<typeof memberSummarySchema>;

/**
 * Alta de un miembro. No hay invitacion por correo todavia: el OWNER crea la
 * cuenta con una clave temporal y se la entrega. Si el correo ya existe en la
 * plataforma, se le suma el acceso a este workspace sin tocar su clave.
 */
export const createMemberSchema = z.object({
  /** Nombre visible: con el se menciona (@David Castro) y firma sus mensajes. */
  name: z.string().trim().min(2, 'Minimo 2 caracteres').max(80),
  email: z.string().trim().toLowerCase().email('Correo invalido').max(200),
  password: z.string().min(8, 'Minimo 8 caracteres').max(200),
  role: tenantRoleSchema.default('OPERATOR'),
  warehouseIds: z.array(z.string()).max(100).default([]),
});
export type CreateMemberInput = z.infer<typeof createMemberSchema>;

export const updateMemberSchema = z.object({
  name: z.string().trim().min(2, 'Minimo 2 caracteres').max(80).optional(),
  role: tenantRoleSchema.optional(),
  warehouseIds: z.array(z.string()).max(100).optional(),
  /** Dar o quitar el permiso de anular en Alegra. Solo el propietario. */
  canVoidInvoices: z.boolean().optional(),
});
export type UpdateMemberInput = z.infer<typeof updateMemberSchema>;

/** Cambio de clave del propio usuario (Ajustes > perfil). */
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Ingresa tu clave actual').max(200),
  newPassword: z.string().min(8, 'Minimo 8 caracteres').max(200),
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
