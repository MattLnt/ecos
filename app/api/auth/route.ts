import { NextResponse } from 'next/server';
import {
  COACH_COOKIE,
  COACH_COOKIE_MAX_AGE,
  coachToken,
  isCoachCodeConfigured,
  isValidCoachCode,
} from '@/lib/coachAuth';

/** Connexion : vérifie le code coach et pose le cookie. */
export async function POST(request: Request) {
  if (!isCoachCodeConfigured()) {
    return NextResponse.json(
      { error: "Aucun code coach n'est configuré sur le serveur (variable COACH_CODE)." },
      { status: 503 }
    );
  }

  let code = '';
  try {
    const body = await request.json();
    code = typeof body?.code === 'string' ? body.code : '';
  } catch {
    // Corps illisible : traité comme un code faux.
  }

  if (!isValidCoachCode(code)) {
    // Une seconde de pénalité par essai raté : deviner le code à la chaîne
    // devient interminable.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return NextResponse.json({ error: 'Code incorrect' }, { status: 401 });
  }

  const response = NextResponse.json({ ok: true });
  response.cookies.set(COACH_COOKIE, coachToken()!, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: COACH_COOKIE_MAX_AGE,
  });
  return response;
}

/** Déconnexion : l'appareil devra ressaisir le code. */
export async function DELETE() {
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(COACH_COOKIE);
  return response;
}
