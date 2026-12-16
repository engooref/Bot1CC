import { Entity, Index, PrimaryKey, Property } from '@mikro-orm/core';

/** Note interne du staff diplomatique sur une corporation. Jamais visible des représentants. */
@Entity({ tableName: 'diplomatie_note' })
@Index({ name: 'diplomatie_note_guild_corporation_index', properties: ['guildId', 'corporationId'] })
export class DiplomatieNote {
    @PrimaryKey()
    id!: number;

    @Property({ length: 20 })
    guildId!: string;

    /** `diplomatie_corporation.id`, sans clé étrangère : les corporations ne sont jamais supprimées par le bot. */
    @Property()
    corporationId!: number;

    /** ID Discord du diplomate qui a écrit la note. */
    @Property({ length: 20 })
    authorId!: string;

    @Property({ type: 'text' })
    content!: string;

    @Property({ type: Date })
    createdAt: Date = new Date();
}
