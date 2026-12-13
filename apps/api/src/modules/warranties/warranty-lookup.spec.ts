import {
  cleanItemName,
  detectBrand,
  detectDeviceType,
  imeisAndSerial,
  modelFrom,
} from './warranty-device.util';
import { cleanCity, normalizeDocument } from './warranty-lookup.service';

// Casos tomados de facturas reales de Alegra (2026-12-02).
describe('garantias: lectura de facturas de Alegra', () => {
  it('ciudad sin el departamento que Alegra le pega', () => {
    expect(cleanCity('BOGOTA (C/MARCA)')).toBe('BOGOTA');
    expect(cleanCity('VILLAVICENCIO (META)')).toBe('VILLAVICENCIO');
    expect(cleanCity('Bogotá, D.c.')).toBe('BOGOTA');
    expect(cleanCity('Bogota D.C.')).toBe('BOGOTA');
    expect(cleanCity('Medellín')).toBe('MEDELLIN');
    expect(cleanCity('Santa  Marta')).toBe('SANTA MARTA');
    expect(cleanCity('')).toBeNull();
    expect(cleanCity(null)).toBeNull();
  });

  it('documento: sin puntos ni digito de verificacion', () => {
    expect(normalizeDocument('1.085.123.456')).toBe('1085123456');
    expect(normalizeDocument('900123456-7')).toBe('900123456');
  });

  it('marca, referencia y tipo desde el nombre del producto', () => {
    expect(detectBrand('IPHONE 17 PRO MAX 256GB')).toBe('APPLE');
    expect(modelFrom('IPHONE 17 PRO MAX 256GB', 'APPLE')).toBe('IPHONE 17 PRO MAX 256GB');
    expect(detectBrand('(P) MOTO G17 POWER 256GB 4RAM')).toBe('MOTOROLA');
    expect(cleanItemName('(P) MOTO G17 POWER 256GB 4RAM')).toBe('MOTO G17 POWER 256GB 4RAM');
    expect(modelFrom('INFINIX SMART 20 128GB 4 RAM', 'INFINIX')).toBe('SMART 20 128GB 4 RAM');
    expect(detectDeviceType('INFINIX SMART 20 128GB 4 RAM', true)).toBe('celular');
    // Accesorios primero: un cargador de iPhone no es un celular.
    expect(detectDeviceType('CARGADOR IPHONE ORIGINAL 20W', false)).toBe('accesorio');
    expect(detectDeviceType('REDMI BUDS 6 PRO', false)).toBe('accesorio');
    expect(detectDeviceType('GALAXY TAB A9', false)).toBe('tablet');
    expect(detectDeviceType('ARROCERA IMUSA 8 TAZAS', false)).toBe('otro');
    expect(detectBrand('ARROCERA IMUSA 8 TAZAS')).toBeNull();
  });

  it('IMEI y serial desde la descripcion', () => {
    expect(imeisAndSerial('490154203237518')).toEqual({
      imeis: ['490154203237518'],
      serial: '490154203237518',
    });
    // Un digito mal escrito: no pasa Luhn pero sigue siendo el serial.
    expect(imeisAndSerial('490154203237519').serial).toBe('490154203237519');
    expect(imeisAndSerial('F16625ABC6B3')).toEqual({ imeis: [], serial: 'F16625ABC6B3' });
    expect(imeisAndSerial('Color negro, garantia 1 año')).toEqual({ imeis: [], serial: null });
    expect(imeisAndSerial(null)).toEqual({ imeis: [], serial: null });
  });
});
