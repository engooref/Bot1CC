import type { BotManager } from '../BotManager.js';
import { BaseComponentView, ViewHandlers } from './BaseView.js';
import { ComponentType } from '../entities/ui/ViewContext.js';
import { RecrutementDemande } from '../entities/recrutement/RecrutementDemande.js';
import { ticketDeleted } from '../utils/ClosedTicket.js';
import { JSONTypeComponent as T, type JSONComponent } from '../utils/Type.js';

export const RecruitmentActions = {
    Ticket: 'recrutement_ticket', Apply: 'button_enga', Submit: 'recrutement_submit', Validate: 'recrutement_validate_rsi',
    Interview: 'recrutement_validate_interview', Refuse: 'recrutement_refuse', ConfirmRefuse: 'recrutement_confirm_refuse',
} as const;
export const recruitmentLabels = {
    waiting_rsi: 'En attente du dépôt RSI', review: 'Dépôt déclaré — vérification RH en attente',
    postulant: 'Postulant — entretien à réaliser', awaiting_mentor: 'Entretien validé — en attente de mentor', candidate: 'Candidat', refused: 'Candidature refusée', expired: 'Demande expirée',
    integrated: 'Déjà intégré comme membre',
};
export default class RecrutementView extends BaseComponentView {
    constructor(bot: BotManager, private context: Record<string, unknown>, definitions: JSONComponent[]) {
        super(bot, ViewHandlers.RecrutementHandler, ComponentType.Button, definitions);
    }
    protected getData() { return this.context; }
    static public(bot: BotManager) {
        return new RecrutementView(bot, {}, [
            { type: T.Button, customId: RecruitmentActions.Apply, label: 'Je postule', style: 'Success' },
            { type: T.Button, customId: RecruitmentActions.Ticket, label: 'Accéder à mon ticket', style: 'Primary' },
        ]);
    }
    static ticket(bot: BotManager, d: RecrutementDemande) {
        return new RecrutementView(bot, { demandeId: d.id, guildId: d.guildId }, [
            { type: T.Button, customId: 'recrutement_rsi_link', label: 'Ouvrir la page RSI', style: 'Link', url: 'https://robertsspaceindustries.com/orgs/1CC' },
            { type: T.Button, customId: RecruitmentActions.Submit, label: 'J’ai déposé ma candidature RSI', style: 'Success', disabled: d.status !== 'waiting_rsi' || !!d.pendingStatus },
        ]);
    }
    static staff(bot: BotManager, d: RecrutementDemande, periodEnded = false) {
        const definitions: JSONComponent[] = [];
        if (d.status === 'waiting_rsi' || d.status === 'review' || d.status === 'postulant') {
            definitions.push({ type: T.Button, customId: d.status === 'postulant' ? RecruitmentActions.Interview : RecruitmentActions.Validate,
                label: d.status === 'postulant' ? 'Valider l’entretien' : 'Candidature RSI vérifiée et validée', style: 'Success', disabled: !!d.pendingStatus },
                { type: T.Button, customId: RecruitmentActions.Refuse, label: 'Refuser', style: 'Danger', disabled: !!d.pendingStatus });
        }
        if (d.status === 'candidate') definitions.push({ type: T.Button, customId: RecruitmentActions.Refuse, label: 'Refuser', style: 'Danger', disabled: !!d.pendingStatus });
        if (d.status === 'candidate' || d.status === 'awaiting_mentor') definitions.push({ type: T.Button, customId: 'parrain_staff', label: 'Gérer le parrainage', style: 'Primary' });
        // Période de candidat terminée : décision RH (ticket #43, lot 2). Les rôles sont revérifiés au clic.
        if (d.status === 'candidate' && periodEnded) definitions.push(
            { type: T.Button, customId: 'parrain_extend', label: 'Reconduire', style: 'Secondary', disabled: !!d.pendingStatus },
            { type: T.Button, customId: 'parrain_reassign', label: 'Réaffecter', style: 'Secondary', disabled: !!d.pendingStatus });
        // Acceptation déléguée au site (ticket #43, lot 3). Les rôles sont revérifiés au clic.
        if (d.status === 'candidate') definitions.push({ type: T.Button, customId: 'parrain_validate', label: 'Finaliser l’admission', style: 'Success', disabled: !!d.pendingStatus });
        definitions.push({ type: T.Button, customId: 'parrain_directory', label: 'Gérer les parrains', style: 'Secondary' });
        if (d.channelId && !ticketDeleted(d)) definitions.push({ type: T.Button, customId: 'recrutement_ticket_link', label: 'Ouvrir le ticket', style: 'Link', url: `https://discord.com/channels/${d.guildId}/${d.channelId}` });
        if (d.status === 'awaiting_mentor' && d.mentorship?.mentoraChannelId) definitions.push({ type: T.Button, customId: 'recrutement_mentora_link', label: 'Ouvrir le ticket Mentora', style: 'Link', url: `https://discord.com/channels/${d.guildId}/${d.mentorship.mentoraChannelId}` });
        return new RecrutementView(bot, { demandeId: d.id, guildId: d.guildId }, definitions);
    }
    static refusal(bot: BotManager, d: RecrutementDemande, actorId: string) {
        return new RecrutementView(bot, { demandeId: d.id, guildId: d.guildId, actorId, expectedStatus: d.status }, [
            { type: T.Button, customId: RecruitmentActions.ConfirmRefuse, label: 'Confirmer le refus', style: 'Danger' },
            { type: T.Modal, customId: RecruitmentActions.ConfirmRefuse, title: 'Confirmer le refus', fields: [
                { customId: 'reason', label: d.status === 'candidate' ? 'Motif du refus (obligatoire)' : 'Motif du refus (facultatif)', style: 'Paragraph', required: d.status === 'candidate', maxLength: 1000 },
            ] },
        ]);
    }
}
