# Parrainage Discord

Le rôle **Parrain** identifie les volontaires chargés de faire découvrir l’ensemble du 1CC : organisation, pôles, usages et esprit collectif. Ce module ne calcule pas l’XP, ne décide pas de l’officialisation et n’ajoute aucune récompense cosmétique.

## Installation

1. Le schéma des tables du recrutement (`recruitment_application`, `recruitment_mentorship`, `recruitment_mentor_preference`) est géré par Site1CC : le bot ne les migre plus. Appliquer la migration du site (Site1CC #79) avant de démarrer ce bot ; voir la documentation du site.
2. Ajouter les deux paramètres ci-dessous dans le registre du site, puis renseigner le rôle. Un exemple au format du registre existant est fourni dans `docs/app_settings/bot_parrainage.json`.
3. Attribuer manuellement le rôle Parrain aux volontaires retenus. La capacité initiale est de deux candidats, limitée par le plafond RH. Les préférences sont initialisées à la première consultation ou sélection.
4. Redémarrer le bot : la commande `/parrain` est enregistrée par le chargeur JSON existant.

| Clé | Type | Valeur |
| --- | --- | --- |
| `bot.recrutement.role_parrain` | entity / discord_role | Rôle des parrains ; requis pour sélectionner ou gérer un parrain |
| `bot.recrutement.parrain_capacity_max` | string (entier) | 2 par défaut, valeur comprise entre 1 et 100 |

Une configuration absente ou invalide ne bloque pas le passage Candidat. Les attributions restent indisponibles tant que le rôle n’est pas configuré. Une absence temporaire du paramètre ne met pas fin aux accompagnements existants. Le cache des paramètres conserve le fonctionnement existant.

Le bot doit pouvoir consulter les membres, modifier les permissions individuelles des tickets et écrire dans les tickets et le salon/fil RH. Le salon RH reste privé. Le rôle Parrain ne doit pas ouvrir globalement la catégorie d’admission : les accès sont attribués individuellement.

## Parcours RH

Après validation de l’entretien, le dossier passe directement à `candidate` (rôle, `[C-1CC]`, début de la période de candidat) et un panneau permet de choisir un parrain ou de différer l’attribution. Tant qu’aucun parrain n’est affecté, les RH reçoivent le rappel d’attente (`mentor_wait_days`). Le ticket Mentora ne concerne plus que les anciens dossiers en `awaiting_mentor`, où « Retirer le parrain » et « Clôturer le suivi » restent désactivés. Voir [Recrutement](recrutement.md).

**« Je m’affecte »** : le message d’accueil du ticket Mentora porte ce bouton (`parrain_self_assign`, persistant après redémarrage comme les autres boutons `parrain_*`). Il appelle `ParrainageManager.assign` avec le mentor pour acteur (`self = true`) : même verrou, même `expectedId = 0`, mêmes règles de pause et de capacité, mêmes effets (statut `candidate`, `[C-1CC]`, rôle Candidat, accès réservé via `syncMentora`). Le contrôle « RH ou administrateur » reste celui de « Gérer le parrainage » ; le bouton exige le rôle Parrain (`bot.recrutement.role_parrain`). Sont refusés, par une réponse éphémère : membre sans le rôle Parrain, mentor en pause ou complet, dossier qui n’est plus `awaiting_mentor` (dont mentor déjà engagé et second clic concurrent). Après l’engagement, le bouton est désactivé, le message indique le mentor et les RH sont prévenus dans le fil de la fiche. Si le ticket ou son message est supprimé, l’engagement n’est pas bloqué. La fiche publique aux RH dispose de **Gérer le parrainage** et **Gérer les parrains**.

Le sélecteur affiche les volontaires disponibles et leur charge, avec pagination par 25. Les bots, le candidat lui-même, les parrains en pause ou complets sont exclus. La disponibilité est revérifiée à la confirmation. Un formulaire recueille un motif facultatif avant l’attribution ou le remplacement.

Un seul accompagnement actif est autorisé par candidat. Un remplacement conserve l’ancien accompagnement et ses bilans. Le retrait peut laisser le candidat en attente. La clôture manuelle nécessite un motif et termine le suivi : elle ne permet pas une nouvelle attribution sur ce dossier dans cette version.

Le scheduler vérifie les situations au démarrage et toutes les cinq minutes :

- Une attente de `bot.recrutement.mentor_wait_days` jours (2 par défaut, soit 48 heures) produit une seule relance RH par période d’attente. Les nouveaux dossiers démarrent leur délai au passage Candidat ; les anciens au premier contrôle.
- **Période de candidat** : `bot.recrutement.candidate_period_days` jours (30 par défaut) depuis `candidateAt`. La fin est recalculée ainsi : début (`mentorship.periodStartAt` si « le mois repart », sinon `candidateAt`) + durée + `mentorship.periodExtraDays` (prolongations cumulées, sans limite). Les deux clés optionnelles sont écrites par les boutons **Prolonger** / **Réaffecter** (voir ci-dessous) ; sans elles, seule la durée du paramètre compte. Une date de départ absente n’est pas inventée.
- **À l’échéance**, dans la même passe : (a) le mentor actif reçoit un MP « donne ta décision » avec un bouton qui ouvre son panneau de bilan (MP fermés : message de repli dans le canal RH) ; (b) les RH sont notifiés avec un lien vers le dossier et l’avis du mentor s’il en a donné un depuis l’échéance (ou le constat qu’il n’a pas répondu, ou qu’aucun mentor n’est affecté). La notification ne valide pas le candidat, ne clôture pas le parrainage et ne vérifie aucune XP.
- **Répétition** : tant que la période reste échue, la relance RH et le MP au mentor sont renvoyés tous les `bot.recrutement.mentor_reminder_days` jours (3 par défaut). Le MP s’arrête dès que le mentor a déposé un bilan depuis l’échéance. Une relance antérieure à la fin de la période courante ne compte pas : prolonger la période (ou la faire repartir) arrête donc les relances jusqu’à la nouvelle échéance. Dernières relances : `mentorship.periodRemindedAt` (RH) et `mentorship.mentorRemindedAt` (mentor).
- **Décision des RH en fin de période** : sur la fiche RH d’un candidat dont la période est terminée, deux boutons réservés aux RH et administrateurs (rôle revérifié au clic, dossier encore `candidate`, aucune opération en cours) :
  - **Prolonger** ouvre un formulaire dont la durée est pré-remplie avec `bot.recrutement.extension_days` (14 par défaut) mais choisie par le RH (entier de 1 à 365). Les jours s’ajoutent à `mentorship.periodExtraDays`, sans limite du nombre de prolongations ; les relances sont réinitialisées et la décision est ajoutée à `decisions`. Elles reprennent si la nouvelle échéance est elle aussi dépassée.
  - **Réaffecter** propose les parrains disponibles (remplacement par l’attribution habituelle : l’ancien accompagnement est conservé dans l’historique) puis demande **« Le mois continue »** ou **« Le mois repart »**. « Repart » fixe `mentorship.periodStartAt` à maintenant et remet `periodExtraDays` à zéro ; « continue » ne change pas la fin de période. Dans les deux cas, les relances sont réinitialisées, le choix n’est enregistré qu’une fois par attribution et la décision est ajoutée à `decisions`. Sans réponse à la question, le mois continue.
  - Aucune migration : seules des clés du JSON `mentorship` (et `periodChoiceAt` dans les détails de l’attribution) sont écrites.
  - **Valider** (dossiers `candidate`, RH et administrateurs, rôle revérifié au clic) ne duplique pas l’acceptation : le bot appelle le site, `POST {URL_SITE}/api/internal/bot/candidatures/accept` avec `{ discordId du candidat, actorId du RH }` et l’en-tête `X-BOT-TOKEN` (`URL_SITE` et `BOT_TOKEN`, comme `SettingsService` ; délai de 10 s, aucune relance automatique). Le site fait toute la logique (profil RH, rôles, grade, journal) puis rappelle le bot comme pour une acceptation depuis le site. **Le bot ne change pas le statut du dossier** : il attend ce retour (`applySiteDecision`). En cas de succès, le RH lit « Acceptation envoyée » et la décision est ajoutée à `decisions`, l’avis du mentor en motif (ou « aucun bilan déposé »). En cas d’échec (403, 404, 409 « pas de compte sur le site », autre erreur HTTP, site injoignable ou sans réponse en 10 s), le RH reçoit un message clair, rien n’est enregistré, et il peut accepter depuis le site. Un clic répété renvoie une demande au site, qui reste maître du résultat.
- Les valeurs absentes, nulles ou invalides des trois paramètres (`candidate_period_days`, `extension_days` — 14 par défaut —, `mentor_reminder_days`) retombent sur leur défaut, avec un avertissement dans les journaux.
- La perte du rôle Parrain ou le départ du parrain termine l’attribution et alerte les RH pour son remplacement.
- Le rôle Membre officiel ou le départ du candidat clôture le suivi et libère la place.
- Les fiches RH sont actualisées par la reprise existante, au plus tard au passage suivant du scheduler.

## Espace personnel

`/parrain`, sans argument, envoie directement le panneau personnel complet en MP, comme le formulaire des opérations. Une confirmation éphémère est affichée sur le serveur. Si les MP sont fermés, le bouton **Mon espace** permet de continuer dans une réponse éphémère sur le serveur. Le lancement direct de la commande en MP n’est pas pris en charge.

Les boutons, menus et retours de formulaires mettent à jour le même panneau privé, sans créer une réponse à chaque clic. Les vues candidat disposent de retours vers la liste et l’accueil. La modification d’un bilan préremplit le commentaire précédent. Un bouton utilisé sur la fiche RH partagée ouvre toujours une réponse privée et ne remplace jamais cette fiche.

- **Pause / reprise** : suspend uniquement les nouvelles attributions. Les accompagnements actuels restent à la charge du parrain.
- **Retour prévu** : date facultative `JJ/MM/AAAA`, fuseau Europe/Paris. Un rappel invite à confirmer la reprise ; aucune reprise automatique. Si les MP sont fermés, le rappel est transmis aux RH.
- **Capacité** : de 1 au plafond RH. Une réduction ne supprime aucun accompagnement existant.
- **Mes candidats** : accès au ticket et dépôt d’un bilan favorable ou défavorable (« à prolonger » n’est plus proposé : prolonger est une décision des RH ; les anciens bilans « à prolonger » restent lisibles). Le commentaire est obligatoire. Le bilan concerne l’intégration, l’esprit et la découverte globale du corps ; il reste visible au parrain actif et aux RH, jamais publié dans le ticket. Les versions antérieures restent dans l’historique RH. Chaque dépôt et chaque modification déclenche une notification mentionnant les RH, avec l’avis, le commentaire et un lien vers la fiche. Une notification échouée reste en attente pour reprise. Les anciens bilans ne sont pas renotifiés rétroactivement.
- **Demander un relais** : sélectionner un ou plusieurs candidats sur la page courante, puis saisir éventuellement un motif. Le parrain est mis en pause ; les RH sont alertés. Les attributions restent actives jusqu’à leur intervention. Pour plus de 25 candidats, utiliser plusieurs pages.

Les RH peuvent modifier les préférences d’un parrain depuis leur répertoire. Les modifications sont historisées avec l’auteur et la date. Ils peuvent consulter les bilans mais ne peuvent pas rédiger celui du parrain à sa place.

## Persistance et limites

Les préférences sont stockées dans `recruitment_mentor_preference`, l’historique dans `recruitment_mentorship` et l’état global dans le JSON `mentorship` du dossier. Aucun profil membre ou accès à l’XP n’est nécessaire.

Les décisions et la sauvegarde des permissions précèdent les modifications Discord. Une réattribution restaure uniquement les permissions de ticket modifiées par le module, sans supprimer les droits provenant d’un rôle ou d’autres permissions. Les changements non synchronisés sont repris après redémarrage ; une nouvelle attribution attend la fin d’une synchronisation en cours.

Les interactions vérifient leur propriétaire, le serveur, les rôles actuels et l’attribution active, y compris en MP. Les mutations verrouillent le dossier ; les attributions verrouillent également la capacité du parrain. Un formulaire d’attribution obsolète est refusé.

Discord et SQL ne forment pas une transaction atomique. Un arrêt après l’envoi d’un message mais avant l’enregistrement de son succès peut produire un doublon d’annonce ou de rappel à la reprise. Les permissions antérieures sont sauvegardées dans une transaction distincte pour survivre à un arrêt brutal.

## Validation

`npm run test:parrainage` compile et exécute les tests sans réseau. Les tests simulent la persistance transactionnelle et Discord ; ils ne remplacent pas une validation des verrous avec MySQL ni des permissions sur un serveur réel.

Sur un serveur de test : vérifier attribution immédiate et différée, remplacement, retrait, confidentialité des bilans, commande éphémère, panneau MP, MP fermés, pause/reprise, capacité, relais multiples, perte de rôle, départ et clôture au rôle Membre. Contrôler aussi une reprise après erreur Discord et une attribution simultanée de la dernière place depuis deux sessions RH.

## Récupération des membres

Le contrôle RH et les sélecteurs de parrains utilisent la liste REST paginée (1 000 membres par page), sans requête Gateway opcode 8. Les appels simultanés partagent la même récupération ; les contrôles individuels de rôles restent actualisés. Un échec de la liste globale ne bloque plus le traitement des dossiers RH déjà connus ni des parrainages.

Les rappels de fin de période (clés `periodStartAt`, `periodExtraDays`, `periodRemindedAt`, `mentorRemindedAt` du JSON `mentorship`) et les marqueurs de notification des bilans utilisent les colonnes JSON existantes : aucune nouvelle migration pour ces ajouts. Les permissions et rôles du candidat ne changent pas à l’échéance.
