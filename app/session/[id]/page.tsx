'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { Court } from '@/components/shooting/Court';
import { LF_SPOT } from '@/components/shooting/constants';
import { Undo2, X, Trophy, ChevronDown, CloudOff, RefreshCw, Flag, Pencil, Check, UserX, Play, UserPlus } from 'lucide-react';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { useWakeLock } from '@/lib/useWakeLock';
import { enqueueSpotOp, usePendingSpotCount, useIsOnline } from '@/lib/spotQueue';
import { GROUP_LABELS, groupKeysOf, groupOf } from '@/lib/groups';
import type { AnySpot, SpotScore } from '@/components/shooting/types';
import { isFilled, isOpen, nextEmptyCell, isGroupComplete, type Cell, type ScoreBook, type StoppedSet } from '@/lib/scoreSheet';

interface Player {
  id: string;
  firstName: string;
  lastName: string;
  photo?: string | null;
  avatar: string;
}

interface SavedSpotResult {
  spotNum: number;
  makes: number;
  ftMakes: number;
  points: number;
}

interface SessionPlayer {
  id: string;
  playerId: string;
  player: Player;
  totalPoints: number;
  group: string | null;
  shootOrder: number;
  /** Spots déjà enregistrés, pour reprendre une session interrompue. */
  spotResults?: SavedSpotResult[];
  /** Arrêté en cours de séance (blessure, départ) : sorti de la rotation. */
  stoppedAt?: string | null;
}

interface Spot {
  id: string;
  num: number;
  label: string;
  sub: string;
  x: number;
  y: number;
  zone: string;
}

interface Session {
  id: string;
  courtId: string;
  court: {
    id: string;
    name: string;
    spotsConfig: Spot[];
  };
  sessionPlayers: SessionPlayer[];
}

/**
 * État de saisie d'un groupe de tir.
 *
 * Les groupes tournent sur des paniers différents et n'avancent pas au même
 * rythme : chacun garde donc son propre spot, son joueur courant et sa saisie
 * en attente. Un seul curseur global imposait un ordre de passage que le
 * terrain ne respecte jamais dès qu'il y a plus d'un panier.
 */
interface GroupState {
  /** Spot en cours. Toujours un index valide, même groupe terminé. */
  spotIndex: number;
  /** Index dans l'ordre de passage du groupe. */
  playerIndex: number;
  /** Paniers saisis, en attente des lancers francs. `null` = rien en cours. */
  pendingMakes: number | null;
  /**
   * Où reprendre après une correction. Quand on revient sur un spot déjà
   * saisi pour corriger une erreur, la saisie doit ensuite retomber là où on
   * en était, pas sur la case vide qui suit la correction.
   */
  returnTo: Cell | null;
}

interface HistoryEntry extends GroupState {
  group: string;
  savedScore?: {
    sessionPlayerId: string;
    spotId: string;
    spotNum: number;
    previous: SpotScore;
  } | null;
}

/**
 * 100dvh suit la barre d'URL mobile. `h-screen` reste en repli pour les
 * navigateurs qui ignorent l'unité : la déclaration inline est alors invalide
 * et c'est la classe qui s'applique.
 */
const FULL_HEIGHT_STYLE = { height: '100dvh' } as const;

export default function SessionPage() {
  const params = useParams();
  const router = useRouter();
  const sessionId = params.id as string;

  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  // Un état de saisie par groupe, et l'onglet actuellement affiché.
  const [groupStates, setGroupStates] = useState<Record<string, GroupState>>({});
  const [activeGroup, setActiveGroup] = useState<string>(GROUP_LABELS[0]);

  const [scores, setScores] = useState<ScoreBook>({});
  // Joueurs arrêtés en cours de séance (ids de SessionPlayer).
  const [stopped, setStopped] = useState<StoppedSet>(new Set());
  // Joueur dont on confirme l'arrêt ou le retrait dans la liste des tireurs.
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null);
  // Ajout d'un joueur en cours de séance : joueurs du club, groupe visé.
  const [addOpen, setAddOpen] = useState(false);
  const [clubPlayers, setClubPlayers] = useState<Player[] | null>(null);
  const [addGroup, setAddGroup] = useState<string | null>(null);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);

  const [history, setHistory] = useState<HistoryEntry[]>([]);

  // Classement affiché : le groupe courant seul, ou toute la session.
  const [rankingScope, setRankingScope] = useState<'group' | 'all'>('all');

  // Modal de confirmation pour quitter
  const [showQuitModal, setShowQuitModal] = useState(false);
  // Classement : panneau permanent en desktop, feuille glissante en mobile
  const [showRanking, setShowRanking] = useState(false);
  // Choix du tireur, quand l'ordre de passage n'est pas respecté sur le terrain
  const [showPlayerPicker, setShowPlayerPicker] = useState(false);
  // Tous les spots sont saisis : on propose les résultats, ou une dernière correction
  const [showFinishModal, setShowFinishModal] = useState(false);

  const allowLeaveRef = useRef(false);
  /*
    Verrou de saisie. L'état ne repasse à 'shooting' qu'au rendu suivant : deux
    appuis rapprochés sur le pavé des lancers francs passaient tous deux la
    garde et enregistraient le spot deux fois. On retient donc la saisie qu'on
    vient de valider — groupe, spot, joueur — et on refuse la même.

    Un jeton plutôt qu'un booléen relâché plus tard : il se périme tout seul au
    passage au tireur suivant, sans minuteur. Un `requestAnimationFrame` ne
    s'exécute pas dans un onglet en arrière-plan, et un verrou qui attend un
    minuteur gelé fige toute la saisie.
  */
  const submittedRef = useRef<string | null>(null);

  // Sur petit écran le terrain est réduit : on grossit les pastilles de spot
  const isMobile = useMediaQuery('(max-width: 880px)');
  const spotScale = isMobile ? 1.3 : 1;

  useEffect(() => {
    fetchSession();
  }, [sessionId]);

  /**
   * Position d'un groupe à la reprise.
   *
   * La rotation est connue : tout le groupe tire le spot 1, puis le spot 2, et
   * ainsi de suite dans l'ordre de passage. On rend donc la première case
   * vide de cette rotation. Un trou au milieu — un joueur arrivé en retard,
   * une saisie annulée — fait reprendre sur ce trou, ce qui est le bon
   * comportement : c'est bien ce tir-là qui manque.
   */
  const resumeCursor = (
    groupPlayers: SessionPlayer[],
    spots: Spot[]
  ): Cell | null => {
    for (let spotIndex = 0; spotIndex < spots.length; spotIndex += 1) {
      for (let playerIndex = 0; playerIndex < groupPlayers.length; playerIndex += 1) {
        // Un joueur arrêté n'a plus rien à tirer.
        if (groupPlayers[playerIndex].stoppedAt) continue;
        const saved = groupPlayers[playerIndex].spotResults ?? [];
        const done = saved.some((r) => r.spotNum === spots[spotIndex].num);
        if (!done) return { spotIndex, playerIndex };
      }
    }

    // Tous les spots du groupe sont remplis : groupe terminé.
    return null;
  };

  const fetchSession = async () => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}`);
      if (!res.ok) throw new Error('Session non trouvée');
      const data = await res.json();

      if (!data.court?.spotsConfig || data.court.spotsConfig.length === 0) {
        alert('Le terrain n\'a aucun spot configuré. Allez sur /api/seed pour initialiser.');
        router.push('/home');
        return;
      }

      setSession(data);

      const spots: Spot[] = data.court.spotsConfig;

      /*
        L'état de saisie est reconstruit depuis la base, pas remis à zéro : un
        onglet fermé, un téléphone qui se verrouille ou un rechargement en
        pleine séance ne doivent rien coûter. L'ordre de passage vient du
        tirage au sort persisté à la création, donc la reprise respecte le
        même ordre.
      */
      const keys = groupKeysOf(data.sessionPlayers);
      const initialStates: Record<string, GroupState> = {};
      const openGroups = new Set<string>();
      keys.forEach((key) => {
        const groupPlayers = (data.sessionPlayers as SessionPlayer[])
          .filter((sp) => groupOf(sp) === key)
          .sort((a, b) => a.shootOrder - b.shootOrder);
        const cursor = resumeCursor(groupPlayers, spots);
        if (cursor) openGroups.add(key);
        // Groupe terminé : le curseur se pose sur la première case, prête à
        // être corrigée si besoin.
        initialStates[key] = {
          ...(cursor ?? { spotIndex: 0, playerIndex: 0 }),
          pendingMakes: null,
          returnTo: null,
        };
      });
      setGroupStates(initialStates);
      setRankingScope(keys.length > 1 ? 'group' : 'all');

      // On ouvre sur un groupe qui a encore des spots à tirer.
      const firstOpen = keys.find((key) => openGroups.has(key));
      setActiveGroup(firstOpen ?? keys[0] ?? GROUP_LABELS[0]);

      // Plus rien à saisir : la session est finie, on va droit aux résultats.
      if (keys.length > 0 && !firstOpen) {
        allowLeaveRef.current = true;
        router.replace(`/session/${sessionId}/results`);
        return;
      }

      const spotByNum = new Map(spots.map((spot) => [spot.num, spot]));
      const initialScores: Record<string, Record<string, SpotScore>> = {};
      data.sessionPlayers.forEach((sp: SessionPlayer) => {
        initialScores[sp.id] = {};
        spots.forEach((spot: Spot) => {
          initialScores[sp.id][spot.id] = { makes: null, ftMakes: null, points: 0 };
        });

        // Les spots déjà saisis réapparaissent sur le terrain et dans les totaux.
        (sp.spotResults ?? []).forEach((result) => {
          const spot = spotByNum.get(result.spotNum);
          if (!spot) return;
          initialScores[sp.id][spot.id] = {
            makes: result.makes,
            ftMakes: result.ftMakes,
            points: result.points,
          };
        });
      });
      setScores(initialScores);
      setStopped(new Set(
        (data.sessionPlayers as SessionPlayer[]).filter((sp) => sp.stoppedAt).map((sp) => sp.id)
      ));
    } catch (error) {
      console.error('Erreur fetch session:', error);
      alert('Session introuvable');
      router.push('/home');
    } finally {
      setLoading(false);
    }
  };

  /*
    Deux réglages du document, le temps de la session seulement.

    1. Pas de pull-to-refresh : un geste vers le bas rechargerait la page et
       ferait perdre la saisie en cours.

    2. `body` porte un `min-height: 100vh` global, utile aux pages qui
       défilent. Ici l'écran fait `100dvh` : sur mobile, `vh` ignore la barre
       d'URL alors que `dvh` en tient compte, donc le body dépassait le
       contenu de la hauteur exacte de cette barre — une bande vide en bas,
       et la page se mettait à défiler. On relâche la contrainte, le body
       suit alors l'écran.

    Les deux sont restaurés au démontage : les autres pages en ont besoin.
  */
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;

    const previous = {
      overscroll: html.style.overscrollBehavior,
      minHeight: body.style.minHeight,
      overflow: body.style.overflow,
    };

    html.style.overscrollBehavior = 'none';
    body.style.minHeight = '0';
    body.style.overflow = 'hidden';

    return () => {
      html.style.overscrollBehavior = previous.overscroll;
      body.style.minHeight = previous.minHeight;
      body.style.overflow = previous.overflow;
    };
  }, []);

  // ====== BLOCAGE TOTAL DU BOUTON RETOUR ======
  useEffect(() => {
    if (!session) return;

    // On pousse plusieurs states d'un coup au démarrage pour créer un buffer solide
    // Ça évite qu'un back sorte de la page
    for (let i = 0; i < 50; i++) {
      window.history.pushState({ sessionLock: true, i }, '');
    }

    const handlePopState = () => {
      // Si sortie autorisée (fin de session ou bouton Quitter)
      if (allowLeaveRef.current) {
        return;
      }

      // Sinon on re-pousse immédiatement pour bloquer
      window.history.pushState({ sessionLock: true }, '');
    };

    window.addEventListener('popstate', handlePopState);

    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [session]);

  const spotCount = session?.court.spotsConfig.length ?? 0;

  /** Groupes de la session, dans l'ordre des étiquettes. */
  const groupKeys = useMemo(
    () => (session ? groupKeysOf(session.sessionPlayers) : []),
    [session]
  );

  /** Joueurs de chaque groupe, dans leur ordre de passage. */
  const playersByGroup = useMemo(() => {
    const map: Record<string, SessionPlayer[]> = {};
    if (!session) return map;

    groupKeys.forEach((key) => { map[key] = []; });
    session.sessionPlayers.forEach((sp) => {
      const key = groupOf(sp);
      (map[key] = map[key] ?? []).push(sp);
    });
    // L'API trie déjà, mais la rotation ne doit pas en dépendre.
    Object.values(map).forEach((list) => list.sort((a, b) => a.shootOrder - b.shootOrder));

    return map;
  }, [session, groupKeys]);

  /*
    Un groupe est terminé quand toutes ses cases sont remplies. On le lit dans
    les scores et non plus dans la position du curseur : depuis qu'on peut
    choisir le tireur ou revenir sur un spot, le curseur ne suit plus un ordre
    strict et ne dit plus à lui seul ce qui reste à tirer.
  */
  const finishedGroups = useMemo(() => {
    const done = new Set<string>();
    if (!session) return done;
    groupKeys.forEach((key) => {
      if (isGroupComplete(playersByGroup[key] ?? [], session.court.spotsConfig, scores, stopped)) done.add(key);
    });
    return done;
  }, [session, groupKeys, playersByGroup, scores, stopped]);

  /*
    Après une saisie ou l'arrêt d'un joueur : la séance est-elle finie, ou ce
    groupe-ci ?

    - Tous les paniers ont fini : on propose les résultats plutôt que d'y
      partir d'office, pour laisser une chance de corriger le dernier tir.
      Seulement au moment où ça se termine : une correction faite ensuite ne
      rouvre pas la fenêtre.
    - Ce groupe vient de finir : on bascule sur un panier encore en cours
      plutôt que de laisser un écran de saisie inerte à l'appareil posé sur
      le terrain.
  */
  const announceCompletion = useCallback((
    nextScores: ScoreBook,
    nextStopped: StoppedSet,
    // Après un retrait, les groupes ne sont plus ceux du dernier rendu.
    groups: Record<string, SessionPlayer[]> = playersByGroup
  ) => {
    if (!session) return;
    const keys = groupKeys.filter((key) => (groups[key] ?? []).length > 0);
    const finishedAfter = (key: string) =>
      isGroupComplete(groups[key] ?? [], session.court.spotsConfig, nextScores, nextStopped);

    if (keys.length > 0 && keys.every(finishedAfter)) {
      if (!keys.every((key) => finishedGroups.has(key))) setShowFinishModal(true);
      return;
    }

    if (!finishedGroups.has(activeGroup) && keys.includes(activeGroup) && finishedAfter(activeGroup)) {
      const nextGroup = keys.find((key) => !finishedAfter(key));
      if (nextGroup) setActiveGroup(nextGroup);
    }
  }, [session, playersByGroup, groupKeys, finishedGroups, activeGroup]);

  const isGroupFinished = useCallback(
    (key: string) => finishedGroups.has(key),
    [finishedGroups]
  );
  const allFinished = groupKeys.length > 0 && groupKeys.every((key) => finishedGroups.has(key));

  const activeState = groupStates[activeGroup];
  const activeGroupPlayers = useMemo(
    () => playersByGroup[activeGroup] ?? [],
    [playersByGroup, activeGroup]
  );
  const mode: 'shooting' | 'validating' =
    activeState?.pendingMakes === null || activeState === undefined ? 'shooting' : 'validating';

  const handleUndo = useCallback(() => {
    const last = history[history.length - 1];
    if (!last) return;

    /*
      Une seule pile pour toute la session : « Retour » annule la dernière
      saisie faite, quel que soit le groupe, et ramène l'onglet dessus. C'est
      le seul comportement lisible quand trois paniers saisissent en alternance
      sur le même téléphone.
    */
    // Le jeton vise la saisie qu'on vient de défaire : il doit redevenir
    // valide, sinon ressaisir ce même tir serait refusé.
    submittedRef.current = null;

    setActiveGroup(last.group);
    setGroupStates((prev) => ({
      ...prev,
      [last.group]: {
        spotIndex: last.spotIndex,
        playerIndex: last.playerIndex,
        pendingMakes: last.pendingMakes,
        returnTo: last.returnTo,
      },
    }));

    if (last.savedScore) {
      const { sessionPlayerId, spotId, spotNum, previous } = last.savedScore;

      setScores((s) => ({
        ...s,
        [sessionPlayerId]: {
          ...s[sessionPlayerId],
          [spotId]: previous,
        },
      }));

      /*
        Le serveur garde aussi une trace du spot : sans ça, la ligne survivait
        au retour arrière et la ressaisie en créait une seconde. On supprime,
        ou on réécrit la valeur d'avant si le spot avait déjà été rempli.

        Comme la saisie, l'annulation part dans la file : hors réseau elle
        attend son tour, et elle remplace l'enregistrement du même spot qui n'a
        peut-être pas encore été envoyé.
      */
      if (previous.makes === null) {
        enqueueSpotOp({ kind: 'delete', sessionId, sessionPlayerId, spotNum });
      } else {
        enqueueSpotOp({
          kind: 'save',
          sessionId,
          sessionPlayerId,
          spotNum,
          spotLabel: session?.court.spotsConfig[last.spotIndex]?.label ?? '',
          spotSub: session?.court.spotsConfig[last.spotIndex]?.sub ?? '',
          makes: previous.makes,
          ftMakes: previous.ftMakes ?? 0,
          points: previous.points,
        });
      }
    }

    setHistory((prev) => prev.slice(0, -1));
  }, [history, sessionId, session]);

  const handleQuitConfirm = () => {
    allowLeaveRef.current = true;
    router.push('/home');
  };

  const handleMakes = useCallback((makes: number) => {
    if (!session) return;

    const state = groupStates[activeGroup];
    if (!state || state.pendingMakes !== null) return;
    if (!session.court.spotsConfig[state.spotIndex]) return;

    /*
      Une nouvelle saisie commence : le jeton anti double appui de la
      précédente n'a plus lieu d'être. Sans ça, corriger la case sur laquelle
      le curseur est resté (dernier spot d'un groupe terminé) serait refusé.
    */
    submittedRef.current = null;

    setHistory((prev) => [...prev, {
      group: activeGroup,
      spotIndex: state.spotIndex,
      playerIndex: state.playerIndex,
      pendingMakes: null,
      returnTo: state.returnTo,
      savedScore: null,
    }]);

    setGroupStates((prev) => ({
      ...prev,
      [activeGroup]: { ...state, pendingMakes: makes },
    }));
  }, [session, groupStates, activeGroup]);

  const handleFt = useCallback((ftMakes: number) => {
    if (!session) return;

    const state = groupStates[activeGroup];
    if (!state || state.pendingMakes === null) return;

    // Deuxième appui pendant que le premier est traité : même jeton, on ignore.
    const token = `${activeGroup}:${state.spotIndex}:${state.playerIndex}`;
    if (submittedRef.current === token) return;

    const groupPlayers = playersByGroup[activeGroup] ?? [];
    const currentSessionPlayer = groupPlayers[state.playerIndex];
    const currentSpot = session.court.spotsConfig[state.spotIndex];
    if (!currentSessionPlayer || !currentSpot) return;

    submittedRef.current = token;

    const currentMakes = state.pendingMakes;
    const points = currentMakes * ftMakes;

    const previousScore = scores[currentSessionPlayer.id]?.[currentSpot.id]
      || { makes: null, ftMakes: null, points: 0 };

    setHistory((prev) => [...prev, {
      group: activeGroup,
      spotIndex: state.spotIndex,
      playerIndex: state.playerIndex,
      pendingMakes: currentMakes,
      returnTo: state.returnTo,
      savedScore: {
        sessionPlayerId: currentSessionPlayer.id,
        spotId: currentSpot.id,
        spotNum: currentSpot.num,
        previous: previousScore,
      },
    }]);

    const nextScores: ScoreBook = {
      ...scores,
      [currentSessionPlayer.id]: {
        ...scores[currentSessionPlayer.id],
        [currentSpot.id]: { makes: currentMakes, ftMakes, points },
      },
    };
    setScores(nextScores);

    /*
      La saisie part dans la file, qui l'envoie tout de suite si le réseau
      répond et la garde sinon. L'écran n'attend jamais : sur un terrain mal
      couvert, le joueur suivant doit pouvoir saisir dans la foulée.
    */
    enqueueSpotOp({
      kind: 'save',
      sessionId,
      sessionPlayerId: currentSessionPlayer.id,
      spotNum: currentSpot.num,
      spotLabel: currentSpot.label,
      spotSub: currentSpot.sub,
      makes: currentMakes,
      ftMakes,
      points,
    });

    /*
      Avancement du seul groupe actif, les autres gardent leur position.

      - Après une correction, on retourne là où on en était.
      - Sinon, case vide suivante dans la rotation : joueur suivant, puis
        spot suivant quand tout le groupe a tiré. Les joueurs sautés (absents,
        passés plus tard) sont repris quand la rotation a fait le tour.
      - Plus aucune case vide : le curseur reste où il est, le groupe est fini.
    */
    const spots = session.court.spotsConfig;
    const returnTo = state.returnTo;
    const target =
      returnTo && isOpen(nextScores, groupPlayers[returnTo.playerIndex], spots[returnTo.spotIndex], stopped)
        ? returnTo
        : nextEmptyCell(groupPlayers, spots, nextScores, state, stopped);

    setGroupStates({
      ...groupStates,
      [activeGroup]: {
        ...(target ?? { spotIndex: state.spotIndex, playerIndex: state.playerIndex }),
        pendingMakes: null,
        returnTo: null,
      },
    });

    announceCompletion(nextScores, stopped);
  }, [session, groupStates, activeGroup, playersByGroup, sessionId, scores, stopped, announceCompletion]);

  /*
    Arrêter un joueur en cours de séance (blessure, départ), ou le remettre
    dans la rotation. Ses spots tirés restent acquis, les autres ne comptent
    pas. S'il était le tireur attendu, la main passe au suivant.
  */
  const handleToggleStop = useCallback((sessionPlayerId: string) => {
    if (!session) return;
    const stopping = !stopped.has(sessionPlayerId);
    const nextStopped = new Set(stopped);
    if (stopping) nextStopped.add(sessionPlayerId);
    else nextStopped.delete(sessionPlayerId);
    setStopped(nextStopped);
    setConfirmStopId(null);

    enqueueSpotOp({ kind: 'stop', sessionId, sessionPlayerId, stopped: stopping });

    if (!stopping) return;

    const spots = session.court.spotsConfig;
    const players = playersByGroup[activeGroup] ?? [];
    const state = groupStates[activeGroup];
    const shooter = state && players[state.playerIndex];

    // Le tireur attendu vient d'être arrêté : on passe au suivant.
    if (state && shooter?.id === sessionPlayerId && !isFilled(scores, shooter, spots[state.spotIndex])) {
      if (state.pendingMakes !== null) {
        setHistory((prev) => {
          const last = prev[prev.length - 1];
          return last && last.group === activeGroup && !last.savedScore ? prev.slice(0, -1) : prev;
        });
      }
      submittedRef.current = null;
      const target = nextEmptyCell(players, spots, scores, state, nextStopped);
      setGroupStates((prev) => ({
        ...prev,
        [activeGroup]: {
          ...(target ?? { spotIndex: state.spotIndex, playerIndex: state.playerIndex }),
          pendingMakes: null,
          returnTo: null,
        },
      }));
    }

    announceCompletion(scores, nextStopped);
  }, [session, stopped, sessionId, playersByGroup, activeGroup, groupStates, scores, announceCompletion]);

  /*
    Retirer un joueur de la séance : absent alors que la séance était prévue
    avec lui, ou ajouté par erreur. Contrairement à l'arrêt, il disparaît
    complètement, ses éventuels spots avec lui.
  */
  const handleRemovePlayer = useCallback((sessionPlayerId: string) => {
    if (!session || session.sessionPlayers.length <= 1) return;
    const removed = session.sessionPlayers.find((sp) => sp.id === sessionPlayerId);
    if (!removed) return;

    const key = groupOf(removed);
    const spots = session.court.spotsConfig;
    const oldPlayers = playersByGroup[key] ?? [];
    const removedIndex = oldPlayers.findIndex((sp) => sp.id === sessionPlayerId);
    const newPlayers = oldPlayers.filter((sp) => sp.id !== sessionPlayerId);
    const nextGroups = { ...playersByGroup, [key]: newPlayers };

    const nextScores = { ...scores };
    delete nextScores[sessionPlayerId];
    const nextStopped = new Set(stopped);
    nextStopped.delete(sessionPlayerId);

    enqueueSpotOp({ kind: 'remove', sessionId, sessionPlayerId });

    setSession({
      ...session,
      sessionPlayers: session.sessionPlayers.filter((sp) => sp.id !== sessionPlayerId),
    });
    setScores(nextScores);
    setStopped(nextStopped);
    setConfirmStopId(null);
    submittedRef.current = null;
    /*
      L'historique du groupe désigne les joueurs par leur rang dans l'ordre
      de passage, que le retrait décale : un « Retour » viserait le mauvais
      joueur. On l'oublie pour ce groupe.
    */
    setHistory((prev) => prev.filter((entry) => entry.group !== key));

    if (newPlayers.length === 0) {
      // Dernier joueur du groupe : le groupe disparaît.
      setGroupStates((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      if (activeGroup === key) {
        const other = groupKeys.find((k) => k !== key);
        if (other) setActiveGroup(other);
      }
    } else {
      const state = groupStates[key];
      let cursor: Cell = { spotIndex: state.spotIndex, playerIndex: state.playerIndex };
      if (removedIndex < state.playerIndex) {
        cursor = { spotIndex: state.spotIndex, playerIndex: state.playerIndex - 1 };
      } else if (removedIndex === state.playerIndex) {
        // C'était lui le tireur attendu : la main passe à celui qui le suivait.
        let candidate: Cell = { spotIndex: state.spotIndex, playerIndex: removedIndex };
        if (candidate.playerIndex >= newPlayers.length) {
          candidate = { spotIndex: (state.spotIndex + 1) % spots.length, playerIndex: 0 };
        }
        cursor = isOpen(nextScores, newPlayers[candidate.playerIndex], spots[candidate.spotIndex], nextStopped)
          ? candidate
          : nextEmptyCell(newPlayers, spots, nextScores, candidate, nextStopped) ?? candidate;
      }
      setGroupStates((prev) => ({
        ...prev,
        [key]: { ...cursor, pendingMakes: null, returnTo: null },
      }));
    }

    announceCompletion(nextScores, nextStopped, nextGroups);
  }, [session, playersByGroup, scores, stopped, sessionId, activeGroup, groupKeys, groupStates, announceCompletion]);

  /*
    Ajouter un joueur en cours de séance : un retardataire, un oubli. Il
    passe en dernier dans l'ordre de son groupe et entre dans la rotation au
    spot en cours ; les spots déjà passés lui sont proposés en fin de tour.

    Contrairement aux tirs, l'ajout attend le serveur : c'est lui qui crée le
    joueur de séance et son identifiant.
  */
  const handleAddPlayer = useCallback(async (playerId: string, group: string) => {
    if (!session) return false;
    try {
      const res = await fetch(`/api/sessions/${sessionId}/players`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerId, group }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const added: SessionPlayer = await res.json();

      const empty: Record<string, SpotScore> = {};
      session.court.spotsConfig.forEach((spot) => {
        empty[spot.id] = { makes: null, ftMakes: null, points: 0 };
      });

      setSession((prev) => prev && { ...prev, sessionPlayers: [...prev.sessionPlayers, added] });
      setScores((prev) => ({ ...prev, [added.id]: empty }));

      // Groupe déjà fini : le curseur était posé sur une case pleine, on
      // l'amène sur le nouveau venu.
      const key = groupOf(added);
      if (finishedGroups.has(key)) {
        const newIndex = (playersByGroup[key] ?? []).length;
        setGroupStates((prev) => ({
          ...prev,
          [key]: { spotIndex: 0, playerIndex: newIndex, pendingMakes: null, returnTo: null },
        }));
      }
      setActiveGroup(key);
      return true;
    } catch (error) {
      console.error('Erreur ajout joueur:', error);
      return false;
    }
  }, [session, sessionId, finishedGroups, playersByGroup]);

  /*
    Bascule d'onglet. Un groupe terminé reste sélectionnable : c'est le seul
    moyen d'y corriger un spot.
  */
  const handleSelectGroup = useCallback((key: string) => {
    setActiveGroup(key);
  }, []);

  /*
    Choix libre de la case à saisir : un autre tireur au même spot (l'ordre
    de passage n'est pas respecté sur le terrain, un joueur est absent), ou
    un spot déjà saisi pour corriger une erreur.
  */
  const handleSelectCell = useCallback((spotIndex: number, playerIndex: number) => {
    if (!session) return;
    const state = groupStates[activeGroup];
    const players = playersByGroup[activeGroup] ?? [];
    const spots = session.court.spotsConfig;
    if (!state || !players[playerIndex] || !spots[spotIndex]) return;

    const sameCell = state.spotIndex === spotIndex && state.playerIndex === playerIndex;
    if (sameCell && state.pendingMakes === null) return;

    submittedRef.current = null;

    // Des paniers étaient saisis sans les lancers francs : cette saisie est
    // abandonnée, sa trace dans l'historique aussi.
    if (state.pendingMakes !== null) {
      setHistory((prev) => {
        const last = prev[prev.length - 1];
        return last && last.group === activeGroup && !last.savedScore ? prev.slice(0, -1) : prev;
      });
    }

    /*
      Aller sur une case déjà remplie, c'est corriger : on retient la case
      vide qu'on quitte pour y revenir ensuite. Aller sur une case vide, c'est
      changer l'ordre de passage : la rotation repart de là.
    */
    const targetFilled = isFilled(scores, players[playerIndex], spots[spotIndex]);
    const leavingEmpty = !isFilled(scores, players[state.playerIndex], spots[state.spotIndex]);
    const returnTo = targetFilled
      ? state.returnTo ?? (leavingEmpty && !sameCell
        ? { spotIndex: state.spotIndex, playerIndex: state.playerIndex }
        : null)
      : null;

    setGroupStates((prev) => ({
      ...prev,
      [activeGroup]: { spotIndex, playerIndex, pendingMakes: null, returnTo },
    }));
  }, [session, groupStates, activeGroup, playersByGroup, scores]);

  const handleFinish = () => {
    allowLeaveRef.current = true;
    router.push(`/session/${sessionId}/results`);
  };

  /*
    L'écran reste allumé tant que la session tourne : le téléphone est posé au
    milieu du terrain et les joueurs viennent saisir entre deux spots.
  */
  useWakeLock(!!session);

  // La file tourne à la racine de l'application (`SpotQueueFlusher`) : ici on
  // ne fait qu'afficher son état.
  const pendingSaves = usePendingSpotCount();
  const isOnline = useIsOnline();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      const k = e.key;

      // Pendant qu'une modale est ouverte, aucune frappe ne doit saisir un score.
      if (showRanking || showQuitModal || showPlayerPicker || showFinishModal) {
        if (k === 'Escape') {
          e.preventDefault();
          setShowRanking(false);
          setShowQuitModal(false);
          setShowPlayerPicker(false);
          setShowFinishModal(false);
        }
        return;
      }

      if (k === 'Backspace' || k === 'Escape') {
        e.preventDefault();
        handleUndo();
        return;
      }

      if (k === 's' || k === 'S') {
        e.preventDefault();
        setShowRanking(true);
        return;
      }

      // Flèches : passer d'un groupe à l'autre au clavier.
      if (k === 'ArrowLeft' || k === 'ArrowRight') {
        if (groupKeys.length < 2) return;
        e.preventDefault();
        const from = groupKeys.indexOf(activeGroup);
        const step = k === 'ArrowRight' ? 1 : -1;
        for (let i = 1; i <= groupKeys.length; i += 1) {
          const index = (((from + step * i) % groupKeys.length) + groupKeys.length) % groupKeys.length;
          const candidate = groupKeys[index];
          if (!isGroupFinished(candidate)) {
            setActiveGroup(candidate);
            return;
          }
        }
        return;
      }

      if (mode === 'shooting') {
        if (/^[0-9]$/.test(k)) { e.preventDefault(); handleMakes(parseInt(k, 10)); }
        else if (k === '+' || k === '=' || k === 't' || k === 'T') { e.preventDefault(); handleMakes(10); }
      } else if (mode === 'validating') {
        if (k === '0' || k === '1' || k === '2') { e.preventDefault(); handleFt(parseInt(k, 10)); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, handleMakes, handleFt, handleUndo, showRanking, showQuitModal,
      showPlayerPicker, showFinishModal, groupKeys, activeGroup, isGroupFinished]);

  const spotsToRender = useMemo<AnySpot[]>(() => {
    if (!session) return [];
    const baseSpots = session.court.spotsConfig as AnySpot[];
    return mode === 'validating' ? [LF_SPOT] : baseSpots;
  }, [session, mode]);

  const renderStates = useMemo<Record<string, SpotScore | null>>(() => {
    if (!session) return {};
    const shooter = activeGroupPlayers[activeState?.playerIndex ?? 0];
    return (shooter && scores[shooter.id]) || {};
  }, [session, scores, activeGroupPlayers, activeState]);

  const totals = useMemo<Record<string, number>>(() => {
    const out: Record<string, number> = {};
    Object.entries(scores).forEach(([sessionPlayerId, spotScores]) => {
      out[sessionPlayerId] = Object.values(spotScores).reduce((sum, s) => sum + s.points, 0);
    });
    return out;
  }, [scores]);

  if (loading) {
    return (
      <div
        className="h-screen bg-[#0A1628] flex items-center justify-center"
        style={FULL_HEIGHT_STYLE}
      >
        <div className="text-[rgba(245,241,232,0.55)] font-mono text-sm">Chargement...</div>
      </div>
    );
  }

  if (!session) return null;

  /*
    Replis volontaires : le curseur est toujours une case valide, ces bornes ne
    servent qu'à garantir qu'aucun rendu intermédiaire ne tombe sur `undefined`.
  */
  const currentSpotIndex = Math.min(activeState?.spotIndex ?? 0, Math.max(spotCount - 1, 0));
  const currentPlayerIndex = activeState?.playerIndex ?? 0;
  const currentMakes = activeState?.pendingMakes ?? null;

  const currentSessionPlayer = activeGroupPlayers[currentPlayerIndex] ?? activeGroupPlayers[0];
  const currentSpot = session.court.spotsConfig[currentSpotIndex];
  if (!currentSessionPlayer || !currentSpot) return null;

  const currentPlayer = currentSessionPlayer.player;
  const canUndo = history.length > 0;
  const currentTotal = totals[currentSessionPlayer.id] ?? 0;
  const initials = `${currentPlayer.firstName[0]}${currentPlayer.lastName[0]}`;

  /*
    Case déjà remplie sous le curseur : la saisie va remplacer l'ancien score.
    On le dit clairement, une correction ne doit jamais passer inaperçue.
  */
  const currentCellScore = scores[currentSessionPlayer.id]?.[currentSpot.id];
  const isCorrection = currentCellScore?.makes != null && currentCellScore?.ftMakes != null;
  const activeFinished = isGroupFinished(activeGroup);

  /** Spot terminé par tout le groupe affiché, pour la barre d'avancement. */
  const spotDoneByGroup = (spot: Spot) =>
    activeGroupPlayers.length > 0 && activeGroupPlayers.every((sp) => !isOpen(scores, sp, spot, stopped));

  const handleSpotClick = (num: number) => {
    if (mode !== 'shooting') return;
    const spotIndex = session.court.spotsConfig.findIndex((spot) => spot.num === num);
    if (spotIndex !== -1) handleSelectCell(spotIndex, currentPlayerIndex);
  };

  const hasGroups = groupKeys.length > 1;

  // Joueurs du club qui ne sont pas encore dans la séance.
  const inSession = new Set(session.sessionPlayers.map((sp) => sp.playerId));
  const availablePlayers = (clubPlayers ?? []).filter((p) => !inSession.has(p.id));

  const openAddPlayer = async () => {
    setAddOpen(true);
    setAddError(null);
    setAddGroup(activeGroup);
    if (clubPlayers !== null) return;
    try {
      const res = await fetch('/api/joueurs');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setClubPlayers(await res.json());
    } catch {
      setClubPlayers([]);
      setAddError('Impossible de charger les joueurs (réseau ?).');
    }
  };

  const addPlayer = async (playerId: string) => {
    setAddingId(playerId);
    setAddError(null);
    const ok = await handleAddPlayer(playerId, addGroup ?? activeGroup);
    setAddingId(null);
    if (ok) setAddOpen(false);
    else setAddError("L'ajout a échoué. Vérifiez la connexion et réessayez.");
  };

  // Classement : le groupe affiché seul, ou toute la session.
  const rankingPlayers = rankingScope === 'group' && hasGroups
    ? activeGroupPlayers
    : session.sessionPlayers;

  const rankedPlayers = [...rankingPlayers].sort(
    (a, b) => (totals[b.id] ?? 0) - (totals[a.id] ?? 0)
  );

  return (
    <div
      className="h-screen overflow-hidden select-none bg-gradient-to-br from-[#0A1628] via-[#0d1f38] to-[#0A1628] flex flex-col pt-safe-t pb-safe-b"
      style={FULL_HEIGHT_STYLE}
    >

      {/* ============ HEADER ============ */}
      <header className="shrink-0 px-8 py-4 mobile:px-2.5 mobile:pt-2 mobile:pb-1.5 short:py-1 border-b border-[rgba(0,191,255,0.1)] bg-[rgba(0,191,255,0.02)]">
        <div className="flex items-center gap-6 mobile:gap-2">

          {/* Quitter */}
          <button
            onClick={() => setShowQuitModal(true)}
            className="w-10 h-10 shrink-0 flex items-center justify-center rounded-xl bg-[rgba(239,68,68,0.1)] border border-[rgba(239,68,68,0.25)] text-red-400 hover:bg-[rgba(239,68,68,0.2)] active:scale-90 transition-all"
            aria-label="Quitter la session"
          >
            <X size={20} />
          </button>

          {/* Titre + avancement */}
          <div className="min-w-0 flex-1">
            <h1 className="text-xl mobile:text-sm font-extrabold text-[#F5F1E8] tracking-wide truncate leading-tight">
              SESSION EN COURS
            </h1>
            <p className="font-mono text-[10px] text-[rgba(245,241,232,0.4)] uppercase tracking-widest truncate">
              {hasGroups && <>Groupe {activeGroup} · </>}
              {activeFinished && !isCorrection ? 'Terminé · ' : ''}
              Spot {currentSpotIndex + 1} / {spotCount}
              <span className="mobile:hidden">
                {' '}· Joueur {currentPlayerIndex + 1} / {activeGroupPlayers.length}
              </span>
            </p>
          </div>

          {/* Joueur courant — desktop (en mobile il est collé au pavé de saisie).
              Un appui ouvre le choix du tireur. */}
          <button
            type="button"
            onClick={() => setShowPlayerPicker(true)}
            className="flex mobile:hidden items-center gap-3 px-4 py-2 bg-[rgba(0,191,255,0.08)] rounded-full border border-[rgba(0,191,255,0.15)] shrink-0 hover:border-[#00BFFF] active:scale-95 transition-all"
            aria-label="Changer de tireur"
          >
            {currentPlayer.photo ? (
              <img src={currentPlayer.photo} alt="" className="w-8 h-8 rounded-full object-cover ring-2 ring-[#00BFFF]" />
            ) : (
              <div
                className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold text-[#0A1628] ring-2 ring-[#00BFFF]"
                style={{ backgroundColor: currentPlayer.avatar }}
              >
                {initials}
              </div>
            )}
            <span className="text-base font-bold text-[#F5F1E8]">
              {currentPlayer.firstName}
            </span>
            <ChevronDown size={16} className="text-[#00BFFF] -ml-1" />
          </button>

          {/* Score en direct — ouvre la popup de classement */}
          <button
            onClick={() => setShowRanking(true)}
            className="flex mobile:hidden shrink-0 items-center gap-2 h-10 px-4 rounded-xl bg-[rgba(0,191,255,0.1)] border border-[rgba(0,191,255,0.25)] text-[#00BFFF] text-sm font-bold hover:bg-[rgba(0,191,255,0.2)] active:scale-90 transition-all"
            aria-label="Afficher le score en direct"
          >
            <Trophy size={16} className="shrink-0" />
            <span>Score live</span>
          </button>

          {/* État d'envoi.
              Visible seulement quand il y a quelque chose à signaler : une
              saisie pas encore confirmée, ou la connexion tombée. Tant que ce
              badge est affiché, il ne faut pas fermer l'onglet. */}
          {(!isOnline || pendingSaves > 0) && (
            <div
              className={`shrink-0 flex items-center gap-1.5 h-10 px-3 mobile:px-2 rounded-xl border text-xs font-bold ${
                isOnline
                  ? 'bg-[rgba(255,180,0,0.12)] border-[rgba(255,180,0,0.3)] text-[#FFB400]'
                  : 'bg-[rgba(239,68,68,0.12)] border-[rgba(239,68,68,0.3)] text-red-400'
              }`}
              title={
                isOnline
                  ? `${pendingSaves} saisie(s) en cours d'envoi`
                  : 'Hors ligne — les saisies sont gardées et envoyées au retour du réseau'
              }
            >
              {isOnline ? (
                <RefreshCw size={14} className="shrink-0 animate-spin" />
              ) : (
                <CloudOff size={14} className="shrink-0" />
              )}
              <span className="mobile:hidden">
                {isOnline ? 'Envoi' : 'Hors ligne'}
              </span>
              {pendingSaves > 0 && <span className="font-mono">{pendingSaves}</span>}
            </div>
          )}

          {/* Tous les spots sont saisis : accès direct aux résultats */}
          {allFinished && (
            <button
              onClick={handleFinish}
              className="shrink-0 flex items-center gap-1.5 h-10 px-4 mobile:px-3 rounded-xl bg-[#22C55E] text-[#0A1628] text-sm mobile:text-xs font-extrabold active:scale-90 transition-all"
              aria-label="Voir les résultats"
            >
              <Flag size={16} className="shrink-0" />
              <span>Résultats</span>
            </button>
          )}

          {/* Annuler */}
          <button
            onClick={handleUndo}
            disabled={!canUndo}
            className={`shrink-0 flex items-center gap-1.5 h-10 px-4 mobile:px-3 rounded-xl text-sm mobile:text-xs font-bold transition-all ${
              canUndo
                ? 'bg-[rgba(255,180,0,0.15)] border border-[rgba(255,180,0,0.35)] text-[#FFB400] hover:bg-[rgba(255,180,0,0.25)] active:scale-90'
                : 'bg-[rgba(245,241,232,0.04)] border border-[rgba(245,241,232,0.08)] text-[rgba(245,241,232,0.25)] cursor-not-allowed'
            }`}
            aria-label="Annuler la dernière saisie"
          >
            <Undo2 size={16} className="shrink-0" />
            <span>Retour</span>
          </button>
        </div>

        {/* Onglets de groupe.
            Un seul téléphone posé au milieu du terrain sert tous les paniers :
            on tape l'onglet du groupe qui se présente, et sa rotation reprend
            où elle s'était arrêtée. Masqués quand il n'y a qu'un groupe. */}
        {hasGroups && (
          <div className="mt-3 mobile:mt-1.5 short:mt-1 flex items-stretch gap-1.5 mobile:gap-1">
            {groupKeys.map((key) => {
              const state = groupStates[key];
              const players = playersByGroup[key] ?? [];
              const finished = isGroupFinished(key);
              const shooter = players[state?.playerIndex ?? 0]?.player;
              const isActive = key === activeGroup;

              return (
                <button
                  key={key}
                  onClick={() => handleSelectGroup(key)}
                  aria-current={isActive ? 'true' : undefined}
                  className={`flex-1 min-w-0 flex items-center gap-2 mobile:gap-1.5 px-2.5 mobile:px-1.5 py-2 mobile:py-1.5 rounded-xl border transition-all ${
                    isActive
                      ? 'bg-[rgba(0,191,255,0.18)] border-[#00BFFF] shadow-[0_0_16px_rgba(0,191,255,0.25)]'
                      : finished
                      ? 'bg-[rgba(34,197,94,0.06)] border-[rgba(34,197,94,0.2)] active:scale-95'
                      : 'bg-[rgba(0,191,255,0.04)] border-[rgba(0,191,255,0.15)] active:scale-95'
                  }`}
                >
                  <span
                    className={`w-6 h-6 mobile:w-5 mobile:h-5 shrink-0 rounded-lg flex items-center justify-center text-xs mobile:text-[10px] font-extrabold ${
                      isActive
                        ? 'bg-[#00BFFF] text-[#0A1628]'
                        : finished
                        ? 'bg-[rgba(34,197,94,0.18)] text-[#22C55E]'
                        : 'bg-[rgba(0,191,255,0.15)] text-[#00BFFF]'
                    }`}
                  >
                    {key}
                  </span>
                  <span className="min-w-0 flex-1 text-left leading-tight">
                    <span
                      className={`block text-xs mobile:text-[11px] font-bold truncate ${
                        finished ? 'text-[#22C55E]' : 'text-[#F5F1E8]'
                      }`}
                    >
                      {finished ? 'Terminé' : shooter?.firstName ?? '—'}
                    </span>
                    <span className="block font-mono text-[9px] text-[rgba(245,241,232,0.4)] truncate mobile:hidden">
                      {finished ? 'Corriger' : `Spot ${(state?.spotIndex ?? 0) + 1}/${spotCount}`}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Avancement — segments proportionnels, lisibles à toutes les tailles */}
        <div className="mt-3 mobile:mt-1.5 short:mt-1 flex items-center gap-1.5 mobile:gap-[3px]">
          {session.court.spotsConfig.map((spot, idx) => (
            <div
              key={spot.id}
              className={`flex-1 h-1.5 mobile:h-1 rounded-full transition-all ${
                idx === currentSpotIndex
                  ? isCorrection
                    ? 'bg-[#FFB400] shadow-[0_0_8px_rgba(255,180,0,0.7)]'
                    : 'bg-[#00BFFF] shadow-[0_0_8px_rgba(0,191,255,0.7)]'
                  : spotDoneByGroup(spot)
                  ? 'bg-[#00BFFF]'
                  : 'bg-[rgba(0,191,255,0.15)]'
              }`}
            />
          ))}
        </div>
      </header>

      {/* ============ CORPS ============ */}
      <main className="flex-1 min-h-0 flex gap-8 px-8 py-6 mobile:flex-col mobile:gap-0 mobile:p-0 short:flex-row short:gap-2 short:p-2">

        {/* ---- Terrain : occupe toute la hauteur restante ---- */}
        <div className="flex-[1.4] min-h-0 flex items-center justify-center mobile:flex-1 mobile:px-2 mobile:py-2 short:flex-[1.2] short:p-0">
          <Court
            spots={spotsToRender}
            theme="hardwood"
            mode={mode}
            currentNum={currentSpot.num}
            renderStates={renderStates}
            showLabels={false}
            showSpotNumbers={true}
            spotScale={spotScale}
            onSpotClick={mode === 'shooting' ? handleSpotClick : undefined}
          />
        </div>

        {/* ---- Panneau de saisie ---- */}
        <div className="flex-1 max-w-[420px] min-w-[300px] min-h-0 flex flex-col gap-5 mobile:flex-none mobile:shrink-0 mobile:max-w-none mobile:min-w-0 mobile:gap-2 mobile:px-2.5 mobile:pb-2.5 short:flex-1 short:max-w-[46%] short:gap-1.5 short:px-0 short:pb-0">

          {/* Contexte mobile : joueur · spot · total.
              Collé au pavé pour rester dans le champ de vision au moment de saisir. */}
          <div className="hidden mobile:flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setShowPlayerPicker(true)}
              className="flex items-center gap-1.5 px-2 py-1.5 bg-[rgba(0,191,255,0.08)] rounded-xl border border-[rgba(0,191,255,0.25)] min-w-0 active:scale-95 transition-transform"
              aria-label="Changer de tireur"
            >
              {currentPlayer.photo ? (
                <img src={currentPlayer.photo} alt="" className="w-7 h-7 shrink-0 rounded-full object-cover ring-2 ring-[#00BFFF]" />
              ) : (
                <div
                  className="w-7 h-7 shrink-0 rounded-full flex items-center justify-center text-[10px] font-bold text-[#0A1628] ring-2 ring-[#00BFFF]"
                  style={{ backgroundColor: currentPlayer.avatar }}
                >
                  {initials}
                </div>
              )}
              <span className="text-[13px] font-bold text-[#F5F1E8] truncate max-w-[84px]">
                {currentPlayer.firstName}
              </span>
              <ChevronDown size={14} className="shrink-0 text-[#00BFFF]" />
            </button>

            <div className="flex-1 min-w-0 text-right">
              <div className={`font-mono text-[10px] uppercase tracking-[0.14em] leading-tight truncate ${
                isCorrection ? 'text-[#FFB400] font-bold' : 'text-[rgba(245,241,232,0.45)]'
              }`}>
                {isCorrection
                  ? `Correction · avant ${currentCellScore.points} pts`
                  : mode === 'validating' ? 'Lancers francs' : currentSpot.sub}
              </div>
              <div className="text-sm font-extrabold text-[#F5F1E8] leading-tight truncate">
                {mode === 'validating' ? `${currentMakes} / 10` : currentSpot.label}
              </div>
            </div>

            <button
              onClick={() => setShowRanking(true)}
              className="shrink-0 flex items-center gap-1.5 h-10 px-2.5 rounded-xl bg-[rgba(0,191,255,0.1)] border border-[rgba(0,191,255,0.25)] active:scale-90 transition-transform"
              aria-label="Afficher le classement"
            >
              <Trophy size={14} className="text-[#00BFFF]" />
              <span className="font-mono text-base font-extrabold text-[#00BFFF] leading-none">{currentTotal}</span>
            </button>
          </div>

          {/* Carte spot — desktop */}
          <div className="block mobile:hidden relative overflow-hidden rounded-2xl bg-gradient-to-br from-[rgba(0,191,255,0.12)] to-[rgba(0,191,255,0.04)] border border-[rgba(0,191,255,0.2)] p-6 shrink-0">
            <div className="absolute top-0 right-0 w-32 h-32 bg-[#00BFFF] opacity-5 blur-3xl rounded-full" />
            <div className="relative">
              <div className="font-mono text-[10px] text-[rgba(245,241,232,0.4)] uppercase tracking-[0.2em] mb-2">
                {mode === 'validating' ? 'Validation · Lancers Francs' : currentSpot.sub}
              </div>
              {isCorrection && (
                <div className="inline-flex items-center gap-1.5 mb-2 px-2 py-1 rounded-md bg-[rgba(255,180,0,0.12)] border border-[rgba(255,180,0,0.3)] font-mono text-[10px] font-bold uppercase tracking-wider text-[#FFB400]">
                  <Pencil size={11} />
                  Correction · avant {currentCellScore.makes}/10 × {currentCellScore.ftMakes} = {currentCellScore.points} pts
                </div>
              )}
              <div className="text-3xl font-extrabold text-[#F5F1E8] tracking-tight">
                {mode === 'validating' ? `${currentMakes} / 10` : currentSpot.label}
              </div>
            </div>
          </div>

          {/* Pavé : paniers réussis */}
          {mode === 'shooting' && (
            <div className="flex-1 min-h-0 rounded-2xl bg-[rgba(0,191,255,0.04)] border border-[rgba(0,191,255,0.15)] p-6 flex flex-col mobile:flex-none mobile:shrink-0 mobile:p-2">
              <div className="block mobile:hidden font-mono text-[10px] text-[rgba(245,241,232,0.4)] uppercase tracking-[0.2em] mb-4 shrink-0">
                Paniers Réussis
              </div>
              <div className="grid grid-cols-5 gap-2.5 flex-1 content-center mobile:flex-none mobile:gap-1.5">
                {Array.from({ length: 10 }, (_, i) => (
                  <button
                    key={i}
                    type="button"
                    onClick={() => handleMakes(i)}
                    className="aspect-square mobile:aspect-auto mobile:h-[clamp(46px,8.6dvh,74px)] rounded-xl bg-[rgba(0,191,255,0.06)] border border-[rgba(0,191,255,0.15)] text-[#F5F1E8] font-bold text-xl hover:bg-[rgba(0,191,255,0.15)] hover:border-[#00BFFF] active:scale-90 active:bg-[rgba(0,191,255,0.25)] transition-transform"
                  >
                    {i}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => handleMakes(10)}
                  className="col-span-5 py-4 mobile:py-0 mobile:h-[clamp(48px,8.4dvh,72px)] rounded-xl bg-[#00BFFF] text-[#0A1628] font-extrabold text-2xl hover:shadow-[0_0_40px_rgba(0,191,255,0.4)] active:scale-[0.97] transition-transform"
                >
                  10
                </button>
              </div>
            </div>
          )}

          {/* Pavé : multiplicateur lancers francs */}
          {mode === 'validating' && (
            <div className="flex-1 min-h-0 rounded-2xl bg-[rgba(0,191,255,0.04)] border border-[rgba(0,191,255,0.15)] p-6 flex flex-col mobile:flex-none mobile:shrink-0 mobile:p-2">
              <div className="block mobile:hidden font-mono text-[10px] text-[rgba(245,241,232,0.4)] uppercase tracking-[0.2em] mb-4 shrink-0">
                Multiplicateur
              </div>
              <div className="grid grid-cols-3 gap-4 flex-1 content-center mobile:flex-none mobile:gap-1.5">
                {[0, 1, 2].map((ft) => (
                  <button
                    key={ft}
                    type="button"
                    onClick={() => handleFt(ft)}
                    className="aspect-square mobile:aspect-auto mobile:h-[clamp(96px,18dvh,190px)] rounded-xl bg-[rgba(0,191,255,0.06)] border border-[rgba(0,191,255,0.15)] hover:bg-[rgba(0,191,255,0.15)] hover:border-[#00BFFF] active:scale-95 active:bg-[rgba(0,191,255,0.25)] transition-transform flex flex-col items-center justify-center"
                  >
                    <div className="text-5xl mobile:text-4xl font-extrabold text-[#F5F1E8] leading-none">
                      {ft}<span className="text-2xl mobile:text-xl opacity-40">/2</span>
                    </div>
                    <div className="font-mono text-xs text-[rgba(245,241,232,0.4)] mt-3 mobile:mt-2">×{ft}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Classement — panneau permanent en desktop */}
          <div className="flex mobile:hidden shrink-0 max-h-[280px] rounded-2xl bg-[rgba(0,191,255,0.04)] border border-[rgba(0,191,255,0.15)] p-5 flex-col">
            <div className="flex items-center justify-between gap-2 mb-3 shrink-0">
              <div className="font-mono text-[10px] text-[rgba(245,241,232,0.4)] uppercase tracking-[0.2em]">
                Classement
              </div>
              {hasGroups && (
                <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[rgba(0,191,255,0.06)] border border-[rgba(0,191,255,0.12)]">
                  {([
                    { key: 'group', label: `Groupe ${activeGroup}` },
                    { key: 'all', label: 'Général' },
                  ] as const).map(({ key, label }) => (
                    <button
                      key={key}
                      onClick={() => setRankingScope(key)}
                      className={`px-2.5 py-1 rounded-md font-mono text-[10px] uppercase tracking-wider transition-all ${
                        rankingScope === key
                          ? 'bg-[#00BFFF] text-[#0A1628] font-bold'
                          : 'text-[rgba(245,241,232,0.5)] hover:text-[#F5F1E8]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="space-y-1.5 scroll-area pr-1">
              {rankedPlayers.map((sp, idx) => {
                const isActive = sp.id === currentSessionPlayer.id;
                return (
                  <div
                    key={sp.id}
                    className={`flex items-center gap-2 px-3 py-2 rounded-lg transition-all ${
                      isActive
                        ? 'bg-[rgba(0,191,255,0.15)] border border-[rgba(0,191,255,0.3)]'
                        : 'bg-[rgba(0,191,255,0.02)] border border-transparent'
                    }`}
                  >
                    <span className="font-mono text-[11px] font-bold text-[rgba(245,241,232,0.3)] w-4 shrink-0">
                      {idx + 1}
                    </span>
                    <span className={`flex-1 min-w-0 text-sm font-bold truncate ${isActive ? 'text-[#00BFFF]' : 'text-[rgba(245,241,232,0.7)]'}`}>
                      {sp.player.firstName}
                    </span>
                    {hasGroups && rankingScope === 'all' && (
                      <span className="font-mono text-[9px] text-[rgba(245,241,232,0.35)] shrink-0">
                        {groupOf(sp)}
                      </span>
                    )}
                    <span className="font-mono text-lg font-extrabold text-[#00BFFF] ml-1 shrink-0">{totals[sp.id] ?? 0}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </main>

      {/* ============ SCORE EN DIRECT ============
          Modale centrée en desktop, feuille glissante en mobile. */}
      {showRanking && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 mobile:items-end mobile:p-0"
          onClick={() => setShowRanking(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Score en direct"
        >
          <div
            className="w-full max-w-md bg-[#0d1f38] border border-[rgba(0,191,255,0.25)] rounded-2xl max-h-[85dvh] flex flex-col overflow-hidden animate-in fade-in slide-in-from-bottom-4 duration-200 mobile:max-w-none mobile:max-h-[75dvh] mobile:rounded-2xl mobile:rounded-b-none mobile:rounded-t-3xl mobile:border-x-0 mobile:border-b-0 mobile:pb-safe-b"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 flex items-center justify-between px-5 pt-4 pb-3 border-b border-[rgba(0,191,255,0.12)]">
              <div className="flex items-center gap-2 min-w-0">
                <Trophy size={18} className="text-[#00BFFF] shrink-0" />
                <h2 className="text-base font-bold text-[#F5F1E8] truncate">Score en direct</h2>
                <span className="shrink-0 flex items-center gap-1 ml-1 px-2 py-0.5 rounded-full bg-[rgba(0,191,255,0.12)] font-mono text-[9px] uppercase tracking-[0.18em] text-[#00BFFF]">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#00BFFF] animate-pulse" />
                  Live
                </span>
              </div>
              <button
                onClick={() => setShowRanking(false)}
                className="w-9 h-9 shrink-0 flex items-center justify-center rounded-lg bg-[rgba(245,241,232,0.06)] text-[rgba(245,241,232,0.6)] hover:bg-[rgba(245,241,232,0.12)] active:scale-90 transition-all"
                aria-label="Fermer le score"
              >
                <ChevronDown size={20} className="mobile:block hidden" />
                <X size={18} className="block mobile:hidden" />
              </button>
            </div>

            <div className="shrink-0 flex items-center justify-between gap-2 px-5 py-2 border-b border-[rgba(0,191,255,0.08)]">
              <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-[rgba(245,241,232,0.4)] truncate">
                {hasGroups && <>Groupe {activeGroup} · </>}
                Spot {currentSpotIndex + 1} / {spotCount}
              </span>
              {hasGroups && (
                <div className="flex items-center gap-1 p-0.5 shrink-0 rounded-lg bg-[rgba(0,191,255,0.06)] border border-[rgba(0,191,255,0.12)]">
                  {([
                    { key: 'group', label: `Groupe ${activeGroup}` },
                    { key: 'all', label: 'Général' },
                  ] as const).map(({ key, label }) => (
                    <button
                      key={key}
                      onClick={() => setRankingScope(key)}
                      className={`px-2.5 py-1 rounded-md font-mono text-[10px] uppercase tracking-wider transition-all active:scale-95 ${
                        rankingScope === key
                          ? 'bg-[#00BFFF] text-[#0A1628] font-bold'
                          : 'text-[rgba(245,241,232,0.5)] '
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex-1 min-h-0 scroll-area px-4 py-3 space-y-2">
              {rankedPlayers.map((sp, idx) => {
                const isActive = sp.id === currentSessionPlayer.id;
                return (
                  <div
                    key={sp.id}
                    className={`flex items-center gap-3 px-3 py-2.5 rounded-xl ${
                      isActive
                        ? 'bg-[rgba(0,191,255,0.15)] border border-[rgba(0,191,255,0.35)]'
                        : 'bg-[rgba(0,191,255,0.04)] border border-[rgba(0,191,255,0.1)]'
                    }`}
                  >
                    <span className={`font-mono text-sm font-extrabold w-6 shrink-0 ${
                      idx === 0
                        ? 'text-[#FFD700]'
                        : idx === 1
                        ? 'text-[#C0C0C0]'
                        : idx === 2
                        ? 'text-[#CD7F32]'
                        : 'text-[rgba(245,241,232,0.35)]'
                    }`}>
                      {idx + 1}
                    </span>
                    {sp.player.photo ? (
                      <img src={sp.player.photo} alt="" className="w-8 h-8 shrink-0 rounded-full object-cover" />
                    ) : (
                      <div
                        className="w-8 h-8 shrink-0 rounded-full flex items-center justify-center text-[10px] font-bold text-[#0A1628]"
                        style={{ backgroundColor: sp.player.avatar }}
                      >
                        {sp.player.firstName[0]}{sp.player.lastName[0]}
                      </div>
                    )}
                    <span className={`flex-1 min-w-0 text-sm font-bold truncate ${isActive ? 'text-[#00BFFF]' : 'text-[#F5F1E8]'}`}>
                      {sp.player.firstName} {sp.player.lastName}
                    </span>
                    {hasGroups && rankingScope === 'all' && (
                      <span className="shrink-0 w-5 h-5 rounded-md bg-[rgba(0,191,255,0.12)] font-mono text-[9px] font-bold text-[#00BFFF] flex items-center justify-center">
                        {groupOf(sp)}
                      </span>
                    )}
                    <span className="font-mono text-lg font-extrabold text-[#00BFFF] shrink-0">{totals[sp.id] ?? 0}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* ============ CHOIX DU TIREUR ============
          Feuille glissante en mobile, modale en desktop. L'ordre de passage
          tiré au sort reste la règle ; ceci sert quand le terrain ne la suit
          pas : un joueur absent, un autre qui passe avant son tour. */}
      {showPlayerPicker && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 mobile:items-end mobile:p-0"
          onClick={() => { setShowPlayerPicker(false); setConfirmStopId(null); }}
          role="dialog"
          aria-modal="true"
          aria-label="Choisir le tireur"
        >
          <div
            className="w-full max-w-md bg-[#0d1f38] border border-[rgba(0,191,255,0.25)] rounded-2xl max-h-[85dvh] flex flex-col overflow-hidden animate-in fade-in slide-in-from-bottom-4 duration-200 mobile:max-w-none mobile:max-h-[80dvh] mobile:rounded-b-none mobile:rounded-t-3xl mobile:border-x-0 mobile:border-b-0 mobile:pb-safe-b"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 flex items-center justify-between gap-3 px-5 pt-4 pb-3 border-b border-[rgba(0,191,255,0.12)]">
              <div className="min-w-0">
                <h2 className="text-base font-bold text-[#F5F1E8] truncate">Qui tire ?</h2>
                <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-[rgba(245,241,232,0.5)] truncate">
                  {hasGroups && <>Groupe {activeGroup} · </>}
                  Spot {currentSpotIndex + 1} · {currentSpot.label} {currentSpot.sub}
                </p>
              </div>
              <button
                onClick={() => { setShowPlayerPicker(false); setConfirmStopId(null); }}
                className="w-9 h-9 shrink-0 flex items-center justify-center rounded-lg bg-[rgba(245,241,232,0.06)] text-[rgba(245,241,232,0.6)] hover:bg-[rgba(245,241,232,0.12)] active:scale-90 transition-all"
                aria-label="Fermer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 min-h-0 scroll-area px-4 py-3 space-y-2">
              {activeGroupPlayers.map((sp, idx) => {
                const isCurrent = idx === currentPlayerIndex;
                const atSpot = scores[sp.id]?.[currentSpot.id];
                const doneHere = isFilled(scores, sp, currentSpot);
                const doneCount = session.court.spotsConfig.filter((spot) => isFilled(scores, sp, spot)).length;
                const isStopped = stopped.has(sp.id);

                // Arrêter un joueur se confirme : un appui de travers au bord
                // du terrain ne doit pas le sortir de la séance.
                /*
                  Deux façons de sortir un joueur, confirmées : un appui de
                  travers au bord du terrain ne doit pas le faire disparaître.
                  - Arrêter : blessé, parti. Ses spots tirés comptent.
                  - Retirer : absent. Il disparaît de la séance, ses spots aussi.
                */
                if (confirmStopId === sp.id) {
                  const canRemove = session.sessionPlayers.length > 1;
                  return (
                    <div
                      key={sp.id}
                      className="w-full px-3 py-3 rounded-xl border border-[rgba(239,68,68,0.4)] bg-[rgba(239,68,68,0.08)]"
                    >
                      <p className="text-sm font-bold text-[#F5F1E8]">
                        {doneCount === 0
                          ? `Retirer ${sp.player.firstName} de la séance ?`
                          : `${sp.player.firstName} quitte la séance ?`}
                      </p>
                      <p className="text-xs text-[rgba(245,241,232,0.6)] mt-0.5">
                        {doneCount === 0
                          ? "Il n'a encore rien tiré : il disparaît simplement de la séance."
                          : `Arrêter garde ses ${doneCount} spots tirés. Retirer efface tout, comme s'il n'était pas venu.`}
                      </p>
                      <div className="flex gap-2 mt-3">
                        <button
                          type="button"
                          onClick={() => setConfirmStopId(null)}
                          className="flex-1 py-2.5 rounded-lg bg-[rgba(245,241,232,0.08)] text-[#F5F1E8] text-sm font-bold active:scale-95 transition-all"
                        >
                          Annuler
                        </button>
                        {doneCount > 0 && (
                          <button
                            type="button"
                            onClick={() => handleToggleStop(sp.id)}
                            className="flex-1 py-2.5 rounded-lg bg-[#FFB400] text-[#0A1628] text-sm font-bold active:scale-95 transition-all"
                          >
                            Arrêter
                          </button>
                        )}
                        {canRemove && (
                          <button
                            type="button"
                            onClick={() => handleRemovePlayer(sp.id)}
                            className="flex-1 py-2.5 rounded-lg bg-red-500 text-white text-sm font-bold active:scale-95 transition-all"
                          >
                            Retirer
                          </button>
                        )}
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={sp.id}
                    className={`w-full flex items-stretch rounded-xl border overflow-hidden transition-all ${
                      isCurrent
                        ? 'bg-[rgba(0,191,255,0.15)] border-[#00BFFF]'
                        : isStopped
                        ? 'bg-[rgba(245,241,232,0.02)] border-[rgba(245,241,232,0.08)]'
                        : 'bg-[rgba(0,191,255,0.04)] border-[rgba(0,191,255,0.12)] hover:border-[rgba(0,191,255,0.4)]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        handleSelectCell(currentSpotIndex, idx);
                        setShowPlayerPicker(false);
                      }}
                      className={`flex-1 min-w-0 flex items-center gap-3 px-3 py-3 text-left active:scale-[0.98] transition-all ${
                        isStopped ? 'opacity-55' : ''
                      }`}
                    >
                      <span className="font-mono text-xs font-bold text-[rgba(245,241,232,0.45)] w-4 shrink-0">
                        {idx + 1}
                      </span>
                      {sp.player.photo ? (
                        <img src={sp.player.photo} alt="" className="w-9 h-9 shrink-0 rounded-full object-cover" />
                      ) : (
                        <div
                          className="w-9 h-9 shrink-0 rounded-full flex items-center justify-center text-[11px] font-bold text-[#0A1628]"
                          style={{ backgroundColor: sp.player.avatar }}
                        >
                          {sp.player.firstName[0]}{sp.player.lastName[0]}
                        </div>
                      )}
                      <span className="flex-1 min-w-0">
                        <span className={`block text-sm font-bold truncate ${isCurrent ? 'text-[#00BFFF]' : 'text-[#F5F1E8]'}`}>
                          {sp.player.firstName} {sp.player.lastName}
                        </span>
                        <span className="block font-mono text-[10px] text-[rgba(245,241,232,0.5)]">
                          {doneCount}/{spotCount} spots · {totals[sp.id] ?? 0} pts
                        </span>
                      </span>
                      {doneHere && atSpot ? (
                        <span className="shrink-0 flex items-center gap-1 px-2 py-1 rounded-lg bg-[rgba(34,197,94,0.12)] font-mono text-xs font-bold text-[#22C55E]">
                          <Check size={12} />
                          {atSpot.points} pts
                        </span>
                      ) : isStopped ? (
                        <span className="shrink-0 px-2 py-1 rounded-lg bg-[rgba(239,68,68,0.12)] font-mono text-[10px] font-bold uppercase tracking-wider text-red-400">
                          Arrêté
                        </span>
                      ) : (
                        <span className="shrink-0 px-2 py-1 rounded-lg bg-[rgba(0,191,255,0.1)] font-mono text-[10px] font-bold uppercase tracking-wider text-[#00BFFF]">
                          {isCurrent ? 'En cours' : 'À tirer'}
                        </span>
                      )}
                    </button>

                    {/* Arrêter le joueur (blessure, départ) ou le faire reprendre */}
                    <button
                      type="button"
                      onClick={() => (isStopped ? handleToggleStop(sp.id) : setConfirmStopId(sp.id))}
                      title={isStopped ? 'Remettre dans la rotation' : 'Arrêter (blessé) ou retirer (absent)'}
                      className={`shrink-0 w-14 flex flex-col items-center justify-center gap-0.5 border-l text-[9px] font-bold uppercase tracking-wide active:scale-95 transition-all ${
                        isStopped
                          ? 'border-[rgba(34,197,94,0.2)] text-[#22C55E] hover:bg-[rgba(34,197,94,0.08)]'
                          : 'border-[rgba(245,241,232,0.08)] text-[rgba(245,241,232,0.5)] hover:text-red-400 hover:bg-[rgba(239,68,68,0.08)]'
                      }`}
                      aria-label={isStopped
                        ? `Faire reprendre ${sp.player.firstName}`
                        : `Arrêter ${sp.player.firstName} pour cette séance`}
                    >
                      {isStopped ? <Play size={16} /> : <UserX size={16} />}
                      <span>{isStopped ? 'Reprendre' : 'Sortir'}</span>
                    </button>
                  </div>
                );
              })}
            </div>

            {/* ---- Ajouter un joueur en cours de séance ---- */}
            <div className="shrink-0 px-4 py-3 border-t border-[rgba(0,191,255,0.12)]">
              {!addOpen ? (
                <button
                  type="button"
                  onClick={openAddPlayer}
                  className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl border border-dashed border-[rgba(0,191,255,0.35)] text-[#00BFFF] text-sm font-bold hover:bg-[rgba(0,191,255,0.06)] active:scale-[0.98] transition-all"
                >
                  <UserPlus size={16} />
                  <span>Ajouter un joueur</span>
                </button>
              ) : (
                <div>
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-[rgba(245,241,232,0.6)]">
                      Ajouter{hasGroups ? ' dans le groupe' : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => setAddOpen(false)}
                      className="text-xs font-bold text-[rgba(245,241,232,0.6)] px-2 py-1"
                    >
                      Fermer
                    </button>
                  </div>
                  {hasGroups && (
                    <div className="flex gap-1.5 mb-2">
                      {groupKeys.map((key) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setAddGroup(key)}
                          className={`flex-1 py-1.5 rounded-lg text-xs font-extrabold transition-all ${
                            (addGroup ?? activeGroup) === key
                              ? 'bg-[#00BFFF] text-[#0A1628]'
                              : 'bg-[rgba(0,191,255,0.08)] text-[#00BFFF]'
                          }`}
                        >
                          {key}
                        </button>
                      ))}
                    </div>
                  )}
                  {addError && <p className="text-xs text-red-400 mb-2">{addError}</p>}
                  <div className="max-h-[30dvh] scroll-area space-y-1.5">
                    {clubPlayers === null ? (
                      <p className="text-xs text-[rgba(245,241,232,0.5)] py-2 text-center">Chargement…</p>
                    ) : availablePlayers.length === 0 ? (
                      <p className="text-xs text-[rgba(245,241,232,0.5)] py-2 text-center">
                        Tous les joueurs du club sont déjà dans la séance.
                      </p>
                    ) : (
                      availablePlayers.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          disabled={addingId !== null}
                          onClick={() => addPlayer(p.id)}
                          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg bg-[rgba(0,191,255,0.04)] border border-[rgba(0,191,255,0.12)] text-left disabled:opacity-50 active:scale-[0.98] transition-all"
                        >
                          {p.photo ? (
                            <img src={p.photo} alt="" className="w-7 h-7 shrink-0 rounded-full object-cover" />
                          ) : (
                            <div
                              className="w-7 h-7 shrink-0 rounded-full flex items-center justify-center text-[10px] font-bold text-[#0A1628]"
                              style={{ backgroundColor: p.avatar }}
                            >
                              {p.firstName[0]}{p.lastName[0]}
                            </div>
                          )}
                          <span className="flex-1 min-w-0 text-sm font-bold text-[#F5F1E8] truncate">
                            {p.firstName} {p.lastName}
                          </span>
                          {addingId === p.id ? (
                            <RefreshCw size={14} className="shrink-0 animate-spin text-[#00BFFF]" />
                          ) : (
                            <UserPlus size={14} className="shrink-0 text-[#00BFFF]" />
                          )}
                        </button>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            <p className="shrink-0 px-5 py-3 border-t border-[rgba(0,191,255,0.08)] text-xs text-[rgba(245,241,232,0.6)] leading-relaxed">
              <Pencil size={12} className="inline -mt-0.5 mr-1 text-[#FFB400]" />
              Pour corriger une erreur, choisissez le joueur, puis touchez le spot sur le terrain.
              Un joueur absent, blessé ou parti ? « Sortir ».
            </p>
          </div>
        </div>
      )}

      {/* ============ FIN DE SÉANCE ============ */}
      {showFinishModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true">
          <div className="bg-[#0A1628] border border-[rgba(34,197,94,0.35)] rounded-2xl w-full max-w-md overflow-hidden">
            <div className="px-6 py-6 mobile:px-4 text-center">
              <div className="w-14 h-14 mx-auto mb-3 rounded-full bg-[rgba(34,197,94,0.15)] flex items-center justify-center">
                <Flag size={26} className="text-[#22C55E]" />
              </div>
              <h2 className="text-xl font-bold text-[#F5F1E8]">Plus aucun spot à tirer</h2>
              <p className="text-sm text-[rgba(245,241,232,0.6)] mt-1">
                Une erreur à corriger avant de clôturer ? Vous pouvez encore revenir sur n&apos;importe quel spot.
              </p>
            </div>
            <div className="flex gap-3 px-6 py-4 mobile:px-4 bg-[rgba(245,241,232,0.02)] border-t border-[rgba(245,241,232,0.05)]">
              <button
                onClick={() => setShowFinishModal(false)}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-[rgba(245,241,232,0.08)] text-[#F5F1E8] rounded-xl font-bold text-sm hover:bg-[rgba(245,241,232,0.15)] active:scale-95 transition-all"
              >
                <Pencil size={15} />
                <span>Corriger</span>
              </button>
              <button
                onClick={handleFinish}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-[#22C55E] text-[#0A1628] rounded-xl font-extrabold text-sm active:scale-95 transition-all"
              >
                <Trophy size={16} />
                <span>Résultats</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ============ MODAL QUITTER ============ */}
      {showQuitModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-[#0A1628] border border-red-500/30 rounded-2xl w-full max-w-md overflow-hidden max-h-[85dvh] flex flex-col">
            <div className="shrink-0 px-6 py-5 mobile:px-4 mobile:py-4 border-b border-red-500/20 bg-gradient-to-r from-red-500/10 to-transparent">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 mobile:w-10 mobile:h-10 rounded-full bg-red-500/20 flex items-center justify-center shrink-0">
                  <X size={22} className="text-red-400" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-xl mobile:text-lg font-bold text-[#F5F1E8]">
                    Quitter la session ?
                  </h2>
                  <p className="text-sm mobile:text-xs text-[rgba(245,241,232,0.55)] mt-0.5">
                    Vous pourrez la reprendre plus tard
                  </p>
                </div>
              </div>
            </div>

            <div className="scroll-area p-6 mobile:p-4">
              <p className="text-sm text-[#F5F1E8]">
                Vous êtes sur le point de quitter la session en cours. Tout ce qui a été saisi est sauvegardé : vous la retrouverez dans la liste des sessions, en cours, et elle reprendra exactement où vous l&apos;avez laissée.
              </p>
              {/* Séance écourtée (blessure, fin d'entraînement) : on clôture
                  avec ce qui a été tiré, sans attendre les spots manquants. */}
              {!allFinished && (
                <button
                  onClick={handleFinish}
                  className="mt-4 w-full flex items-center justify-center gap-2 px-4 py-3 rounded-xl border border-[rgba(34,197,94,0.35)] bg-[rgba(34,197,94,0.08)] text-[#22C55E] font-bold text-sm active:scale-95 transition-all"
                >
                  <Flag size={16} />
                  <span>Terminer la séance maintenant</span>
                </button>
              )}
              {!allFinished && (
                <p className="mt-2 text-xs text-center text-[rgba(245,241,232,0.5)]">
                  Les spots non tirés ne compteront pas.
                </p>
              )}
            </div>

            <div className="shrink-0 flex gap-3 px-6 py-4 mobile:px-4 bg-[rgba(245,241,232,0.02)] border-t border-[rgba(245,241,232,0.05)]">
              <button
                onClick={() => setShowQuitModal(false)}
                className="flex-1 px-4 py-3 bg-[rgba(245,241,232,0.08)] text-[#F5F1E8] rounded-xl font-bold text-sm hover:bg-[rgba(245,241,232,0.15)] active:scale-95 transition-all"
              >
                Annuler
              </button>
              <button
                onClick={handleQuitConfirm}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-red-500 text-white rounded-xl font-bold text-sm hover:bg-red-600 active:scale-95 transition-all shadow-lg shadow-red-500/30"
              >
                <X size={16} />
                <span>Quitter</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
