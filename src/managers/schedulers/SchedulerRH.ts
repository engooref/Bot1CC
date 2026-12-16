import { listGuildMembers } from '../../utils/GuildMembers.js';
import { LockMode } from '@mikro-orm/core';
import type { BotManager } from '../../BotManager.js';
import { RecrutementDemande } from '../../entities/recrutement/RecrutementDemande.js';
import { getManagerLogger } from '../../logger.js';
import { expireArrivalPrefix } from '../../utils/ArrivalPrefix.js';
import { SafeMethod } from '../../exception/Safe.js';
import { DEFAULT_TICKET_INACTIVITY_DAYS, arrivalDelayMs, candidatePeriodDays, closedTicketRetentionDays, daysToMs, formatDays, mentorReminderDays, mentorWaitDays, ticketInactivityDays } from '../../utils/RecruitmentDelays.js';
import { MAX_TICKET_DELETIONS_PER_RUN, closedAtOf, closedTicketDue, ticketDeleted } from '../../utils/ClosedTicket.js';
import { candidatePeriodEnd } from '../ParrainageManager.js';
import { notifyRH, staffLink } from '../../utils/NotifyRH.js';
import { SettingKeys } from '../../constants/SettingKeys.js';
import { settingsService } from '../../services/SettingsService.js';

const DEFAULT_INACTIVITY_TIMEOUT = daysToMs(DEFAULT_TICKET_INACTIVITY_DAYS);

export function recruitmentExpired(demande: RecrutementDemande, now: number, timeoutMs = DEFAULT_INACTIVITY_TIMEOUT): boolean {
    return (demande.status === 'waiting_rsi' || demande.status === 'review') && (!demande.pendingStatus || demande.pendingStatus === 'review') && now - demande.lastActivityAt.getTime() >= timeoutMs;
}

const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_INTERVIEW_REMINDER_DAYS = 3;
/** Plan RH : un rappel à 3 j puis un à 6 j (deux rappels), puis arrêt. */
export const MAX_INTERVIEW_REMINDERS = 2;

/** Date d'entrée dans l'étape Postulant, déduite de l'historique ; undefined si inconnue. */
export function postulantSince(demande: Pick<RecrutementDemande, 'decisions'>): number | undefined {
    for (let i = demande.decisions.length - 1; i >= 0; i--) {
        if (demande.decisions[i].to === 'postulant') {
            const at = Date.parse(demande.decisions[i].at);
            return Number.isNaN(at) ? undefined : at;
        }
    }
    return undefined;
}

export function interviewReminderDue(demande: Pick<RecrutementDemande, 'status' | 'pendingStatus' | 'decisions' | 'mentorship'>, now: number, days: number): boolean {
    if (demande.status !== 'postulant' || demande.pendingStatus) return false;
    if ((demande.mentorship?.interviewReminderCount ?? 0) >= MAX_INTERVIEW_REMINDERS) return false;
    const since = postulantSince(demande);
    if (since === undefined) return false;
    const last = demande.mentorship?.interviewRemindedAt ? Date.parse(demande.mentorship.interviewRemindedAt) : NaN;
    return now >= (Number.isNaN(last) ? since : last) + days * DAY;
}

export type DeadlineType = 'ticket_inactivity' | 'interview_reminder' | 'mentor_wait_reminder' | 'candidate_period_end' | 'candidate_period_reminder' | 'ticket_deletion';
export interface DeadlineDelays { inactivityDays: number; interviewDays: number; mentorWaitDays: number; periodDays: number; mentorReminderDays: number; retentionDays: number }

function validTime(iso: unknown): number | undefined {
    const time = typeof iso === 'string' ? Date.parse(iso) : NaN;
    return Number.isNaN(time) ? undefined : time;
}

/**
 * Prochaine échéance automatique d'un dossier (rappel, fermeture ou suppression), ou null s'il n'y en a pas.
 * Lue par le site (champs `nextDeadlineAt` / `nextDeadlineType` du JSON `mentorship`) pour afficher les jours restants.
 * Pour un rappel déjà envoyé, c'est la date du rappel suivant ; une échéance dépassée reste affichée tant qu'elle n'est pas traitée.
 */
export function nextDeadline(d: Pick<RecrutementDemande, 'status' | 'pendingStatus' | 'decisions' | 'mentorship' | 'lastActivityAt' | 'candidateAt' | 'channelId'>, delays: DeadlineDelays): { at: Date; type: DeadlineType } | null {
    const at = (ms: number | undefined, type: DeadlineType) => ms === undefined || Number.isNaN(ms) ? null : { at: new Date(ms), type };
    if (d.pendingStatus && d.pendingStatus !== 'review') return null;
    switch (d.status) {
        case 'waiting_rsi': case 'review':
            return at(d.lastActivityAt.getTime() + daysToMs(delays.inactivityDays), 'ticket_inactivity');
        case 'postulant': {
            if ((d.mentorship?.interviewReminderCount ?? 0) >= MAX_INTERVIEW_REMINDERS) return null;
            const base = validTime(d.mentorship?.interviewRemindedAt) ?? postulantSince(d);
            return at(base === undefined ? undefined : base + delays.interviewDays * DAY, 'interview_reminder');
        }
        case 'awaiting_mentor': {
            if (d.mentorship?.remindedAt) return null;
            const since = validTime(d.mentorship?.waitingSince);
            return at(since === undefined ? undefined : since + daysToMs(delays.mentorWaitDays), 'mentor_wait_reminder');
        }
        case 'candidate': {
            if (d.mentorship?.closedAt) return closedTicketDeadline(d, delays);
            const end = candidatePeriodEnd(d, delays.periodDays);
            if (!end) return null;
            const last = validTime(d.mentorship?.periodRemindedAt);
            if (last !== undefined && last >= end.getTime()) return at(last + daysToMs(delays.mentorReminderDays), 'candidate_period_reminder');
            return at(end.getTime(), 'candidate_period_end');
        }
        default:
            return closedTicketDeadline(d, delays);
    }
}

function closedTicketDeadline(d: Pick<RecrutementDemande, 'status' | 'decisions' | 'mentorship' | 'channelId'>, delays: DeadlineDelays): { at: Date; type: DeadlineType } | null {
    if (delays.retentionDays <= 0 || !d.channelId || ticketDeleted(d)) return null;
    const closedAt = closedAtOf(d);
    return closedAt === null ? null : { at: new Date(closedAt + daysToMs(delays.retentionDays)), type: 'ticket_deletion' };
}

export class SchedulerRH {
    private logger = getManagerLogger('SchedulerRH');
    private checking = false;

    constructor(private bot: BotManager) {
        setInterval(() => this.checkRH(), 5 * 60_000).unref();
        void this.checkRH();
    }

    @SafeMethod
    async checkRH(): Promise<void> {
        if (this.checking) return;
        this.checking = true;
        try {
            const arrivalMs = await arrivalDelayMs();
            const inactivityDays = await ticketInactivityDays();
            const inactivityMs = daysToMs(inactivityDays);
            try {
                const members = await listGuildMembers(this.bot.guild);
                for (const member of members.values()) {
                    try {
                        await expireArrivalPrefix(member, Date.now(), arrivalMs);
                        await this.bot.recrutementManager.onMember(member);
                    } catch (err) {
                        await this.logger.error({ err, applicantId: member.id }, 'Suivi du membre RH impossible');
                    }
                }
            } catch (err) {
                // Les dossiers connus et les parrainages restent traités si le recensement échoue.
                await this.logger.error({ err }, 'Liste des membres RH indisponible ; poursuite des dossiers existants');
            }
            try {
                await this.bot.recrutementManager.publishEngagement();
            } catch (err) {
                await this.logger.error({ err }, 'Publication Engagez-vous impossible');
            }
            try { await this.bot.parrainageManager?.check(); }
            catch (err) { await this.logger.error({ err }, 'Suivi des parrainages impossible'); }
            const reminderDays = await this.interviewReminderDays();
            const delays: DeadlineDelays = {
                inactivityDays, interviewDays: reminderDays, mentorWaitDays: await mentorWaitDays(), periodDays: await candidatePeriodDays(),
                mentorReminderDays: await mentorReminderDays(), retentionDays: await closedTicketRetentionDays(),
            };
            const requests = await this.bot.db.getEm().find(RecrutementDemande, { guildId: this.bot.guild.id });
            for (const demande of requests) {
                try {
                    const needsSync = await this.bot.db.getEm().transactional(async em => {
                        const current = await em.findOneOrFail(RecrutementDemande,
                            { id: demande.id, guildId: this.bot.guild.id }, { lockMode: LockMode.PESSIMISTIC_WRITE });
                        if (await this.alreadyMember(current)) {
                            current.pendingStatus = 'integrated';
                            current.needsSync = true;
                            current.decisions.push({ from: current.status, to: 'integrated', actorId: this.bot.user!.id,
                                at: new Date().toISOString(), reason: 'Rôle Membre déjà attribué : demande clôturée sans expiration.' });
                        }
                        if (recruitmentExpired(current, Date.now(), inactivityMs)) {
                            await this.refreshApplicantActivity(current);
                        }
                        if (recruitmentExpired(current, Date.now(), inactivityMs)) {
                            current.pendingStatus = 'expired';
                            current.needsSync = true;
                            current.decisions.push({ from: current.status, to: 'expired', actorId: this.bot.user!.id,
                                at: new Date().toISOString(), reason: `${formatDays(inactivityDays)} sans activité avant validation RSI par les RH.` });
                        }
                        await this.removeExpiredArrivalPrefix(current, arrivalMs);
                        await this.remindInterview(current, reminderDays);
                        await this.recordNextDeadline(current, delays);
                        await em.flush();
                        return current.needsSync || !!current.pendingStatus;
                    });
                    if (needsSync) await this.bot.recrutementManager.resume(demande.id);
                } catch (err) {
                    await this.logger.error({ err, demandeId: demande.id }, 'Suivi de la demande RH impossible');
                }
            }
            await this.deleteClosedTickets(requests);
        } finally {
            this.checking = false;
        }
    }

    /** Supprime les tickets clos échus, 5 au plus par passage ; paramètre à 0 ou négatif : rien n'est supprimé. */
    private async deleteClosedTickets(requests: RecrutementDemande[]): Promise<void> {
        const days = await closedTicketRetentionDays();
        if (days <= 0) return;
        let handled = 0;
        for (const demande of requests) {
            if (handled >= MAX_TICKET_DELETIONS_PER_RUN) break;
            if (!closedTicketDue(demande, Date.now(), days)) continue;
            try {
                if (await this.bot.recrutementManager.deleteClosedTicket(demande.id, days)) handled++;
            } catch (err) {
                handled++; // un échec compte aussi : pas de rafale d'appels Discord en erreur
                await this.logger.error({ err, demandeId: demande.id }, 'Suppression du ticket clos impossible');
            }
        }
    }

    /** Écrit la prochaine échéance dans le JSON `mentorship` (clés conservées), seulement si elle a changé. */
    private async recordNextDeadline(demande: RecrutementDemande, delays: DeadlineDelays) {
        const next = nextDeadline(demande, delays);
        const at = next?.at.toISOString();
        const type = next?.type;
        if (demande.mentorship?.nextDeadlineAt === at && demande.mentorship?.nextDeadlineType === type) return;
        if (!demande.mentorship && !next) return;
        demande.mentorship = { ...demande.mentorship, nextDeadlineAt: at, nextDeadlineType: type };
    }

    private async interviewReminderDays(): Promise<number> {
        const days = await settingsService.getInt(SettingKeys.bot.recrutement.interviewReminderDays, DEFAULT_INTERVIEW_REMINDER_DAYS);
        if (days > 0) return days;
        await this.logger.error({ days }, `Délai de rappel d'entretien invalide : ${DEFAULT_INTERVIEW_REMINDER_DAYS} jours utilisés`);
        return DEFAULT_INTERVIEW_REMINDER_DAYS;
    }

    /** Appelé dans la transaction verrouillée : l'envoi et l'enregistrement du rappel vont ensemble. */
    private async remindInterview(demande: RecrutementDemande, days: number) {
        const now = Date.now();
        if (!interviewReminderDue(demande, now, days)) return;
        const waited = Math.floor((now - postulantSince(demande)!) / DAY);
        await notifyRH(this.bot.guild, demande, `Le dossier de <@${demande.applicantId}> attend un entretien depuis ${waited} jours.\n${staffLink(demande)}`);
        demande.mentorship = { ...demande.mentorship, interviewRemindedAt: new Date(now).toISOString(), interviewReminderCount: (demande.mentorship?.interviewReminderCount ?? 0) + 1 };
    }

    private async alreadyMember(demande: RecrutementDemande): Promise<boolean> {
        const roleId = this.bot.roleMember?.id;
        const openStatus = demande.status === 'waiting_rsi' || demande.status === 'review' || demande.status === 'awaiting_mentor' || demande.status === 'candidate';
        if (!roleId || !openStatus || (demande.pendingStatus && demande.pendingStatus !== 'review')) {
            return false;
        }
        const member = await this.bot.guild.members.fetch({ user: demande.applicantId, force: true }).catch((err: { code?: number }) => {
            if (err.code === 10007) return null;
            throw err;
        });
        return !!member?.roles.cache.has(roleId);
    }

    private async refreshApplicantActivity(demande: RecrutementDemande) {
        if (!demande.channelId) {
            return;
        }
        const channel = await this.bot.guild.channels.fetch(demande.channelId);
        if (!channel?.isTextBased() || !('messages' in channel)) {
            throw new Error(`Ticket de recrutement introuvable : ${demande.channelId}`);
        }
        let before: string | undefined;
        for (;;) {
            const messages = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
            if (!messages.size) {
                return;
            }
            const ordered = [...messages.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
            let latest;
            for (const message of ordered) {
                if (message.createdTimestamp <= demande.lastActivityAt.getTime()) break;
                if (await this.bot.recrutementManager.isRecruitmentActivity(message, demande)) {
                    latest = message;
                    break;
                }
            }
            if (latest) {
                demande.lastActivityAt = new Date(latest.createdTimestamp);
                return;
            }
            const oldest = ordered[ordered.length - 1];
            if (messages.size < 100 || oldest.createdTimestamp <= demande.lastActivityAt.getTime() || before === oldest.id) {
                return;
            }
            before = oldest.id;
        }
    }

    private async removeExpiredArrivalPrefix(demande: RecrutementDemande, arrivalMs: number) {
        if (demande.arrivalTaggedAt && !demande.arrivalRemovedAt && Date.now() - demande.arrivalTaggedAt.getTime() >= arrivalMs) {
            const member = await this.bot.guild.members.fetch(demande.applicantId).catch((error: { code?: number }) => {
                if (error.code === 10007) {
                    return null;
                }
                throw error;
            });
            if (member && /^\[A\]\s*/.test(member.displayName)) {
                try {
                    await member.setNickname(member.displayName.replace(/^\[A\]\s*/, ''), 'Fin du préfixe Arrivant');
                } catch (error) {
                    await this.logger.error({ err: error, memberId: member.id }, 'Impossible de modifier le pseudonyme du membre');
                }
            }
            demande.arrivalRemovedAt = new Date();
        }
    }

}
