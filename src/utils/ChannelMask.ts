import { ChannelType, PermissionFlagsBits as P, type Guild, type GuildBasedChannel, type Role } from 'discord.js';
import { editMemberOverwrite } from './PermissionOverwrites.js';

/** État du droit individuel d'un membre sur un salon avant masquage, pour le rétablir à l'identique. */
export interface SavedChannelAccess {
    hadOverwrite: boolean;
    viewChannel: boolean | null;
}
export type SavedChannelAccessMap = Record<string, SavedChannelAccess>;

type OverwriteChannel = GuildBasedChannel & { permissionOverwrites: { cache: any; delete: (id: string) => Promise<unknown> } };

const hasOverwrites = (channel: GuildBasedChannel | null | undefined): channel is OverwriteChannel => !!channel && 'permissionOverwrites' in channel;

export interface MaskOptions {
    /** Salons à ne pas masquer (ticket du membre, catégorie d'assistance…). */
    skip: (channel: GuildBasedChannel) => boolean;
    reason: string;
    /**
     * `false` (Postulant) : tout salon où le rôle a un droit explicite de lecture, ou que le rôle seul rend visible.
     * `true` (Ami) : seulement ce que le rôle ouvre en plus de `@everyone`.
     */
    onlyBeyondEveryone?: boolean;
}

/** Vrai si le rôle donne l'accès au salon (selon la règle choisie). */
export function roleGrantsView(channel: OverwriteChannel, role: Role, everyone: Role, onlyBeyondEveryone = false): boolean {
    const everyoneView = !!channel.permissionsFor(everyone)?.has(P.ViewChannel);
    const roleView = !!channel.permissionsFor(role)?.has(P.ViewChannel);
    if (onlyBeyondEveryone) return !everyoneView && roleView;
    return !!channel.permissionOverwrites.cache.get(role.id)?.allow.has(P.ViewChannel) || (!everyoneView && roleView);
}

/**
 * Masque au membre, par droit individuel, chaque salon que le rôle lui ouvrirait. Les états d'origine sont ajoutés à `saved`
 * (déjà sauvegardés = non écrasés) ; `onSaved` permet de les enregistrer avant toute modification.
 */
export async function maskMemberChannels(
    guild: Guild,
    memberId: string,
    role: Role,
    saved: SavedChannelAccessMap,
    options: MaskOptions,
    onSaved?: (saved: SavedChannelAccessMap) => Promise<void>,
): Promise<SavedChannelAccessMap> {
    const channels = await guild.channels.fetch();
    // Sauvegarder tous les états avant de modifier une catégorie synchronisée.
    for (const channel of channels.values()) {
        if (!hasOverwrites(channel) || options.skip(channel) || saved[channel.id]) continue;
        if (!roleGrantsView(channel, role, guild.roles.everyone, options.onlyBeyondEveryone)) continue;
        const overwrite = channel.permissionOverwrites.cache.get(memberId);
        saved[channel.id] = {
            hadOverwrite: !!overwrite,
            viewChannel: overwrite?.allow.has(P.ViewChannel) ? true : overwrite?.deny.has(P.ViewChannel) ? false : null,
        };
    }
    if (onSaved) await onSaved(saved);
    // Les enfants d'abord évitent de sauvegarder un refus propagé par leur catégorie.
    const ordered = [...channels.values()].sort((a, b) => Number(a?.type === ChannelType.GuildCategory) - Number(b?.type === ChannelType.GuildCategory));
    for (const channel of ordered) {
        if (!hasOverwrites(channel) || !saved[channel.id]) continue;
        if (!channel.permissionOverwrites.cache.get(memberId)?.deny.has(P.ViewChannel)) {
            await editMemberOverwrite(channel as any, memberId, { ViewChannel: false }, options.reason);
        }
    }
    return saved;
}

/** Rétablit uniquement `ViewChannel` sur les salons sauvegardés, sans toucher aux autres droits individuels. Vide `saved` au fur et à mesure. */
export async function restoreMemberChannels(guild: Guild, memberId: string, saved: SavedChannelAccessMap, reason: string): Promise<SavedChannelAccessMap> {
    const channels = await guild.channels.fetch();
    const ordered = Object.keys(saved).sort((a, b) => Number(channels.get(b)?.type === ChannelType.GuildCategory) - Number(channels.get(a)?.type === ChannelType.GuildCategory));
    for (const channelId of ordered) {
        const channel = channels.get(channelId);
        const previous = saved[channelId];
        if (hasOverwrites(channel)) {
            const overwrite = channel.permissionOverwrites.cache.get(memberId);
            if (overwrite?.deny.has(P.ViewChannel)) {
                const restored = await editMemberOverwrite(channel as any, memberId, { ViewChannel: previous.viewChannel }, reason);
                if (restored && 'permissionOverwrites' in restored && !previous.hadOverwrite && restored.permissionOverwrites.cache.get(memberId)?.allow.bitfield === 0n
                    && restored.permissionOverwrites.cache.get(memberId)?.deny.bitfield === 0n) {
                    await channel.permissionOverwrites.delete(memberId);
                }
            }
        }
        delete saved[channelId];
    }
    return saved;
}
