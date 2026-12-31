const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { guildEvents } = require('../src/utils/guildEvents');

test('all server events ignore DMs and other servers before dispatch', t => {
  const client = new EventEmitter();
  const onGuild = guildEvents(client, 'home');
  const member = { id: 'user' };
  const events = {
    messageCreate: id => [{ guildId: id }],
    messageDelete: id => [{ guildId: id, partial: true }],
    messageDeleteBulk: id => [new Map(), { guildId: id }],
    threadCreate: id => [{ guildId: id }],
    messageReactionAdd: id => [{ partial: true, message: { guildId: id } }, member],
    messageReactionRemove: id => [{ message: { guild: { id } } }, member],
    guildMemberAdd: id => [{ guild: { id } }],
    guildMemberRemove: id => [{ guild: { id } }],
    interactionCreate: id => [{ guildId: id }],
  };
  for (const [event, args] of Object.entries(events)) {
    const handler = t.mock.fn();
    onGuild(event, handler);
    for (const id of [undefined, null, 'other']) client.emit(event, ...args(id));
    assert.equal(handler.mock.callCount(), 0, event);
    const expected = args('home');
    client.emit(event, ...expected);
    assert.equal(handler.mock.callCount(), 1, event);
    assert.deepEqual(handler.mock.calls[0].arguments, expected);
  }
});

test('an unset server ID cannot match an event without a guild', () => {
  assert.throws(() => guildEvents(new EventEmitter(), ''), /DISCORD_GUILD_ID/);
});
