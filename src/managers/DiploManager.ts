import { SettingKeys } from '../constants/SettingKeys.js';
import {
    ButtonInteraction, ChannelType, ChatInputCommandInteraction, EmbedBuilder, GuildMember, MessageFlags,
    ModalSubmitInteraction, PermissionFlagsBits, StringSelectMenuInteraction, TextChannel,
} from 'discord.js';
import { LockMode } from '@mikro-orm/core';
import type { EntityManager } from '@mikro-orm/core';
import { BotManager } from '../BotManager.js';
import { settingsService } from '../services/SettingsService.js';
import { getManagerLogger } from '../logger.js';
import type { InteractionData } from '../types/interaction.js';
import { JSONTypeComponent } from '../utils/Type.js';
import type { CommandHandler } from '../utils/SlashCommandManager.js';
import DiploView, { DiploActions, type DiploContext } from '../view/DiploView.js';
import { DiplomatieCorporation, DiplomatieDemande, DiplomatieDemandeStatut as Status, DiplomatieNote } from '../entities/diplomatie/index.js';
import { Ambassade, AMBASSADE_LABELS, AMBASSADE_SETTINGS, DIPLOMACY_EXTRA_USER_IDS } from '../constants/Ambassade.js';

type DiploInteraction = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;
type CorporationChoice = { id: number } | { name: string; channelId?: string };
class DiploError extends Error {}

const NOTE_MAX_LENGTH = 1500;
const NOTES_SHOWN = 10;
/** Notes affichées dans la fiche de corporation, chacune tronquée. */
const CARD_NOTES_SHOWN = 5;
const CARD_NOTE_LENGTH = 150;

/** Messages lus par le candidat : en anglais pour l'ambassade internationale. Les textes du staff restent en français. */
const CANDIDATE_TEXTS: Record<Ambassade, { welcome: (id: string) => string; accepted: (channelId: string) => string; refused: string }> = {
    [Ambassade.Fr]: {
        welcome: id => `Bonjour <@${id}>, bienvenue dans ton fil privé de diplomatie. L’équipe diplomatique examinera ta demande ici.`,
        accepted: channelId => `Votre demande est acceptée. Vous pouvez poursuivre les échanges dans <#${channelId}>.`,
        refused: 'Votre demande de diplomatie a été refusée. Ce fil va être archivé.',
    },
    [Ambassade.International]: {
        welcome: id => `Hello <@${id}>, welcome to your private diplomacy thread. The diplomatic team will review your request here.`,
        accepted: channelId => `Your request has been accepted. You can continue the discussion in <#${channelId}>.`,
        refused: 'Your diplomacy request has been declined. This thread will be archived.',
    },
};

export class DiploManager {
    private readonly logger = getManagerLogger('DiploManager');
    // Sérialise les créations de salons dans ce processus ; le verrou SQL protège les décisions.
    private queue: Promise<unknown> = Promise.resolve();

    /** Membres régularisés par /diplomacy importer : le rôle Ambassadeur qu'on leur donne ne doit pas ouvrir de demande. */
    private readonly suppressed = new Map<string, number>();
    private static readonly SUPPRESS_MS = 2 * 60_000;

    constructor(private readonly bot: BotManager) {}

    public getSlashHandlers(): Record<string, CommandHandler> {
        return { diplomacyHandler: this.diplomacyHandler.bind(this) as CommandHandler };
    }

    private exclusive<T>(action: () => Promise<T>): Promise<T> {
        const task = this.queue.then(action);
        this.queue = task.catch(() => undefined);
        return task;
    }

    public async createRequest(member: GuildMember, ambassade: Ambassade = Ambassade.Fr): Promise<void> {
        await this.exclusive(async () => {
            const until = this.suppressed.get(`${member.id}:${ambassade}`);
            if (until && until > Date.now()) return;
            const em = this.bot.db.getEm();
            const keys = AMBASSADE_SETTINGS[ambassade];
            const international = ambassade === Ambassade.International;
            let demande = await em.findOne(DiplomatieDemande, {
                guildId: member.guild.id, applicantId: member.id, status: Status.Pending, ambassade,
            });
            // Un ambassadeur qui a déjà un salon de corporation dans cette ambassade n'a pas de nouvelle demande à faire.
            if (!demande && await this.hasCorporationAccess(member, ambassade)) return;
            const roleId = await this.diplomatRole();
            const parent = await this.textChannel(await settingsService.getString(keys.channelDemande));
            const staff = await this.textChannel(await settingsService.getString(keys.channel));
            await this.openRequestChannel(parent, member, roleId);
            let thread = demande ? await member.guild.channels.fetch(demande.threadId) : null;
            if (!thread) {
                thread = await parent.threads.create({
                    name: `${international ? 'Diplomacy' : 'Diplomatie'} - ${member.displayName}`.slice(0, 100),
                    type: ChannelType.PrivateThread, autoArchiveDuration: 10080, invitable: false,
                    reason: `Demande de diplomatie de ${member.id}`,
                });
                if (demande) demande.threadId = thread.id;
                else demande = em.create(DiplomatieDemande, {
                    guildId: member.guild.id, applicantId: member.id, threadId: thread.id, ambassade,
                    status: Status.Pending, requestedAt: new Date(),
                });
                try { await em.persistAndFlush(demande); }
                catch (err) {
                    try { await thread.delete('Échec de l’enregistrement de la demande'); }
                    catch (cleanupError) { await this.logger.error({ err: cleanupError }, 'Suppression du fil orphelin impossible'); }
                    throw err;
                }
                await thread.send({ content: CANDIDATE_TEXTS[ambassade].welcome(member.id), allowedMentions: { users: [member.id] } });
            }
            if (!thread.isThread() || !demande) throw new DiploError('Le fil de demande est introuvable.');
            if (thread.archived) await thread.setArchived(false);
            await thread.members.add(member.id);
            if (international) {
                await thread.members.add('508336034468200450').catch(() => undefined);
            }

            await member.guild.members.fetch();
            const role = await member.guild.roles.fetch(roleId);
            const additions = await Promise.allSettled(role!.members.map(diplomat => thread.members.add(diplomat.id)));
            for (const result of additions) if (result.status === 'rejected') {
                await this.logger.warn({ err: result.reason }, 'Ajout d’un diplomate au fil impossible');
            }

            let notificationChannel = demande.notificationChannelId
                ? await member.guild.channels.fetch(demande.notificationChannelId) : null;
            if (!notificationChannel) {
                await staff.threads.fetchActive();
                const followUp = international ? 'Demandes Diplomaties (internationale)' : 'Demandes Diplomaties';
                notificationChannel = staff.threads.cache.find(t => t.name === followUp && !t.archived)
                    ?? await staff.threads.create({ name: followUp, autoArchiveDuration: 10080 });
                    //temporaire
                notificationChannel.members.add('508336034468200450')
            }
            if (!notificationChannel.isThread() && notificationChannel.type !== ChannelType.GuildText) {
                throw new DiploError('Le salon de suivi des demandes est invalide.');
            }
            if (notificationChannel.isThread() && notificationChannel.archived) await notificationChannel.setArchived(false);
            const view = new DiploView(this.bot, { demandeId: demande.id, guildId: member.guild.id });
            const options = {
                content: `<@&${roleId}>`, allowedMentions: { roles: [roleId] },
                embeds: [new EmbedBuilder().setTitle(`Demande de diplomatie (${AMBASSADE_LABELS[ambassade]})`).setColor(role!.hexColor)
                    .setDescription(`Nouvelle demande de <@${member.id}>.`)
                    .addFields({ name: 'Contacter le candidat', value: `[Ouvrir le fil](https://discord.com/channels/${member.guild.id}/${thread.id})` })
                    .setThumbnail(member.displayAvatarURL()).setTimestamp(demande.requestedAt)],
            };
            let message;
            if (demande.notificationMessageId) {
                try { message = await notificationChannel.messages.fetch(demande.notificationMessageId); }
                catch (err) { if ((err as { code?: number }).code !== 10008) throw err; }
            }
            message = message ? await view.edit(message, options) : await view.send(notificationChannel, options);
            demande.notificationChannelId = notificationChannel.id;
            demande.notificationMessageId = message.id;
            await em.flush();
        });
    }

    /** Vrai si le membre a déjà une corporation acceptée dans cette ambassade ou un accès personnel à un salon de sa catégorie. */
    private async hasCorporationAccess(member: GuildMember, ambassade: Ambassade): Promise<boolean> {
        const accepted = await this.bot.db.getEm().findOne(DiplomatieDemande, {
            guildId: member.guild.id, applicantId: member.id, ambassade, status: Status.Accepted, corporation: { $ne: null },
        });
        if (accepted) return true;
        const categoryId = await settingsService.getString(AMBASSADE_SETTINGS[ambassade].categoryCorporations);
        if (!categoryId) return false;
        const category = await member.guild.channels.fetch(categoryId);
        if (category?.type !== ChannelType.GuildCategory) return false;
        return category.children.cache.some(channel => !!channel.permissionOverwrites.cache.get(member.id)?.allow.has(PermissionFlagsBits.ViewChannel));
    }

    /**
     * Le candidat voit le salon des demandes (il y trouve son fil privé) mais n'y écrit pas et n'y crée aucun fil :
     * il ne parle que dans son fil. Le staff, qui a ses propres droits, n'est pas restreint.
     */
    private async openRequestChannel(parent: TextChannel, member: GuildMember, staffRoleId: string): Promise<void> {
        if (member.roles.cache.has(staffRoleId)) return;
        try {
            await parent.permissionOverwrites.edit(member.id, {
                ViewChannel: true, ReadMessageHistory: true, SendMessagesInThreads: true,
                SendMessages: false, CreatePublicThreads: false, CreatePrivateThreads: false,
            }, { reason: 'Demande de diplomatie : accès au salon des demandes' });
        } catch (err) {
            await this.logger.error({ err, member: member.id }, 'Accès du candidat au salon des demandes impossible');
        }
    }

    /** Retire l'accès du candidat au salon des demandes une fois la demande traitée (sauf autre demande en attente). */
    private async closeRequestChannel(demande: DiplomatieDemande): Promise<void> {
        const others = await this.bot.db.getEm().find(DiplomatieDemande, {
            guildId: demande.guildId, applicantId: demande.applicantId, status: Status.Pending,
        });
        if (others.some(other => other.id !== demande.id)) return;
        const parent = await this.textChannel(await settingsService.getString(AMBASSADE_SETTINGS[demande.ambassade ?? Ambassade.Fr].channelDemande));
        if (parent.permissionOverwrites.cache.has(demande.applicantId)) await parent.permissionOverwrites.delete(demande.applicantId, 'Demande de diplomatie traitée');
    }

    public async handlerResponse(interaction: DiploInteraction, data: InteractionData): Promise<void> {
        try {
            // Le formulaire n’effectue aucune mutation ; l’autorisation est revérifiée à sa soumission.
            if (interaction.isButton() && interaction.customId === DiploActions.Create) {
                if (!this.isContext(data) || data.guildId !== interaction.guildId || data.actorId !== interaction.user.id) {
                    await interaction.reply({ content: 'Ce choix de corporation ne vous appartient pas.', flags: MessageFlags.Ephemeral });
                    return;
                }
                const view = new DiploView(this.bot, data, DiploView.corporationForm());
                await interaction.showModal(view.modal![0]);
                return;
            }
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            if (interaction.guildId !== this.bot.guild.id) throw new DiploError('Cette demande appartient à un autre serveur.');
            const roleId = await this.diplomatRole();
            const member = await this.bot.guild.members.fetch({ user: interaction.user.id, force: true });
            if (!member.roles.cache.has(roleId) && member.id !== process.env.ENGOO_ID) throw new DiploError('Cette action est réservée aux diplomates.');
            if (data.actorId && data.actorId !== interaction.user.id) throw new DiploError('Ce formulaire appartient à un autre diplomate.');
            const demande = await this.resolveRequest(interaction, data);
            if (interaction.customId === DiploActions.Cancel) {
                await interaction.editReply('Action annulée. Aucune décision supplémentaire n’a été enregistrée.');
                return;
            }
            if (demande.status !== Status.Pending) {
                const warnings = await this.finish(demande);
                await interaction.editReply(`Cette demande est déjà ${demande.status === Status.Accepted ? 'acceptée' : 'refusée'}.${warnings}`);
                return;
            }
            const context: DiploContext = { demandeId: demande.id, guildId: demande.guildId, actorId: interaction.user.id };
            switch (interaction.customId) {
                case DiploActions.Accept:
                case DiploActions.Previous:
                case DiploActions.Next: {
                    if (!interaction.isButton()) throw new DiploError('Action invalide.');
                    const page = Number.isSafeInteger(data.page) ? Number(data.page) : 0;
                    context.page = Math.max(0, page + (interaction.customId === DiploActions.Next ? 1 : interaction.customId === DiploActions.Previous ? -1 : 0));
                    const em = this.bot.db.getEm();
                    const total = await em.count(DiplomatieCorporation, { guildId: demande.guildId, ambassade: demande.ambassade });
                    context.page = Math.min(context.page, Math.max(0, Math.ceil(total / 25) - 1));
                    const corporations = await em.find(DiplomatieCorporation, { guildId: demande.guildId, ambassade: demande.ambassade }, {
                        orderBy: { name: 'asc', id: 'asc' }, limit: 25, offset: context.page * 25,
                    });
                    await DiploView.corporations(this.bot, context, corporations, total).replyOrEditInteraction(interaction, {
                        content: `Choisissez la corporation du candidat (page ${context.page + 1}/${Math.max(1, Math.ceil(total / 25))}). Vous pouvez aussi créer une corporation ou associer son salon existant.`,
                    }, true);
                    return;
                }
                case DiploActions.Select: {
                    if (!interaction.isStringSelectMenu()) throw new DiploError('Sélection invalide.');
                    const corporation = await this.bot.db.getEm().findOne(DiplomatieCorporation, {
                        id: this.positiveId(interaction.values[0]), guildId: demande.guildId, ambassade: demande.ambassade,
                    });
                    if (!corporation) throw new DiploError('Corporation introuvable.');
                    context.corporationId = corporation.id;
                    await DiploView.confirmation(this.bot, context, true).replyOrEditInteraction(interaction, {
                        content: `Accorder à <@${demande.applicantId}> l’accès au salon <#${corporation.channelId}> et accepter sa demande ?`, allowedMentions: { parse: [] },
                    }, true);
                    return;
                }
                case DiploActions.Refuse:
                    await DiploView.confirmation(this.bot, context, false).replyOrEditInteraction(interaction, {
                        content: 'Confirmer le refus ? Le candidat sera informé dans son fil, puis celui-ci sera archivé.',
                    }, true);
                    return;
                case DiploActions.ConfirmAccept: {
                    if (!interaction.isButton()) throw new DiploError('Action invalide.');
                    const result = await this.acceptDiplomacy(demande.id, interaction.user.id, { id: this.positiveId(data.corporationId) });
                    await interaction.editReply(`Demande acceptée. Le candidat a accès à <#${result.corporation!.channelId}>.${await this.finish(result)}`);
                    return;
                }
                case DiploActions.CorporationForm: {
                    if (!interaction.isModalSubmit()) throw new DiploError('Formulaire invalide.');
                    const name = interaction.fields.getTextInputValue('name').normalize('NFKC').trim().replace(/\s+/g, ' ');
                    const channelId = interaction.fields.getTextInputValue('channelId').trim().replace(/^<#(\d+)>$/, '$1');
                    if (!name || name.length > 100) throw new DiploError('Le nom doit contenir entre 1 et 100 caractères.');
                    if (channelId && !/^\d{17,20}$/.test(channelId)) throw new DiploError('Indiquez l’ID Discord du salon existant, ou laissez ce champ vide.');
                    const result = await this.acceptDiplomacy(demande.id, interaction.user.id, { name, channelId: channelId || undefined });
                    await interaction.editReply(`Demande acceptée. Le candidat a accès à <#${result.corporation!.channelId}>.${await this.finish(result)}`);
                    return;
                }
                case DiploActions.ConfirmRefuse: {
                    if (!interaction.isButton()) throw new DiploError('Action invalide.');
                    const result = await this.refuseDiplomacy(demande.id, interaction.user.id);
                    await interaction.editReply(`Demande refusée.${await this.finish(result)}`);
                    return;
                }
                default: throw new DiploError('Action de diplomatie inconnue.');
            }
        } catch (err) {
            await this.logger.error({ err }, 'Erreur de traitement de la diplomatie');
            const content = err instanceof DiploError ? err.message : 'Le traitement a échoué. Vous pouvez réessayer depuis la notification de demande.';
            if (interaction.deferred || interaction.replied) await interaction.editReply({ content, components: [] });
            else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
        }
    }

    private isContext(data: InteractionData): data is DiploContext {
        return Number.isSafeInteger(data.demandeId) && Number(data.demandeId) > 0 && typeof data.guildId === 'string';
    }

    private positiveId(value: unknown): number {
        const id = Number(value);
        if (!Number.isSafeInteger(id) || id <= 0) throw new DiploError('Identifiant invalide.');
        return id;
    }

    private async resolveRequest(interaction: DiploInteraction, data: InteractionData): Promise<DiplomatieDemande> {
        if (data.guildId !== interaction.guildId) throw new DiploError('Contexte de demande invalide.');
        return this.exclusive(async () => {
            const em = this.bot.db.getEm();
            if (this.isContext(data)) {
                const demande = await em.findOne(DiplomatieDemande, { id: data.demandeId, guildId: this.bot.guild.id }, { populate: ['corporation'] });
                if (!demande) throw new DiploError('Demande introuvable.');
                return demande;
            }
            // Compatibilité avec les notifications envoyées par le premier squelette.
            if (!interaction.isButton() || ![DiploActions.Accept, DiploActions.Refuse].includes(interaction.customId as DiploActions)
                || typeof data.applicantId !== 'string' || typeof data.threadId !== 'string'
                || !/^\d+$/.test(data.applicantId) || !/^\d+$/.test(data.threadId)) throw new DiploError('Contexte de demande invalide.');
            let demande = await em.findOne(DiplomatieDemande, { guildId: this.bot.guild.id, threadId: data.threadId });
            if (!demande) {
                demande = em.create(DiplomatieDemande, {
                    guildId: this.bot.guild.id, applicantId: data.applicantId, threadId: data.threadId, ambassade: Ambassade.Fr,
                    notificationChannelId: interaction.channelId, notificationMessageId: interaction.message.id,
                    status: Status.Pending, requestedAt: new Date(interaction.message.createdTimestamp),
                });
                await em.persistAndFlush(demande);
            }
            return demande;
        });
    }

    private async diplomatRole(): Promise<string> {
        const id = await settingsService.getString(SettingKeys.bot.diplomatie.role);
        if (!id || !await this.bot.guild.roles.fetch(id)) throw new DiploError('Le rôle diplomate doit être configuré.');
        return id;
    }

    private async textChannel(id: string): Promise<TextChannel> {
        if (!id) throw new DiploError('Un salon de diplomatie n’est pas configuré.');
        const channel = await this.bot.guild.channels.fetch(id);
        if (channel?.type !== ChannelType.GuildText) throw new DiploError('Le salon configuré doit être un salon textuel de ce serveur.');
        return channel;
    }

    /** Un salon ne sert qu'à une corporation et jamais de salon de suivi ou de candidature (des deux ambassades). */
    private async assertChannelAvailable(em: EntityManager, channelId: string): Promise<void> {
        if (await em.findOne(DiplomatieCorporation, { channelId })) throw new DiploError('Ce salon est déjà associé à une corporation.');
        const keys = Object.values(AMBASSADE_SETTINGS).flatMap(k => [k.channel, k.channelDemande]);
        const reserved = await Promise.all(keys.map(key => settingsService.getString(key)));
        if (reserved.includes(channelId)) throw new DiploError('Le salon de suivi ou de candidature ne peut pas devenir un salon de corporation.');
    }

    private async lockedRequest(em: EntityManager, id: number): Promise<DiplomatieDemande> {
        const demande = await em.findOne(DiplomatieDemande, { id, guildId: this.bot.guild.id }, { lockMode: LockMode.PESSIMISTIC_WRITE });
        if (!demande) throw new DiploError('Demande introuvable.');
        if (demande.status !== Status.Pending) throw new DiploError('Cette demande a déjà été traitée.');
        return demande;
    }

    public async acceptDiplomacy(id: number, diplomatId: string, choice: CorporationChoice): Promise<DiplomatieDemande> {
        return this.exclusive(async () => {
            const undo: Array<() => Promise<unknown>> = [];
            try {
                return await this.bot.db.getEm().transactional(async em => {
                    const demande = await this.lockedRequest(em, id);
                    const roleId = await this.diplomatRole();
                    await this.bot.guild.members.fetch({ user: demande.applicantId, force: true });
                    let corporation: DiplomatieCorporation | null;
                    if ('id' in choice) {
                        corporation = await em.findOne(DiplomatieCorporation, { id: choice.id, guildId: demande.guildId, ambassade: demande.ambassade });
                        if (!corporation) throw new DiploError('Corporation introuvable.');
                    } else {
                        corporation = await em.findOne(DiplomatieCorporation, { guildId: demande.guildId, name: choice.name });
                        if (corporation && corporation.ambassade !== demande.ambassade) {
                            throw new DiploError(`Cette corporation appartient à l’${AMBASSADE_LABELS[corporation.ambassade]}.`);
                        }
                        if (corporation && choice.channelId && corporation.channelId !== choice.channelId) {
                            throw new DiploError('Ce nom de corporation est déjà associé à un autre salon.');
                        }
                        if (!corporation) {
                            let channel: TextChannel;
                            if (choice.channelId) {
                                channel = await this.textChannel(choice.channelId);
                                await this.assertChannelAvailable(em, channel.id);
                            } else {
                                const categoryKey = AMBASSADE_SETTINGS[demande.ambassade].categoryCorporations;
                                const categoryId = await settingsService.getString(categoryKey);
                                const category = categoryId ? await this.bot.guild.channels.fetch(categoryId) : null;
                                if (category?.type !== ChannelType.GuildCategory) throw new DiploError(`Configurez la catégorie des corporations : ${categoryKey}.`);
                                const allow = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory];
                                channel = await this.bot.guild.channels.create({
                                    name: `ambassade-${choice.name}`.slice(0, 100), type: ChannelType.GuildText, parent: category.id,
                                    permissionOverwrites: [
                                        { id: this.bot.guild.id, deny: [PermissionFlagsBits.ViewChannel] },
                                        { id: roleId, allow },
                                        { id: this.bot.user!.id, allow: [...allow, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles] },
                                    ], reason: `Corporation créée par ${diplomatId}`,
                                });
                                undo.push(() => channel.delete('Annulation de la création de corporation après échec'));
                            }
                            corporation = em.create(DiplomatieCorporation, { guildId: demande.guildId, name: choice.name, channelId: channel.id, ambassade: demande.ambassade, createdAt: new Date() });
                            await em.persistAndFlush(corporation);
                        }
                    }
                    const channel = await this.textChannel(corporation.channelId);
                    if (channel.permissionsFor(this.bot.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)) {
                        throw new DiploError('Ce salon est public. Rendez-le privé avant de l’associer à une corporation.');
                    }
                    // Préserve les représentants et permissions déjà présents dans un salon existant.
                    await this.grantAccess(channel, roleId, undo);
                    await this.grantAccess(channel, demande.applicantId, undo);
                    demande.corporation = corporation;
                    demande.status = Status.Accepted;
                    demande.processedById = diplomatId;
                    demande.processedAt = new Date();
                    await em.flush();
                    return demande;
                });
            } catch (err) {
                for (const compensate of undo.reverse()) {
                    try { await compensate(); }
                    catch (rollbackError) { await this.logger.error({ err: rollbackError }, 'Restauration Discord après échec de diplomatie impossible'); }
                }
                throw err;
            }
        });
    }

    private async grantAccess(channel: TextChannel, id: string, undo: Array<() => Promise<unknown>>): Promise<void> {
        const previous = channel.permissionOverwrites.cache.get(id);
        const permissions = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true };
        const restore = Object.fromEntries(Object.keys(permissions).map(key => {
            const bit = PermissionFlagsBits[key as keyof typeof permissions];
            return [key, previous?.allow.has(bit) ? true : previous?.deny.has(bit) ? false : null];
        }));
        await channel.permissionOverwrites.edit(id, permissions);
        undo.push(() => previous ? channel.permissionOverwrites.edit(id, restore) : channel.permissionOverwrites.delete(id));
    }

    public async refuseDiplomacy(id: number, diplomatId: string): Promise<DiplomatieDemande> {
        return this.exclusive(() => this.bot.db.getEm().transactional(async em => {
            const demande = await this.lockedRequest(em, id);
            demande.status = Status.Refused;
            demande.processedById = diplomatId;
            demande.processedAt = new Date();
            await em.flush();
            return demande;
        }));
    }

    /** Une erreur de notification ne doit jamais annuler une décision déjà enregistrée. */
    private async finish(demande: DiplomatieDemande): Promise<string> {
        return this.exclusive(() => this.finalizeRequest(demande));
    }

    private async finalizeRequest(demande: DiplomatieDemande): Promise<string> {
        const errors: string[] = [];
        const accepted = demande.status === Status.Accepted;
        try {
            const thread = await this.bot.guild.channels.fetch(demande.threadId);
            if (!thread?.isThread()) throw new Error('Fil de candidature absent');
            // Le message de clôture identifiable évite les doublons lors d’une reprise.
            const marker = `Diplomatie #${demande.id}`;
            const messages = await thread.messages.fetch({ limit: 100 });
            if (!messages.some(message => message.author.id === this.bot.user!.id && message.embeds.some(embed => embed.footer?.text === marker))) {
                if (thread.archived) await thread.setArchived(false);
                await thread.send({
                    embeds: [new EmbedBuilder().setDescription(accepted
                        ? CANDIDATE_TEXTS[demande.ambassade ?? Ambassade.Fr].accepted(demande.corporation!.channelId)
                        : CANDIDATE_TEXTS[demande.ambassade ?? Ambassade.Fr].refused)
                        .setFooter({ text: marker })], allowedMentions: { parse: [] },
                });
            }
            if (!thread.locked) await thread.setLocked(true, 'Demande de diplomatie traitée');
            if (!thread.archived) await thread.setArchived(true, 'Demande de diplomatie traitée');
        } catch (err) {
            errors.push('clôture du fil');
            await this.logger.error({ err, demandeId: demande.id }, 'Clôture du fil de diplomatie impossible');
        }
        try { await this.closeRequestChannel(demande); }
        catch (err) {
            errors.push('retrait de l’accès au salon des demandes');
            await this.logger.error({ err, demandeId: demande.id }, 'Retrait de l’accès au salon des demandes impossible');
        }
        try {
            if (!demande.notificationChannelId || !demande.notificationMessageId) throw new Error('Notification absente');
            const channel = await this.bot.guild.channels.fetch(demande.notificationChannelId);
            if (!channel?.isTextBased()) throw new Error('Salon de notification absent');
            if (channel.isThread() && channel.archived) await channel.setArchived(false);
            const message = await channel.messages.fetch(demande.notificationMessageId);
            const options: import('discord.js').MessageEditOptions = {
                content: '', components: [], allowedMentions: { parse: [] },
                embeds: [new EmbedBuilder().setTitle(`Demande de diplomatie ${accepted ? 'acceptée' : 'refusée'} (${AMBASSADE_LABELS[demande.ambassade ?? Ambassade.Fr]})`)
                    .setColor(accepted ? 0x57F287 : 0xED4245)
                    .setDescription(`Candidat : <@${demande.applicantId}>\nTraitée par : <@${demande.processedById}>${accepted ? `\nCorporation : ${demande.corporation!.name}\nSalon : <#${demande.corporation!.channelId}>` : ''}`)
                    .setTimestamp(demande.processedAt ?? new Date())],
            };
            if (errors.length) {
                await new DiploView(this.bot, { demandeId: demande.id, guildId: demande.guildId }, [{
                    type: JSONTypeComponent.Button, customId: DiploActions.Retry,
                    label: 'Réessayer la clôture', style: 'Secondary',
                }]).edit(message, options);
            } else {
                await message.edit(options);
            }
        } catch (err) {
            errors.push('mise à jour de la notification');
            await this.logger.error({ err, demandeId: demande.id }, 'Notification de décision impossible');
        }
        return errors.length ? ` Décision enregistrée, mais ${errors.join(' et ')} à reprendre avec le bouton de la notification.` : '';
    }

    // ----- Commande /diplomacy -----

    /** Propriétaire du bot (ENGOO_ID) et utilisateurs listés en dur : peuvent lancer `/diplomacy` et supprimer toute note. */
    private isPrivilegedUser(userId: string): boolean {
        return userId === process.env.ENGOO_ID || DIPLOMACY_EXTRA_USER_IDS.includes(userId);
    }

    private async diplomacyHandler(interaction: ChatInputCommandInteraction): Promise<void> {
        try {
            if (interaction.guildId !== this.bot.guild.id) throw new DiploError('Cette commande s’utilise sur le serveur du 1CC.');
            const roleId = await this.diplomatRole();
            const member = await this.bot.guild.members.fetch({ user: interaction.user.id, force: true });
            if (!member.roles.cache.has(roleId) && !this.isPrivilegedUser(member.id)) throw new DiploError('Cette commande est réservée au staff diplomatique.');
            switch (interaction.options.getSubcommand()) {
                case 'importer': {
                    const ambassade = this.parseAmbassade(interaction.options.getString('ambassade', true));
                    const name = (interaction.options.getString('nom', true) ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
                    if (!name || name.length > 100) throw new DiploError('Le nom doit contenir entre 1 et 100 caractères.');
                    const role = interaction.options.getRole('role', false);
                    const summary = await this.importCorporation(interaction.channelId, ambassade, name, role?.id ?? null, interaction.user.id);
                    await interaction.editReply({ content: summary, allowedMentions: { parse: [] } });
                    return;
                }
                case 'ambassade': {
                    const card = await this.corporationCard(interaction.channelId);
                    if (!card) {
                        await interaction.editReply({
                            content: 'Ce salon n’est pas enregistré comme corporation d’une ambassade. Lancez `/diplomacy importer` dans ce salon pour l’ajouter.',
                            embeds: [], allowedMentions: { parse: [] },
                        });
                        return;
                    }
                    await interaction.editReply({ content: '', embeds: [card], allowedMentions: { parse: [] } });
                    return;
                }
                case 'note-ajouter': {
                    const note = await this.addNote(interaction.channelId, interaction.user.id, interaction.options.getString('texte', true));
                    await interaction.editReply({ content: `Note n°${note.id} ajoutée à la corporation « ${note.corporationName} ». Elle n’est visible que du staff diplomatique.`, embeds: [], allowedMentions: { parse: [] } });
                    return;
                }
                case 'note-liste':
                    await interaction.editReply({ content: '', embeds: [await this.notesEmbed(interaction.channelId)], allowedMentions: { parse: [] } });
                    return;
                case 'note-supprimer': {
                    const id = await this.deleteNote(interaction.channelId, interaction.options.getInteger('numero', true), interaction.user.id, this.isPrivilegedUser(member.id));
                    await interaction.editReply({ content: `Note n°${id} supprimée.`, embeds: [], allowedMentions: { parse: [] } });
                    return;
                }
                default: throw new DiploError('Sous-commande inconnue.');
            }
        } catch (err) {
            if (!(err instanceof DiploError)) await this.logger.error({ err }, 'Erreur de la commande /diplomacy');
            const content = err instanceof DiploError ? err.message : 'La commande a échoué. Consultez les journaux du bot.';
            await interaction.editReply({ content, embeds: [], allowedMentions: { parse: [] } });
        }
    }

    private parseAmbassade(value: string | null): Ambassade {
        if (value === Ambassade.Fr || value === Ambassade.International) return value;
        throw new DiploError('Ambassade inconnue : choisissez fr ou international.');
    }

    /**
     * Inscrit le salon où la commande est lancée comme corporation, comme si une demande avait été acceptée :
     * staff et représentants (membres du rôle de corporation) reçoivent l’accès individuel, une demande acceptée est
     * enregistrée pour chacun, ils reçoivent le rôle Ambassadeur de l’ambassade, puis le rôle de corporation leur est retiré.
     * Le rôle de corporation n’est jamais supprimé (un admin s’en charge).
     */
    public async importCorporation(channelId: string, ambassade: Ambassade, name: string, corporationRoleId: string | null, actorId: string): Promise<string> {
        const { corporation, representatives } = await this.exclusive(async () => {
            const undo: Array<() => Promise<unknown>> = [];
            try {
                return await this.bot.db.getEm().transactional(async em => {
                    const guildId = this.bot.guild.id;
                    const channel = await this.textChannel(channelId);
                    const existing = await em.findOne(DiplomatieCorporation, { channelId: channel.id });
                    if (existing) throw new DiploError(`Ce salon est déjà inscrit : corporation « ${existing.name} » (${AMBASSADE_LABELS[existing.ambassade]}).`);
                    const sameName = await em.findOne(DiplomatieCorporation, { guildId, name });
                    if (sameName) throw new DiploError(`Une corporation « ${name} » existe déjà (${AMBASSADE_LABELS[sameName.ambassade]}, <#${sameName.channelId}>).`);
                    await this.assertChannelAvailable(em, channel.id);
                    if (channel.permissionsFor(this.bot.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)) {
                        throw new DiploError('Ce salon est public. Rendez-le privé avant de l’inscrire comme corporation.');
                    }
                    const staffRoleId = await this.diplomatRole();
                    let representatives: GuildMember[] = [];
                    if (corporationRoleId) {
                        await this.bot.guild.members.fetch();
                        const role = await this.bot.guild.roles.fetch(corporationRoleId);
                        if (!role) throw new DiploError('Rôle de corporation introuvable.');
                        if ([staffRoleId, this.bot.guild.id].includes(role.id)) throw new DiploError('Choisissez le rôle propre à la corporation.');
                        representatives = [...role.members.values()].filter(m => !m.user.bot);
                    }
                    const corporation = em.create(DiplomatieCorporation, { guildId, name, channelId: channel.id, ambassade, createdAt: new Date() });
                    await em.persistAndFlush(corporation);
                    await this.grantAccess(channel, staffRoleId, undo);
                    const now = new Date();
                    for (const representative of representatives) {
                        await this.grantAccess(channel, representative.id, undo);
                        em.persist(em.create(DiplomatieDemande, {
                            // Pas de fil de candidature pour une corporation importée : le salon en tient lieu.
                            guildId, applicantId: representative.id, threadId: channel.id, ambassade, corporation,
                            status: Status.Accepted, processedById: actorId, requestedAt: now, processedAt: now,
                        }));
                    }
                    await em.flush();
                    return { corporation, representatives };
                });
            } catch (err) {
                for (const compensate of undo.reverse()) {
                    try { await compensate(); }
                    catch (rollbackError) { await this.logger.error({ err: rollbackError }, 'Restauration Discord après échec d’import impossible'); }
                }
                throw err;
            }
        });

        // Rôles Discord après l’enregistrement : un échec est signalé sans annuler l’import.
        const ambassadorRole = await settingsService.getString(AMBASSADE_SETTINGS[ambassade].roleAmbassadeur);
        const otherKey = AMBASSADE_SETTINGS[ambassade === Ambassade.Fr ? Ambassade.International : Ambassade.Fr].roleAmbassadeur;
        const otherRole = await settingsService.getString(otherKey);
        const failures: string[] = [];
        for (const representative of representatives) {
            try {
                if (ambassadorRole && !representative.roles.cache.has(ambassadorRole)) {
                    this.suppressed.set(`${representative.id}:${ambassade}`, Date.now() + DiploManager.SUPPRESS_MS);
                    await representative.roles.add(ambassadorRole, `Import de la corporation ${corporation.name}`);
                }
                if (otherRole && representative.roles.cache.has(otherRole)) await representative.roles.remove(otherRole, `Import de la corporation ${corporation.name}`);
                if (corporationRoleId) await representative.roles.remove(corporationRoleId, `Import de la corporation ${corporation.name} : accès individuel`);
            } catch (err) {
                failures.push(`<@${representative.id}>`);
                await this.logger.error({ err, member: representative.id }, 'Mise à jour des rôles après import impossible');
            }
        }
        const lines = [
            `Corporation « ${corporation.name} » inscrite dans l’${AMBASSADE_LABELS[ambassade]} avec le salon <#${corporation.channelId}>.`,
            representatives.length
                ? `Représentants régularisés (${representatives.length}) : ${representatives.map(m => `<@${m.id}>`).join(', ')}.`.slice(0, 1500)
                : 'Aucun représentant régularisé (pas de rôle de corporation indiqué, ou rôle vide).',
        ];
        if (!ambassadorRole) lines.push(`Rôle Ambassadeur non configuré (${AMBASSADE_SETTINGS[ambassade].roleAmbassadeur}) : aucun rôle donné.`);
        if (failures.length) lines.push(`Rôles à corriger à la main pour : ${failures.join(', ')}.`.slice(0, 300));
        if (corporationRoleId) lines.push(`Le rôle <@&${corporationRoleId}> est conservé ; un admin peut le supprimer une fois vérifié.`);
        return lines.join('\n');
    }

    /**
     * Fiche enregistrée en base de la corporation dont le salon est `channelId` (ambassade, salon, représentants).
     * Retourne `null` si ce salon n'est inscrit dans aucune ambassade.
     */
    public async corporationCard(channelId: string): Promise<EmbedBuilder | null> {
        const em = this.bot.db.getEm();
        const guildId = this.bot.guild.id;
        const corporation = await em.findOne(DiplomatieCorporation, { guildId, channelId });
        if (!corporation) return null;
        const notes = await em.count(DiplomatieNote, { guildId, corporationId: corporation.id });
        const latestNotes = notes ? (await em.find(DiplomatieNote, { guildId, corporationId: corporation.id }, {
            orderBy: { createdAt: 'desc', id: 'desc' }, limit: CARD_NOTES_SHOWN,
        })).reverse() : [];
        let notesValue = '';
        let shown = 0;
        for (const note of latestNotes) {
            const text = note.content.replace(/\s+/g, ' ');
            const line = `**n°${note.id}** · <@${note.authorId}> · ${note.createdAt.toLocaleDateString('fr-FR')} : ${text.length > CARD_NOTE_LENGTH ? `${text.slice(0, CARD_NOTE_LENGTH)}…` : text}\n`;
            if ((notesValue + line).length > 950) break;
            notesValue += line;
            shown++;
        }
        if (shown < notes) notesValue += '`/diplomacy note-liste` pour tout voir.';
        const demandes = await em.find(DiplomatieDemande, { guildId, corporation, status: Status.Accepted }, { orderBy: { processedAt: 'asc', id: 'asc' } });
        const seen = new Set<string>();
        const lines: string[] = [];
        for (const d of demandes) {
            if (seen.has(d.applicantId)) continue;
            seen.add(d.applicantId);
            lines.push(`<@${d.applicantId}>${d.processedAt ? ` · depuis le ${d.processedAt.toLocaleDateString('fr-FR')}` : ''}`);
        }
        let representatives = '';
        for (const [i, line] of lines.entries()) {
            const rest = `\n… et ${lines.length - i} autre(s)`;
            if ((representatives + line + '\n').length + rest.length > 1000) { representatives += rest.trim(); break; }
            representatives += line + '\n';
        }
        return new EmbedBuilder()
            .setTitle(corporation.name.slice(0, 256))
            .setDescription(`Ambassade : **${AMBASSADE_LABELS[corporation.ambassade] ?? `inconnue (${String(corporation.ambassade)})`}**\nSalon : <#${corporation.channelId}>\nInscrite le ${corporation.createdAt.toLocaleDateString('fr-FR')}`)
            .addFields(
                { name: `Représentants (${lines.length})`, value: representatives.trim() || 'Aucun représentant inscrit.' },
                { name: `Notes internes (${notes})`, value: notesValue.trim() || 'Aucune. `/diplomacy note-ajouter` pour en écrire une.' },
            );
    }

    // ----- Notes internes -----

    private async corporationOfChannel(channelId: string): Promise<DiplomatieCorporation> {
        const corporation = await this.bot.db.getEm().findOne(DiplomatieCorporation, { guildId: this.bot.guild.id, channelId });
        if (!corporation) throw new DiploError('Ce salon n’est pas enregistré comme corporation d’une ambassade. Lancez `/diplomacy importer` dans ce salon pour l’ajouter.');
        return corporation;
    }

    /** Ajoute une note interne sur la corporation du salon donné. Seul le staff y a accès (contrôlé par la commande). */
    public async addNote(channelId: string, authorId: string, text: string): Promise<{ id: number; corporationName: string }> {
        const content = text.trim();
        if (!content) throw new DiploError('La note est vide.');
        if (content.length > NOTE_MAX_LENGTH) throw new DiploError(`La note est trop longue (${content.length} caractères, ${NOTE_MAX_LENGTH} maximum).`);
        const corporation = await this.corporationOfChannel(channelId);
        const em = this.bot.db.getEm();
        const note = em.create(DiplomatieNote, { guildId: corporation.guildId, corporationId: corporation.id, authorId, content, createdAt: new Date() });
        await em.persistAndFlush(note);
        return { id: note.id, corporationName: corporation.name };
    }

    /** Les dernières notes de la corporation du salon (les plus récentes en bas). */
    public async notesEmbed(channelId: string): Promise<EmbedBuilder> {
        const corporation = await this.corporationOfChannel(channelId);
        const em = this.bot.db.getEm();
        const total = await em.count(DiplomatieNote, { guildId: corporation.guildId, corporationId: corporation.id });
        const latest = (await em.find(DiplomatieNote, { guildId: corporation.guildId, corporationId: corporation.id }, {
            orderBy: { createdAt: 'desc', id: 'desc' }, limit: NOTES_SHOWN,
        })).reverse();
        const blocks = latest.map(note => `**n°${note.id}** · <@${note.authorId}> · ${note.createdAt.toLocaleDateString('fr-FR')}\n${note.content}`);
        let description = '';
        for (const block of blocks) {
            if ((description + block + '\n\n').length > 3900) { description += '… (notes suivantes tronquées)'; break; }
            description += block + '\n\n';
        }
        return new EmbedBuilder()
            .setTitle(`Notes internes · ${corporation.name}`.slice(0, 256))
            .setDescription(description.trim() || 'Aucune note.')
            .setFooter({ text: total > latest.length ? `${latest.length} notes affichées sur ${total}` : `${total} note(s)` });
    }

    /** Supprime une note de la corporation du salon : son auteur ou un admin. */
    public async deleteNote(channelId: string, noteId: number, actorId: string, isAdmin: boolean): Promise<number> {
        const corporation = await this.corporationOfChannel(channelId);
        const em = this.bot.db.getEm();
        const note = await em.findOne(DiplomatieNote, { id: noteId, guildId: corporation.guildId, corporationId: corporation.id });
        if (!note) throw new DiploError(`Aucune note n°${noteId} pour la corporation « ${corporation.name} ».`);
        if (note.authorId !== actorId && !isAdmin) throw new DiploError('Seul l’auteur de la note ou un administrateur peut la supprimer.');
        await em.removeAndFlush(note);
        return noteId;
    }
}
