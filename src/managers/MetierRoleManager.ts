import fs from 'fs';
import path from 'path';
import { EmbedBuilder, ReactionCollector, TextChannel, ChannelType, type MessageReaction, type User, type PartialMessageReaction, type PartialUser } from 'discord.js';
import type { BotManager } from '../BotManager.js';
import { SettingKeys } from '../constants/SettingKeys.js';
import { settingsService } from '../services/SettingsService.js';
import { getManagerLogger } from '../logger.js';
import { parseMetiers, type Metier } from '../utils/MetiersConfig.js';

const METIERS_PATH = path.resolve('config', 'metiers.json');

/**
 * Choix des métiers par réactions, calqué sur OperationRoleManager :
 * un embed dans le salon `bot.channels.metiers`, une réaction = le rôle du métier,
 * retirer la réaction retire le rôle. Plusieurs métiers possibles par membre.
 */
export class MetierRoleManager {
  private logger = getManagerLogger('MetierRoleManager');
  private metiers: Metier[] = [];
  private collector: ReactionCollector | null = null;
  private updating: Promise<void> = Promise.resolve();

  constructor(private bot: BotManager) {}

  public async init(): Promise<void> {
    this.loadFile();
    await this.updateMetiers();
    fs.watchFile(METIERS_PATH, { interval: 1000 }, () => {
      this.loadFile();
      void this.updateMetiers();
    });
  }

  /** Relit config/metiers.json (le crée vide s'il manque). Garde la liste précédente si le JSON est invalide. */
  private loadFile(): void {
    try {
      if (!fs.existsSync(METIERS_PATH)) fs.writeFileSync(METIERS_PATH, '[]', 'utf-8');
      const { metiers, erreurs } = parseMetiers(JSON.parse(fs.readFileSync(METIERS_PATH, 'utf-8')));
      for (const e of erreurs) void this.logger.warn(e);
      this.metiers = metiers;
    } catch (err) {
      void this.logger.error({ msg: 'metiers.json illisible, liste précédente conservée', err });
    }
  }

  private async getChannel(): Promise<TextChannel | null> {
    const id = await settingsService.getString(SettingKeys.bot.channels.metiers);
    if (!id) {
      await this.logger.warn('Paramètre bot.channels.metiers non défini : salon des métiers ignoré.');
      return null;
    }
    const channel = this.bot.guild.channels.cache.get(id) ?? await this.bot.guild.channels.fetch(id).catch(() => null);
    if (!channel || channel.type !== ChannelType.GuildText) {
      await this.logger.warn(`Salon des métiers ${id} introuvable ou non textuel.`);
      return null;
    }
    return channel as TextChannel;
  }

  /** Republie l'embed et relance le collecteur ; les appels sont sérialisés. */
  public updateMetiers(): Promise<void> {
    this.updating = this.updating.then(() => this.doUpdate()).catch(err => {
      void this.logger.error({ msg: 'Mise à jour des métiers impossible', err });
    });
    return this.updating;
  }

  private async doUpdate(): Promise<void> {
    this.collector?.stop();
    this.collector = null;

    const channel = await this.getChannel();
    if (!channel) return;

    const embed = new EmbedBuilder()
      .setTitle('Métiers')
      .setDescription('Réagissez avec les emojis de vos métiers pour recevoir le rôle associé (retirez la réaction pour le perdre) :')
      .setColor(0x2b6cb0);
    for (const m of this.metiers) {
      const role = this.bot.guild.roles.cache.get(m.roleId);
      if (role) embed.addFields({ name: '​', value: `${m.emoji} : ${m.nom}`, inline: false });
      else void this.logger.warn(`Rôle ${m.roleId} introuvable pour le métier « ${m.nom} ».`);
    }

    const fetched = await channel.messages.fetch({ limit: 50 });
    const existing = fetched.find(m => m.author.id === this.bot.user!.id && m.embeds.length > 0);
    const msg = existing ? await existing.edit({ embeds: [embed] }) : await channel.send({ embeds: [embed] });

    const emojis = new Set(this.metiers.map(m => m.emoji));
    // Retire les réactions du bot devenues obsolètes, ajoute les nouvelles.
    for (const r of msg.reactions.cache.values()) {
      if (r.emoji.name && !emojis.has(r.emoji.name)) await r.remove().catch(() => null);
    }
    for (const m of this.metiers) await msg.react(m.emoji).catch(() => null);

    const find = (emoji: string | null) => this.metiers.find(m => m.emoji === emoji);
    this.collector = msg.createReactionCollector({
      filter: (r: MessageReaction, u: User) => !u.bot && !!find(r.emoji.name),
      dispose: true,
    });
    this.collector.on('collect', (r, u) => void this.apply(r, u, true));
    this.collector.on('remove', (r, u) => void this.apply(r, u, false));
  }

  private async apply(reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser, add: boolean): Promise<void> {
    const metier = this.metiers.find(m => m.emoji === reaction.emoji.name);
    if (!metier || user.bot) return;
    try {
      const member = this.bot.guild.members.cache.get(user.id) ?? await this.bot.guild.members.fetch(user.id);
      if (add) await member.roles.add(metier.roleId);
      else await member.roles.remove(metier.roleId);
      await this.logger.debug(`${add ? 'Ajout' : 'Retrait'} du rôle ${metier.roleId} (${metier.nom}) pour ${user.id}.`);
    } catch (err) {
      await this.logger.error({ msg: `Impossible de ${add ? 'donner' : 'retirer'} le rôle du métier ${metier.nom}`, err });
    }
  }
}
