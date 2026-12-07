import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { GROUP_LABELS } from '@/lib/groups';

/**
 * Ajoute un joueur à une séance déjà lancée : un retardataire, ou un joueur
 * oublié à la création. Il passe en dernier dans l'ordre de son groupe.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = await request.json();
    const { playerId, group } = body ?? {};

    if (typeof playerId !== 'string') {
      return NextResponse.json({ error: 'Requête invalide' }, { status: 400 });
    }
    const groupLabel =
      typeof group === 'string' && (GROUP_LABELS as readonly string[]).includes(group) ? group : null;

    const session = await prisma.session.findUnique({ where: { id }, select: { id: true } });
    if (!session) {
      return NextResponse.json({ error: 'Séance introuvable' }, { status: 404 });
    }

    const already = await prisma.sessionPlayer.findUnique({
      where: { sessionId_playerId: { sessionId: id, playerId } },
      select: { id: true },
    });
    if (already) {
      return NextResponse.json({ error: 'Ce joueur est déjà dans la séance' }, { status: 409 });
    }

    /*
      Après le plus grand ordre de toute la séance, pas seulement du groupe :
      il passe ainsi forcément en dernier dans le sien, y compris dans les
      vieilles séances sans groupe, et l'ordre des autres ne bouge pas.
    */
    const last = await prisma.sessionPlayer.aggregate({
      where: { sessionId: id },
      _max: { shootOrder: true },
    });

    const sessionPlayer = await prisma.sessionPlayer.create({
      data: {
        sessionId: id,
        playerId,
        group: groupLabel,
        shootOrder: (last._max.shootOrder ?? -1) + 1,
      },
      include: { player: true, spotResults: true },
    });

    return NextResponse.json(sessionPlayer);
  } catch (error) {
    console.error('Erreur POST joueur de séance:', error);
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 });
  }
}

/**
 * Retire un joueur de la séance : un absent, ou un joueur ajouté par erreur.
 * Ses spots éventuels partent avec lui (cascade du schéma). Pour un joueur
 * blessé dont les tirs doivent compter, c'est l'arrêt (`/stop`) qu'il faut.
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = await request.json();
    const { sessionPlayerId } = body ?? {};

    if (typeof sessionPlayerId !== 'string') {
      return NextResponse.json({ error: 'Requête invalide' }, { status: 400 });
    }

    // Déjà retiré (requête rejouée par la file) : rien à faire, c'est un succès.
    await prisma.sessionPlayer.deleteMany({ where: { id: sessionPlayerId, sessionId: id } });

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('Erreur DELETE joueur de séance:', error);
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 });
  }
}
