const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Collection, PermissionsBitField } = require('discord.js');
const { execute } = require('../src/commands/color');
const colorRoles = require('../src/services/colorRoles');

function fixture(t) {
  const roles = new Collection();
  const palette = {};
  function register(name, permissions = [], hex = '#123456') {
    const role = {
      name, id: name, editable: true, color: parseInt(hex.slice(1), 16),
      permissions: new PermissionsBitField(permissions), delete: t.mock.fn(),
    };
    roles.set(role.id, role);
    palette[name] = { hex, roleId: role.id };
    return role;
  }
  const overwrites = new Map();
  const create = t.mock.fn(async ({ name, colors, permissions }) => register(name, permissions, colors.primaryColor));
  const memberRoles = { cache: new Map(), add: t.mock.fn(), remove: t.mock.fn(), highest: { comparePositionTo: () => 1 } };
  const guild = {
    id: 'guild', channels: { cache: [{ permissionOverwrites: { cache: overwrites } }] },
    roles: {
      everyone: { permissions: new PermissionsBitField(['ViewChannel', 'SendMessages']) },
      cache: roles, create, fetch: async id => id ? roles.get(id) : roles,
    },
  };
  t.mock.method(colorRoles, 'isPaletteSeeded', async () => true);
  t.mock.method(colorRoles, 'getPalette', async () => palette);
  t.mock.method(colorRoles, 'allColorRoleIds', async () => [...roles.keys()]);
  t.mock.method(colorRoles, 'findRoleIdByHex', async hex => colorRoles.matchRoleIdByHex(palette, {}, hex));
  for (const action of ['setCustomEntry', 'setPaletteEntry', 'deletePaletteEntry', 'markPaletteSeeded']) {
    t.mock.method(colorRoles, action, async () => {});
  }
  function run(sub, name, code) {
    return execute({
      guild, user: { id: 'mod' }, member: { roles: memberRoles, permissions: new PermissionsBitField('ManageRoles') },
      options: { getSubcommand: () => sub, getString: key => key === 'name' ? name : code },
      deferReply: async () => {}, editReply: async reply => reply,
    });
  }
  return { run, register, palette, memberRoles, overwrites, create };
}

test('switching and clearing touch only cosmetic roles, including legacy @everyone permissions', async t => {
  const { run, register, memberRoles, overwrites } = fixture(t);
  const legacy = register('Legacy', ['ViewChannel', 'SendMessages']);
  const old = register('Old');
  const staff = register('Staff', ['ManageMessages']);
  const access = register('Access');
  overwrites.set(access.id, { allow: new PermissionsBitField('ViewChannel') });
  for (const role of [old, staff, access]) memberRoles.cache.set(role.id, role);
  await run('set', legacy.name);
  assert.deepEqual(memberRoles.add.mock.calls.map(c => c.arguments[0]), [legacy.id]);
  memberRoles.cache.delete(old.id);
  memberRoles.cache.set(legacy.id, legacy);
  await run('clear');
  assert.deepEqual(memberRoles.remove.mock.calls.map(c => c.arguments[0]), [old.id, legacy.id]);
});

test('palette entries with elevated privileges or channel grants cannot assign or delete roles', async t => {
  const { run, register, memberRoles, overwrites } = fixture(t);
  const staff = register('Staff', ['Administrator']);
  const channel = register('Channel', [], '#234567');
  overwrites.set(channel.id, { allow: new PermissionsBitField('ViewChannel') });
  const elevated = register('Extra', ['AttachFiles']);
  await run('set', staff.name);
  await run('hex', null, '#234567');
  await run('set', elevated.name);
  await run('remove', staff.name);
  assert.equal(memberRoles.add.mock.callCount(), 0);
  assert.equal(memberRoles.remove.mock.callCount(), 0);
  assert.equal(staff.delete.mock.callCount(), 0);
  assert.equal(colorRoles.deletePaletteEntry.mock.callCount(), 1);
});

test('seeding skips matching staff roles, and every color creation explicitly grants no permissions', async t => {
  const { run, register, palette, create } = fixture(t);
  const staff = register('Crimson', ['ManageRoles'], colorRoles.DEFAULT_PALETTE.Crimson);
  delete palette[staff.name];
  colorRoles.isPaletteSeeded.mock.mockImplementationOnce(async () => false);
  await run('list');
  await run('add', 'Moss', '#889922');
  await run('hex', null, '#abc123');
  const calls = create.mock.calls.map(call => call.arguments[0]);
  assert.deepEqual(calls.map(c => c.name), [...Object.keys(colorRoles.DEFAULT_PALETTE), 'Moss', '#abc123']);
  for (const call of calls) assert.deepEqual(call.permissions, []);
});
