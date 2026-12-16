import type { Collection, User } from 'discord.js';

/** Nom (insensible à la casse) du type de ticket ouvert pour un arrivant qui n'a choisi aucun motif de l'onboarding. */
export const OTHER_TICKET_TYPE_NAME = 'autre';

/** Plus de personnes ajoutées par un seul message : évite qu'un message bourré de mentions ouvre le ticket à tout le monde. */
export const MAX_MENTIONS_PER_MESSAGE = 10;

/**
 * « Autre » = onboarding terminé et aucun des rôles de motif (Postulant, Ambassadeur FR ou International, Ami). Un rôle de motif non configuré (vide) est ignoré.
 */
export function isOtherArrival(memberRoleIds: Iterable<string>, motifRoleIds: Array<string | null | undefined>): boolean {
    const held = new Set(memberRoleIds);
    return !motifRoleIds.some(id => !!id && held.has(id));
}

/** Membres mentionnés à ajouter au ticket : ni bots, ni l'auteur du message, ni quelqu'un qui y a déjà accès. */
export function mentionsToAdd(mentions: Collection<string, User>, authorId: string, hasAccess: (userId: string) => boolean): string[] {
    return [...mentions.values()]
        .filter(user => !user.bot && user.id !== authorId && !hasAccess(user.id))
        .map(user => user.id)
        .slice(0, MAX_MENTIONS_PER_MESSAGE);
}

/** Types que les membres peuvent choisir à la création d'un ticket (les autres restent réservés au bot). */
export function selectableTicketTypes<T extends { userSelectable?: boolean }>(types: T[]): T[] {
    return types.filter(type => type.userSelectable !== false);
}
