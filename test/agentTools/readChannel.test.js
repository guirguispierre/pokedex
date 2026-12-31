const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { readChannel } = require('../../src/services/agentTools/readChannel');
const { fakeMessage } = require('../helpers/mocks');
const { reportContext } = require('../helpers/reportContext');

test('returns no history without a verified, publicly readable report channel', async t => {
  const ctx = reportContext();
  const fetch = t.mock.method(ctx.channel.messages, 'fetch');
  for (const scope of [{}, { channelId: null }, { reporterId: null }, { guild: null }]) {
    const candidate = Object.keys(scope).length ? { ...ctx, ...scope } : {};
    assert.deepEqual(await readChannel({}, candidate), []);
  }
  for (const change of [
    { type: ChannelType.PrivateThread }, { type: ChannelType.DM }, { guildId: 'elsewhere' },
    { viewable: false }, { nsfw: true }, { permissionsFor: () => null },
    { permissionsFor: subject => ({ has: () => subject !== ctx.guild.roles.everyone }) },
    { permissionsFor: subject => ({ has: flag => subject !== ctx.reporterId || flag !== PermissionFlagsBits.ReadMessageHistory }) },
  ]) {
    assert.deepEqual(await readChannel({}, { ...ctx, channel: { ...ctx.channel, ...change } }), []);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('only returns reporter content in the trusted channel, without names, IDs or file URLs', async t => {
  const ctx = reportContext({ messages: [
    fakeMessage({ id: 'm1', content: 'hello', authorUsername: 'alice', attachments: [{ url: 'file', contentType: 'image/png' }] }),
    fakeMessage({ id: 'm2', content: 'hidden' }),
    fakeMessage({ id: 'm3', content: 'bystander', authorId: 'other' }),
    fakeMessage({ id: 'm4', content: 'bot', isBot: true }),
    { ...fakeMessage({ id: 'm5', content: 'webhook' }), webhookId: 'hook' },
    { ...fakeMessage({ id: 'm6', content: 'wrong room' }), channelId: 'other' },
  ] });
  ctx.messageId = 'report';
  ctx.excludedMessageIds = ['m2'];
  const fetch = t.mock.method(ctx.channel.messages, 'fetch');
  const out = await readChannel({ channelId: 'other', reporterId: 'other' }, ctx);
  assert.deepEqual(fetch.mock.calls[0].arguments, [{ limit: 20, before: 'report' }]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], { content: 'hello', createdAt: out[0].createdAt, hasImage: true });
  assert.deepEqual(await readChannel({}, { ...ctx, excludeModeUserIds: ['u1'] }), []);
});

test('caps fetched history at 50 messages and content at 500 characters', async () => {
  const messages = Array.from({ length: 100 }, (_, i) => fakeMessage({ id: String(i), content: 'a'.repeat(1000) }));
  const out = await readChannel({ limit: 1000 }, reportContext({ messages }));
  assert.equal(out.length, 50);
  assert.equal(out[0].content.length, 500);
});
