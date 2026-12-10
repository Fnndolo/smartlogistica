import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import pino from 'pino';
import pinoHttp from 'pino-http';

import { httpLogSerializers } from './http-log-serializers';

/** Pasa una peticion real por pino-http y devuelve la linea "request completed". */
async function logOneRequest(path: string, headers: Record<string, string>) {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  const httpLogger = pinoHttp({ logger: pino(sink), serializers: httpLogSerializers });
  const server = createServer((req, res) => {
    httpLogger(req, res);
    res.setHeader('set-cookie', 'session=nueva-secreta');
    res.statusCode = 204;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers }, (res) => {
      res.resume();
      res.on('end', resolve);
    })
      .on('error', reject)
      .end();
  });
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));

  const raw = lines.find((l) => l.includes('request completed'));
  if (!raw) throw new Error('pino-http no escribio "request completed"');
  return { raw, entry: JSON.parse(raw) as Record<string, unknown> };
}

describe('httpLogSerializers', () => {
  it('registra metodo, ruta y estado, sin cabeceras', async () => {
    const { raw, entry } = await logOneRequest('/v1/orders/chats?limit=5', {
      cookie: 'session=super-secreta',
      'user-agent': 'navegador-de-prueba',
    });

    expect(entry.req).toEqual({ id: expect.anything(), method: 'GET', url: '/v1/orders/chats?limit=5' });
    expect(entry.res).toEqual({ statusCode: 204 });
    expect(typeof entry.responseTime).toBe('number');

    expect(raw).not.toContain('secreta');
    expect(raw).not.toContain('navegador-de-prueba');
    expect(raw).not.toContain('headers');
  });
});
