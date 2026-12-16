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

/** Nom (insensible à la casse) du type de ticket de vérification d'un Ami. */
export const AMI_TICKET_TYPE_NAME = 'ami';

/** Le rôle Ami n'est vérifié par le bot que s'il arrive pendant la période d'arrivée : donné à la main à un ancien membre, il vaut vérification. */
export function isFreshArrival(joinedTimestamp: number | null | undefined, now: number, arrivalMs: number): boolean {
    return joinedTimestamp != null && now - joinedTimestamp < arrivalMs;
}

/** Peut valider ou refuser un Ami : le rôle d'accès du type de ticket (RH) ou un administrateur (donc l'EM). */
export function canDecideAmi(roleIds: Iterable<string>, roleAuth: string | null | undefined, isAdministrator: boolean): boolean {
    if (isAdministrator) return true;
    return !!roleAuth && new Set(roleIds).has(roleAuth);
}

/** Types que les membres peuvent choisir à la création d'un ticket (les autres restent réservés au bot). */
export function selectableTicketTypes<T extends { userSelectable?: boolean }>(types: T[]): T[] {
    return types.filter(type => type.userSelectable !== false);
}

/** Types ouverts par le bot sans demande du membre : le membre ne peut pas les clôturer. */
const AUTOMATIC_TICKET_TYPE_NAMES = [AMI_TICKET_TYPE_NAME, OTHER_TICKET_TYPE_NAME];

export function isAutomaticTicketType(typeName: string | null | undefined): boolean {
    return AUTOMATIC_TICKET_TYPE_NAMES.includes((typeName ?? '').trim().toLowerCase());
}

/** Clôture : libre pour un ticket demandé par le membre ; pour un ticket automatique, réservée au rôle d'accès du type (RH) et aux administrateurs (EM). */
export function canCloseTicket(typeName: string | null | undefined, roleIds: Iterable<string>, roleAuth: string | null | undefined, isAdministrator: boolean): boolean {
    return !isAutomaticTicketType(typeName) || canDecideAmi(roleIds, roleAuth, isAdministrator);
}
