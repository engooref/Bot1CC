import { EntityManager } from "@mikro-orm/core";
import { Client, Guild, TextChannel,  CategoryChannel, ChannelType, PermissionFlagsBits, ButtonInteraction, StringSelectMenuInteraction, ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ModalSubmitInteraction, MessageFlags, OverwriteResolvable, PermissionsBitField } from "discord.js";
import { BotManager } from "../BotManager.js";
import TicketTypeSelectView, { AmiTicketView, CloseTicketView, Handlers, OpenTicketView } from "../view/TicketsView.js";
import { getManagerLogger } from "../logger.js";
import { TicketType } from "../entities/tickets/TicketType.js";
import { TicketBots } from "../entities/tickets/TicketBots.js";
import { ComponentType, InteractionContext } from "../entities/ui/ViewContext.js";
import { ViewHandlers } from "../view/BaseView.js";
import { Message, GuildMember } from "discord.js";
import { settingsService } from "../services/SettingsService.js";
import { SettingKeys } from "../constants/SettingKeys.js";
import { AMI_TICKET_TYPE_NAME, canCloseTicket, canDecideAmi, isFreshArrival, isOtherArrival, mentionsToAdd, OTHER_TICKET_TYPE_NAME, selectableTicketTypes } from "../utils/TicketAccess.js";
import { maskMemberChannels, restoreMemberChannels, type SavedChannelAccessMap } from "../utils/ChannelMask.js";
import { arrivalDelayMs } from "../utils/RecruitmentDelays.js";

const CATEGORY_NAME = "Assistance";

export class TicketManager {
    private em: EntityManager;
    private bot: BotManager;
    private types!: TicketType[];
    private logger = getManagerLogger('TicketManager');

    private fcategory: CategoryChannel | undefined;

    constructor(bot: BotManager) {
        this.bot = bot;
        this.em = bot.db.getEm();
        this.bot.excludeCategory.push(CATEGORY_NAME);

        
    }

    public async init() {
        await this.logger.debug('Initialisation des tickets')
        this.types = await this.em.findAll(TicketType);

        const channel = await this.ensureCreationChannel();
        const fetched = await channel.messages.fetch({ limit: 50 });
        const existing = fetched.find(m => m.author.id === this.bot.user!.id && m.components.length > 0) || null;

        // Send or update the ticket creation view
        const view = new OpenTicketView(this.bot);

        await view.sendOrEdit( 
            channel, 
            existing,
            {
                embeds: [{ 
                    title: 'Tickets', 
                    description: 'Pour créer un ticket, cliquer sur le bouton ci-dessous.', 
                    color: 0x5865F2 
                }]
            }
        );
        await this.ensureRecapChannel();
    }

    private async ensureCategory() {
        if (!this.fcategory) {
            const guild = this.bot.guild;
            this.fcategory = guild.channels.cache.find(
                c => c.type === ChannelType.GuildCategory && c.name === CATEGORY_NAME
            ) as CategoryChannel | undefined;

            if (!this.fcategory) {
                this.fcategory = await guild.channels.create({
                    name: CATEGORY_NAME,
                    type: ChannelType.GuildCategory,
                    permissionOverwrites: [{
                        id: guild.roles.everyone.id,
                        deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
                    },
                    {
                    id: this.bot.roleMember!.id,
                    allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]
                    }],
                });
            }
        }
        
        return this.fcategory;
    }  

    private async ensureCreationChannel(): Promise<TextChannel> {
        const guild = this.bot.guild;
        const category = await this.ensureCategory();

        // Salon création-opération
        let creationChannel = guild.channels.cache.find(
        c => 
            c.parentId === category.id &&
            c.type === ChannelType.GuildText &&
            c.name === 'création-tickets'
        ) as TextChannel;
        if (!creationChannel) {
        creationChannel = await guild.channels.create({
            name: 'création-tickets',
            type: ChannelType.GuildText,
            parent: category.id,
        });
        }
        return creationChannel;
    }

    private async ensureRecapChannel(): Promise<TextChannel> {
        const guild = this.bot.guild;
        const category = await this.ensureCategory();

        // Salon création-opération
        let creationChannel = guild.channels.cache.find(
        c => 
            c.parentId === category.id &&
            c.type === ChannelType.GuildText &&
            c.name === 'recap-tickets'
        ) as TextChannel;
        if (!creationChannel) {
        creationChannel = await guild.channels.create({
            name: 'recap-tickets',
            type: ChannelType.GuildText,
            parent: category.id,
        });
        }
        return creationChannel;
    }

    /** Types proposés aux membres, relus en base à chaque fois : un changement sur le site s'applique sans redémarrer le bot. */
    private async selectableTypes(): Promise<TicketType[]> {
        return selectableTicketTypes(await this.em.fork().findAll(TicketType));
    }

    public async sendForm(interaction: ButtonInteraction) {
        const types = await this.selectableTypes();
        if (!types.length) {
            await interaction.reply({ content: "Aucun type de ticket n'est disponible pour le moment.", flags: MessageFlags.Ephemeral });
            return;
        }
        const view = new TicketTypeSelectView(this.bot, types);
        await view.replyOrEditInteraction(
            interaction,
            {
                content: "Quel service souhaitez-vous contacter ?",
                flags: MessageFlags.Ephemeral,
                
            },
            true
        )
    }

    public async createTickets(interaction: StringSelectMenuInteraction, data: any) {
        // Menu resté affiché avant un changement des types sélectionnables : le type est revérifié.
        const type = (await this.selectableTypes()).find(t => t.id == Number(interaction.values[0]));
        if (!type) {
            await interaction.update({ content: "Ce type de ticket n'est plus disponible.", components: [] });
            await this.em.nativeDelete(InteractionContext, {messageId: interaction.message.id});
            return;
        }
        const { channel } = await this.openTicket(interaction.user.id, interaction.user.username, type);

        await interaction.update({ content: `Votre ticket a été créé dans <#${channel.id}>`, components: [] });
        await this.em.nativeDelete(InteractionContext, {messageId: interaction.message.id});
    }

    /** Crée le salon et l'enregistrement d'un ticket pour un membre (à sa demande ou ouvert par le bot). */
    private async openTicket(userId: string, username: string, type: TicketType, intro?: string, closeButton = true) {
        const roleType = this.bot.guild.roles.cache.get(type.roleAuth);

        const adminRoles = this.bot.guild.roles.cache.filter(role =>
            role.permissions.has(PermissionsBitField.Flags.Administrator),
        );

        // Construire le tableau d’overwrites
        const overwrites: OverwriteResolvable[] = [
            // Interdire l’accès à @everyone
            {
                id: this.bot.guild.roles.everyone.id,
                deny: [PermissionsBitField.Flags.ViewChannel],
            },
            // Autoriser l’utilisateur
            {
                id: userId,
                allow: [
                PermissionsBitField.Flags.ViewChannel,
                PermissionsBitField.Flags.SendMessages,
                PermissionsBitField.Flags.ReadMessageHistory,
                ],
            },
            // Si un rôle spécifique est configuré pour ce ticket, l’autoriser aussi
            ...(roleType
                ? [{
                    id: roleType.id,
                    allow: [
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.SendMessages,
                    PermissionsBitField.Flags.ReadMessageHistory,
                    ],
                }]
                : []),
            // Autoriser tous les rôles admins
            ...adminRoles.map(role => ({
                id: role.id,
                allow: [PermissionsBitField.Flags.ViewChannel],
            })),
        ];

        const guild = this.bot.guild;
        const category = await this.ensureCategory();
        const channel = await guild.channels.create({
            name: `tickets-${username.replace(' ', '-').toLowerCase()}`,
            type: ChannelType.GuildText,
            parent: category.id,
            permissionOverwrites: overwrites
        });

        const ticket = this.em.create(TicketBots, {
            type: type,
            channelId: channel.id,
            closed: new Date(),
            closedMessage: '',
            closedUserId: '0',
            issue: '',
            open: new Date(),
            userId: userId
        })

        await this.em.persist(ticket).flush();

        const message = {
            content: intro,
            allowedMentions: { users: [userId], roles: roleType ? [roleType.id] : [] },
            embeds: [
                {
                    title: `Ticket n°${ticket.id} Créé`,
                    description: `Votre ticket a été créé avec succès. ${roleType ? `${roleType}` : ''}${closeButton ? '\nUtilisez les options ci-dessous pour le gérer.' : ''}`,
                    color: Math.floor(Math.random()*0xffffff)
                }
            ]
        };
        // Sans bouton Clôturer (ticket Ami) : seule la décision de l'équipe clôt le ticket, et lève les accès masqués.
        if (closeButton) await new CloseTicketView(this.bot, ticket.id).sendOrEdit(channel, null, message);
        else await channel.send(message);
        await this.logger.debug(`Ticket n°${ticket.id} Créer`)
        return { channel, ticket };
    }

    /**
     * Un membre mentionné dans un ticket y est ajouté (comme dans un fil privé).
     * Seuls les salons de tickets ouverts de la catégorie Assistance sont concernés.
     */
    public async onMessage(message: Message) {
        if (message.author.bot || !message.inGuild() || message.guildId !== this.bot.guild.id || !message.mentions.users.size) return;
        const channel = message.channel;
        if (channel.type !== ChannelType.GuildText || channel.parent?.name !== CATEGORY_NAME) return;
        const ticket = await this.em.fork().findOne(TicketBots, { channelId: channel.id, closedUserId: '0' });
        if (!ticket) return;

        const toAdd = mentionsToAdd(message.mentions.users, message.author.id, userId => {
            const overwrite = channel.permissionOverwrites.cache.get(userId);
            return !!overwrite?.allow.has(PermissionsBitField.Flags.ViewChannel);
        });
        const added: string[] = [];
        for (const userId of toAdd) {
            const member = await this.bot.guild.members.fetch(userId).catch(() => null);
            if (!member) continue;
            await channel.permissionOverwrites.edit(member, {
                ViewChannel: true,
                SendMessages: true,
                ReadMessageHistory: true,
            }, { reason: `Mentionné par ${message.author.username} dans le ticket` });
            added.push(userId);
        }
        if (added.length) {
            await channel.send({
                content: `${added.map(id => `<@${id}>`).join(', ')} ajouté${added.length > 1 ? 's' : ''} au ticket par ${message.author}.`,
                allowedMentions: { users: added, parse: [] },
            });
        }
    }

    /**
     * Fin d'onboarding sans motif (ni Postulant, Ambassadeur FR ou International, ni Ami) : ticket « Autre » ouvert dans Assistance,
     * visible par le membre, le rôle du type de ticket (RH) et les administrateurs. Sans type « Autre » : rien.
     */
    public async onOnboardingCompleted(member: GuildMember, delayMs = 10_000) {
        if (member.user.bot) return;
        const em = this.em.fork();
        const type = (await em.findAll(TicketType)).find(t => t.name.trim().toLowerCase() === OTHER_TICKET_TYPE_NAME);
        if (!type) return;
        // Les rôles posés par l'onboarding peuvent arriver après le drapeau : on attend avant de conclure.
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
        const current = await this.bot.guild.members.fetch({ user: member.id, force: true }).catch(() => null);
        if (!current) return;
        const motifs = await Promise.all([SettingKeys.bot.roles.postulant, SettingKeys.bot.diplomatie.roleAmbassadeur, SettingKeys.bot.diplomatie.international.roleAmbassadeur, SettingKeys.bot.roles.ami]
            .map(key => settingsService.getString(key).catch(() => '')));
        if (!isOtherArrival(current.roles.cache.keys(), motifs)) return;
        if (await em.findOne(TicketBots, { userId: current.id, type, closedUserId: '0' })) return;
        await this.openTicket(current.id, current.user.username, type,
            `<@${current.id}> vous avez terminé l'accueil sans choisir de motif : décrivez ici votre demande, l'équipe vous répondra.`);
    }

    /** Faux (et le dit au membre) si le ticket est automatique et que le membre n'est ni RH ni administrateur. */
    private async mayClose(interaction: ButtonInteraction | ModalSubmitInteraction, ticket: TicketBots): Promise<boolean> {
        const member = await this.bot.guild.members.fetch(interaction.user.id).catch(() => null);
        const roleIds = member ? [...member.roles.cache.keys()] : [];
        const isAdmin = !!member?.permissions.has(PermissionsBitField.Flags.Administrator);
        if (canCloseTicket(ticket.type.name, roleIds, ticket.type.roleAuth, isAdmin)) return true;
        const content = "Ce ticket est ouvert par le bot : seuls les RH et les administrateurs peuvent le clôturer.";
        if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) await interaction.reply({ content, flags: MessageFlags.Ephemeral });
        else await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
        return false;
    }

    public async closeForm(interaction: ButtonInteraction, data: any) {
        const target = await this.em.findOne(TicketBots, { id: data.id }, { populate: ['type'] });
        if (target && !await this.mayClose(interaction, target)) return;
        const modal = new ModalBuilder()
        .setCustomId(Handlers.SubmitClose)  
        .setTitle('Clôture du Ticket')
        .addComponents(
            new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder()
                .setCustomId('select_clotureModal')
                .setLabel('Message de Clôture')
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(false)
                .setPlaceholder('Indiquez un message de clôture (optionnel)')
                .setValue('')
            ),
        );

        const existing = await this.em.findOne(InteractionContext, {
            messageId:   interaction.message.id,      
            channelId:   interaction.channelId,
            customId:    Handlers.SubmitClose,          
            handlerKey:  ViewHandlers.TicketsHandler,
        });

        if (existing) {
        existing.data = data;
        await this.em.persist(existing).flush();     
        } else {
        const ctx = this.em.create(InteractionContext, {
            messageId:   interaction.message.id,       
            channelId:   interaction.channelId,
            customId:    Handlers.SubmitClose,         
            handlerKey:  ViewHandlers.TicketsHandler,
            componentType: ComponentType.Modal,
            data:        data,
        });
        await this.em.persist(ctx).flush();
        }
        await interaction.showModal(modal)
    }

    public async modalSubmit(interaction: ModalSubmitInteraction, data: any) {
        const ticket = await this.em.findOneOrFail(TicketBots, {id: data.id}, { populate: ['type'] })
        if (!await this.mayClose(interaction, ticket)) return;
        await interaction.deferReply();
        const reason = interaction.fields.getTextInputValue('select_clotureModal') !== '' ? interaction.fields.getTextInputValue('select_clotureModal') : 'Aucune raison indiquée';
        if (ticket.type.name.trim().toLowerCase() === AMI_TICKET_TYPE_NAME) {
            // Ticket Ami clos par le bouton Clôturer (anciens tickets) : les salons masqués sont rétablis.
            await this.releaseAmi(ticket, ticket.userId, await this.amiSavedAccess(ticket), false, interaction.user.id, `${interaction.user}`, reason);
        } else {
            await this.finalizeClose(ticket, interaction.user.id, `${interaction.user}`, reason);
        }

        try {
        await interaction.deleteReply();
        } catch {}
        

        await this.logger.debug(`Ticket n°${ticket.id} Cloturé -> ${ticket.closedMessage}`)

        this.em.nativeDelete(InteractionContext, {messageId: interaction.message?.id})
    }

    /** Clôture un ticket : enregistrement, récapitulatif, suppression du salon, message privé au membre (s'il accepte). */
    private async finalizeClose(ticket: TicketBots, closerId: string, closerLabel: string, reason: string) {
        ticket.closed = new Date();
        ticket.closedUserId = closerId;
        ticket.closedMessage = reason;
        await this.em.persist(ticket).flush();

        const userOpen = await this.bot.guild.members.fetch(ticket.userId).catch(() => null);
        const embed = {
            title: 'Clôture Ticket',
            description: 'Récapitulatif Ticket',
            color: Math.floor(Math.random()*0xffffff),
            fields: [
                { name: 'Numéro de ticket :', value: `${ticket.id}`, inline: false },
                { name: 'Ouverture le :', value: `\`\`\`${ticket.open.toLocaleString('fr-FR')}\`\`\``, inline: true },
                { name: 'Ouvert par :', value: userOpen ? `${userOpen}` : `<@${ticket.userId}>`, inline: true },
                { name: '', value: '', inline: false},
                { name: 'Clôturé le :', value: `\`\`\`${ticket.closed.toLocaleString('fr-FR')}\`\`\``, inline: true },
                { name: 'Clôturé par :', value: closerLabel, inline: true },
                { name: 'Raison Clôture :', value: ticket.closedMessage, inline: false }
            ]
        };
        const recapChan = await this.ensureRecapChannel();
        if (recapChan) await recapChan.send({ embeds: [embed] });
        const chan = this.bot.guild.channels.cache.get(ticket.channelId) as TextChannel | undefined;
        await this.em.nativeDelete(InteractionContext, { channelId: ticket.channelId });
        if (chan) await chan.delete();
        await userOpen?.send({ embeds: [embed] }).catch(() => undefined);
    }

    // --- Circuit Ami : accès restreints et ticket de vérification tant que le statut n'est pas validé ---

    private amiInProgress = new Set<string>();

    private async amiType(): Promise<TicketType | undefined> {
        return (await this.em.fork().findAll(TicketType)).find(t => t.name.trim().toLowerCase() === AMI_TICKET_TYPE_NAME);
    }

    /**
     * Le rôle Ami vient d'être ajouté (onboarding) : si l'arrivée est récente et que le type de ticket « Ami » existe, masque au membre
     * les salons que le rôle ouvre et ouvre le ticket de vérification. Sans type « Ami », rien n'est fait (pas de masquage sans moyen de valider).
     */
    public async onAmiRoleAdded(member: GuildMember) {
        if (member.user.bot || this.amiInProgress.has(member.id)) return;
        const roleId = await settingsService.getString(SettingKeys.bot.roles.ami).catch(() => '');
        if (!roleId || !member.roles.cache.has(roleId)) return;
        if (!isFreshArrival(member.joinedTimestamp, Date.now(), await arrivalDelayMs())) return;
        const type = await this.amiType();
        if (!type) return;
        const em = this.em.fork();
        if (await em.findOne(TicketBots, { userId: member.id, type, closedUserId: '0' })) return;
        const role = await this.bot.guild.roles.fetch(roleId);
        if (!role) return;
        this.amiInProgress.add(member.id);
        const saved: SavedChannelAccessMap = {};
        try {
            const category = await this.ensureCategory();
            await maskMemberChannels(this.bot.guild, member.id, role, saved, {
                skip: channel => channel.id === category.id || channel.parentId === category.id,
                reason: "Ami : accès réservés tant que le statut n'est pas vérifié",
                onlyBeyondEveryone: true,
            });
            const { channel, ticket } = await this.openTicket(member.id, member.user.username, type,
                `<@${member.id}> bienvenue : votre statut d'Ami doit être vérifié par l'équipe. En attendant, vous gardez l'accès à l'accueil. Indiquez ici quel membre du 1CC vous connaît.`, false);
            await new AmiTicketView(this.bot, ticket.id, member.id, saved).send(channel as TextChannel, {
                content: `Vérification de l'Ami <@${member.id}> : un RH ou un administrateur peut valider ou refuser.`,
                allowedMentions: { parse: [] },
            });
        } catch (err) {
            await restoreMemberChannels(this.bot.guild, member.id, saved, "Ami : ticket impossible à ouvrir").catch(() => undefined);
            throw err;
        } finally {
            this.amiInProgress.delete(member.id);
        }
    }

    /** Valider ou refuser un Ami depuis son ticket (réservé au rôle d'accès du type et aux administrateurs). */
    public async amiDecision(interaction: ButtonInteraction, data: any, validate: boolean) {
        const ticket = await this.em.findOne(TicketBots, { id: data.ticketId }, { populate: ['type'] });
        const member = await this.bot.guild.members.fetch(interaction.user.id).catch(() => null);
        const roleIds = member ? [...member.roles.cache.keys()] : [];
        const isAdmin = !!member?.permissions.has(PermissionsBitField.Flags.Administrator);
        if (!ticket || ticket.closedUserId !== '0') {
            await interaction.reply({ content: 'Ce ticket est déjà clôturé.', flags: MessageFlags.Ephemeral });
            return;
        }
        if (!canDecideAmi(roleIds, ticket.type.roleAuth, isAdmin)) {
            await interaction.reply({ content: "Seuls les RH et les administrateurs peuvent valider ou refuser un Ami.", flags: MessageFlags.Ephemeral });
            return;
        }
        await interaction.deferUpdate();
        await this.releaseAmi(ticket, data.userId, data.saved ?? {}, !validate, interaction.user.id, `${interaction.user}`,
            validate ? `Ami validé par ${interaction.user.username}` : `Ami refusé par ${interaction.user.username}`);
    }

    /** Lève les masquages (et retire le rôle Ami en cas de refus), puis clôture le ticket. */
    private async releaseAmi(ticket: TicketBots, userId: string, saved: SavedChannelAccessMap, removeRole: boolean, closerId: string, closerLabel: string, reason: string) {
        if (removeRole) {
            const roleId = await settingsService.getString(SettingKeys.bot.roles.ami).catch(() => '');
            const member = await this.bot.guild.members.fetch(userId).catch(() => null);
            if (roleId && member?.roles.cache.has(roleId)) await member.roles.remove(roleId, reason);
        }
        await restoreMemberChannels(this.bot.guild, userId, saved, `Ami : ${reason}`);
        await this.finalizeClose(ticket, closerId, closerLabel, reason);
    }

    /** Un Ami reçoit le rôle Postulant : le circuit Postulant prend le relais, son ticket Ami est fermé et ses masquages levés. */
    public async onPostulantRoleAdded(member: GuildMember) {
        const type = await this.amiType();
        if (!type) return;
        const ticket = await this.em.findOne(TicketBots, { userId: member.id, type, closedUserId: '0' });
        if (!ticket) return;
        const saved = await this.amiSavedAccess(ticket);
        await this.releaseAmi(ticket, member.id, saved, false, this.bot.user!.id, `${this.bot.user}`, 'Ami devenu Postulant : la candidature suit son cours');
    }

    /** Salons masqués à l'Ami d'un ticket, gardés dans les données des boutons Valider / Refuser. */
    private async amiSavedAccess(ticket: TicketBots): Promise<SavedChannelAccessMap> {
        const context = await this.em.fork().findOne(InteractionContext, { channelId: ticket.channelId, handlerKey: ViewHandlers.TicketsHandler, customId: Handlers.AmiValidate });
        return ((context?.data as any)?.saved ?? {}) as SavedChannelAccessMap;
    }
}
