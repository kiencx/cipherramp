// A fresh CSP nonce for every page request; Next.js puts it on its own scripts. Ported from the owner's Stipend
// project (MIT, apps/web/proxy.ts).
import { NextResponse, type NextRequest } from 'next/server';
import { buildCsp } from './lib/csp';

export function proxy(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const csp = buildCsp(nonce, process.env.NODE_ENV === 'development');
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: [{ source: '/((?!api/|_next/static|_next/image|favicon.ico|icon.svg|recorded/).*)' }],
};
