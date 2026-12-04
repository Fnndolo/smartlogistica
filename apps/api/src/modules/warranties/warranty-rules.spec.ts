import {
  isIntermediateStatus,
  warrantyCanMove,
  warrantyStatusLabel,
  warrantyStatusSlug,
} from '@smartlogistica/shared';

import { looksLikeDeviceId, warrantyStatusFilter } from './warranties.service';
import { matchWarranty } from './warranty-lookup.service';

describe('garantias: estados del medio', () => {
  it('"En proveedor" y los agregados son del medio; recibida y cerrada no', () => {
    expect(isIntermediateStatus('at_supplier')).toBe(true);
    expect(isIntermediateStatus('En reparación')).toBe(true);
    expect(isIntermediateStatus('received')).toBe(false);
    expect(isIntermediateStatus('closed')).toBe(false);
    // Retirado: la actividad vieja lo conserva, pero no es un paso del medio.
    expect(isIntermediateStatus('ready')).toBe(false);
    expect(isIntermediateStatus(null)).toBe(false);
  });

  it('nombres: los fijos traducidos, los agregados tal cual', () => {
    expect(warrantyStatusLabel('at_supplier')).toBe('En proveedor');
    expect(warrantyStatusLabel('En reparación')).toBe('En reparación');
    expect(warrantyStatusLabel('ready')).toBe('Lista para entregar');
    // "constructor" no es un estado fijo aunque exista en Object.prototype.
    expect(warrantyStatusLabel('constructor')).toBe('constructor');
  });

  it('a donde se puede pasar', () => {
    // Abierta: se cierra o pasa a cualquier estado del medio.
    expect(warrantyCanMove('received', 'closed')).toBe(true);
    expect(warrantyCanMove('received', 'at_supplier')).toBe(true);
    expect(warrantyCanMove('received', 'En reparación')).toBe(true);
    // Entre estados del medio y de vuelta a la tienda.
    expect(warrantyCanMove('at_supplier', 'En reparación')).toBe(true);
    expect(warrantyCanMove('En reparación', 'received')).toBe(true);
    expect(warrantyCanMove('En reparación', 'closed')).toBe(true);
    // Al mismo estado no.
    expect(warrantyCanMove('En reparación', 'En reparación')).toBe(false);
    // Cerrada: solo reabrir.
    expect(warrantyCanMove('closed', 'received')).toBe(true);
    expect(warrantyCanMove('closed', 'En reparación')).toBe(false);
    expect(warrantyCanMove('closed', 'at_supplier')).toBe(false);
  });
});

describe('garantias: no radicar dos veces el mismo equipo', () => {
  it('solo cuida IMEI/serial de verdad', () => {
    expect(looksLikeDeviceId('353501497426528')).toBe(true);
    expect(looksLikeDeviceId('F16625ABC6B3')).toBe(true);
    expect(looksLikeDeviceId('N/A')).toBe(false);
    expect(looksLikeDeviceId('SIN SERIAL')).toBe(false);
    expect(looksLikeDeviceId('000000')).toBe(false);
    expect(looksLikeDeviceId('12345')).toBe(false);
  });

  const row = (over: Partial<Parameters<typeof matchWarranty>[0][number]>) => ({
    id: 'w1',
    number: 12,
    status: 'received',
    serial: '490154203237518',
    invoiceNumber: 'FEV7170',
    model: 'IPHONE 13 PRO 128GB',
    ...over,
  });

  it('por IMEI (cualquiera de los dos del doble SIM)', () => {
    const rows = [row({ serial: '490154203237526' })];
    const item = {
      serial: '490154203237518',
      imeis: ['490154203237518', '490154203237526'],
      model: 'IPHONE 13 PRO 128GB',
    };
    expect(matchWarranty(rows, 'FEV7170', item)?.id).toBe('w1');
  });

  it('con IMEI no marca el otro equipo igual de la misma factura', () => {
    const rows = [row({ serial: '490154203237518' })];
    const other = {
      serial: '356938035643809',
      imeis: ['356938035643809'],
      model: 'IPHONE 13 PRO 128GB',
    };
    expect(matchWarranty(rows, 'FEV7170', other)).toBeNull();
  });

  it('sin IMEI: por factura y referencia', () => {
    const rows = [row({ serial: 'CARGADOR', model: 'CARGADOR 20W' })];
    const item = { serial: null, imeis: [], model: 'Cargador  20W' };
    expect(matchWarranty(rows, 'fev7170', item)?.id).toBe('w1');
    expect(matchWarranty(rows, 'FEV9999', item)).toBeNull();
  });

  it('gana la abierta; si no hay, la mas reciente', () => {
    const rows = [
      row({ id: 'nueva-cerrada', status: 'closed' }),
      row({ id: 'vieja-abierta', status: 'En reparación' }),
      row({ id: 'vieja-cerrada', status: 'closed' }),
    ];
    const item = { serial: '490154203237518', imeis: ['490154203237518'], model: 'X' };
    expect(matchWarranty(rows, 'FEV7170', item)?.id).toBe('vieja-abierta');
    expect(matchWarranty([rows[0]!, rows[2]!], 'FEV7170', item)?.id).toBe('nueva-cerrada');
  });
});

describe('garantias: filtro de estado de la lista', () => {
  const known = ['received', 'at_supplier', 'En reparación', 'closed'];

  it('el slug va sin tildes ni espacios; los fijos en espanol', () => {
    expect(warrantyStatusSlug('received')).toBe('recibida');
    expect(warrantyStatusSlug('at_supplier')).toBe('proveedor');
    expect(warrantyStatusSlug('closed')).toBe('cerrada');
    expect(warrantyStatusSlug('En reparación')).toBe('en-reparacion');
    expect(warrantyStatusSlug('Esperando  repuesto!')).toBe('esperando-repuesto');
  });

  it('sin filtro o "tramite" = lo que no esta cerrado', () => {
    expect(warrantyStatusFilter([], known)).toEqual({
      where: { status: { not: 'closed' } },
      mode: 'open',
    });
    expect(warrantyStatusFilter(['tramite'], known).mode).toBe('open');
  });

  it('"todas" no filtra; estados puntuales por slug', () => {
    expect(warrantyStatusFilter(['todas'], known)).toEqual({ where: {}, mode: 'all' });
    expect(warrantyStatusFilter(['recibida', 'en-reparacion'], known)).toEqual({
      where: { status: { in: ['received', 'En reparación'] } },
      mode: 'some',
    });
    expect(warrantyStatusFilter(['cerrada'], known).mode).toBe('closed');
  });

  it('las URLs viejas siguen sirviendo y un estado que ya no existe no trae nada', () => {
    expect(warrantyStatusFilter(['open'], known).mode).toBe('open');
    expect(warrantyStatusFilter(['in_progress'], known).where).toEqual({
      status: { in: ['at_supplier', 'En reparación'] },
    });
    expect(warrantyStatusFilter(['ya-no-existe'], known).where).toEqual({ status: { in: [] } });
  });
});
