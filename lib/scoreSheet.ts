import type { SpotScore } from '@/components/shooting/types';

/**
 * Feuille de marque d'une séance : qui a tiré quel spot, et quelle case
 * saisir ensuite.
 */

/** Le strict nécessaire d'un joueur de séance ou d'un spot pour la feuille. */
interface Keyed {
  id: string;
}

/** Une case de la feuille de marque d'un groupe : un spot, un tireur. */
export interface Cell {
  spotIndex: number;
  playerIndex: number;
}

export type ScoreBook = Record<string, Record<string, SpotScore>>;

/** Le spot de ce joueur est-il enregistré (paniers et lancers francs) ? */
export function isFilled(scores: ScoreBook, sp: Keyed | undefined, spot: Keyed | undefined) {
  if (!sp || !spot) return false;
  const score = scores[sp.id]?.[spot.id];
  return score?.makes != null && score?.ftMakes != null;
}

/** Joueurs arrêtés en cours de séance : leurs cases vides ne sont plus à tirer. */
export type StoppedSet = ReadonlySet<string>;

const NONE: StoppedSet = new Set();

/** Case qui reste à tirer : vide, et son joueur est toujours en jeu. */
export function isOpen(scores: ScoreBook, sp: Keyed | undefined, spot: Keyed | undefined, stopped: StoppedSet = NONE) {
  return !!sp && !!spot && !stopped.has(sp.id) && !isFilled(scores, sp, spot);
}

/**
 * Première case vide après `from`, dans l'ordre de la rotation (tout le
 * groupe au spot 1, puis au spot 2…), en repartant du début si besoin.
 *
 * Repartir après la case qu'on vient de saisir, et non du début, compte quand
 * un joueur a été sauté : absent au spot 5, il ne doit pas être rappelé à
 * chaque tir, mais seulement une fois que la rotation a fait le tour.
 */
export function nextEmptyCell(
  players: Keyed[],
  spots: Keyed[],
  scores: ScoreBook,
  from: Cell,
  stopped: StoppedSet = NONE
): Cell | null {
  const total = spots.length * players.length;
  if (total === 0) return null;

  const start = from.spotIndex * players.length + from.playerIndex;
  for (let step = 1; step <= total; step += 1) {
    const i = (start + step) % total;
    const cell = { spotIndex: Math.floor(i / players.length), playerIndex: i % players.length };
    if (isOpen(scores, players[cell.playerIndex], spots[cell.spotIndex], stopped)) return cell;
  }
  return null;
}

/** Plus rien à tirer : chaque joueur a tout tiré, ou a été arrêté. */
export function isGroupComplete(players: Keyed[], spots: Keyed[], scores: ScoreBook, stopped: StoppedSet = NONE) {
  return players.length > 0 && players.every((sp) => spots.every((spot) => !isOpen(scores, sp, spot, stopped)));
}
