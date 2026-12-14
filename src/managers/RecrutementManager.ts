import { SettingKeys } from '../constants/SettingKeys.js';
import { recruitmentNickname } from '../utils/ArrivalPrefix.js';
import { closedTicketRetentionDays, formatDays, ticketInactivityDays } from '../utils/RecruitmentDelays.js';
export { recruitmentNickname } from '../utils/ArrivalPrefix.js';
import { LockMode, type EntityManager } from '@mikro-orm/core';
import {
    AttachmentBuilder, ChannelType, EmbedBuilder, MessageFlags,
    PermissionFlagsBits as P,
    type ButtonInteraction, type ModalSubmitInteraction,
    type GuildMember, type Message, type TextChannel,
} from 'discord.js';
import type { BotManager } from '../BotManager.js';
import { settingsService } from '../services/SettingsService.js';
import { getManagerLogger } from '../logger.js';
import { RHMember } from '../entities/rh/RHMember.js';
import { RecrutementDemande, type RecrutementStatus } from '../entities/recrutement/RecrutementDemande.js';
import { RecrutementParrainage } from '../entities/recrutement/RecrutementParrainage.js';
import { closedTicketDue, closedTicketNotice, ticketDeleted, ticketMarker } from '../utils/ClosedTicket.js';
import { staffLink } from '../utils/NotifyRH.js';
import { editMemberOverwrite } from '../utils/PermissionOverwrites.js';
import ParrainageView, { mentoraEmbed } from '../view/ParrainageView.js';
import RecrutementView, { RecruitmentActions, recruitmentLabels } from '../view/RecrutementView.js';

const TICKET_PERMISSIONS = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory];

export { closedTicketDue, closedTicketNotice, closedAtOf, ticketDeleted, ticketMarker, MAX_TICKET_DELETIONS_PER_RUN } from '../utils/ClosedTicket.js';

export function recruitmentTarget(action: string, status: RecrutementStatus): RecrutementStatus {
    if (action === RecruitmentActions.Submit && status === 'waiting_rsi') {
        return 'review';
    }
    if (action === RecruitmentActions.Validate && (status === 'waiting_rsi' || status === 'review')) {
        return 'postulant';
    }
    if (action === RecruitmentActions.Interview && status === 'postulant') {
        return 'awaiting_mentor';
    }
    if (action === RecruitmentActions.ConfirmRefuse && (status === 'waiting_rsi' || status === 'review' || status === 'postulant')) {
        return 'refused';
    }
    throw new Error('Cette action ne correspond plus à l’état de la demande.');
}
export type SiteDecision = 'accepted' | 'rejected';

/**
 * Décision prise sur le site (onglet RH > Candidatures) : statut cible de la demande, ou null si rien à faire.
 * Acceptée : les demandes encore en phase Postulant sont clôturées en « integrated » ; un Candidat est
 * clôturé par le suivi de parrainage dès qu'il porte le rôle Membre. Rejetée : refus à tout stade avant l'intégration.
 */
export function siteDecisionTarget(decision: SiteDecision, status: RecrutementStatus): RecrutementStatus | null {
    const inProgress = status === 'waiting_rsi' || status === 'review' || status === 'postulant' || status === 'awaiting_mentor';
    if (decision === 'accepted') return inProgress ? 'integrated' : null;
    return inProgress || status === 'candidate' ? 'refused' : null;
}

export type SiteAction = 'validate_rsi' | 'validate_interview' | 'refuse';
/** Actions du contrat `POST /recrutement/action` prévues dans d'autres lots : refusées tant qu'elles ne sont pas faites. */
export const PLANNED_SITE_ACTIONS = ['reopen'] as const;
/** Action du site qui ne change pas le statut : choix du mentor (même chemin que « Gérer le parrainage »). */
export const SITE_ASSIGN_MENTOR = 'assign_mentor';
export const SITE_ACTIONS: readonly SiteAction[] = ['validate_rsi', 'validate_interview', 'refuse'];
export const SITE_ACTION_REASON_MAX = 500;
export const RECRUITMENT_STATUSES: readonly RecrutementStatus[] = ['waiting_rsi', 'review', 'postulant', 'awaiting_mentor', 'candidate', 'refused', 'expired', 'integrated'];

/**
 * Action demandée par le site (onglet RH > Candidatures) : statut cible, ou null si la transition est impossible
 * (statut inconnu compris). `accept` n'existe pas ici : l'acceptation reste `POST /recrutement/decision`.
 */
export function siteActionTarget(action: SiteAction, status: RecrutementStatus): RecrutementStatus | null {
    if (action === 'validate_rsi') return status === 'waiting_rsi' || status === 'review' ? 'postulant' : null;
    if (action === 'validate_interview') return status === 'postulant' ? 'awaiting_mentor' : null;
    if (action === 'refuse') {
        return status === 'waiting_rsi' || status === 'review' || status === 'postulant' || status === 'awaiting_mentor' || status === 'candidate'
            ? 'refused' : null;
    }
    return null;
}

/** Motif d'une action du site : obligatoire pour `refuse` (500 caractères au plus), facultatif sinon. Lève une erreur de requête sinon. */
export function siteActionReason(action: SiteAction, raw: unknown): string | undefined {
    const reason = typeof raw === 'string' ? raw.trim() : '';
    if (action === 'refuse' && !reason) throw new SiteActionError(400, 'reason est obligatoire pour refuser une candidature');
    if (reason.length > SITE_ACTION_REASON_MAX) throw new SiteActionError(400, `reason ne doit pas dépasser ${SITE_ACTION_REASON_MAX} caractères`);
    return reason || undefined;
}

/** Erreur d'une action du site, avec le code HTTP à renvoyer (400, 403 ou 409) et un message lisible par le RH. */
export class SiteActionError extends Error {
    constructor(public readonly httpStatus: 400 | 403 | 409, message: string) {
        super(message);
        this.name = 'SiteActionError';
    }
}

export class RecrutementManager {

    private logger = getManagerLogger('RecrutementManager');

    private engagementPublishedChannel?: string;

    constructor(private bot: BotManager) { }

    private async getStaffRoleId(): Promise<string> {
        const roleId = await settingsService.get<string>(SettingKeys.site.roles.rh);
        if (typeof roleId !== 'string' || !/^\d{17,20}$/.test(roleId)) {
            throw new Error(`Le paramètre ${SettingKeys.site.roles.rh} doit contenir un seul ID de rôle RH.`);
        }
        return roleId;
    }

    private async isStaffMember(member: GuildMember): Promise<boolean> {
        if (member.permissions.has(P.Administrator)) return true;
        return member.roles.cache.has(await this.getStaffRoleId());
    }

    async isRecruitmentActivity(message: Message, demande: RecrutementDemande): Promise<boolean> {
        if (message.author.bot) return false;
        if (message.author.id === demande.applicantId) return true;
        const member = await this.bot.guild.members.fetch({ user: message.author.id, force: true }).catch((err: { code?: number }) => {
            if (err.code === 10007) return null;
            throw err;
        });
        return !!member && await this.isStaffMember(member);
    }

    private async getTextChannel(id: string): Promise<TextChannel> {
        const channel = id ? await this.bot.guild.channels.fetch(id) : null;
        if (!channel || channel.type !== ChannelType.GuildText) {
            throw new Error(`Salon textuel de recrutement invalide : ${id || '(vide)'}`);
        }
        const me = await this.bot.guild.members.fetchMe();
        if (!channel.permissionsFor(me)?.has(TICKET_PERMISSIONS.concat(P.EmbedLinks))) {
            throw new Error(`Permissions insuffisantes dans ${id}`);
        }
        return channel;
    }

    private async withLockedRequest<T>(id: number, operation: (demande: RecrutementDemande, entityManager: EntityManager) => Promise<T>): Promise<T> {
        return this.bot.db.getEm().transactional(async (entityManager) => {
            const demande = await entityManager.findOneOrFail(RecrutementDemande, { id, guildId: this.bot.guild.id }, { lockMode: LockMode.PESSIMISTIC_WRITE });
            return operation(demande, entityManager);
        });
    }


    async onMember(member: GuildMember) {
        if (member.guild.id !== this.bot.guild.id || member.user.bot || member.pending) {
            return;
        }
        const trigger = await settingsService.getString(SettingKeys.bot.roles.postulant);
        if (!trigger || !member.roles.cache.has(trigger)) {
            return;
        }
        await this.ensureRequest(member);
    }

    /**
     * Répercute une acceptation ou un rejet décidé sur le site. L'intention est enregistrée avant les changements
     * Discord (reprise automatique par le scheduler en cas d'échec). Aucune demande : rien à faire, ce n'est pas une erreur.
     */
    async applySiteDecision(discordId: string, decision: SiteDecision, actorId: string): Promise<{ found: boolean; changed: boolean; status?: RecrutementStatus }> {
        const found = await this.bot.db.getEm().findOne(RecrutementDemande, { guildId: this.bot.guild.id, applicantId: discordId });
        if (!found) {
            return { found: false, changed: false };
        }
        if (decision === 'rejected' && found.status === 'candidate') {
            await this.bot.parrainageManager?.closeForRequest(found.id, actorId, 'Candidature rejetée depuis le site');
        }
        const reason = decision === 'accepted' ? 'Acceptée depuis le site.' : 'Rejetée depuis le site.';
        const changed = await this.withLockedRequest(found.id, async (demande, entityManager) => {
            const target = siteDecisionTarget(decision, demande.status);
            if (!target) return false;
            if (demande.pendingStatus) {
                throw new Error('Une opération est déjà en cours de reprise pour cette demande.');
            }
            demande.pendingStatus = target;
            demande.needsSync = true;
            demande.decisions.push({ from: demande.status, to: target, actorId, at: new Date().toISOString(), reason });
            await entityManager.flush();
            return true;
        });
        if (changed) {
            try {
                await this.resume(found.id);
            } catch (error) {
                // La décision est enregistrée : le scheduler terminera les changements Discord.
                await this.logger.error({ err: error, demandeId: found.id }, 'Décision du site enregistrée, application Discord à reprendre');
            }
        }
        const current = await this.bot.db.getEm().findOne(RecrutementDemande, { id: found.id, guildId: this.bot.guild.id });
        return { found: true, changed, status: current?.status ?? found.status };
    }

    /** L'acteur d'une action du site est-il RH ou administrateur sur le serveur Discord ? Absent du serveur = non. */
    async isSiteActorStaff(actorId: string): Promise<boolean> {
        const member = await this.bot.guild.members.fetch({ user: actorId, force: true }).catch((err: { code?: number }) => {
            if (err.code === 10007) return null;
            throw err;
        });
        return !!member && !member.user.bot && await this.isStaffMember(member);
    }

    /**
     * Action demandée depuis le site, même schéma que `applySiteDecision` : sous verrou, l'intention est enregistrée avant
     * les changements Discord, que `resume()` applique (et que le scheduler reprend en cas d'échec).
     * `expectedStatus` est le statut affiché sur la fiche du site ; s'il a changé, rien n'est fait (409).
     * L'acteur doit avoir été vérifié par l'appelant (`isSiteActorStaff`).
     */
    async applySiteAction(discordId: string, action: SiteAction, actorId: string, expectedStatus: RecrutementStatus, rawReason?: unknown):
        Promise<{ found: boolean; changed: boolean; status?: RecrutementStatus }> {
        const reason = siteActionReason(action, rawReason);
        const found = await this.bot.db.getEm().findOne(RecrutementDemande, { guildId: this.bot.guild.id, applicantId: discordId });
        if (!found) {
            return { found: false, changed: false };
        }
        const staleMessage = (status: RecrutementStatus) =>
            `La candidature a évolué (statut actuel : ${recruitmentLabels[status] ?? status}). Actualisez la fiche.`;
        if (found.status !== expectedStatus) {
            throw new SiteActionError(409, staleMessage(found.status));
        }
        if (!siteActionTarget(action, found.status)) {
            throw new SiteActionError(409, `Cette action est impossible pour une candidature au statut « ${recruitmentLabels[found.status] ?? found.status} ».`);
        }
        if (action === 'refuse' && found.status === 'candidate') {
            await this.bot.parrainageManager?.closeForRequest(found.id, actorId, 'Candidature refusée depuis le site');
        }
        await this.withLockedRequest(found.id, async (demande, entityManager) => {
            if (demande.pendingStatus) {
                throw new SiteActionError(409, 'Une opération est déjà en cours de reprise pour cette candidature. Réessayez dans un instant.');
            }
            if (demande.status !== expectedStatus) {
                throw new SiteActionError(409, staleMessage(demande.status));
            }
            const target = siteActionTarget(action, demande.status);
            if (!target) {
                throw new SiteActionError(409, `Cette action est impossible pour une candidature au statut « ${recruitmentLabels[demande.status] ?? demande.status} ».`);
            }
            demande.pendingStatus = target;
            demande.needsSync = true;
            if (target === 'postulant' && !demande.submittedAt) {
                demande.submittedAt = new Date();
            }
            demande.decisions.push({ from: demande.status, to: target, actorId, at: new Date().toISOString(), reason });
            await entityManager.flush();
        });
        try {
            await this.resume(found.id);
        } catch (error) {
            // L'action est enregistrée : le scheduler terminera les changements Discord.
            await this.logger.error({ err: error, demandeId: found.id }, 'Action du site enregistrée, application Discord à reprendre');
        }
        const current = await this.bot.db.getEm().findOne(RecrutementDemande, { id: found.id, guildId: this.bot.guild.id });
        return { found: true, changed: true, status: current?.status ?? found.status };
    }

    /**
     * Choix du mentor depuis le site : même chemin que le panneau RH (`ParrainageManager.assign`), pas de changement de statut.
     * `expectedStatus` est le statut affiché sur la fiche ; l'acteur doit avoir été vérifié par l'appelant (`isSiteActorStaff`).
     * Dossier absent : `found: false`. Mentor refusé (rôle Parrain, pause, capacité, dossier modifié) : 409 avec le message du bot.
     */
    async assignMentorFromSite(discordId: string, mentorId: string, actorId: string, expectedStatus: RecrutementStatus):
        Promise<{ found: boolean; changed: boolean; status?: RecrutementStatus }> {
        const entityManager = this.bot.db.getEm();
        const found = await entityManager.findOne(RecrutementDemande, { guildId: this.bot.guild.id, applicantId: discordId });
        if (!found) return { found: false, changed: false };
        if (found.status !== expectedStatus) {
            throw new SiteActionError(409, `La candidature a évolué (statut actuel : ${recruitmentLabels[found.status] ?? found.status}). Actualisez la fiche.`);
        }
        if (found.status !== 'candidate' && found.status !== 'awaiting_mentor') {
            throw new SiteActionError(409, `Un mentor ne peut pas être choisi pour une candidature au statut « ${recruitmentLabels[found.status] ?? found.status} ».`);
        }
        const parrainage = this.bot.parrainageManager;
        if (!parrainage) throw new Error('Le suivi de parrainage n’est pas disponible.');
        const current = await entityManager.findOne(RecrutementParrainage, { demande: found.id, endedAt: null });
        try {
            await parrainage.assign(found.id, mentorId, actorId, current?.id ?? 0, 'Choisi depuis le site');
        } catch (error) {
            throw new SiteActionError(409, error instanceof Error ? error.message : 'Affectation impossible.');
        }
        const after = await this.bot.db.getEm().findOne(RecrutementDemande, { id: found.id, guildId: this.bot.guild.id });
        return { found: true, changed: true, status: after?.status ?? found.status };
    }

    async applyFromButton(interaction: ButtonInteraction) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            if (interaction.guildId !== this.bot.guild.id) {
                throw new Error('Serveur invalide.');
            }
            const member = await this.bot.guild.members.fetch({ user: interaction.user.id, force: true });
            let response: string;
            if (member.user.bot || member.roles.cache.has(this.bot.roleMember?.id ?? '')) {
                response = 'Vous faites déjà partie du Corps.';
            } else if (member.pending) {
                response = 'Acceptez d’abord le règlement du serveur, puis cliquez de nouveau sur « Je postule ».';
            } else {
                const entityManager = this.bot.db.getEm();
                const existing = await entityManager.findOne(RecrutementDemande, { guildId: member.guild.id, applicantId: member.id });
                if (!existing && await entityManager.findOne(RHMember, { user: { discordId: member.id }, status: 'Candidatures' })) {
                    response = 'Vous avez déjà une demande en cours. Contactez les RH si besoin.';
                } else {
                    // Le rôle Postulant n'est (re)donné que sans demande ou pour une demande encore en phase Postulant.
                    // Refusé, expiré, intégré ou Candidat : aucun changement de rôle (retour aux RH).
                    const canApply = !existing || ['waiting_rsi', 'review', 'postulant', 'awaiting_mentor'].includes(existing.status);
                    if (canApply) {
                        const roleId = await settingsService.getString(SettingKeys.bot.roles.postulant);
                        if (!roleId) {
                            throw new Error(`Le paramètre ${SettingKeys.bot.roles.postulant} est vide.`);
                        }
                        if (!member.roles.cache.has(roleId)) {
                            await member.roles.add(roleId, 'Candidature via le bouton « Je postule »');
                        }
                        await this.ensureRequest(member);
                    }
                    const demande = await this.bot.db.getEm().findOne(RecrutementDemande, { guildId: member.guild.id, applicantId: member.id });
                    if (demande?.channelId && !['refused', 'expired', 'integrated'].includes(demande.status)) {
                        response = `Votre ticket de candidature : <#${demande.channelId}>`;
                    } else if (demande) {
                        response = 'Votre demande est terminée. Contactez les RH.';
                    } else {
                        response = 'Votre ticket est en cours de création. Réessayez dans un instant.';
                    }
                }
            }
            await interaction.editReply(response);
        } catch (error) {
            await this.logger.error({ msg: 'Erreur lors de la candidature par bouton', error });
            await interaction.editReply('Impossible de traiter votre candidature pour le moment. Contactez les RH.');
        }
    }

    private async ensureRequest(member: GuildMember) {
        const trigger = await settingsService.getString(SettingKeys.bot.roles.postulant);
        if (!member.roles.cache.has(trigger) || member.roles.cache.has(this.bot.roleMember?.id ?? '')) {
            return;
        }

        const entityManager = this.bot.db.getEm();
        let demande = await entityManager.findOne(RecrutementDemande, { guildId: member.guild.id, applicantId: member.id });
        if (!demande) {
            const legacy = await entityManager.findOne(RHMember, { user: { discordId: member.id }, status: 'Candidatures' });
            if (legacy) {
                return;
            }
            const candidate = Object.assign(new RecrutementDemande(), { guildId: member.guild.id, applicantId: member.id,
                arrivalTaggedAt: new Date(member.joinedTimestamp ?? Date.now()) });
            try {
                await entityManager.persist(candidate).flush();
                demande = candidate;
            } catch (error) {
                demande = await this.bot.db.getEm().findOne(RecrutementDemande, { guildId: member.guild.id, applicantId: member.id });
                if (!demande) {
                    throw error;
                }
            }
        }
        if (demande.status === 'refused' || demande.status === 'expired' || demande.status === 'integrated') {
            return;
        }
        await this.resume(demande.id);
    }

    private async ensureTicket(demande: RecrutementDemande, entityManager: EntityManager) {
        const staffRoleId = await this.getStaffRoleId();
        const me = await this.bot.guild.members.fetchMe();
        if (!me.permissions.has([P.ManageRoles, P.ManageNicknames, P.ManageChannels])) {
            throw new Error('Le bot doit pouvoir gérer les rôles, pseudos et salons.');
        }
        if (!demande.channelId) {
            const categoryId = await settingsService.getString(SettingKeys.bot.recrutement.categoryAdmission);
            const category = categoryId ? await this.bot.guild.channels.fetch(categoryId) : null;
            if (!category || category.type !== ChannelType.GuildCategory || !category.permissionsFor(me)?.has(P.ManageChannels)) {
                throw new Error(`${SettingKeys.bot.recrutement.categoryAdmission} doit désigner une catégorie gérable.`);
            }
            const marker = ticketMarker(demande);
            const channels = await this.bot.guild.channels.fetch();
            let ticket = channels.find(c => c?.type === ChannelType.GuildText && c.topic === marker) as TextChannel | undefined;
            if (!ticket) {
                const member = await this.bot.guild.members.fetch(demande.applicantId);
                ticket = await this.bot.guild.channels.create({
                    name: `admission-${member.user.username}`.slice(0, 100), type: ChannelType.GuildText,
                    parent: category.id, topic: marker,
                    permissionOverwrites: [
                        { id: this.bot.guild.id, deny: [P.ViewChannel] },
                        { id: demande.applicantId, allow: TICKET_PERMISSIONS },
                        { id: me.id, allow: [...TICKET_PERMISSIONS, P.ManageChannels, P.ManageMessages, P.EmbedLinks] },
                        { id: staffRoleId, allow: TICKET_PERMISSIONS },
                    ],
                });
            }
            demande.channelId = ticket.id;
            await entityManager.flush();
        }
    }

    /** Ticket Mentora d'un dossier en attente de mentor : idempotent grâce au marqueur placé dans le sujet du salon. */
    private async ensureMentoraTicket(demande: RecrutementDemande, entityManager: EntityManager) {
        if (demande.mentorship?.mentoraChannelId && demande.mentorship.mentoraMessageId) return;
        const staffRoleId = await this.getStaffRoleId();
        const parrainRoleId = await settingsService.getString(SettingKeys.bot.recrutement.roleParrain);
        if (!/^\d{17,20}$/.test(parrainRoleId ?? '') || parrainRoleId === this.bot.guild.id || !await this.bot.guild.roles.fetch(parrainRoleId)) {
            throw new Error(`Le paramètre ${SettingKeys.bot.recrutement.roleParrain} doit désigner le rôle Parrain.`);
        }
        const me = await this.bot.guild.members.fetchMe();
        if (!me.permissions.has([P.ManageRoles, P.ManageNicknames, P.ManageChannels])) {
            throw new Error('Le bot doit pouvoir gérer les rôles, pseudos et salons.');
        }
        let ticket = demande.mentorship?.mentoraChannelId ? await this.bot.guild.channels.fetch(demande.mentorship.mentoraChannelId).catch(() => null) : null;
        if (ticket && ticket.type !== ChannelType.GuildText) ticket = null;
        if (!ticket) {
            const categoryId = await settingsService.getString(SettingKeys.bot.recrutement.categoryMentora);
            const category = categoryId ? await this.bot.guild.channels.fetch(categoryId) : null;
            if (!category || category.type !== ChannelType.GuildCategory || !category.permissionsFor(me)?.has(P.ManageChannels)) {
                throw new Error(`${SettingKeys.bot.recrutement.categoryMentora} doit désigner une catégorie gérable.`);
            }
            const marker = `mentora:${demande.guildId}:${demande.id}`;
            const channels = await this.bot.guild.channels.fetch();
            ticket = (channels.find(c => c?.type === ChannelType.GuildText && c.topic === marker) as TextChannel | undefined) ?? null;
            if (!ticket) {
                const member = await this.bot.guild.members.fetch(demande.applicantId);
                ticket = await this.bot.guild.channels.create({
                    name: `mentora-${member.user.username}`.slice(0, 100), type: ChannelType.GuildText,
                    parent: category.id, topic: marker,
                    permissionOverwrites: [
                        { id: this.bot.guild.id, deny: [P.ViewChannel] },
                        { id: demande.applicantId, allow: TICKET_PERMISSIONS },
                        { id: parrainRoleId, allow: TICKET_PERMISSIONS },
                        { id: staffRoleId, allow: TICKET_PERMISSIONS },
                        { id: me.id, allow: [...TICKET_PERMISSIONS, P.ManageChannels, P.ManageMessages, P.EmbedLinks] },
                    ],
                });
            }
        }
        demande.mentorship = { ...demande.mentorship, mentoraChannelId: ticket.id };
        await entityManager.flush();
        const channel = await this.getTextChannel(ticket.id);
        const welcome = await ParrainageView.mentora(this.bot, demande).send(channel, {
            content: `<@${demande.applicantId}>`,
            embeds: [mentoraEmbed(demande)],
            allowedMentions: { users: [demande.applicantId], parse: [] },
        });
        demande.mentorship = { ...demande.mentorship, mentoraMessageId: welcome.id };
        await entityManager.flush();
    }

    private async syncPostulantAccess(demande: RecrutementDemande, entityManager: EntityManager) {
        const restricted = ['waiting_rsi', 'review'].includes(demande.status);
        const channels = await this.bot.guild.channels.fetch();
        const saved = demande.postulantChannelAccess ?? {};
        if (restricted) {
            const roleId = await settingsService.getString(SettingKeys.bot.roles.postulant);
            const role = roleId ? await this.bot.guild.roles.fetch(roleId) : null;
            if (!role) throw new Error('Le rôle Postulant est introuvable.');
            const admissionCategory = await settingsService.getString(SettingKeys.bot.recrutement.categoryAdmission);
            // Sauvegarder tous les états avant de modifier une catégorie synchronisée.
            for (const channel of channels.values()) {
                if (!channel || !('permissionOverwrites' in channel) || channel.id === demande.channelId || channel.id === admissionCategory) continue;
                const roleAccess = channel.permissionOverwrites.cache.get(role.id);
                const granted = roleAccess?.allow.has(P.ViewChannel)
                    || (!channel.permissionsFor(this.bot.guild.roles.everyone)?.has(P.ViewChannel)
                        && channel.permissionsFor(role)?.has(P.ViewChannel));
                if (!granted || saved[channel.id]) continue;
                const overwrite = channel.permissionOverwrites.cache.get(demande.applicantId);
                saved[channel.id] = {
                    hadOverwrite: !!overwrite,
                    viewChannel: overwrite?.allow.has(P.ViewChannel) ? true : overwrite?.deny.has(P.ViewChannel) ? false : null,
                };
            }
            demande.postulantChannelAccess = saved;
            await entityManager.flush();
            // Les enfants d’abord évitent de sauvegarder un refus propagé par leur catégorie.
            const ordered = [...channels.values()].sort((a, b) => Number(a?.type === ChannelType.GuildCategory) - Number(b?.type === ChannelType.GuildCategory));
            for (const channel of ordered) {
                if (!channel || !saved[channel.id] || !('permissionOverwrites' in channel)) continue;
                if (!channel.permissionOverwrites.cache.get(demande.applicantId)?.deny.has(P.ViewChannel)) {
                    await editMemberOverwrite(channel, demande.applicantId, { ViewChannel: false }, 'Recrutement : accès réservé à l’étape entretien vocal');
                }
            }
        } else {
            // Restaurer uniquement ViewChannel, sans toucher aux autres droits individuels.
            const ordered = Object.keys(saved).sort((a, b) => Number(channels.get(b)?.type === ChannelType.GuildCategory) - Number(channels.get(a)?.type === ChannelType.GuildCategory));
            for (const channelId of ordered) {
                const channel = channels.get(channelId);
                const previous = saved[channelId];
                if (channel && 'permissionOverwrites' in channel) {
                    const overwrite = channel.permissionOverwrites.cache.get(demande.applicantId);
                    if (overwrite?.deny.has(P.ViewChannel)) {
                        const restored = await editMemberOverwrite(channel, demande.applicantId, { ViewChannel: previous.viewChannel }, 'Recrutement : fin du blocage des accès Postulant');
                        if (restored && 'permissionOverwrites' in restored && !previous.hadOverwrite && restored.permissionOverwrites.cache.get(demande.applicantId)?.allow.bitfield === 0n
                            && restored.permissionOverwrites.cache.get(demande.applicantId)?.deny.bitfield === 0n) {
                            await channel.permissionOverwrites.delete(demande.applicantId);
                        }
                    }
                }
                delete saved[channelId];
            }
            demande.postulantChannelAccess = saved;
            await entityManager.flush();
        }
    }

    private async applyPendingStatus(demande: RecrutementDemande) {
        const target = demande.pendingStatus;
        if (!target) {
            return;
        }
        if (target === 'integrated') {
            return; // Déjà membre : aucun rôle ni accès à modifier.
        }
        const ticket = await this.getTextChannel(demande.channelId!);
        if (target === 'expired') {
            const member = await this.bot.guild.members.fetch({ user: demande.applicantId, force: true }).catch((err: { code?: number }) => {
                if (err.code === 10007) return null;
                throw err;
            });
            const roleId = await settingsService.getString(SettingKeys.bot.roles.postulant);
            if (member && roleId) await member.roles.remove(roleId, 'Ticket de recrutement expiré');
            await editMemberOverwrite(ticket, demande.applicantId, { ViewChannel: false, SendMessages: false, ReadMessageHistory: false });
            return;
        }
        const member = await this.bot.guild.members.fetch({ user: demande.applicantId, force: true });
        if (target === 'review') {
            return; // Dépôt RSI déclaré : aucun compte du site ni profil RH à ce stade.
        }
        if (target === 'refused') {
            const removable = member.roles.cache.filter(r => r.id !== member.guild.id && !r.managed);
            if (removable.some(r => !r.editable)) {
                throw new Error('Le bot ne peut pas retirer tous les rôles : vérifier sa position.');
            }
            for (const id of removable.keys()) {
                await member.roles.remove(id, 'Candidature refusée');
            }
            try {
                await member.setNickname(recruitmentNickname(member.displayName, ''), 'Candidature refusée');
            } catch (error) {
                await this.logger.error({ err: error, memberId: member.id }, 'Impossible de modifier le pseudonyme du membre');
            }
        } else if (target === 'awaiting_mentor') {
            return; // Entretien validé : ni rôle ni pseudo ne changent, le candidat reste Postulant [P].
        } else if (target === 'postulant') {
            try {
                await member.setNickname(recruitmentNickname(member.displayName, '[P]'), 'Dépôt RSI validé');
            } catch (error) {
                await this.logger.error({ err: error, memberId: member.id }, 'Impossible de modifier le pseudonyme du membre');
            }
        } else {
            const postulantRoleId = await settingsService.getString(SettingKeys.bot.roles.postulant);
            const candidateRoleId = await settingsService.getString(SettingKeys.bot.recrutement.roleCandidat);
            if (!candidateRoleId || candidateRoleId === postulantRoleId || candidateRoleId === this.bot.roleMember?.id) {
                throw new Error('Le rôle Candidat doit être renseigné et distinct des rôles Postulant et Membre.');
            }
            await member.roles.add(candidateRoleId, 'Validation RH du recrutement');
            if (postulantRoleId) {
                await member.roles.remove(postulantRoleId, 'Changement de statut de recrutement');
            }
            try {
            await member.setNickname(recruitmentNickname(member.displayName, '[C-1CC]'));
            } catch (error) {
                await this.logger.error({ err: error, memberId: member.id }, 'Impossible de modifier le pseudonyme du membre');
            }
            // Compte du site créé au passage Candidat (pas de profil RH avant l'acceptation).
            // Membre rechargé pour que le pseudo et les rôles à jour soient ceux enregistrés ; rejouable sans effet.
            const refreshed = await this.bot.guild.members.fetch({ user: demande.applicantId, force: true });
            await this.bot.db.insertAndGetUser(refreshed);
        }
    }

    private async notifySyncFailure(demande: RecrutementDemande, error: unknown) {
        const previousError = demande.lastError;
        demande.lastError = error instanceof Error ? error.message : String(error);
        if (previousError !== demande.lastError && demande.notificationChannelId) {
            try {
                const staffChannel = await this.bot.guild.channels.fetch(demande.notificationChannelId);
                if (staffChannel?.isThread() && staffChannel.archived) {
                    await staffChannel.setArchived(false);
                }
                if (staffChannel && (staffChannel.isThread() || staffChannel.type === ChannelType.GuildText)) {
                    await staffChannel.send({ content: `⚠️ Demande n°${demande.id} : opération non terminée, reprise automatique prévue. ${demande.lastError}`.slice(0, 1900), allowedMentions: { parse: [] } });
                }
            } catch (noticeError) {
                await this.logger.error({ err: noticeError, demandeId: demande.id }, 'Notification de reprise impossible');
            }
        }
    }

    async resume(id: number) {
        let cause: unknown;
        const error = await this.withLockedRequest(id, async (demande, entityManager) => {
            try {
                if (['waiting_rsi', 'review'].includes(demande.status)) {
                    await this.syncPostulantAccess(demande, entityManager);
                }
                // Ticket supprimé d'un dossier clos : jamais de salon recréé (ticket #41).
                if (!ticketDeleted(demande)) await this.ensureTicket(demande, entityManager);
                if (demande.pendingStatus) {
                    await this.applyPendingStatus(demande);
                    demande.status = demande.pendingStatus;
                    demande.pendingStatus = undefined;
                    if (demande.status === 'candidate') {
                        demande.candidateAt = new Date();
                        demande.mentorship = { ...demande.mentorship, waitingSince: demande.candidateAt.toISOString(), remindedAt: undefined };
                    } else if (demande.status === 'awaiting_mentor') {
                        demande.mentorship = { ...demande.mentorship, waitingSince: new Date().toISOString(), remindedAt: undefined };
                    }
                    demande.needsSync = true;
                    await entityManager.flush();
                }
                // Après l'enregistrement du statut : une erreur de configuration ne bloque pas la transition (reprise par le scheduler).
                if (demande.status === 'awaiting_mentor') {
                    await this.ensureMentoraTicket(demande, entityManager);
                }
                if (!['waiting_rsi', 'review'].includes(demande.status) && Object.keys(demande.postulantChannelAccess ?? {}).length) {
                    await this.syncPostulantAccess(demande, entityManager);
                }
                if (demande.status === 'postulant') {
                    const member = await this.bot.guild.members.fetch({ user: demande.applicantId, force: true });
                    const nickname = recruitmentNickname(member.displayName, '[P]');
                    if (member.displayName !== nickname) {
                        try {
                            await member.setNickname(nickname, 'Demande de recrutement Postulant');
                        } catch (error) {
                            await this.logger.error({ err: error, memberId: member.id }, 'Impossible de modifier le pseudonyme du membre');
                        }
                    }
                }
                if (demande.needsSync) {
                    await this.syncMessages(demande, entityManager);
                    demande.needsSync = false;
                }
                demande.lastError = undefined;
                await entityManager.flush();
                return null;
            } catch (error) {
                cause = error;
                await this.notifySyncFailure(demande, error);
                demande.needsSync = true;
                await entityManager.flush();
                return demande.lastError;
            }
        });
        if (error) {
            const failure = new Error(error);
            if (cause instanceof Error) failure.stack = `${failure.stack}\nCause : ${cause.stack}`; // garde la trace de l'erreur d'origine
            throw failure;
        }
    }

    /**
     * Supprime le salon d'admission d'un dossier clos depuis au moins `days` jours (ticket #41). Retourne true si le
     * ticket est désormais considéré comme supprimé (supprimé maintenant ou déjà absent), false si rien n'a été fait :
     * dossier non dû (rouvert, désactivé, déjà traité) ou salon dont le sujet n'est pas exactement le marqueur du dossier.
     * Journalisation : identifiant du dossier uniquement.
     */
    async deleteClosedTicket(id: number, days: number): Promise<boolean> {
        return this.withLockedRequest(id, async (demande, entityManager) => {
            if (!closedTicketDue(demande, Date.now(), days)) return false;
            const channel = await this.bot.guild.channels.fetch(demande.channelId!).catch((err: { code?: number }) => {
                if (err.code === 10003) return null; // salon inconnu : déjà supprimé
                throw err;
            });
            if (channel) {
                if (channel.type !== ChannelType.GuildText || channel.topic !== ticketMarker(demande)) {
                    await this.logger.warn({ demandeId: demande.id }, 'Suppression du ticket clos refusée : le sujet du salon ne correspond pas au dossier');
                    return false;
                }
                try {
                    await channel.delete(`Ticket de recrutement clos depuis plus de ${days} jour(s)`);
                } catch (err) {
                    if ((err as { code?: number }).code !== 10003) throw err;
                }
            }
            demande.mentorship = { ...demande.mentorship, ticketDeletedAt: new Date().toISOString() };
            await entityManager.flush();
            await this.logger.info({ demandeId: demande.id }, channel ? 'Ticket de recrutement clos supprimé' : 'Ticket de recrutement clos déjà supprimé');
            return true;
        });
    }

    private async syncMessages(demande: RecrutementDemande, entityManager: EntityManager) {
        if (!ticketDeleted(demande)) {
            await this.syncWelcomeMessage(demande, entityManager);
            await this.syncTicketUpdate(demande, entityManager);
        }
        await this.syncStaffNotification(demande, entityManager);
    }

    private async syncTicketUpdate(demande: RecrutementDemande, entityManager: EntityManager) {
        const decision = demande.decisions[demande.decisions.length - 1];
        if (!decision || decision.to !== demande.status || decision.ticketMessageId) return;
        const delai = formatDays(await ticketInactivityDays());

        const updates: Partial<Record<RecrutementStatus, string>> = {
            review: 'Votre dépôt de candidature RSI a bien été déclaré. Merci de patienter : les RH vont vérifier votre candidature et poursuivre le processus avec vous.',
            postulant: `Les RH ont validé votre candidature RSI. La prochaine étape est un entretien vocal avec les RH : convenez d’un rendez-vous dans ce ticket. Les salons autorisés au rôle Postulant sont désormais accessibles. Le délai d’expiration de ${delai} ne s’applique plus.`,
            awaiting_mentor: `Les RH ont validé votre entretien. Un ticket Mentora est ouvert${demande.mentorship?.mentoraChannelId ? ` : <#${demande.mentorship.mentoraChannelId}>` : ''}. Vous restez Postulant [P] jusqu’à l’engagement d’un mentor.`,
            candidate: 'Votre mentor est engagé : vous êtes désormais Candidat. Votre préfixe est [C-1CC] et votre rôle Candidat vous a été attribué.',
            refused: 'Les RH ont refusé votre candidature. Votre parcours de recrutement est terminé.',
            expired: `Votre ticket a été fermé après ${delai} sans activité. Votre rôle Postulant a été retiré.`,
        };
        const update = updates[demande.status];
        if (!update) return;
        const ticket = await this.getTextChannel(demande.channelId!);
        const reason = demande.status === 'refused' && decision.reason ? `\nMotif : ${decision.reason}` : '';
        // Annonce du délai de suppression : refused et expired seulement (integrated n'a pas de message, pas de nouvelle mention).
        const notice = demande.status === 'refused' || demande.status === 'expired' ? closedTicketNotice(demande, await closedTicketRetentionDays()) : null;
        const message = await ticket.send({
            content: `<@${demande.applicantId}> — ${update}${reason}${notice ? `\n${notice}` : ''}`,
            allowedMentions: { parse: [] },
        });
        decision.ticketMessageId = message.id;
        await entityManager.flush();
    }

    private async syncWelcomeMessage(demande: RecrutementDemande, entityManager: EntityManager) {
        const ticket = await this.getTextChannel(demande.channelId!);
        const decision = demande.decisions[demande.decisions.length - 1];
        const details = [`**${recruitmentLabels[demande.status]}**`];
        const delai = formatDays(await ticketInactivityDays());
        if (demande.status === 'review') {
            details.push('Votre dépôt de candidature RSI a bien été déclaré. Merci de patienter pendant que les RH vérifient votre candidature et poursuivent le processus.');
        }
        if (demande.status === 'waiting_rsi') {
            details.push(`Vous avez ${delai} pour déposer votre candidature sur [la page RSI du 1CC](https://robertsspaceindustries.com/orgs/1CC). Les RH vérifieront ensuite votre inscription.`,
                `Chaque message de votre part ou d’un membre du staff dans ce ticket relance le délai de ${delai}. Sans activité, le ticket sera fermé et votre rôle Postulant sera retiré.`);
        } else if (demande.status === 'review') {
            details.push(`Chaque message de votre part ou d’un membre du staff relance le délai de ${delai}. Ce délai reste applicable jusqu’à la validation RSI par les RH.`);
        } else if (demande.status === 'postulant') {
            details.push(`Votre candidature RSI est validée. Prenez rendez-vous pour un entretien vocal avec les RH. Les salons autorisés au rôle Postulant sont désormais accessibles. Le délai d’expiration de ${delai} ne s’applique plus.`);
        } else if (demande.status === 'refused') {
            details.push('Les RH ont refusé votre candidature. Votre parcours de recrutement est terminé.');
        } else if (demande.status === 'expired') {
            details.push(`Le ticket a été fermé après ${delai} sans activité. Votre rôle Postulant a été retiré. Contactez les RH pour une nouvelle demande.`);
        }
        if (decision) {
            details.push(`Dernière décision : ${recruitmentLabels[decision.to]} — <@${decision.actorId}>.`, decision.reason || '');
        }
        if (demande.status === 'awaiting_mentor') {
            details.push(`Votre entretien est validé. Un ticket Mentora est ouvert${demande.mentorship?.mentoraChannelId ? ` : <#${demande.mentorship.mentoraChannelId}>` : ''}. Vous restez Postulant [P] jusqu’à l’engagement d’un mentor.`);
        }
        if (demande.status === 'candidate') {
            details.push('Votre passage Candidat est validé. Les RH organisent votre parrainage pour découvrir l’ensemble du 1CC.');
        }
        const closedNotice = closedTicketNotice(demande, await closedTicketRetentionDays());
        if (closedNotice) details.push(closedNotice);
        const welcomeView = RecrutementView.ticket(this.bot, demande);
        const oldWelcome = demande.welcomeMessageId ? await ticket.messages.fetch(demande.welcomeMessageId).catch((error: { code?: number }) => {
            if (error.code === 10008) {
                return null;
            }
            throw error;
        }) : null;
        const welcome = await welcomeView.sendOrEdit(ticket, oldWelcome, {
            content: `<@${demande.applicantId}>`, allowedMentions: { parse: [] },
            embeds: [new EmbedBuilder().setTitle('Votre candidature 1CC').setDescription(details.join('\n\n')).setTimestamp(demande.openedAt)],
        });
        demande.welcomeMessageId = welcome.id;
        await entityManager.flush();
        if (!welcome.pinned) {
            await welcome.pin();
        }
    }

    private async syncStaffNotification(demande: RecrutementDemande, entityManager: EntityManager) {
        const decision = demande.decisions[demande.decisions.length - 1];
        if (!demande.notificationChannelId) {
            const staffChannel = await this.getTextChannel(await settingsService.getString(SettingKeys.bot.channels.rh));
            const me = await this.bot.guild.members.fetchMe();
            if (staffChannel.permissionsFor(this.bot.guild.roles.everyone)?.has(P.ViewChannel)) {
                throw new Error('Le salon RH doit être privé pour @everyone.');
            }
            if (!staffChannel.permissionsFor(me)?.has([P.CreatePublicThreads, P.SendMessagesInThreads])) {
                throw new Error('Le bot ne peut pas gérer le fil RH.');
            }
            await staffChannel.threads.fetchActive();
            const thread = staffChannel.threads.cache.find(t => t.name === 'Candidatures' && !t.archived)
                ?? await staffChannel.threads.create({ name: 'Candidatures', autoArchiveDuration: 10080 });
            demande.notificationChannelId = thread.id;
            await entityManager.flush();
        }
        const staffChannel = await this.bot.guild.channels.fetch(demande.notificationChannelId);
        if (!staffChannel || (!staffChannel.isThread() && staffChannel.type !== ChannelType.GuildText)) {
            throw new Error('Fil de suivi RH introuvable.');
        }
        if (staffChannel.isThread() && staffChannel.archived) {
            await staffChannel.setArchived(false);
        }
        const roleId = await this.getStaffRoleId();
        const rhRole = await this.bot.guild.roles.fetch(roleId);
        const member = await this.bot.guild.members.fetch(demande.applicantId);
        const openedAt = demande.openedAt.toLocaleString('fr-FR', {
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit',
        });
        const embed = new EmbedBuilder()
            .setTitle('Annonce Candidature')
            .setDescription(`<@&${roleId}>\nUn nouveau dossier vient d’être ouvert pour **${member.displayName}** le **${openedAt}**.\nMerci de bien vouloir prendre en charge cette candidature dès que possible.`)
            .setColor(rhRole?.color || 0x00AE86)
            .setThumbnail(member.user.displayAvatarURL())
            .addFields(
                { name: 'Lien vers la liste des candidatures', value: '[Candidatures 1CC](https://robertsspaceindustries.com/en/orgs/1CC/admin/applications)', inline: true },
                { name: 'Contacter le candidat', value: `[Envoyer un message privé](https://discord.com/users/${demande.applicantId})`, inline: true },
                { name: 'Ticket de recrutement', value: ticketDeleted(demande) ? 'Ticket supprimé' : `<#${demande.channelId}>`, inline: true },
                { name: 'Parcours', value: recruitmentLabels[demande.status] },
            );
        if (demande.submittedAt) {
            embed.addFields({ name: 'Dépôt déclaré', value: demande.submittedAt.toISOString() });
        }
        if (demande.candidateAt) {
            embed.addFields({ name: 'Passage Candidat', value: demande.candidateAt.toISOString() });
        }
        if (demande.status === 'candidate' && this.bot.parrainageManager) {
            embed.addFields({ name: 'Parrainage', value: await this.bot.parrainageManager.summary(demande) });
        }
        if (demande.status === 'awaiting_mentor' && demande.mentorship?.mentoraChannelId) {
            embed.addFields({ name: 'Ticket Mentora', value: `<#${demande.mentorship.mentoraChannelId}>`, inline: true });
        }
        if (decision) {
            embed.addFields({ name: 'Dernière décision', value: `<@${decision.actorId}> — ${decision.at}${decision.reason ? `\n${decision.reason}` : ''}`.slice(0, 1024) });
        }
        const old = demande.notificationMessageId ? await staffChannel.messages.fetch(demande.notificationMessageId).catch((error: { code?: number }) => {
            if (error.code === 10008) {
                return null;
            }
            throw error;
        }) : null;
        const notification = await RecrutementView.staff(this.bot, demande, demande.status === 'candidate' && !!this.bot.parrainageManager && await this.bot.parrainageManager.periodEnded(demande)).sendOrEdit(staffChannel, old, {
            content: '',
            embeds: [embed],
            allowedMentions: { parse: [], roles: [], users: [] },
        });
        demande.notificationMessageId = notification.id;
        await entityManager.flush();
    }

    private async recordDecision(demandeId: number, interaction: ButtonInteraction | ModalSubmitInteraction, data: Record<string, unknown>) {
        await this.withLockedRequest(demandeId, async (demande, entityManager) => {
            const member = await this.bot.guild.members.fetch({ user: interaction.user.id, force: true });
            if (interaction.customId === RecruitmentActions.Submit) {
                if (demande.applicantId !== member.id || interaction.channelId !== demande.channelId) {
                    throw new Error('Seul le demandeur peut confirmer dans son ticket.');
                }
            } else if (!await this.isStaffMember(member)) {
                throw new Error('Action réservée aux RH et administrateurs.');
            }
            if (demande.pendingStatus) {
                throw new Error('Une opération est en cours de reprise. Les RH peuvent consulter les journaux.');
            }
            if (data.expectedStatus && data.expectedStatus !== demande.status) {
                throw new Error('La candidature a évolué depuis cette confirmation.');
            }
            const target = recruitmentTarget(interaction.customId, demande.status);
            demande.pendingStatus = target;
            demande.needsSync = true;
            if (target === 'review' || (target === 'postulant' && !demande.submittedAt)) {
                demande.submittedAt = new Date();
            }
            demande.decisions.push({ from: demande.status, to: target, actorId: member.id, at: new Date().toISOString(),
                reason: interaction.isModalSubmit() ? interaction.fields.getTextInputValue('reason').trim() : undefined });
            await entityManager.flush();
        });
    }

    async handler(interaction: ButtonInteraction | ModalSubmitInteraction, data: Record<string, unknown>) {
        try {
            if (interaction.guildId !== this.bot.guild.id) {
                throw new Error('Serveur invalide.');
            }
            if (interaction.customId === RecruitmentActions.Ticket) {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                const demande = await this.bot.db.getEm().findOne(RecrutementDemande, { guildId: interaction.guildId, applicantId: interaction.user.id });
                let response = 'Sélectionnez « Je postule » dans l’intégration Discord. Si vous avez une ancienne candidature, contactez les RH.';
                if (demande) {
                    const hasActiveTicket = demande.channelId && !ticketDeleted(demande) && !['refused', 'expired', 'integrated'].includes(demande.status);
                    response = hasActiveTicket
                        ? `Votre ticket : <#${demande.channelId}>`
                        : 'Votre demande est terminée. Contactez les RH.';
                }
                await interaction.editReply(response);
                return;
            }
            if (typeof data.demandeId !== 'number' || data.guildId !== interaction.guildId) {
                throw new Error('Contexte de candidature invalide.');
            }
            if (data.actorId && data.actorId !== interaction.user.id) {
                throw new Error('Cette confirmation ne vous appartient pas.');
            }
            if (interaction.customId === RecruitmentActions.Refuse && interaction.isButton()) {
                const member = await this.bot.guild.members.fetch({ user: interaction.user.id, force: true });
                if (!await this.isStaffMember(member)) {
                    throw new Error('Action réservée aux RH et administrateurs.');
                }
                const demande = await this.bot.db.getEm().findOneOrFail(RecrutementDemande, { id: data.demandeId, guildId: interaction.guildId });
                recruitmentTarget(RecruitmentActions.ConfirmRefuse, demande.status);
                const view = RecrutementView.refusal(this.bot, demande, interaction.user.id);
                await view.replyOrEditInteraction(interaction, { content: 'Confirmer le refus de cette candidature ? Un motif pourra être saisi.', flags: MessageFlags.Ephemeral }, true);
                return;
            }
            if (interaction.customId === RecruitmentActions.ConfirmRefuse && interaction.isButton()) {
                const member = await this.bot.guild.members.fetch({ user: interaction.user.id, force: true });
                if (!await this.isStaffMember(member)) {
                    throw new Error('Action réservée aux RH et administrateurs.');
                }
                const demande = await this.bot.db.getEm().findOneOrFail(RecrutementDemande, { id: data.demandeId, guildId: interaction.guildId });
                await interaction.showModal(RecrutementView.refusal(this.bot, demande, interaction.user.id).modal![0]);
                return;
            }
            const demandeId = data.demandeId;
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            await this.recordDecision(demandeId, interaction, data);
            await this.resume(demandeId);
            if (interaction.customId === RecruitmentActions.Interview && this.bot.parrainageManager) {
                await this.bot.parrainageManager.staffPanel(interaction, demandeId, true);
            } else await interaction.editReply('Demande mise à jour.');
        } catch (error) {
            await this.logger.error({ err: error }, 'Action de recrutement impossible');
            const content = `Action non terminée : ${error instanceof Error ? error.message : 'erreur interne'}. Une opération déjà enregistrée sera reprise automatiquement.`;
            if (interaction.deferred || interaction.replied) {
                await interaction.editReply({ content });
            } else {
                await interaction.reply({ content, flags: MessageFlags.Ephemeral });
            }
        }
    }

    async onMessage(message: Message) {
        if (message.author.bot || message.guildId !== this.bot.guild.id) {
            return;
        }
        const entityManager = this.bot.db.getEm();
        const demande = await entityManager.findOne(RecrutementDemande, { guildId: this.bot.guild.id, channelId: message.channelId });
        if (demande && await this.isRecruitmentActivity(message, demande)) {
            await this.withLockedRequest(demande.id, async (lockedRequest, transaction) => {
                if ((lockedRequest.status === 'waiting_rsi' || lockedRequest.status === 'review') && (!lockedRequest.pendingStatus || lockedRequest.pendingStatus === 'review') && message.createdTimestamp > lockedRequest.lastActivityAt.getTime()) {
                    lockedRequest.lastActivityAt = new Date(message.createdTimestamp);
                    await transaction.flush();
                }
            });
        }
    }

    async publishEngagement() {
        const channelId = await settingsService.getString(SettingKeys.bot.channels.enga);
        if (this.engagementPublishedChannel === channelId) {
            return;
        }
        const channel = await this.getTextChannel(channelId);
        const fetched = await channel.messages.fetch({ limit: 100 });
        const old = fetched.find(m => m.author.id === this.bot.user!.id && m.components.some(row => 'components' in row && row.components.some(c => 'customId' in c && (c.customId === RecruitmentActions.Ticket || c.customId === RecruitmentActions.Apply))));
        await RecrutementView.public(this.bot).sendOrEdit(channel, old, {
            content: '### Rejoindre le 1er Corps Colonial\nCliquez sur « Je postule » (ou sélectionnez-le dans l’intégration Discord) : le rôle Postulant vous est attribué et votre ticket privé est créé automatiquement. Le bouton « Accéder à mon ticket » vous y ramène. Déposez ensuite votre candidature RSI et confirmez son dépôt dans ce ticket. Les RH prendront en charge votre demande.',
            files: [new AttachmentBuilder('res/AFFICHE-1CC.png')], attachments: [],
        });
        this.engagementPublishedChannel = channel.id;
    }
}
