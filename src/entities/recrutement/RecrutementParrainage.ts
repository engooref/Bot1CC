import { Entity, PrimaryKey, Property, ManyToOne, type Rel } from '@mikro-orm/core';
import { RecrutementDemande } from './RecrutementDemande.js';

/** `retour` : retour libre du mentor (plan RH) ; les trois autres valeurs ne subsistent que dans les anciens bilans. */
export type ParrainAvis = 'favorable' | 'prolonger' | 'defavorable' | 'retour';
export interface ParrainageDetails {
    actorId?: string;
    endActorId?: string;
    endReason?: string;
    reason?: string;
    relay?: { at: string; reason: string; notified?: boolean };
    reviews?: { avis: ParrainAvis; comment: string; at: string; actorId: string; notified?: boolean }[];
    access?: { channelId: string; hadOverwrite: boolean; permissions: Record<string, boolean | null> };
    accessRestored?: boolean;
    announced?: boolean;
    /** Ticket Mentora : accès individuel accordé au mentor, puis retiré en cas de remplacement. */
    mentoraGranted?: boolean;
    mentoraRevoked?: boolean;
    /** Réaffectation d'un candidat en fin de période (ticket #43) : choix « le mois continue / repart » déjà enregistré. */
    periodChoiceAt?: string;
}
/** Historique des accompagnements, indépendant du profil membre et de l’XP. */
// Schéma géré par Site1CC, ne pas migrer ici.
@Entity({ tableName: 'recruitment_mentorship' })
export class RecrutementParrainage {
    @PrimaryKey() id!: number;
    @ManyToOne(() => RecrutementDemande, { deleteRule: 'restrict' }) demande!: Rel<RecrutementDemande>;
    @Property({ length: 20 }) parrainId!: string;
    @Property({ type: 'json', nullable: true }) details?: ParrainageDetails;
    @Property({ type: Date }) startedAt = new Date();
    @Property({ type: Date, nullable: true }) endedAt?: Date;
}
