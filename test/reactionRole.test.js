const { test } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');
const { Collection, PermissionsBitField, MessageFlags } = require('discord.js');
const { execute, handleReactionRoleAdd, handleReactionRoleRemove } = require('../src/commands/reactionrole');

const user = { id: 'member' };

function fixture(t) {
  let menu;
  const firestore = () => ({ collection: () => ({ doc: () => ({
    set: async data => { menu = data; },
    get: async () => ({ data: () => menu }),
  }) }) });
  firestore.FieldValue = { serverTimestamp: () => 'now' };
  t.mock.getter(admin, 'firestore', () => firestore);

  const role = { id: '2', name: 'Music', editable: true, position: 1, permissions: new PermissionsBitField('SendMessages') };
  const roles = new Collection([[role.id, role]]);
  const overwrites = new Map();
  const changes = { add: t.mock.fn(), remove: t.mock.fn() };
  const guild = {
    id: '1', ownerId: 'owner',
    roles: { fetch: t.mock.fn(async id => id ? roles.get(id) : roles) },
    channels: { cache: [{ permissionOverwrites: { cache: overwrites } }] },
    members: { fetch: t.mock.fn(async () => ({ roles: changes })) },
  };
  const message = { guild, channelId: 'general', id: 'menu', react: t.mock.fn(async () => {}) };
  const interaction = {
    guild, guildId: guild.id, channelId: message.channelId, user: { id: 'organizer' },
    member: {
      permissions: new PermissionsBitField('ManageRoles'),
      roles: { highest: { comparePositionTo: other => 2 - other.position } },
    },
    channel: { send: t.mock.fn(async () => message) },
    options: { getSubcommand: () => 'setup', getString: name => name === 'roles' ? '🎵:<@&2>' : 'Roles' },
    deferReply: t.mock.fn(), reply: t.mock.fn(), editReply: t.mock.fn(),
  };
  return { interaction, guild, role, roles, overwrites, changes, reaction: { message, emoji: '🎵' }, menu: () => menu };
}

test('a community menu supports add and remove with fresh role checks', async t => {
  const { interaction, guild, role, reaction, changes, menu } = fixture(t);
  await execute(interaction);
  assert.deepEqual(interaction.deferReply.mock.calls[0].arguments, [{ flags: MessageFlags.Ephemeral }]);
  assert.deepEqual(menu().roles, { '🎵': role.id });
  await handleReactionRoleAdd(reaction, user);
  await handleReactionRoleRemove(reaction, user);
  assert.deepEqual(guild.roles.fetch.mock.calls.slice(1).map(call => call.arguments), [
    [role.id, { force: true }], [role.id, { force: true }],
  ]);
  for (const method of Object.values(changes)) {
    assert.equal(method.mock.callCount(), 1);
    assert.equal(method.mock.calls[0].arguments[0], role);
  }
});

test('setup requires Manage Roles and a lower role, with the guild owner exempt from personal hierarchy', async t => {
  const { interaction, guild, role, menu } = fixture(t);
  interaction.member.permissions = new PermissionsBitField();
  await execute(interaction);
  assert.equal(guild.roles.fetch.mock.callCount(), 0);
  interaction.member.permissions = new PermissionsBitField('Administrator');
  role.position = 2;
  await execute(interaction);
  assert.equal(interaction.channel.send.mock.callCount(), 0);
  interaction.user.id = guild.ownerId;
  await execute(interaction);
  assert.equal(menu().createdBy, guild.ownerId);
});

for (const [label, change] of [
  ['@everyone', ({ role, guild }) => { role.id = guild.id; }],
  ['managed roles', ({ role }) => { role.managed = true; }],
  ['roles outside bot hierarchy', ({ role }) => { role.editable = false; }],
  ['administrator roles', ({ role }) => { role.permissions.add('Administrator'); }],
  ['moderator roles', ({ role }) => { role.permissions.add('ModerateMembers'); }],
  ['moderation in another channel', ({ role, overwrites }) => {
    overwrites.set(role.id, { allow: new PermissionsBitField('ManageMessages') });
  }],
]) {
  test(`setup and existing menus both reject ${label}`, async t => {
    const context = fixture(t);
    const { interaction, guild, reaction } = context;
    await execute(interaction);
    assert.ok(context.menu());
    change(context);
    await execute(interaction);
    assert.equal(interaction.channel.send.mock.callCount(), 1);
    assert.match(interaction.editReply.mock.calls.at(-1).arguments[0].content, /community role/);
    await handleReactionRoleAdd(reaction, user);
    await handleReactionRoleRemove(reaction, user);
    assert.equal(guild.members.fetch.mock.callCount(), 0);
  });
}

test('a menu has no effect in a different guild or channel', async t => {
  const { interaction, reaction, guild, menu } = fixture(t);
  await execute(interaction);
  menu().guildId = 'other';
  await handleReactionRoleAdd(reaction, user);
  menu().guildId = guild.id;
  menu().channelId = 'other';
  await handleReactionRoleRemove(reaction, user);
  assert.equal(guild.roles.fetch.mock.callCount(), 1);
});

test('uncached reaction removals use the member record and skip bot accounts', async t => {
  const { interaction, reaction, guild, changes } = fixture(t);
  await execute(interaction);
  const partialUser = { id: 'uncached', partial: true };
  const member = { user: { bot: true }, roles: changes };
  guild.members.fetch.mock.mockImplementation(async () => member);
  await handleReactionRoleRemove(reaction, partialUser);
  assert.equal(changes.remove.mock.callCount(), 0);
  member.user.bot = false;
  await handleReactionRoleRemove(reaction, partialUser);
  assert.equal(changes.remove.mock.callCount(), 1);
  assert.deepEqual(guild.members.fetch.mock.calls[0].arguments, ['uncached']);
});
