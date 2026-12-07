import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Code coach : un seul secret, connu du coach, qui ouvre toute l'application.
 *
 * Le code vit dans la variable d'environnement `COACH_CODE`, jamais dans le
 * code ni dans la base. Une fois saisi, l'appareil reçoit un cookie qui ne
 * contient pas le code lui-même mais une empreinte signée avec lui : changer
 * `COACH_CODE` déconnecte donc tous les appareils d'un coup.
 */

export const COACH_COOKIE = 'ecos_coach';

/** Un an : le téléphone du coach ne doit pas redemander le code à chaque séance. */
export const COACH_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

function coachCode(): string | null {
  const code = process.env.COACH_CODE?.trim();
  return code ? code : null;
}

export function isCoachCodeConfigured(): boolean {
  return coachCode() !== null;
}

/** Valeur du cookie pour le code actuel, ou `null` si aucun code n'est configuré. */
export function coachToken(): string | null {
  const code = coachCode();
  if (!code) return null;
  return createHmac('sha256', code).update('ecos-coach-v1').digest('hex');
}

/** Comparaison à temps constant : la durée ne trahit pas combien de caractères sont bons. */
function safeEqual(a: string, b: string): boolean {
  const left = createHmac('sha256', 'compare').update(a).digest();
  const right = createHmac('sha256', 'compare').update(b).digest();
  return timingSafeEqual(left, right);
}

export function isValidCoachToken(token: string | undefined): boolean {
  const expected = coachToken();
  if (!expected || !token) return false;
  return safeEqual(token, expected);
}

export function isValidCoachCode(input: string): boolean {
  const code = coachCode();
  if (!code) return false;
  return safeEqual(input.trim(), code);
}
