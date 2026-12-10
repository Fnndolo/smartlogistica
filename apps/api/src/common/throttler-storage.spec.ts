import { ThrottlerStorageService } from '@nestjs/throttler';

/**
 * El limitador global (100/min por ruta y origen) guarda sus contadores en la
 * memoria del proceso con ThrottlerStorageService de @nestjs/throttler.
 *
 * Hasta la 6.5.0 tenia un error: al vencer el bloqueo de UN contador cancelaba
 * los descuentos pendientes de TODOS. Esas peticiones quedaban contadas para
 * siempre, los contadores subian solos hasta pasar el limite y la ruta
 * respondia 429 a toda la empresa por un minuto. En produccion (dic-2026) hubo
 * cientos de 429 sin que ningun origen pasara de ~32 peticiones por minuto.
 * Estos tests fijan el comportamiento correcto para que no vuelva con una
 * actualizacion o un cambio de version.
 */
const TTL = 1_000;

describe('ThrottlerStorageService (contadores del limitador)', () => {
  let storage: ThrottlerStorageService;

  beforeEach(() => {
    jest.useFakeTimers({ now: 0 });
    storage = new ThrottlerStorageService();
  });

  afterEach(() => {
    storage.onApplicationShutdown();
    jest.useRealTimers();
  });

  it('cuando vence el bloqueo de un origen, los demas siguen descontando sus peticiones', async () => {
    for (let i = 0; i < 5; i++) await storage.increment('ruta|origen-a', TTL, 100, TTL, 'global');
    // El origen B pasa su limite (2) y queda bloqueado 100 ms.
    for (let i = 0; i < 3; i++) await storage.increment('ruta|origen-b', TTL, 2, 100, 'global');

    jest.advanceTimersByTime(150);
    await storage.increment('ruta|origen-b', TTL, 2, 100, 'global'); // aqui vence el bloqueo de B

    // Ya pasaron las 5 de A: la siguiente debe contar como la primera de la ventana.
    jest.advanceTimersByTime(1_050);
    const a = await storage.increment('ruta|origen-a', TTL, 100, TTL, 'global');
    expect(a.totalHits).toBe(1);
    expect(a.isBlocked).toBe(false);
  });

  it('suelta los contadores sin uso (la memoria no crece con cada origen nuevo)', async () => {
    for (let i = 0; i < 50; i++) await storage.increment(`ruta|origen-${i}`, TTL, 100, TTL, 'global');
    expect(storage.storage.size).toBe(50);

    jest.advanceTimersByTime(61_000);
    expect(storage.storage.size).toBe(0);
  });
});
