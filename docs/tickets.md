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
| `SettingKeys.bot.diplomatie.roleAmbassadeur` | `bot.diplomatie.role_ambassadeur` | motif Ambassadeur |
| `SettingKeys.bot.roles.ami` | `bot.roles.ami` | motif Ami (un paramètre vide est ignoré) |

Le ticket a le type dont le **nom est « Autre »** (casse ignorée) : son rôle d'accès (par exemple RH) le voit, avec les administrateurs. **Sans type « Autre » dans `ticket_type`, rien n'est créé** : la fonction est désactivée tant que la ligne n'existe pas. Un seul ticket « Autre » ouvert par membre.

Non vérifié en conditions réelles : l'ordre dans lequel Discord pose le drapeau et les rôles de l'onboarding. Le délai de 10 secondes est une précaution, à confirmer lors d'un vrai passage d'onboarding.
