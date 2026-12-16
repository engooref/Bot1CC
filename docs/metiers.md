# Métiers

Le bot publie dans un salon un embed listant les métiers. Un membre réagit avec l'emoji d'un métier pour recevoir le rôle Discord associé, et perd le rôle en retirant sa réaction. Il peut choisir plusieurs métiers. Le fonctionnement est calqué sur les rôles Opération (`OperationRoleManager`).

Code : `src/managers/MetierRoleManager.ts` (logique), `src/utils/MetiersConfig.ts` (validation du fichier). Tests : `npm run test:metiers`.

## Paramètre du site

| Clé | Rôle |
| --- | --- |
| `bot.channels.metiers` (`SettingKeys.bot.channels.metiers`) | ID du salon textuel qui contient l'embed. Sans valeur, le bot journalise un avertissement et ne publie rien. |

Définition à ajouter au site : `docs/app_settings/bot_metiers.json`.

## Fichier `config/metiers.json`

Fichier local au serveur du bot (dossier `config/`, hors git), créé vide (`[]`) s'il n'existe pas :

```json
[
  { "nom": "Mineur", "emoji": "⛏️", "roleId": "123456789012345678" },
  { "nom": "Pilote", "emoji": "🚀", "roleId": "223456789012345678" }
]
```

- `emoji` : emoji Unicode uniquement (les emojis personnalisés du serveur ne sont pas gérés).
- Un emoji ou un rôle ne peut servir qu'à un seul métier ; les entrées invalides ou en double sont ignorées et signalées dans les journaux.
- Le fichier est surveillé (1 s) : à chaque modification, le bot édite son embed, ajoute les nouvelles réactions, retire ses réactions obsolètes et remplace l'ancien collecteur. Si le JSON est invalide, la liste précédente est conservée.
- Au démarrage, le bot réutilise son dernier embed du salon (50 derniers messages) ou en publie un.

## Limites

Un retrait de réaction n'est pris en compte que tant que le bot tourne et que le collecteur est actif ; au redémarrage il se relance, mais les réactions ajoutées ou retirées pendant l'arrêt ne sont pas rattrapées (comme pour Opération).
