import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Collection, ChannelType, PermissionsBitField } from 'discord.js';
process.env.URL_SITE = 'https://example.invalid';
process.env.BOT_TOKEN = 'test-only';
const { isOtherArrival, mentionsToAdd, MAX_MENTIONS_PER_MESSAGE } = await import('../dist/src/utils/TicketAccess.js');
const { TicketManager } = await import('../dist/src/managers/TicketsManager.js');
const { TicketType } = await import('../dist/src/entities/tickets/TicketType.js');
const { TicketBots } = await import('../dist/src/entities/tickets/TicketBots.js');
const { settingsService } = await import('../dist/src/services/SettingsService.js');

const View = PermissionsBitField.Flags.ViewChannel;
const users = list => new Collection(list.map(u => [u.id, u]));

test('isOtherArrival : aucun rôle de motif = Autre, un rôle de motif non configuré est ignoré', () => {
    assert.equal(isOtherArrival(['x'], ['postulant', 'ambassadeur', 'ami']), true);
    assert.equal(isOtherArrival(['x', 'ami'], ['postulant', 'ambassadeur', 'ami']), false);
    assert.equal(isOtherArrival(['x'], ['postulant', 'ambassadeur', '']), true);
    assert.equal(isOtherArrival([], ['', undefined, null]), true);
});

test('mentionsToAdd : ni bots, ni auteur, ni déjà présents, et plafonné', () => {
    const list = [{ id: 'a' }, { id: 'bot', bot: true }, { id: 'me' }, { id: 'in' }, { id: 'b' }];
    assert.deepEqual(mentionsToAdd(users(list), 'me', id => id === 'in'), ['a', 'b']);
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `u${i}` }));
    assert.equal(mentionsToAdd(users(many), 'me', () => false).length, MAX_MENTIONS_PER_MESSAGE);
});

function fixture({ types = [], tickets = [], motifRoles = [], settings = {} } = {}) {
    const calls = [];
    const created = [];
    const store = [...tickets];
    const em = {
        fork() { return em; },
        async findAll() { return types; },
        async findOne(_entity, where) { return store.find(t => (!where.channelId || t.channelId === where.channelId) && (!where.userId || t.userId === where.userId) && t.closedUserId === where.closedUserId) ?? null; },
        create(_entity, values) { const t = { id: 7, ...values }; store.push(t); return t; },
        persist() { return em; }, async flush() {},
    };
    const member = { id: 'alice', user: { id: 'alice', username: 'Alice', bot: false }, roles: { cache: new Collection(motifRoles.map(id => [id, { id }])) } };
    const guild = {
        id: 'guild',
        roles: { everyone: { id: 'guild' }, cache: new Collection([['rh', { id: 'rh', toString: () => '<@&rh>', permissions: { has: () => false } }]]) },
        members: { async fetch(arg) { const id = typeof arg === 'string' ? arg : arg.user; return id === 'alice' ? member : { id, user: { id, username: id } }; } },
        channels: { cache: new Collection(), async create(options) { created.push(options); const ch = { id: 'chan', ...options, send: async m => { calls.push(['send', m]); return { id: 'm' }; } }; return ch; } },
    };
    const category = { id: 'cat', type: ChannelType.GuildCategory, name: 'Assistance' };
    guild.channels.cache.set('cat', category);
    const bot = { guild, excludeCategory: [], db: { getEm: () => em }, roleMember: { id: 'official' } };
    settingsService.getString = async key => settings[key] ?? '';
    const manager = new TicketManager(bot);
    manager.logger = { async debug() {}, async error() {}, async warn() {}, async info() {} };
    manager.types = types;
    return { manager, calls, created, store, member, bot };
}

const autre = Object.assign(new TicketType('Autre', 0n), { id: 3, roleAuth: 'rh' });
const settings = { 'bot.roles.postulant': 'postulant', 'bot.diplomatie.role_ambassadeur': 'ambassadeur', 'bot.diplomatie.international.role_ambassadeur': 'ambassadeur-intl', 'bot.roles.ami': 'ami' };

test('Autre : un ticket est ouvert pour un arrivant sans motif, une seule fois', async () => {
    const f = fixture({ types: [autre], settings });
    await f.manager.onOnboardingCompleted(f.member, 0);
    assert.equal(f.created.length, 1);
    assert.equal(f.created[0].parent, 'cat');
    const overwrite = id => f.created[0].permissionOverwrites.find(o => o.id === id);
    assert.deepEqual(overwrite('guild').deny, [View]);
    assert.ok(overwrite('alice').allow.includes(View));
    assert.ok(overwrite('rh').allow.includes(View));
    assert.equal(f.store[0].userId, 'alice');
    assert.match(f.calls[0][1].content, /sans choisir de motif/);
    await f.manager.onOnboardingCompleted(f.member, 0);
    assert.equal(f.created.length, 1);
});

test('Autre : aucun ticket avec un rôle de motif, sans type « Autre » ou pour un bot', async () => {
    for (const role of ['postulant', 'ambassadeur', 'ambassadeur-intl', 'ami']) {
        const f = fixture({ types: [autre], settings, motifRoles: [role] });
        await f.manager.onOnboardingCompleted(f.member, 0);
        assert.equal(f.created.length, 0, role);
    }
    const none = fixture({ types: [new TicketType('Support', 0n)], settings });
    await none.manager.onOnboardingCompleted(none.member, 0);
    assert.equal(none.created.length, 0);
    const bot = fixture({ types: [autre], settings });
    bot.member.user.bot = true;
    await bot.manager.onOnboardingCompleted(bot.member, 0);
    assert.equal(bot.created.length, 0);
});

function message(f, { channel, mentions, authorId = 'alice' }) {
    return { author: { id: authorId, username: authorId, bot: false, toString: () => `<@${authorId}>` }, inGuild: () => true, guildId: 'guild', mentions: { users: users(mentions) }, channel };
}
function ticketChannel(edits, sends, parentName = 'Assistance') {
    return {
        id: 'chan', type: ChannelType.GuildText, parent: { name: parentName },
        permissionOverwrites: { cache: new Collection([['alice', { allow: new PermissionsBitField(View) }]]), async edit(target, perms) { edits.push([target.id, perms]); } },
        async send(m) { sends.push(m); },
    };
}
const openTicket = { channelId: 'chan', userId: 'alice', closedUserId: '0' };

test('mention dans un ticket : le membre est ajouté aux permissions, avec un message sans ping de masse', async () => {
    const f = fixture({ tickets: [openTicket] });
    const edits = [], sends = [];
    await f.manager.onMessage(message(f, { channel: ticketChannel(edits, sends), mentions: [{ id: 'bob' }, { id: 'alice' }, { id: 'bot', bot: true }] }));
    assert.deepEqual(edits, [['bob', { ViewChannel: true, SendMessages: true, ReadMessageHistory: true }]]);
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0].allowedMentions, { users: ['bob'], parse: [] });
});

test('mention : sans effet hors catégorie Assistance, hors ticket enregistré ou dans un ticket clos', async () => {
    for (const [tickets, parent] of [[[openTicket], 'Général'], [[], 'Assistance'], [[{ ...openTicket, closedUserId: '99' }], 'Assistance']]) {
        const f = fixture({ tickets });
        const edits = [], sends = [];
        await f.manager.onMessage(message(f, { channel: ticketChannel(edits, sends, parent), mentions: [{ id: 'bob' }] }));
        assert.equal(edits.length + sends.length, 0, parent);
    }
});

// --- Types sélectionnables à la création ---
const { selectableTicketTypes } = await import('../dist/src/utils/TicketAccess.js');

test('types de ticket : seuls les types sélectionnables sont proposés (un type sans réglage reste proposé)', () => {
    const support = Object.assign(new TicketType('Support', 0n), { id: 1 });
    const ami = Object.assign(new TicketType('Ami', 0n), { id: 2, userSelectable: false });
    assert.equal(support.userSelectable, true);
    assert.deepEqual(selectableTicketTypes([support, ami]).map(t => t.name), ['Support']);
    assert.deepEqual(selectableTicketTypes([{ name: 'ancien' }]).map(t => t.name), ['ancien']);
});

function interactionFixture(values) {
    const replies = [], updates = [];
    return { replies, updates, interaction: {
        values, user: { id: 'alice', username: 'Alice' }, message: { id: 'm1' },
        async reply(o) { replies.push(o); }, async update(o) { updates.push(o); },
        deferred: false, async fetchReply() { return { id: 'm2', channelId: 'c' }; },
    } };
}

test('création de ticket : un type non sélectionnable est refusé même si le menu était resté affiché', async () => {
    const hidden = Object.assign(new TicketType('Ami', 0n), { id: 4, roleAuth: 'rh', userSelectable: false });
    const f = fixture({ types: [hidden], settings });
    const i = interactionFixture(['4']);
    const em = f.manager.em; em.nativeDelete = async () => 0;
    await f.manager.createTickets(i.interaction, {});
    assert.equal(f.created.length, 0);
    assert.match(i.updates[0].content, /plus disponible/);
});

test('création de ticket : un type sélectionnable ouvre le ticket', async () => {
    const open = Object.assign(new TicketType('Support', 0n), { id: 5, roleAuth: 'rh', userSelectable: true });
    const f = fixture({ types: [open], settings });
    const i = interactionFixture(['5']);
    f.manager.em.nativeDelete = async () => 0;
    await f.manager.createTickets(i.interaction, {});
    assert.equal(f.created.length, 1);
    assert.match(i.updates[0].content, /Votre ticket a été créé/);
});

test('menu de création : aucun type sélectionnable = message sans menu', async () => {
    const hidden = Object.assign(new TicketType('Ami', 0n), { id: 4, roleAuth: 'rh', userSelectable: false });
    const f = fixture({ types: [hidden], settings });
    const i = interactionFixture([]);
    await f.manager.sendForm(i.interaction);
    assert.match(i.replies[0].content, /Aucun type de ticket/);
});
