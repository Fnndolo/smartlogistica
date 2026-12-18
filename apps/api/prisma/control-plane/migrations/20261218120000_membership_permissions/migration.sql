-- PERMISOS PUNTUALES por miembro, ademas del rol. El primero: 'invoices.void'
-- (anular de verdad en Alegra la factura y los pagos de un pedido marcado como
-- anulado). Solo el PROPIETARIO lo concede; el propietario lo tiene siempre.
ALTER TABLE "Membership" ADD COLUMN IF NOT EXISTS "permissions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
