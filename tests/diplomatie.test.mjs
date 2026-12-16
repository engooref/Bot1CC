import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChannelType, Collection, PermissionsBitField } from 'discord.js';
import { LockMode } from '@mikro-orm/core';

// Aucun appel au site, à Discord ou à MySQL pendant ces tests.
process.env.URL_SITE = 'https://example.invalid';
process.env.BOT_TOKEN = 'test-only';
const { DiploManager } = await import('../dist/src/managers/DiploManager.js');
const { settingsService } = await import('../dist/src/services/SettingsService.js');
const { default: DiploView, DiploActions } = await import('../dist/src/view/DiploView.js');
const { DiplomatieDemande, DiplomatieCorporation, DiplomatieNote } = await import('../dist/src/entities/diplomatie/index.js');
const ids = { guild: '100000000000000001', role: '100000000000000002', applicant: '100000000000000003', actor: '100000000000000004', bot: '100000000000000005', channel: '100000000000000006', category: '100000000000000007', requestChannel: '100000000000000040' };
const intl = { category: '100000000000000008', role: '100000000000000009', ambassadeur: '100000000000000010' };
settingsService.getString = async key => ({
    'bot.diplomatie.role': ids.role,
    'bot.diplomatie.category_corporations': ids.category,
    'bot.diplomatie.channel_demande': ids.requestChannel,
    'bot.diplomatie.role_ambassadeur': ids.role + '-fr',
    'bot.diplomatie.international.role_ambassadeur': intl.ambassadeur,
    'bot.diplomatie.international.category_corporations': intl.category,
}[key] ?? '');
const { ambassadesForRoles } = await import('../dist/src/utils/AmbassadeRoles.js');

function fixture({ publicChannel = false, failGrant = false, failCommit = false, authorized = true } = {}) {
    const operations = [];
    const request = Object.assign(new DiplomatieDemande(), { id: 1, guildId: ids.guild, applicantId: ids.applicant, threadId: 'thread', notificationChannelId: 'staff', notificationMessageId: 'notice' });
    const corporation = Object.assign(new DiplomatieCorporation(), { id: 2, guildId: ids.guild, name: 'Test Corp', channelId: ids.channel });
    const corporations = [corporation];
    const contexts = [];
    const makeChannel = id => ({
        id, type: ChannelType.GuildText,
        permissionsFor: () => ({ has: () => publicChannel }),
        permissionOverwrites: {
            cache: new Collection(),
            async edit(target, permissions) {
                operations.push(['grant', target]);
                if (id === ids.requestChannel) operations.push(['request-access', target, permissions]);
                if (failGrant && target === ids.applicant) throw new Error('Missing permissions');
                this.cache.set(target, { allow: new PermissionsBitField(Object.keys(permissions).filter(key => permissions[key] === true)), deny: new PermissionsBitField() });
            },
            async delete(target) { operations.push(['undo', target]); if (id === ids.requestChannel) operations.push(['request-revoke', target]); this.cache.delete(target); },
        },
        async delete() { operations.push(['delete-channel', id]); },
    });
    const channel = makeChannel(ids.channel);
    const requestChannel = makeChannel(ids.requestChannel);
    const channels = new Map([[ids.channel, channel], [ids.requestChannel, requestChannel], [ids.category, { id: ids.category, type: ChannelType.GuildCategory, children: { cache: new Collection() } }]]);
    const em = {
        async findOne(entity, where, options) {
            if (entity === DiplomatieDemande) {
                if (options?.lockMode) operations.push(['lock', options.lockMode]);
                return request.guildId === where.guildId && (!where.id || where.id === request.id) ? request : null;
            }
            if (entity === DiplomatieCorporation) return corporations.find(c => Object.entries(where).every(([key, value]) => c[key] === value)) ?? null;
            return contexts.find(c => Object.entries(where).every(([key, value]) => c[key] === value)) ?? null;
        },
        async count() { return corporations.length; },
        async find(entity, _where, options) { return entity === DiplomatieDemande ? [] : corporations.slice(options.offset, options.offset + options.limit); },
        create(entity, data) { return Object.assign(new entity(), data, { id: data.id ?? 10 }); },
        persist(entity) { if (!(entity instanceof DiplomatieDemande) && !(entity instanceof DiplomatieCorporation) && !contexts.includes(entity)) contexts.push(entity); return this; },
        async persistAndFlush(entity) { if (entity instanceof DiplomatieCorporation) corporations.push(entity); },
        async flush() { operations.push(['flush']); },
        async transactional(fn) {
            const snapshot = { ...request };
            const count = corporations.length;
            try {
                const result = await fn(this);
                if (failCommit) throw new Error('Commit failed');
                operations.push(['commit']);
                return result;
            } catch (err) {
                for (const key of Object.keys(request)) delete request[key];
                Object.assign(request, snapshot);
                corporations.length = count;
                throw err;
            }
        },
    };
    const bot = {
        user: { id: ids.bot }, db: { getEm: () => em },
        guild: {
            id: ids.guild,
            roles: { everyone: {}, fetch: async () => ({ id: ids.role }) },
            members: { fetch: async () => ({ id: ids.actor, roles: { cache: new Collection(authorized ? [[ids.role, {}]] : []) } }) },
            channels: {
                fetch: async id => channels.get(id) ?? null,
                create: async options => {
                    operations.push(['create-channel', options]);
                    const created = makeChannel('100000000000000099');
                    channels.set(created.id, created);
                    return created;
                },
            },
        },
    };
    bot.channels = bot.guild.channels;
    const manager = new DiploManager(bot);
    manager.logger = { error() {}, warn() {} };
    return { manager, request, corporation, corporations, operations, channel, channels, requestChannel, contexts, bot, em, makeChannel };
}

function interaction(customId, kind = 'button') {
    const replies = [];
    return {
        customId, guildId: ids.guild, user: { id: ids.actor }, channelId: 'staff', replies,
        message: { id: 'notice' },
        isButton: () => kind === 'button', isModalSubmit: () => kind === 'modal', isStringSelectMenu: () => kind === 'select',
        async deferReply() { this.deferred = true; },
        async editReply(options) { replies.push(options); return { id: 'ephemeral', channelId: 'staff' }; },
        async reply(options) { replies.push(options); this.replied = true; },
        async showModal(modal) { this.modal = modal; },
    };
}
const context = { demandeId: 1, guildId: ids.guild, actorId: ids.actor };

test('acceptation : accès accordé avant validation et responsable conservé', async () => {
    const f = fixture();
    const result = await f.manager.acceptDiplomacy(1, ids.actor, { id: 2 });
    assert.equal(result.status, 'accepted');
    assert.equal(result.corporation, f.corporation);
    assert.equal(result.processedById, ids.actor);
    assert.ok(result.processedAt instanceof Date);
    assert.ok(f.operations.findIndex(op => op[0] === 'grant' && op[1] === ids.applicant) < f.operations.findIndex(op => op[0] === 'commit'));
    assert.deepEqual(f.operations[0], ['lock', LockMode.PESSIMISTIC_WRITE]);
});

test('double décision concurrente : une seule décision et un seul accès', async () => {
    const f = fixture();
    const results = await Promise.allSettled([f.manager.acceptDiplomacy(1, ids.actor, { id: 2 }), f.manager.refuseDiplomacy(1, ids.actor)]);
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
    assert.equal(f.request.status, 'accepted');
    assert.equal(f.operations.filter(op => op[0] === 'grant' && op[1] === ids.applicant).length, 1);
});

test('permissions refusées : demande en attente et restauration des droits ajoutés', async () => {
    const f = fixture({ failGrant: true });
    await assert.rejects(f.manager.acceptDiplomacy(1, ids.actor, { id: 2 }), /Missing permissions/);
    assert.equal(f.request.status, 'pending');
    assert.equal(f.channel.permissionOverwrites.cache.size, 0);
});

test('échec SQL après attribution : restauration des droits Discord', async () => {
    const f = fixture({ failCommit: true });
    await assert.rejects(f.manager.acceptDiplomacy(1, ids.actor, { id: 2 }), /Commit failed/);
    assert.equal(f.request.status, 'pending');
    assert.equal(f.channel.permissionOverwrites.cache.size, 0);
});

test('création de corporation : salon privé dans la catégorie configurée', async () => {
    const f = fixture();
    const result = await f.manager.acceptDiplomacy(1, ids.actor, { name: 'Nouvelle corporation' });
    const options = f.operations.find(op => op[0] === 'create-channel')[1];
    assert.equal(options.parent, ids.category);
    assert.equal(options.permissionOverwrites[0].id, ids.guild);
    assert.ok(options.permissionOverwrites[0].deny.length);
    assert.equal(result.corporation.name, 'Nouvelle corporation');
    assert.equal(f.corporations.length, 2);
});

test('nouveau salon supprimé si l’acceptation échoue', async () => {
    const f = fixture({ failGrant: true });
    await assert.rejects(f.manager.acceptDiplomacy(1, ids.actor, { name: 'Nouvelle corporation' }));
    assert.equal(f.request.status, 'pending');
    assert.equal(f.corporations.length, 1);
    assert.equal(f.operations.filter(op => op[0] === 'delete-channel').length, 1);
});

test('salon existant associé sans recréation ni perte des représentants', async () => {
    const f = fixture();
    f.corporations.length = 0;
    f.channel.permissionOverwrites.cache.set('existing-representative', { allow: new PermissionsBitField(), deny: new PermissionsBitField() });
    await f.manager.acceptDiplomacy(1, ids.actor, { name: 'Importée', channelId: ids.channel });
    assert.equal(f.operations.filter(op => op[0] === 'create-channel').length, 0);
    assert.ok(f.channel.permissionOverwrites.cache.has('existing-representative'));
    assert.equal(f.request.corporation.channelId, ids.channel);
});

test('salon public et corporation d’un autre serveur refusés', async () => {
    const f = fixture({ publicChannel: true });
    await assert.rejects(f.manager.acceptDiplomacy(1, ids.actor, { id: 2 }), /public/);
    f.corporation.guildId = 'another-guild';
    await assert.rejects(f.manager.acceptDiplomacy(1, ids.actor, { id: 2 }), /introuvable/);
    assert.equal(f.request.status, 'pending');
    assert.equal(f.operations.filter(op => op[0] === 'grant').length, 0);
});

test('refus : décision enregistrée sans attribution d’accès', async () => {
    const f = fixture();
    await f.manager.refuseDiplomacy(1, ids.actor);
    assert.equal(f.request.status, 'refused');
    assert.equal(f.request.processedById, ids.actor);
    assert.equal(f.operations.filter(op => op[0] === 'grant').length, 0);
});

test('un non-diplomate ne peut pas ouvrir le choix ni accepter', async () => {
    const f = fixture({ authorized: false });
    const i = interaction(DiploActions.ConfirmAccept);
    await f.manager.handlerResponse(i, { ...context, corporationId: 2 });
    assert.match(typeof i.replies[0] === 'string' ? i.replies[0] : i.replies[0].content, /réservée aux diplomates/);
    assert.equal(f.request.status, 'pending');
});

test('choix de corporation : composants et contexte de formulaire persistés', async () => {
    const f = fixture();
    const i = interaction(DiploActions.Accept);
    await f.manager.handlerResponse(i, context);
    assert.equal(i.replies[0].components[0].components[0].data.custom_id, DiploActions.Select);
    const modalContext = f.contexts.find(c => c.customId === DiploActions.CorporationForm);
    assert.equal(modalContext.data.demandeId, 1);
    assert.equal(modalContext.data.actorId, ids.actor);
});

test('sélection : confirmation nécessaire avant attribution', async () => {
    const f = fixture();
    const i = interaction(DiploActions.Select, 'select');
    i.values = ['2'];
    await f.manager.handlerResponse(i, context);
    assert.equal(f.request.status, 'pending');
    assert.equal(f.contexts.find(c => c.customId === DiploActions.ConfirmAccept).data.corporationId, 2);
});

test('formulaire : pas de defer avant showModal et contrôle du propriétaire', async () => {
    const f = fixture();
    const i = interaction(DiploActions.Create);
    await f.manager.handlerResponse(i, context);
    assert.equal(i.deferred, undefined);
    assert.equal(i.modal.data.custom_id, DiploActions.CorporationForm);
    const other = interaction(DiploActions.Create);
    await f.manager.handlerResponse(other, { ...context, actorId: 'someone-else' });
    assert.equal(other.modal, undefined);
});

test('pagination : 25 options maximum et navigation des pages', () => {
    const f = fixture();
    const corporations = Array.from({ length: 25 }, (_, id) => ({ id, name: `Corporation ${id}` }));
    const view = DiploView.corporations(f.bot, { ...context, page: 1 }, corporations, 60);
    assert.equal(view.rows[0].components[0].options.length, 25);
    assert.equal(Boolean(view.rows[1].components[0].data.disabled), false);
    assert.equal(Boolean(view.rows[1].components[1].data.disabled), false);
});

function attachClosure(f, failArchive = false) {
    const sent = new Collection();
    const edits = [];
    const thread = {
        id: 'thread', archived: false, locked: false, isThread: () => true,
        messages: { fetch: async () => sent },
        async send(options) {
            sent.set(String(sent.size), { author: { id: ids.bot }, embeds: options.embeds.map(embed => embed.toJSON()) });
        },
        async setArchived(value) {
            if (failArchive) throw new Error('Missing ManageThreads');
            this.archived = value;
        },
        async setLocked(value) { this.locked = value; },
    };
    const message = { id: 'notice', channelId: 'staff', async edit(options) { edits.push(options); return this; } };
    const staff = { id: 'staff', isTextBased: () => true, isThread: () => false, messages: { fetch: async () => message } };
    message.channel = staff;
    f.channels.set('thread', thread);
    f.channels.set('staff', staff);
    return { thread, sent, edits, recover: () => { failArchive = false; } };
}

test('acceptation complète : notification finale sans boutons et fil clôturé une seule fois', async () => {
    const f = fixture();
    const closure = attachClosure(f);
    const i = interaction(DiploActions.ConfirmAccept);
    await f.manager.handlerResponse(i, { ...context, corporationId: 2 });
    assert.equal(f.request.status, 'accepted');
    assert.equal(closure.thread.archived, true);
    assert.equal(closure.thread.locked, true);
    assert.equal(closure.sent.size, 1);
    assert.deepEqual(closure.edits[0].components, []);
    await f.manager.handlerResponse(interaction(DiploActions.Accept), context);
    assert.equal(closure.sent.size, 1);
    assert.equal(f.operations.filter(op => op[0] === 'grant' && op[1] === ids.applicant).length, 1);
});

test('échec de clôture : décision conservée, bouton de reprise puis clôture sans doublon', async () => {
    const f = fixture();
    const closure = attachClosure(f, true);
    const i = interaction(DiploActions.ConfirmRefuse);
    await f.manager.handlerResponse(i, context);
    assert.equal(f.request.status, 'refused');
    assert.match(i.replies[0], /Décision enregistrée/);
    assert.equal(closure.edits[0].components[0].components[0].data.custom_id, DiploActions.Retry);
    assert.ok(f.contexts.some(c => c.customId === DiploActions.Retry));
    closure.recover();
    await f.manager.handlerResponse(interaction(DiploActions.Retry), context);
    assert.equal(closure.thread.archived, true);
    assert.equal(closure.sent.size, 1);
    assert.deepEqual(closure.edits.at(-1).components, []);
});

test('soumission du formulaire : création et acceptation raccordées', async () => {
    const f = fixture();
    attachClosure(f);
    const i = interaction(DiploActions.CorporationForm, 'modal');
    i.fields = { getTextInputValue: key => key === 'name' ? '  Nouvelle   Corporation  ' : '' };
    await f.manager.handlerResponse(i, context);
    assert.equal(f.request.status, 'accepted');
    assert.equal(f.request.corporation.name, 'Nouvelle Corporation');
    assert.match(i.replies[0], /Demande acceptée/);
});

test('ambassades : le rôle ajouté désigne l’ambassade, une ambassade non configurée est ignorée', async () => {
    assert.deepEqual(await ambassadesForRoles([intl.ambassadeur]), ['international']);
    assert.deepEqual(await ambassadesForRoles([ids.role + '-fr', 'autre']), ['fr']);
    assert.deepEqual(await ambassadesForRoles(['autre']), []);
    assert.deepEqual(await ambassadesForRoles(['']), []);
});

test('ambassade internationale : salon créé dans sa catégorie et corporation rattachée', async () => {
    const f = fixture();
    f.request.ambassade = 'international';
    f.channels.set(intl.category, { id: intl.category, type: ChannelType.GuildCategory });
    const result = await f.manager.acceptDiplomacy(1, ids.actor, { name: 'International Corp' });
    const options = f.operations.find(op => op[0] === 'create-channel')[1];
    assert.equal(options.parent, intl.category);
    assert.equal(result.corporation.ambassade, 'international');
    assert.equal(result.status, 'accepted');
});

test('ambassades : une corporation de l’autre ambassade ne peut pas être choisie', async () => {
    const byId = fixture();
    byId.request.ambassade = 'international';
    await assert.rejects(byId.manager.acceptDiplomacy(1, ids.actor, { id: 2 }), /Corporation introuvable/);
    assert.equal(byId.request.status, 'pending');
    const byName = fixture();
    byName.request.ambassade = 'international';
    await assert.rejects(byName.manager.acceptDiplomacy(1, ids.actor, { name: 'Test Corp' }), /ambassade FR/);
    assert.equal(byName.operations.filter(op => op[0] === 'grant').length, 0);
});

test('ambassades : données existantes rattachées à l’ambassade FR par défaut', () => {
    assert.equal(new DiplomatieDemande().ambassade, 'fr');
    assert.equal(new DiplomatieCorporation().ambassade, 'fr');
});

// ----- /diplomacy -----

function representative(id, roles) {
    const cache = new Collection(roles.map(r => [r, {}]));
    const changes = [];
    return {
        id, user: { bot: false }, changes,
        roles: { cache, async add(role) { changes.push(['add', role]); cache.set(role, {}); }, async remove(role) { changes.push(['remove', role]); cache.delete(role); } },
    };
}

function importFixture() {
    const f = fixture();
    const newChannel = '100000000000000020';
    f.channels.set(newChannel, f.makeChannel(newChannel));
    const corpRole = '100000000000000030';
    const alice = representative('100000000000000031', [corpRole, ids.role + '-fr']);
    const bob = representative('100000000000000032', [corpRole]);
    f.bot.guild.members.fetch = async options => options ? ({ id: ids.actor, roles: { cache: new Collection([[ids.role, {}]]) } }) : undefined;
    f.bot.guild.roles.fetch = async id => id === corpRole ? { id, members: new Collection([[alice.id, alice], [bob.id, bob]]) } : { id };
    const saved = [];
    const persist = f.em.persist.bind(f.em);
    f.em.persist = entity => { if (entity instanceof DiplomatieDemande) saved.push(entity); return persist(entity); };
    return { ...f, newChannel, corpRole, alice, bob, saved };
}

test('/diplomacy importer : salon inscrit, représentants régularisés, rôle de corporation retiré mais conservé', async () => {
    const f = importFixture();
    const summary = await f.manager.importCorporation(f.newChannel, 'international', 'Intl Corp', f.corpRole, ids.actor);
    const corp = f.corporations.find(c => c.name === 'Intl Corp');
    assert.equal(corp.channelId, f.newChannel);
    assert.equal(corp.ambassade, 'international');
    const grants = f.operations.filter(op => op[0] === 'grant').map(op => op[1]);
    assert.deepEqual(grants, [ids.role, f.alice.id, f.bob.id]);
    assert.equal(f.saved.length, 2);
    for (const d of f.saved) {
        assert.equal(d.status, 'accepted');
        assert.equal(d.ambassade, 'international');
        assert.equal(d.corporation, corp);
        assert.equal(d.processedById, ids.actor);
    }
    // Alice avait le rôle Ambassadeur FR : il est remplacé par l'International.
    assert.deepEqual(f.alice.changes, [['add', intl.ambassadeur], ['remove', ids.role + '-fr'], ['remove', f.corpRole]]);
    assert.deepEqual(f.bob.changes, [['add', intl.ambassadeur], ['remove', f.corpRole]]);
    assert.equal(f.operations.some(op => op[0] === 'delete-role'), false);
    assert.match(summary, /conservé/);
    assert.match(summary, /Représentants régularisés \(2\)/);
});

test('/diplomacy importer : le rôle Ambassadeur donné n’ouvre pas de nouvelle demande', async () => {
    const f = importFixture();
    await f.manager.importCorporation(f.newChannel, 'fr', 'FR Corp', f.corpRole, ids.actor);
    let looked = false;
    const findOne = f.em.findOne.bind(f.em);
    f.em.findOne = async (...args) => { looked = true; return findOne(...args); };
    await f.manager.createRequest({ id: f.bob.id, guild: f.bot.guild }, 'fr');
    assert.equal(looked, false);
});

test('/diplomacy importer : doublons refusés (salon ou nom déjà inscrits)', async () => {
    const f = importFixture();
    await assert.rejects(f.manager.importCorporation(ids.channel, 'fr', 'Autre nom', null, ids.actor), /déjà inscrit/);
    await assert.rejects(f.manager.importCorporation(f.newChannel, 'fr', 'Test Corp', null, ids.actor), /existe déjà/);
    assert.equal(f.corporations.length, 1);
    assert.equal(f.operations.filter(op => op[0] === 'grant').length, 0);
});

test('/diplomacy importer : salon public refusé et droits restaurés si l’enregistrement échoue', async () => {
    const pub = fixture({ publicChannel: true });
    pub.channels.set('100000000000000020', pub.makeChannel('100000000000000020'));
    await assert.rejects(pub.manager.importCorporation('100000000000000020', 'fr', 'Pub', null, ids.actor), /public/);
    const f = importFixture();
    f.em.flush = async () => { throw new Error('SQL'); };
    await assert.rejects(f.manager.importCorporation(f.newChannel, 'fr', 'KO', f.corpRole, ids.actor), /SQL/);
    assert.equal(f.operations.filter(op => op[0] === 'undo').length, 3);
    assert.deepEqual(f.alice.changes, []);
});

test('/diplomacy ambassade : fiche de la corporation du salon courant, sinon salon inconnu', async () => {
    const f = importFixture();
    const accepted = Object.assign(new DiplomatieDemande(), { id: 5, guildId: ids.guild, applicantId: f.alice.id, threadId: 't', status: 'accepted', corporation: f.corporation, ambassade: 'international', requestedAt: new Date(), processedAt: new Date() });
    f.corporation.ambassade = 'international';
    f.em.find = async (entity, where) => entity === DiplomatieDemande && where.corporation === f.corporation ? [accepted] : [];
    const replies = [];
    const command = (channelId, admin = false) => ({
        guildId: ids.guild, channelId, user: { id: ids.actor }, memberPermissions: { has: () => admin },
        options: { getSubcommand: () => 'ambassade', getString: () => null, getRole: () => null },
        async editReply(options) { replies.push(options); },
    });
    const { diplomacyHandler } = f.manager.getSlashHandlers();
    await diplomacyHandler(command(ids.channel));
    const card = replies[0].embeds[0].toJSON();
    assert.equal(card.title, 'Test Corp');
    assert.match(card.description, /ambassade internationale/);
    assert.match(card.description, new RegExp(ids.channel));
    assert.match(card.fields[0].name, /\(1\)/);
    assert.match(card.fields[0].value, new RegExp(f.alice.id));
    // Salon sans corporation : message explicite renvoyant vers /diplomacy importer.
    await diplomacyHandler(command(f.newChannel));
    assert.equal(replies[1].embeds.length, 0);
    assert.match(replies[1].content, /\/diplomacy importer/);
    // Réservé au staff.
    f.bot.guild.members.fetch = async () => ({ id: ids.actor, roles: { cache: new Collection() } });
    await diplomacyHandler(command(ids.channel));
    assert.match(replies[2].content, /réservée au staff/);
    assert.equal(replies[2].embeds.length, 0);
});

// ----- Accès au salon des demandes -----

function requestFixture({ staffRoles = [], children = [], accepted = false } = {}) {
    const f = fixture();
    const created = [];
    const thread = {
        id: 'thread-new', archived: false, isThread: () => true,
        members: { async add() {} }, async send() {},
    };
    f.requestChannel.threads = { async create(options) { created.push(options); return thread; } };
    const staff = f.makeChannel('100000000000000041');
    staff.threads = { async fetchActive() {}, cache: new Collection(), async create() { return { id: 'suivi', isThread: () => true, archived: false, type: ChannelType.PublicThread, messages: { fetch: async () => null }, async send() { return { id: 'notice' }; } }; } };
    f.channels.set(staff.id, staff);
    f.channels.get(ids.category).children.cache = new Collection(children.map(c => [c.id, c]));
    const base = settingsService.getString;
    f.cleanup = () => { settingsService.getString = base; };
    settingsService.getString = async key => key === 'bot.diplomatie.channel' ? staff.id : base(key);
    const findOne = f.em.findOne.bind(f.em);
    f.em.findOne = async (entity, where, options) => entity === DiplomatieDemande ? (where.status === 'accepted' ? (accepted ? f.request : null) : null) : findOne(entity, where, options);
    f.em.persistAndFlush = async () => {};
    f.bot.guild.roles.fetch = async id => ({ id, hexColor: 0, members: new Collection() });
    f.bot.guild.members.fetch = async () => new Collection();
    const member = {
        id: ids.applicant, displayName: 'Candidat', displayAvatarURL: () => '', roles: { cache: new Collection(staffRoles.map(r => [r, {}])) },
        guild: { id: ids.guild, channels: f.bot.guild.channels, roles: f.bot.guild.roles, members: f.bot.guild.members },
    };
    return { ...f, member, created, thread };
}

test('nouvel ambassadeur : voit le salon des demandes sans y écrire ni créer de fil, et son fil est créé', async () => {
    const f = requestFixture();
    try {
        await f.manager.createRequest(f.member, 'fr').catch(() => {});
        const access = f.operations.find(op => op[0] === 'request-access');
        assert.ok(access, 'accès accordé');
        assert.equal(access[1], ids.applicant);
        assert.deepEqual(access[2], {
            ViewChannel: true, ReadMessageHistory: true, SendMessagesInThreads: true,
            SendMessages: false, CreatePublicThreads: false, CreatePrivateThreads: false,
        });
        assert.equal(f.created.length, 1);
        assert.equal(f.created[0].type, ChannelType.PrivateThread);
        assert.equal(f.created[0].invitable, false);
    } finally { f.cleanup(); }
});

test('ambassadeur déjà doté d’un salon : ni accès au salon des demandes ni nouveau fil', async () => {
    for (const options of [{ accepted: true }, { children: [{ id: 'corp', permissionOverwrites: { cache: new Collection([[ids.applicant, { allow: new PermissionsBitField(1024n) }]]) } }] }]) {
        const f = requestFixture(options);
        try {
            await f.manager.createRequest(f.member, 'fr');
            assert.equal(f.operations.some(op => op[0] === 'request-access'), false);
            assert.equal(f.created.length, 0);
        } finally { f.cleanup(); }
    }
});

test('membre du staff : aucune restriction posée sur le salon des demandes', async () => {
    const f = requestFixture({ staffRoles: [ids.role] });
    try {
        await f.manager.createRequest(f.member, 'fr').catch(() => {});
        assert.equal(f.operations.some(op => op[0] === 'request-access'), false);
    } finally { f.cleanup(); }
});

test('demande traitée : l’accès du candidat au salon des demandes est retiré', async () => {
    const f = fixture();
    attachClosure(f);
    f.requestChannel.permissionOverwrites.cache.set(ids.applicant, { allow: new PermissionsBitField(), deny: new PermissionsBitField() });
    await f.manager.handlerResponse(interaction(DiploActions.ConfirmRefuse), context);
    assert.equal(f.request.status, 'refused');
    assert.deepEqual(f.operations.find(op => op[0] === 'request-revoke'), ['request-revoke', ids.applicant]);
});

// ----- Notes internes -----

function notesFixture() {
    const f = fixture();
    const notes = [];
    let next = 1;
    f.em.findOne = (orig => async (entity, where, options) => entity === DiplomatieNote
        ? notes.find(n => Object.entries(where).every(([k, v]) => n[k] === v)) ?? null
        : orig(entity, where, options))(f.em.findOne.bind(f.em));
    f.em.create = (orig => (entity, data) => entity === DiplomatieNote ? Object.assign(new DiplomatieNote(), data) : orig(entity, data))(f.em.create.bind(f.em));
    f.em.persistAndFlush = (orig => async entity => { if (entity instanceof DiplomatieNote) { entity.id = next++; notes.push(entity); } else await orig(entity); })(f.em.persistAndFlush.bind(f.em));
    f.em.count = (orig => async (entity, where) => entity === DiplomatieNote ? notes.filter(n => n.corporationId === where.corporationId).length : orig(entity, where))(f.em.count.bind(f.em));
    f.em.find = (orig => async (entity, where, options) => entity === DiplomatieNote
        ? notes.filter(n => n.corporationId === where.corporationId).sort((a, b) => b.id - a.id).slice(0, options.limit)
        : orig(entity, where, options))(f.em.find.bind(f.em));
    f.em.removeAndFlush = async note => { notes.splice(notes.indexOf(note), 1); };
    return { ...f, notes };
}

test('notes internes : ajout, liste et suppression par l’auteur ou un admin', async () => {
    const f = notesFixture();
    const first = await f.manager.addNote(ids.channel, ids.actor, '  Premier contact fait.  ');
    assert.equal(first.corporationName, 'Test Corp');
    await f.manager.addNote(ids.channel, '100000000000000050', 'Relancer la semaine prochaine.');
    assert.equal(f.notes[0].content, 'Premier contact fait.');
    assert.equal(f.notes[0].corporationId, 2);
    const embed = (await f.manager.notesEmbed(ids.channel)).toJSON();
    assert.match(embed.title, /Test Corp/);
    assert.match(embed.description, /Premier contact fait/);
    assert.match(embed.description, /Relancer la semaine prochaine/);
    assert.ok(embed.description.indexOf('Premier') < embed.description.indexOf('Relancer'));
    // Un autre diplomate ne supprime pas la note d'autrui ; un admin le peut ; l'auteur aussi.
    await assert.rejects(f.manager.deleteNote(ids.channel, 1, '100000000000000050', false), /auteur/);
    assert.equal(await f.manager.deleteNote(ids.channel, 1, '100000000000000050', true), 1);
    assert.equal(await f.manager.deleteNote(ids.channel, 2, '100000000000000050', false), 2);
    assert.equal(f.notes.length, 0);
    await assert.rejects(f.manager.deleteNote(ids.channel, 1, ids.actor, true), /Aucune note/);
});

test('notes internes : texte vide ou trop long et salon non enregistré refusés', async () => {
    const f = notesFixture();
    await assert.rejects(f.manager.addNote(ids.channel, ids.actor, '   '), /vide/);
    await assert.rejects(f.manager.addNote(ids.channel, ids.actor, 'x'.repeat(1501)), /trop longue/);
    await assert.rejects(f.manager.addNote('100000000000000099', ids.actor, 'note'), /\/diplomacy importer/);
    await assert.rejects(f.manager.notesEmbed('100000000000000099'), /\/diplomacy importer/);
    assert.equal(f.notes.length, 0);
});

test('/diplomacy note-* : réservé au staff, réponse éphémère', async () => {
    const f = notesFixture();
    const replies = [];
    const command = (sub, values = {}, admin = false) => ({
        guildId: ids.guild, channelId: ids.channel, user: { id: ids.actor }, memberPermissions: { has: () => admin },
        options: { getSubcommand: () => sub, getString: name => values[name] ?? null, getInteger: name => values[name] ?? null, getRole: () => null },
        async editReply(options) { replies.push(options); },
    });
    const { diplomacyHandler } = f.manager.getSlashHandlers();
    await diplomacyHandler(command('note-ajouter', { texte: 'À suivre.' }));
    assert.match(replies[0].content, /Note n°1 ajoutée/);
    await diplomacyHandler(command('note-liste'));
    assert.match(replies[1].embeds[0].toJSON().description, /À suivre/);
    await diplomacyHandler(command('ambassade'));
    const field = replies[2].embeds[0].toJSON().fields.find(x => x.name.startsWith('Notes internes'));
    assert.match(field.name, /\(1\)/);
    await diplomacyHandler(command('note-supprimer', { numero: 1 }));
    assert.match(replies[3].content, /supprimée/);
    // Un membre hors staff ne voit ni n'écrit rien.
    f.bot.guild.members.fetch = async () => ({ id: ids.actor, roles: { cache: new Collection() } });
    await diplomacyHandler(command('note-ajouter', { texte: 'Intrus' }));
    await diplomacyHandler(command('note-liste'));
    assert.match(replies[4].content, /réservée au staff/);
    assert.match(replies[5].content, /réservée au staff/);
    assert.equal(f.notes.length, 0);
});

test('/diplomacy : staff, propriétaire et utilisateur autorisé seulement, pas les admins Discord', async () => {
    const f = notesFixture();
    const replies = [];
    const command = (userId, admin) => ({
        guildId: ids.guild, channelId: ids.channel, user: { id: userId }, memberPermissions: { has: () => admin },
        options: { getSubcommand: () => 'note-liste', getString: () => null, getInteger: () => null, getRole: () => null },
        async editReply(options) { replies.push(options); },
    });
    const { diplomacyHandler } = f.manager.getSlashHandlers();
    const asMember = (id, roles) => { f.bot.guild.members.fetch = async () => ({ id, roles: { cache: new Collection(roles.map(r => [r, {}])) } }); };
    asMember('100000000000000060', []);
    await diplomacyHandler(command('100000000000000060', true));
    assert.match(replies.at(-1).content, /réservée au staff/);
    asMember('523426571541807117', []);
    await diplomacyHandler(command('523426571541807117', false));
    assert.equal(replies.at(-1).embeds[0].toJSON().title.startsWith('Notes internes'), true);
    asMember('100000000000000061', [ids.role]);
    await diplomacyHandler(command('100000000000000061', false));
    assert.equal(replies.at(-1).embeds[0].toJSON().title.startsWith('Notes internes'), true);
    // La suppression d'une note d'autrui est réservée au propriétaire et aux utilisateurs autorisés.
    const added = await f.manager.addNote(ids.channel, '100000000000000062', 'Note d’un autre.');
    const del = (userId) => ({
        guildId: ids.guild, channelId: ids.channel, user: { id: userId }, memberPermissions: { has: () => true },
        options: { getSubcommand: () => 'note-supprimer', getString: () => null, getInteger: () => added.id, getRole: () => null },
        async editReply(options) { replies.push(options); },
    });
    await diplomacyHandler(del('100000000000000061'));
    assert.match(replies.at(-1).content, /auteur/);
    asMember('523426571541807117', []);
    await diplomacyHandler(del('523426571541807117'));
    assert.match(replies.at(-1).content, /supprimée/);
});

test('fiche de corporation : les dernières notes sont affichées, tronquées', async () => {
    const f = notesFixture();
    for (let i = 1; i <= 7; i++) await f.manager.addNote(ids.channel, ids.actor, i === 7 ? 'y'.repeat(400) : `Note ${i}`);
    const card = (await f.manager.corporationCard(ids.channel)).toJSON();
    const field = card.fields.find(x => x.name.startsWith('Notes internes'));
    assert.match(field.name, /\(7\)/);
    assert.ok(field.value.length <= 1024);
    assert.doesNotMatch(field.value, /Note 1\b/);
    assert.match(field.value, /Note 3\b/);
    assert.match(field.value, /y{150}…/);
    assert.doesNotMatch(field.value, /y{151}/);
    assert.match(field.value, /note-liste/);
});
