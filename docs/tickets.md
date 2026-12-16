# Tickets d'assistance

Le bot gère une catégorie **Assistance** (`managers/TicketsManager.ts`) : salon `création-tickets` (bouton), salon `recap-tickets` et un salon `tickets-<pseudo>` par ticket. Chaque ticket est enregistré (`ticket_bot`) avec son type (`ticket_type`) ; le rôle du type et les administrateurs du serveur voient le salon, `@everyone` non.

## Types proposés à la création

Le menu « Créer un ticket » ne propose que les types dont la colonne `ticket_type.user_selectable` vaut 1 (réglée sur le site, page Administration > Types de ticket ; 1 par défaut). Un type décoché reste utilisable par le bot (tickets « Autre » et « Ami » ouverts automatiquement). La liste est relue en base à chaque ouverture du menu, et le type choisi est revérifié à la validation : un menu resté affiché avant le changement ne permet pas de créer un ticket du type retiré. La colonne est créée par la migration du site (Site1CC `Version20261216160000`), à appliquer **avant** de déployer ce changement : sans elle, la lecture de `ticket_type` échoue.

## Mention d'un membre dans un ticket

Quand un message d'un ticket ouvert (catégorie Assistance, ticket enregistré et non clos) mentionne un membre, le bot lui donne l'accès au salon (voir, écrire, historique) et l'annonce, comme l'ajout dans un fil privé. Sont ignorés : les bots, l'auteur du message, les membres qui ont déjà l'accès. Au plus 10 membres par message.

## Ticket « Autre » (fin d'onboarding sans motif)

Discord ne permet à l'onboarding que de donner des rôles. Un arrivant qui a choisi « Autre » n'en reçoit aucun : le bot repère donc la **fin de l'onboarding** (drapeau Discord `CompletedOnboarding` sur le membre) et, après 10 secondes (le temps que les rôles de l'onboarding arrivent), ouvre un ticket si le membre n'a **aucun** des rôles de motif :

| Paramètre | Clé | Rôle |
| --- | --- | --- |
| `SettingKeys.bot.roles.postulant` | `bot.roles.postulant` | motif Postulant |
| `SettingKeys.bot.diplomatie.roleAmbassadeur` | `bot.diplomatie.role_ambassadeur` | motif Ambassadeur (France) |
| `SettingKeys.bot.diplomatie.international.roleAmbassadeur` | `bot.diplomatie.international.role_ambassadeur` | motif Ambassadeur international |
| `SettingKeys.bot.roles.ami` | `bot.roles.ami` | motif Ami (un paramètre vide est ignoré) |

Le ticket a le type dont le **nom est « Autre »** (casse ignorée) : son rôle d'accès (par exemple RH) le voit, avec les administrateurs. **Sans type « Autre » dans `ticket_type`, rien n'est créé** : la fonction est désactivée tant que la ligne n'existe pas. Un seul ticket « Autre » ouvert par membre. Le membre ne peut pas clôturer ce ticket (ni le ticket « Ami ») : le bouton Clôturer est réservé au rôle d'accès du type (RH) et aux administrateurs (EM). Les tickets demandés par le membre restent clôturables par lui.

Non vérifié en conditions réelles : l'ordre dans lequel Discord pose le drapeau et les rôles de l'onboarding. Le délai de 10 secondes est une précaution, à confirmer lors d'un vrai passage d'onboarding.

## Circuit Ami (vérification du statut)

Motif Ami de l'onboarding : le rôle Ami (`bot.roles.ami`) est donné par Discord, mais l'Ami n'a pas encore ses accès tant qu'un RH ne l'a pas vérifié.

1. **Rôle Ami ajouté** (événement de mise à jour du membre) : le bot ne réagit que si le membre est arrivé il y a moins de `bot.recrutement.arrival_days` jours (7 par défaut) et qu'il existe un type de ticket nommé **« Ami »** (casse ignorée, rôle d'accès = RH). Sans cette ligne dans `ticket_type`, **rien n'est fait** (pas de masquage sans moyen de valider). Un rôle Ami donné à la main à un ancien membre vaut vérification.
2. **Accès restreints** : même principe que le Postulant, par droit individuel (`ViewChannel` refusé), sur les salons que le rôle Ami ouvre **en plus d'@everyone** (les salons déjà visibles par tous restent visibles). La catégorie Assistance est exclue. Les états d'origine sont gardés dans les données du bouton du ticket (aucune table, aucune migration). Code commun : `utils/ChannelMask.ts`.
3. **Ticket de vérification** : ticket du type « Ami » avec deux boutons **Valider l'Ami** / **Refuser** et **sans bouton Clôturer** (seule la décision clôt le ticket et lève les masquages). Seuls le rôle d'accès du type (RH) et les administrateurs (donc l'EM) peuvent cliquer. La connaissance 1CC peut être ajoutée en la mentionnant dans le ticket.
4. **Valider** : les masquages sont levés, le ticket est clôturé (récapitulatif, salon supprimé). Le périmètre de l'Ami vérifié (Opérations : non pour le moment) se règle dans les permissions Discord du rôle Ami.
5. **Refuser** : le rôle Ami est retiré, les masquages sont levés, le ticket est clôturé ; la personne garde les accès d'arrivant.
6. **Un Ami qui reçoit le rôle Postulant** : son ticket Ami est clôturé et ses masquages levés ; le circuit Postulant prend le relais.
7. Un ticket Ami sans réponse n'est **jamais fermé automatiquement**.

Non vérifié en conditions réelles : l'ordre dans lequel l'onboarding pose les rôles, et le résultat des masquages sur le vrai serveur (les tests utilisent des salons factices).
