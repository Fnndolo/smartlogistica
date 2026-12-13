/**
 * Que se guarda de cada peticion HTTP en los logs ("request completed").
 *
 * Por defecto pino-http registra TODAS las cabeceras de la peticion y de la
 * respuesta: ~2 KB por linea, a ~600 peticiones por minuto. Casi todo era
 * ruido (sec-ch-ua, accept-*, x-forwarded-*, x-railway-*...) que nadie consulta.
 * Con metodo, ruta y estado la linea queda en ~170 bytes (medido: -92 %) y
 * sigue diciendo lo que importa: que se pidio, como respondio y cuanto tardo
 * (`responseTime` lo agrega pino-http aparte).
 *
 * pino-http aplica primero su serializador estandar y nos pasa el resultado:
 * `url` ya es la ruta original completa (con query) y `id` el de la peticion.
 */

interface SerializedReq {
  id?: unknown;
  method?: string;
  url?: string;
}

interface SerializedRes {
  statusCode?: number;
}

export const httpLogSerializers = {
  req: (req: SerializedReq) => ({ id: req.id, method: req.method, url: req.url }),
  res: (res: SerializedRes) => ({ statusCode: res.statusCode }),
};
