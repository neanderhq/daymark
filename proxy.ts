import { wantedPageHeader } from './server/wanted-page';
import { NextResponse, type NextRequest } from 'next/server';

// Managed auth protects its own routes. Public booking/poll endpoints are intentionally anonymous.
export function proxy(request: NextRequest) {
  if (!request.nextUrl.pathname.startsWith('/api/')) {
    // Tells the page its own address, so signing in can lead back to it.
    const headers = new Headers(request.headers);
    headers.set(wantedPageHeader, request.nextUrl.pathname + request.nextUrl.search);
    return NextResponse.next({ request: { headers } });
  }
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)
    || request.nextUrl.pathname.startsWith('/api/public/')
    || request.nextUrl.pathname.startsWith('/api/auth/')) return NextResponse.next();
  const expected = new URL(process.env.DAYMARK_APP_URL || 'http://localhost:3000').origin;
  if (request.headers.get('origin') !== expected) {
    return NextResponse.json({ error: 'Request origin rejected.' }, { status: 403 });
  }
  return NextResponse.next();
}

export const config = { matcher: ['/api/:path*', '/dashboard/:path*', '/settings/:path*'] };
