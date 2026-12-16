# Diplomatie

Le serveur a **deux ambassades**, l’ambassade **FR** et l’ambassade **internationale**. Elles suivent le même parcours, avec chacune leur rôle Ambassadeur, leurs salons et leur catégorie de corporations. Le rôle du staff diplomatique est commun. Chaque demande et chaque corporation appartient à une seule ambassade : à l’acceptation, seules les corporations de l’ambassade de la demande sont proposées, et un nom ou un salon déjà pris par l’autre ambassade est refusé. Les messages lus par le candidat (fil, résultat) sont en anglais pour l’ambassade internationale ; ceux du staff restent en français.

L’ajout d’un rôle Ambassadeur (FR ou International) ouvre une demande persistée dans `diplomatie_demande`, un fil privé avec le candidat et les diplomates, puis une notification avec boutons dans le fil de suivi. Une demande en attente déjà présente est réutilisée dans ce processus, y compris après redémarrage. Les notifications du premier squelette contenant le candidat et le fil sont converties lors de leur première utilisation.

## Accès du candidat au salon des demandes

Quand un rôle Ambassadeur est donné à un membre qui n’a encore aucun salon de corporation dans cette ambassade (ni demande acceptée, ni accès personnel à un salon de la catégorie des corporations), le bot lui ouvre le salon des demandes de l’ambassade et crée son fil privé. Le membre y voit le salon et y retrouve son fil, mais il ne peut ni y écrire ni y créer de fil : il ne parle que dans son fil privé. Cet accès est retiré dès que la demande est traitée (acceptée ou refusée). Un membre qui a déjà un salon de corporation dans l’ambassade n’ouvre pas de nouvelle demande. Les membres du staff diplomatique ne sont pas restreints.

Le bot doit pouvoir gérer les permissions du salon des demandes.

## Configuration

Les paramètres sont fournis par le service de settings existant :

| Ambassade FR | Ambassade internationale | Valeur |
| --- | --- | --- |
| `bot.diplomatie.role_ambassadeur` | `bot.diplomatie.international.role_ambassadeur` | Rôle déclenchant la candidature (donné par l’onboarding) |
| `bot.diplomatie.role` | (commun) | Rôle autorisé à examiner et traiter les demandes des deux ambassades |
| `bot.diplomatie.channel_demande` | `bot.diplomatie.international.channel_demande` | Salon textuel accueillant les fils privés de candidature |
| `bot.diplomatie.channel` | `bot.diplomatie.international.channel` | Salon textuel accueillant le fil de suivi des demandes |
| `bot.diplomatie.category_corporations` | `bot.diplomatie.international.category_corporations` | Catégorie où créer les salons de corporation |

Une ambassade dont le rôle Ambassadeur n’est pas configuré est ignorée. Les salons de suivi et de candidature des deux ambassades ne peuvent jamais devenir des salons de corporation.

Le bot doit pouvoir voir les salons, écrire, lire l’historique, créer et gérer les fils, créer les salons et gérer leurs permissions. Les représentants reçoivent individuellement Voir le salon, Envoyer des messages et Voir les anciens messages. Les nouveaux salons sont privés, avec accès pour le bot et le rôle diplomate. Les administrateurs Discord conservent leurs accès habituels.

La catégorie n’est requise que pour créer un nouveau salon. Un salon existant doit être textuel, appartenir au même serveur et être privé pour `@everyone` ; ses permissions existantes sont conservées. Vérifier les autres rôles ayant accès au salon avant de l’associer.

## Parcours

- **Accepter** ouvre un choix privé de corporations, par pages de 25. La sélection mène à une confirmation avant attribution de l’accès.
- **Créer / associer une corporation** ouvre un formulaire : nom obligatoire, ID du salon existant facultatif. Soumettre ce formulaire crée ou retrouve la corporation et accepte la demande. Laisser l’ID vide pour créer un salon dans la catégorie configurée. Un même nom sur le serveur réutilise la corporation existante ; un salon ne peut pas être associé à deux corporations.
- **Refuser** demande confirmation, enregistre le refus et informe le candidat. Aucun rôle du candidat n’est retiré.
- Une décision validée met à jour la notification avec son responsable et, si acceptée, sa corporation. Le fil reçoit le résultat et le lien du salon, puis est verrouillé et archivé. Les boutons de décision disparaissent.
- Si la clôture du fil échoue, la décision reste enregistrée et un bouton **Réessayer la clôture** permet de reprendre. Les anciens boutons et formulaires revérifient toujours le statut en base.

Les décisions sont protégées par un verrou SQL sur la demande. Une erreur d’attribution des permissions laisse la demande en attente. Une erreur SQL déclenche une tentative de restauration des permissions modifiées et de suppression du salon nouvellement créé. Si Discord refuse aussi cette restauration, le détail est journalisé pour correction manuelle. Les appels Discord et la transaction SQL ne forment pas une transaction atomique : un arrêt brutal entre les deux peut nécessiter cette vérification.

## Commande `/diplomacy`

Réservée au rôle du staff diplomatique, au propriétaire du bot (`ENGOO_ID`) et à la liste d’utilisateurs `DIPLOMACY_EXTRA_USER_IDS` (`src/constants/Ambassade.ts`). Les administrateurs Discord n’y ont pas accès sans l’un de ces droits. Discord affiche la commande à tout le monde dans sa liste : le refus se fait à l’exécution. Les réponses ne sont visibles que par la personne qui lance la commande.

- **`/diplomacy importer`** `ambassade` `nom` `[role]` : à lancer **dans le salon existant** d’une corporation. Le bot fait comme pour une demande acceptée, sauf qu’il prend ce salon au lieu d’en créer un. Il refuse un salon ou un nom déjà inscrit, un salon public et un salon de suivi ou de demandes. Il inscrit la corporation dans l’ambassade choisie et donne au staff l’accès au salon. Pour chaque membre du rôle de corporation indiqué, il donne l’accès individuel et enregistre une demande acceptée (sans fil : le champ du fil contient le salon de la corporation). Il donne ensuite le rôle Ambassadeur de l’ambassade, retire celui de l’autre ambassade, puis retire le rôle de corporation. Le rôle Ambassadeur ainsi donné n’ouvre pas de nouvelle demande. **Le rôle de corporation n’est jamais supprimé** : un admin le supprime après vérification. Si la mise à jour d’un rôle échoue, l’import reste enregistré et le résumé indique les membres à corriger à la main.
- **`/diplomacy ambassade`** : à lancer dans le salon d’une corporation. Le bot cherche ce salon parmi les corporations enregistrées en base et affiche sa fiche : nom, ambassade (FR ou internationale), salon, date d’inscription et représentants inscrits. Si le salon n’est enregistré dans aucune ambassade, le bot le dit et renvoie vers `/diplomacy importer` pour l’ajouter.

- **Notes internes** : à lancer dans le salon d’une corporation enregistrée. Les notes sont stockées dans `diplomatie_note`, rattachées à la corporation, et ne sont lisibles que par le staff diplomatique (réponses visibles par vous seul, jamais postées dans le salon des représentants).
  - `/diplomacy note-ajouter` `texte` : ajoute une note (1500 caractères au plus). Le bot indique son numéro.
  - `/diplomacy note-liste` : affiche les 10 dernières notes (numéro, auteur, date), la plus récente en bas.
  - `/diplomacy note-supprimer` `numero` : supprime une note ; seul son auteur, le propriétaire du bot ou un utilisateur de `DIPLOMACY_EXTRA_USER_IDS` le peut.
  - La fiche `/diplomacy ambassade` indique le nombre de notes et affiche les 5 dernières, tronquées à 150 caractères. Elle reste éphémère : jamais visible d’un représentant.

La commande est déclarée dans `commands/diplomacyCommands.json`.

## Mise en service et vérification

Appliquer la migration `Migration20261216150000` (nouvelle table `diplomatie_note`) pour les notes internes. Appliquer la migration `Migration20261216120000` (colonne `ambassade`, valeur `fr` pour les demandes et corporations existantes), puis renseigner les réglages de l’ambassade internationale. Pour une base neuve, appliquer d’abord la migration `Migration20260912000000` qui crée `diplomatie_corporation` et `diplomatie_demande` avant d’activer le parcours. Elle n’est pas appliquée automatiquement par ce changement. Le chemin des migrations compilées est `dist/src/migrations`, conformément à la sortie de TypeScript.

Lancer `npm run test:diplomatie` pour compiler et exécuter les tests avec Discord et la base simulés. Ils couvrent les autorisations, la sélection, la création et l’association de salons, les décisions concurrentes, les erreurs d’accès ou de commit et la reprise de clôture.

Vérification sur un serveur de test : attribuer le rôle Ambassadeur FR puis, avec un autre compte, le rôle Ambassadeur International (fil et suivi dans les salons de l’internationale, message en anglais), accepter une première demande en créant une corporation, accepter un second représentant dans cette corporation, puis vérifier un refus et les permissions avec un compte sans rôle diplomate. Vérifier aussi une corporation existante importée avec `/diplomacy importer` (accès individuels, rôle de corporation retiré, aucune nouvelle demande), la carte `/diplomacy ambassade` et une reprise après redémarrage.
