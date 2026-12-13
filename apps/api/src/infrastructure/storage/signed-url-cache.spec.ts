import { SignedUrlCache } from './storage.service';

const TTL = 1_000;

describe('SignedUrlCache', () => {
  it('devuelve la URL mientras no vence y nada despues', () => {
    const c = new SignedUrlCache(TTL, 10);
    c.set('a', 'url-a', 0);
    expect(c.get('a', 999)).toBe('url-a');
    expect(c.get('a', 1_000)).toBeUndefined();
  });

  it('suelta las vencidas en la siguiente escritura (antes quedaban para siempre)', () => {
    const c = new SignedUrlCache(TTL, 10);
    c.set('a', 'url-a', 0);
    c.set('b', 'url-b', 100);
    c.set('c', 'url-c', 1_050); // 'a' ya vencio; 'b' todavia no
    expect(c.size).toBe(2);
    expect(c.get('b', 1_050)).toBe('url-b');
    expect(c.get('c', 1_050)).toBe('url-c');
  });

  it('nunca pasa del tope: sale primero la mas vieja', () => {
    const c = new SignedUrlCache(TTL, 3);
    for (let i = 0; i < 10; i++) c.set(`k${i}`, `url-${i}`, i);
    expect(c.size).toBe(3);
    expect(c.get('k6', 10)).toBeUndefined();
    expect(c.get('k7', 10)).toBe('url-7');
    expect(c.get('k9', 10)).toBe('url-9');
  });

  it('re-firmar una clave la vuelve la mas nueva', () => {
    const c = new SignedUrlCache(TTL, 2);
    c.set('a', 'url-a1', 0);
    c.set('b', 'url-b', 1);
    c.set('a', 'url-a2', 2); // 'a' pasa al final
    c.set('c', 'url-c', 3); // sobra una: sale 'b', no 'a'
    expect(c.get('a', 3)).toBe('url-a2');
    expect(c.get('b', 3)).toBeUndefined();
    expect(c.get('c', 3)).toBe('url-c');
  });

  it('delete quita la entrada', () => {
    const c = new SignedUrlCache(TTL, 10);
    c.set('a', 'url-a', 0);
    c.delete('a');
    expect(c.get('a', 1)).toBeUndefined();
    expect(c.size).toBe(0);
  });

  it('con trafico sostenido el tamano queda acotado a lo vigente', () => {
    const c = new SignedUrlCache(TTL, 1_000_000);
    // una clave nueva cada 10 ms durante 100 "segundos": solo ~100 vigentes
    for (let t = 0; t < 100_000; t += 10) c.set(`k${t}`, 'u', t);
    expect(c.size).toBeLessThanOrEqual(TTL / 10);
  });
});
