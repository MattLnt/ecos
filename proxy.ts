import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { COACH_COOKIE, isValidCoachToken } from '@/lib/coachAuth';

/**
 * Verrou de l'application : sans le cookie du code coach, rien n'est servi.
 *
 * Toutes les données passent par les routes `/api`, appelées depuis des
 * composants client : les protéger ici suffit, il n'y a ni Server Function
 * ni page serveur qui lise la base en direct.
 */
export function proxy(request: NextRequest) {
  if (isValidCoachToken(request.cookies.get(COACH_COOKIE)?.value)) {
    return NextResponse.next();
  }

  const { pathname, search } = request.nextUrl;

  // Une API répond 401 : la file des saisies garde alors le spot pour plus tard.
  if (pathname.startsWith('/api/')) {
    return NextResponse.json({ error: 'Code coach requis' }, { status: 401 });
  }

  const login = new URL('/login', request.url);
  if (pathname !== '/') login.searchParams.set('next', `${pathname}${search}`);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: [
    /*
      Tout, sauf : la page et l'API de connexion, les fichiers internes de
      Next, et les fichiers statiques de /public (logo, icônes) dont la page
      de connexion a besoin.
    */
    '/((?!login|api/auth|_next/static|_next/image|favicon\\.ico|.*\\.(?:png|jpg|jpeg|svg|webp|ico)$).*)',
  ],
};
