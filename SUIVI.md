# Suivi du projet ECOS Shoots

Journal de bord pour reprendre le travail d'une fois sur l'autre.
Dernière mise à jour : 7 décembre 2026.

## Fonctionnement

- Déploiement : Vercel déploie automatiquement à chaque push sur `main`.
- Base de données : PostgreSQL sur Railway (`DATABASE_URL` dans `.env`).
  Le schéma s'applique avec `npx prisma db push`. Le dossier `prisma/migrations`
  n'est plus tenu à jour. Toujours mettre la base à jour **avant** de déployer du
  code qui lit une nouvelle colonne.
- `COACH_CODE` : variable d'environnement, à définir dans `.env` et sur Vercel.
  Elle sert **uniquement** à autoriser la suppression d'une session. L'appli,
  elle, reste ouverte à tous.

## Fait le 7 décembre 2026 (en ligne, commit `6e41e80`)

- Code coach demandé pour supprimer une session (page Sessions), vérifié côté
  serveur (`DELETE /api/sessions/[id]`, en-tête `x-coach-code`).
- Écran de séance :
  - choisir le tireur : appui sur le nom du joueur en cours ▾ ;
  - corriger un spot : choisir le joueur, puis toucher le spot sur le terrain
    (bandeau orange « Correction ») ; la saisie reprend ensuite où elle en était ;
  - un joueur sauté est repris en fin de rotation ;
  - les groupes terminés restent corrigeables ;
  - à la fin, une fenêtre propose « Corriger » ou « Résultats » ;
  - « Terminer la séance maintenant » est disponible depuis le bouton Quitter.
- Joueurs en pleine séance (bouton « Sortir » dans la liste des tireurs) :
  - **Arrêter** (blessé) : ses spots tirés comptent, il peut reprendre
    (colonne `SessionPlayer.stoppedAt`) ;
  - **Retirer** (absent) : il disparaît de la séance avec ses spots ;
  - **Ajouter un joueur** : il passe en dernier dans l'ordre de son groupe.
- La logique de rotation est dans `lib/scoreSheet.ts`.

## À vérifier

- [ ] Définir `COACH_CODE` sur Vercel (sinon aucune suppression n'est possible).
- [ ] Tester sur téléphone : choisir le tireur, corriger un spot, sortir ou
      ajouter un joueur, supprimer une session avec le code. Rien de cela n'a
      encore été testé dans un navigateur.

## Idées proposées, pas encore faites

- Navigation : bouton central « + Séance » dans la barre du bas ; bandeau
  « Séance en cours, reprendre » ; « Terrains » est visible sur mobile mais
  caché sur ordinateur.
- Gestion : reprendre les joueurs de la dernière séance ; groupes équilibrés
  par niveau ; archiver un joueur ; corriger une séance déjà terminée ;
  catégories et saisons ; historique groupé par mois ; partager le classement
  en image.
- Stats : un seul filtre de période pour toute la page, à la place des modes
  Global / Par date ; onglets à la place du long défilement ; points perdus à
  cause des lancers francs ratés ; carte de chaleur des spots ; progression ;
  comparateur de deux joueurs ; exclure les séances écourtées (joueur arrêté)
  des moyennes.
- Ergonomie : emplacements grisés pendant le chargement, cache entre les pages,
  messages discrets à la place des `alert()`, meilleur contraste, vibration à
  la saisie, appli installable sur l'écran d'accueil.
- Technique : sortir les photos (base64) de la base, vers Vercel Blob par
  exemple ; type de spot (mi-distance ou 3 points) explicite au lieu d'être
  deviné à partir du libellé.
