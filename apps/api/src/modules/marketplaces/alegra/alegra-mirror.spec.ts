import { rateRemaining } from './alegra-client.service';
import { AlegraMirrorService, alegraBusy, isNightInColombia } from './alegra-mirror.service';

/** UTC -> Colombia es -5 h: 03:00 UTC = 10 p. m.; 15:00 UTC = 10 a. m. */
const NIGHT = new Date('2026-12-03T03:00:00Z');
const DAY = new Date('2026-12-03T15:00:00Z');

describe('espejo de Alegra: horario y señales de ocupado', () => {
  it('la noche va de 9 p. m. a 6 a. m. en Colombia', () => {
    expect(isNightInColombia(NIGHT, '21-6')).toBe(true);
    expect(isNightInColombia(DAY, '21-6')).toBe(false);
    expect(isNightInColombia(new Date('2026-12-03T02:00:00Z'), '21-6')).toBe(true); // 21:00
    expect(isNightInColombia(new Date('2026-12-03T01:59:00Z'), '21-6')).toBe(false); // 20:59
    expect(isNightInColombia(new Date('2026-12-03T11:00:00Z'), '21-6')).toBe(false); // 06:00
    expect(isNightInColombia(DAY, '0-24')).toBe(true); // forzar siempre
    expect(isNightInColombia(NIGHT, 'basura')).toBe(true); // vuelve a 21-6
  });

  it('ocupado = 429, 5xx o espera agotada; un 401 no', () => {
    expect(alegraBusy({ response: { status: 429 } })).toBe(true);
    expect(alegraBusy({ response: { status: 503 } })).toBe(true);
    expect(alegraBusy({ code: 'ECONNABORTED' })).toBe(true);
    expect(alegraBusy({ response: { status: 401 } })).toBe(false);
    expect(alegraBusy(new Error('x'))).toBe(false);
  });

  it('cupo restante de la cabecera', () => {
    expect(rateRemaining({ 'x-rate-limit-remaining': '147' })).toBe(147);
    expect(rateRemaining({ 'x-rate-limit-remaining': '' })).toBeNull();
    expect(rateRemaining({})).toBeNull();
    expect(rateRemaining(undefined)).toBeNull();
  });
});

// === La pasada por empresa (sin Alegra ni base de datos) ===

interface State {
  maxBillId: number | null;
  backfillStart: number;
  backfillDone: boolean;
  lastRunAt: string | null;
  lastForwardAt?: string | null;
  cooldownUntil?: string | null;
}

/** Una empresa con compras de id 1..total; la pagina en `start` (orden id desc). */
function setup(total: number, remaining: number | ((call: number) => number) = 140) {
  const calls: number[] = [];
  const client = {
    listBillsById: jest.fn(async (_http: unknown, start: number) => {
      calls.push(start);
      const top = total - start;
      const bills = [];
      for (let id = top; id > Math.max(0, top - 30); id--) bills.push({ id: String(id) });
      const left = typeof remaining === 'function' ? remaining(calls.length) : remaining;
      return { bills, rateRemaining: left };
    }),
  };
  const accounts = { http: jest.fn(async () => ({})) };
  const svc = new AlegraMirrorService(client as never, accounts as never);
  (svc as unknown as { pageGapMs: number }).pageGapMs = 0;
  const indexed: string[] = [];
  jest.spyOn(svc, 'indexBills').mockImplementation(async (bills) => {
    indexed.push(...bills.map((b) => String(b.id)));
    return bills.length;
  });
  const run = (st: State, night: boolean, now: Date) =>
    (
      svc as unknown as {
        syncAccount: (
          a: unknown,
          st: State,
          sisters: Set<string>,
          night: boolean,
          now: Date,
        ) => Promise<{ bills: number; imeis: number }>;
      }
    ).syncAccount({ companyName: 'PRUEBA', key: 'k' }, st, new Set(), night, now);
  return { calls, indexed, run };
}

const base = (over: Partial<State> = {}): State => ({
  maxBillId: null,
  backfillStart: 0,
  backfillDone: false,
  lastRunAt: null,
  ...over,
});

describe('espejo de Alegra: una pasada por empresa', () => {
  it('de dia: no le pide NADA a Alegra, aunque haya compras nuevas o historial', async () => {
    const { calls, run } = setup(1000);
    const st = base({ maxBillId: 990, backfillStart: 300 });
    await run(st, false, DAY);
    expect(calls).toEqual([]);
    expect(st.maxBillId).toBe(990);
    expect(st.backfillStart).toBe(300);
  });

  it('de noche con el historial completo: solo lo nuevo, hasta topar con lo visto', async () => {
    const { calls, indexed, run } = setup(1000);
    const st = base({ maxBillId: 990, backfillStart: 990, backfillDone: true });
    await run(st, true, NIGHT);
    expect(calls).toEqual([0]);
    expect(indexed).toEqual([
      '1000',
      '999',
      '998',
      '997',
      '996',
      '995',
      '994',
      '993',
      '992',
      '991',
    ]);
    expect(st.maxBillId).toBe(1000);
    expect(st.lastForwardAt).toBe(NIGHT.toISOString());
  });

  it('de noche: lo nuevo y 5 paginas de historial, con el desplazamiento al dia', async () => {
    const { calls, run } = setup(1000);
    const st = base({ maxBillId: 1000, backfillStart: 300 });
    await run(st, true, NIGHT);
    expect(calls).toEqual([0, 300, 330, 360, 390, 420]);
    expect(st.backfillStart).toBe(450);
    expect(st.maxBillId).toBe(1000);
  });

  it('poco cupo: se para y lo nuevo sin terminar NO mueve maxBillId (sin huecos)', async () => {
    // 100 compras nuevas (mas de 3 paginas) y el cupo cae tras la primera.
    const { calls, run } = setup(1100, 40);
    const st = base({ maxBillId: 1000, backfillStart: 300 });
    await run(st, true, NIGHT);
    expect(calls).toEqual([0]);
    expect(st.maxBillId).toBe(1000);
    expect(st.backfillStart).toBe(300);
  });

  it('arranque (sin maxBillId) de dia: una sola pagina y ya sabe que es lo nuevo', async () => {
    const { calls, run } = setup(500);
    const st = base();
    await run(st, false, DAY);
    expect(calls).toEqual([0]);
    expect(st.maxBillId).toBe(500);
    expect(st.backfillStart).toBe(30);
    expect(st.backfillDone).toBe(false);
  });

  it('historial completo cuando la pagina viene incompleta', async () => {
    const { calls, run } = setup(100);
    const st = base({ maxBillId: 100, backfillStart: 60 });
    await run(st, true, NIGHT);
    expect(calls).toEqual([0, 60, 90]);
    expect(st.backfillDone).toBe(true);
    expect(st.backfillStart).toBe(100);
  });

  it('estuvo apagado (lo nuevo no cabe en 5 paginas): el historial vuelve a empezar', async () => {
    const { calls, run } = setup(2000);
    const st = base({ maxBillId: 1000, backfillStart: 600, backfillDone: true });
    await run(st, true, NIGHT);
    expect(calls).toEqual([0, 30, 60, 90, 120]);
    expect(st.maxBillId).toBe(2000);
    expect(st.backfillStart).toBe(0);
    expect(st.backfillDone).toBe(false);
  });
});
