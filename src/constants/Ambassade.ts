import { SettingKeys, type SettingKey } from './SettingKeys.js';

/** Ambassade qui reçoit une demande et regroupe des corporations. Une corporation n'appartient qu'à une ambassade. */
export enum Ambassade {
    Fr = 'fr',
    International = 'international',
}

export type AmbassadeSettingKeys = { roleAmbassadeur: SettingKey; channel: SettingKey; channelDemande: SettingKey; categoryCorporations: SettingKey };

/** Clés de réglages propres à chaque ambassade. Les clés historiques `bot.diplomatie.*` sont celles de l'ambassade FR. */
export const AMBASSADE_SETTINGS: Record<Ambassade, AmbassadeSettingKeys> = {
    [Ambassade.Fr]: {
        roleAmbassadeur: SettingKeys.bot.diplomatie.roleAmbassadeur,
        channel: SettingKeys.bot.diplomatie.channel,
        channelDemande: SettingKeys.bot.diplomatie.channelDemande,
        categoryCorporations: SettingKeys.bot.diplomatie.categoryCorporations,
    },
    [Ambassade.International]: SettingKeys.bot.diplomatie.international,
};

export const AMBASSADE_LABELS: Record<Ambassade, string> = {
    [Ambassade.Fr]: 'ambassade FR',
    [Ambassade.International]: 'ambassade internationale',
};

/**
 * Utilisateurs Discord autorisés à lancer `/diplomacy` en plus du rôle du staff diplomatique et du propriétaire du bot (ENGOO_ID).
 * Liste volontairement en dur, à la demande d'Engooref : les administrateurs Discord n'y ont pas accès par défaut.
 */
export const DIPLOMACY_EXTRA_USER_IDS: readonly string[] = ['523426571541807117'];
