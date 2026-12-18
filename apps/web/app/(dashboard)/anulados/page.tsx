import { Suspense } from 'react';
import type { Metadata } from 'next';

import { AnuladosClient } from './anulados-client';

export const metadata: Metadata = { title: 'Anulados' };

/**
 * Anulados: los pedidos cuya venta se anulo. Quien factura los marca;
 * contabilidad (propietario o quien el autorice) los anula en Alegra. Cada
 * quien ve los de sus sedes; contabilidad, todos (lo decide el API).
 */
export default function AnuladosPage() {
  // Suspense: la vista lee la pestaña, la busqueda y la pagina de la URL.
  return (
    <Suspense fallback={null}>
      <AnuladosClient />
    </Suspense>
  );
}
