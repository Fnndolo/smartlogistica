/**
 * Lista de ids que llega como JSON en un campo de texto de un multipart (los
 * formularios con archivo solo traen texto): `'["id1","id2"]'` -> ['id1','id2'].
 * Lo invalido se descarta; maximo 20 ids de hasta 60 caracteres.
 */
export function parseIdList(raw: string | undefined): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string' && x.length <= 60).slice(0, 20)
      : [];
  } catch {
    return [];
  }
}
