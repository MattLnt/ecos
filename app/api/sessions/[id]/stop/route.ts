import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';

/**
 * Arrête un joueur en cours de séance, ou le remet dans la rotation.
 *
 * Ses spots déjà tirés restent acquis ; ceux qui manquent ne seront jamais
 * tirés et ne comptent pas. Rien n'est supprimé : une reprise rend au joueur
 * exactement ce qu'il avait.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = await request.json();
    const { sessionPlayerId, stopped, stoppedAt } = body ?? {};

    if (typeof sessionPlayerId !== 'string' || typeof stopped !== 'boolean') {
      return NextResponse.json({ error: 'Requête invalide' }, { status: 400 });
    }

    // L'heure vient de l'appareil : la file peut l'envoyer bien plus tard.
    const at = stoppedAt ? new Date(stoppedAt) : new Date();
    const when = Number.isNaN(at.getTime()) ? new Date() : at;

    // Le joueur doit bien appartenir à cette séance.
    const result = await prisma.sessionPlayer.updateMany({
      where: { id: sessionPlayerId, sessionId: id },
      data: { stoppedAt: stopped ? when : null },
    });

    if (result.count === 0) {
      return NextResponse.json({ error: 'Joueur introuvable dans cette séance' }, { status: 404 });
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('Erreur POST stop joueur:', error);
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 });
  }
}
