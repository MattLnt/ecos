import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Code coach : un secret connu du seul coach, demandé pour les actions
 * qu'on ne peut pas défaire (supprimer une session). Le reste de
 * l'application reste ouvert à tous.
 *
 * Le code vit dans la variable d'environnement `COACH_CODE`, jamais dans le
 * code ni dans la base.
 */

function coachCode(): string | null {
  const code = process.env.COACH_CODE?.trim();
  return code ? code : null;
}

export function isCoachCodeConfigured(): boolean {
  return coachCode() !== null;
}

/** Comparaison à temps constant : la durée ne trahit pas combien de caractères sont bons. */
export function isValidCoachCode(input: string | null | undefined): boolean {
  const code = coachCode();
  if (!code || !input) return false;
  const left = createHmac('sha256', 'compare').update(input.trim()).digest();
  const right = createHmac('sha256', 'compare').update(code).digest();
  return timingSafeEqual(left, right);
}

/**
 * Vérifie le code envoyé par l'appareil dans l'en-tête `x-coach-code`.
 * Renvoie `null` si c'est bon, sinon la réponse d'erreur à renvoyer.
 */
export async function coachCodeError(request: Request): Promise<{ error: string; status: number } | null> {
  if (!isCoachCodeConfigured()) {
    return { error: "Aucun code coach n'est configuré sur le serveur (variable COACH_CODE).", status: 503 };
  }
  let sent: string | null = null;
  try {
    // L'appareil encode le code : un en-tête HTTP n'accepte pas les accents.
    const raw = request.headers.get('x-coach-code');
    sent = raw === null ? null : decodeURIComponent(raw);
  } catch {
    // Encodage invalide : traité comme un code faux.
  }
  if (!isValidCoachCode(sent)) {
    // Une seconde de pénalité par essai raté : deviner le code à la chaîne
    // devient interminable.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return { error: 'Code coach incorrect', status: 401 };
  }
  return null;
}
