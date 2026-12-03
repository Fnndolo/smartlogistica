import type { NextConfig } from 'next';

/**
 * URL del API alcanzable desde el SERVIDOR del web (SSR + el proxy de abajo).
 * En Railway = la URL interna del servicio api (p.ej. http://api.railway.internal:PORT)
 * o su URL publica. En local = el API en :3001.
 *
 * Se normaliza el esquema: si la variable viene sin http(s):// (error comun al
 * pegar solo el dominio de Railway), se asume https:// — si no, Next rechaza el
 * rewrite ("destination does not start with /, http:// or https://").
 */
const rawApiInternal = process.env.API_INTERNAL_URL ?? 'http://localhost:3001';
const apiInternal = /^https?:\/\//.test(rawApiInternal)
  ? rawApiInternal
  : `https://${rawApiInternal}`;

const securityHeaders = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // OJO: microphone/camera en (self) — las notas de voz del chat de WhatsApp
  // usan el microfono; con '()' el navegador rechazaba SIN preguntar.
  { key: 'Permissions-Policy', value: 'camera=(self), microphone=(self), geolocation=()' },
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  typedRoutes: true,
  experimental: {
    // El proxy /v1 -> API corta a los 30 s por defecto. Facturar en Alegra en
    // un dia lento tarda mas: el corte daba error en pantalla aunque el API
    // siguiera y la factura saliera (y el reintento la duplicaba).
    proxyTimeout: 120_000,
    // El proxy /v1 reenvia una COPIA del cuerpo, y esa copia tiene tope (10 MB
    // por defecto) aunque el middleware no corra: un video de 69 MB llegaba
    // al API con 10 MB, el API esperaba el resto y a los 120 s el proxy cortaba
    // ("Request body exceeded 10MB" en los logs del web). El tope del API por
    // archivo es 150 MB.
    middlewareClientMaxBodySize: '160mb',
  },
  transpilePackages: ['@smartlogistica/shared'],
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
  /**
   * Proxy MISMO-ORIGEN hacia el API. El navegador solo habla con el web
   * (window.location.origin) y Next reenvia /v1/* al API por dentro. Asi la
   * cookie de sesion es de un solo origen (SameSite=Lax funciona) y no hay CORS,
   * aunque web y api esten en dominios distintos de Railway.
   */
  async rewrites() {
    return [{ source: '/v1/:path*', destination: `${apiInternal}/v1/:path*` }];
  },
};

export default nextConfig;
