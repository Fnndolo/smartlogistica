import { NextResponse, type NextRequest } from 'next/server';

const SESSION_COOKIE_NAME = 'smartlog_session';
const PROTECTED_PREFIXES = ['/dashboard', '/orders', '/connections', '/settings', '/warehouses'];

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const isProtected = PROTECTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
  const hasSession = Boolean(request.cookies.get(SESSION_COOKIE_NAME)?.value);

  if (isProtected && !hasSession) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.searchParams.set('next', pathname);
    return NextResponse.redirect(url);
  }

  if ((pathname === '/login' || pathname === '/signup') && hasSession) {
    const url = request.nextUrl.clone();
    url.pathname = '/dashboard';
    url.search = '';
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

/**
 * El proxy al API (/v1/*) queda POR FUERA del middleware: cuando el middleware
 * corre, Next guarda el cuerpo de la peticion en memoria con un tope de 10 MB
 * y corta el resto ("Request body exceeded 10MB"). Un video de mas de 10 MB
 * llegaba incompleto, el API se quedaba esperando el resto y a los 120 s el
 * proxy lo daba por perdido. Aqui solo se redirigen PAGINAS; el API valida su
 * propia sesion.
 */
export const config = {
  matcher: ['/((?!v1/|_next/static|_next/image|favicon.ico|.*\\..*).*)'],
};
