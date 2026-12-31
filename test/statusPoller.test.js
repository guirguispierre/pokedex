const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createPoller } = require('../src/services/statusPoller');

const fixture = (name) =>
  JSON.parse(readFileSync(join(__dirname, 'fixtures/status/', name), 'utf-8'));

// Hand-rolled capturing mock: records calls and returns impl's result.
function fn(impl = () => {}) {
  const mock = (...args) => {
    mock.calls.push(args);
    return impl(...args);
  };
  mock.calls = [];
  return mock;
}

function makeGuild({ fetchChannel }) {
  return { id: 'g1', channels: { fetch: fetchChannel } };
}

function makeFakeChannel(overrides = {}) {
  const sentMessages = [];
  const editedMessages = [];
  const messageStore = new Map();
  let msgCounter = 0;

  const ch = {
    id: 'ch1',
    isTextBased: () => true,
    send: fn(async (payload) => {
      const id = `msg-${++msgCounter}`;
      const pinFn = fn(async () => {});
      const msg = { id, pin: pinFn, payload };
      messageStore.set(id, msg);
      sentMessages.push({ id, payload });
      return msg;
    }),
    messages: {
      fetch: fn(async (id) => {
        const m = messageStore.get(id);
        if (!m) {
          const err = new Error('Unknown Message');
          err.code = 10008;
          throw err;
        }
        return {
          id: m.id,
          edit: fn(async (p) => { editedMessages.push({ id, payload: p }); }),
        };
      }),
    },
    ...overrides,
  };

  ch._sent = sentMessages;
  ch._edited = editedMessages;
  return ch;
}

function makeFakeStore(initial = {}) {
  const docs = new Map(Object.entries(initial));
  return {
    _docs: docs,
    async get(id) { return docs.has(id) ? { id, ...docs.get(id) } : null; },
    async save(id, patch) {
      docs.set(id, { ...(docs.get(id) ?? {}), ...patch });
    },
    async disable(id) {
      docs.set(id, { ...(docs.get(id) ?? {}), enabled: false });
    },
    async clearPinnedMessageId(id) {
      docs.set(id, { ...(docs.get(id) ?? {}), pinnedMessageId: null });
    },
  };
}

describe('statusPoller.runTick', () => {
  test('a failed pin or manual unpin retries the same summary without duplicates', async () => {
    const message = {
      id: 'summary', pinned: false, edit: fn(async () => message),
      pin: fn(async () => {
        if (message.pin.calls.length === 1) throw new Error('Pin failed');
        message.pinned = true;
      }),
    };
    const channel = makeFakeChannel({ send: fn(async () => message), messages: { fetch: fn(async () => message) } });
    const guild = makeGuild({ fetchChannel: async () => channel });
    const store = makeFakeStore({ g1: { enabled: true, channelId: 'ch1' } });
    const fetcher = { fetchSummary: fn(async () => fixture('all-operational.json')) };
    const deps = { guild, store, fetcher, config: { getConfig: fn() }, logger: { warn: fn() } };
    const poller = createPoller(deps);
    await Promise.all([poller.runTick(), createPoller(deps).runTick()]);
    assert.equal((await store.get('g1')).pinnedMessageId, message.id);
    assert.equal(message.pin.calls.length, 1);
    await poller.runTick();
    await poller.runTick();
    assert.equal(message.pin.calls.length, 2);
    message.pinned = false;
    await poller.runTick();
    assert.equal(message.pin.calls.length, 3);
    assert.equal(channel.send.calls.length, 1);
  });

  test('scheduled ticks honor live status_enabled changes before reading storage', async t => {
    const schedule = t.mock.method(require('node-cron'), 'schedule', () => ({ stop: fn() }));
    let enabled = true;
    const store = { get: fn(async () => null) };
    const config = { getConfig: key => key === 'status_enabled' ? enabled : undefined };
    const poller = createPoller({ guild: { id: 'g1' }, store, config, logger: { info: fn() } });
    poller.start();
    const tick = schedule.mock.calls[0].arguments[1];
    await tick();
    enabled = false;
    await tick();
    assert.equal(store.get.calls.length, 1);
    enabled = true;
    await tick();
    assert.equal(store.get.calls.length, 2);
    poller.stop();
  });

  test('ignores status records for other servers before fetching any data', async () => {
    const guild = makeGuild({ fetchChannel: fn() });
    const store = makeFakeStore({ g2: { enabled: true, channelId: 'other' } });
    const fetcher = { fetchSummary: fn() };
    const poller = createPoller({ guild, fetcher, store, config: { getConfig: fn() } });
    assert.equal(await poller.runTick(), null);
    assert.equal(fetcher.fetchSummary.calls.length, 0);
    assert.equal(guild.channels.fetch.calls.length, 0);
  });

  test('creates and pins a summary message on first tick with no prior state', async () => {
    const channel = makeFakeChannel();
    const guild = makeGuild({ fetchChannel: fn(async () => channel) });
    const store = makeFakeStore({
      g1: { enabled: true, channelId: 'ch1', pinnedMessageId: null },
    });
    const fetcher = { fetchSummary: fn(async () => fixture('all-operational.json')) };
    const poller = createPoller({
      guild, fetcher, store,
      config: { getConfig: () => 'https://status.poke.com' },
      logger: { warn: fn(), error: fn(), info: fn() },
    });

    await poller.runTick();

    assert.equal(channel.send.calls.length, 1);
    const stored = await store.get('g1');
    assert.match(stored.pinnedMessageId, /^msg-/);
    assert.ok(stored.lastSummary);
  });

  test('edits the pinned message on subsequent tick and posts transition alerts', async () => {
    const channel = makeFakeChannel();
    channel.messages.fetch = fn(async () => ({ id: 'msg-existing', edit: fn(async () => {}) }));
    const guild = makeGuild({ fetchChannel: fn(async () => channel) });

    const store = makeFakeStore({
      g1: {
        enabled: true,
        channelId: 'ch1',
        pinnedMessageId: 'msg-existing',
        lastSummary: fixture('all-operational.json'),
      },
    });
    const fetcher = { fetchSummary: fn(async () => fixture('partial-outage.json')) };
    const poller = createPoller({
      guild, fetcher, store,
      config: { getConfig: () => 'https://status.poke.com' },
      logger: { warn: fn(), error: fn(), info: fn() },
    });

    await poller.runTick();

    assert.equal(channel.send.calls.length, 2);
    assert.ok(channel.messages.fetch.calls.length > 0);
  });

  test('posts an incident alert with role ping when alertRoleId is set', async () => {
    const channel = makeFakeChannel();
    const guild = makeGuild({ fetchChannel: fn(async () => channel) });
    const store = makeFakeStore({
      g1: {
        enabled: true, channelId: 'ch1', pinnedMessageId: 'msg-existing',
        alertRoleId: 'role123',
        lastSummary: fixture('all-operational.json'),
      },
    });
    channel.messages.fetch = fn(async () => ({ id: 'msg-existing', edit: fn(async () => {}) }));

    const fetcher = { fetchSummary: fn(async () => fixture('active-incident.json')) };
    const poller = createPoller({
      guild, fetcher, store,
      config: { getConfig: () => 'https://status.poke.com' },
      logger: { warn: fn(), error: fn(), info: fn() },
    });

    await poller.runTick();

    const roleMention = channel.send.calls.find(c =>
      typeof c[0]?.content === 'string' && c[0].content.includes('<@&role123>')
    );
    assert.ok(roleMention);
  });

  test('clears pinnedMessageId when the pinned message was deleted (10008)', async () => {
    const channel = makeFakeChannel();
    channel.messages.fetch = fn(async () => {
      const err = new Error('Unknown Message');
      err.code = 10008;
      throw err;
    });
    const guild = makeGuild({ fetchChannel: fn(async () => channel) });
    const store = makeFakeStore({
      g1: {
        enabled: true, channelId: 'ch1',
        pinnedMessageId: 'msg-gone',
        lastSummary: fixture('all-operational.json'),
      },
    });
    const fetcher = { fetchSummary: fn(async () => fixture('all-operational.json')) };
    const poller = createPoller({
      guild, fetcher, store,
      config: { getConfig: () => 'https://status.poke.com' },
      logger: { warn: fn(), error: fn(), info: fn() },
    });

    await poller.runTick();

    const saved = await store.get('g1');
    assert.match(saved.pinnedMessageId, /^msg-/);
    assert.notEqual(saved.pinnedMessageId, 'msg-gone');
  });

  test('disables a guild when the channel was deleted (10003)', async () => {
    const deletedChannelFetch = fn(async () => {
      const err = new Error('Unknown Channel');
      err.code = 10003;
      throw err;
    });
    const guild = makeGuild({ fetchChannel: deletedChannelFetch });
    const store = makeFakeStore({
      g1: {
        enabled: true, channelId: 'ch-gone',
        pinnedMessageId: null,
        lastSummary: null,
      },
    });
    const fetcher = { fetchSummary: fn(async () => fixture('all-operational.json')) };
    const poller = createPoller({
      guild, fetcher, store,
      config: { getConfig: () => 'https://status.poke.com' },
      logger: { warn: fn(), error: fn(), info: fn() },
    });

    await poller.runTick();

    const saved = await store.get('g1');
    assert.equal(saved.enabled, false);
  });

  test('skips the tick on fetch failure and does not post anything', async () => {
    const channel = makeFakeChannel();
    const guild = makeGuild({ fetchChannel: fn(async () => channel) });
    const store = makeFakeStore({
      g1: { enabled: true, channelId: 'ch1', pinnedMessageId: 'msg-x', lastSummary: null },
    });
    const warn = fn();
    const fetcher = { fetchSummary: fn(async () => { throw new Error('down'); }), getConsecutiveFailures: () => 1 };
    const poller = createPoller({
      guild, fetcher, store,
      config: { getConfig: () => 'https://status.poke.com' },
      logger: { warn, error: fn(), info: fn() },
    });

    await assert.rejects(poller.runTick(), /down/);

    assert.equal(channel.send.calls.length, 0);
    assert.ok(warn.calls.length > 0);
  });
});

test('/status setup requires pin and history permissions, with no Manage Messages requirement', async t => {
  const { PermissionsBitField } = require('discord.js');
  const { execute } = require('../src/commands/status');
  t.mock.method(require('../src/config/config'), 'getConfig', key => key === 'status_enabled' || undefined);
  const doc = { set: fn(), get: async () => ({ exists: false }) };
  t.mock.getter(require('firebase-admin'), 'firestore', () => () => ({ collection: () => ({ doc: () => doc }) }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => fixture('all-operational.json') }));
  const perms = new PermissionsBitField(['ViewChannel', 'SendMessages', 'EmbedLinks', 'ManageMessages']);
  const channel = makeFakeChannel({ permissionsFor: () => perms });
  const input = {
    guildId: 'g1', guild: { id: 'g1', members: {} }, user: { id: 'admin' },
    member: { permissions: new PermissionsBitField('ManageChannels') },
    options: { getSubcommand: () => 'setup', getChannel: () => channel, getRole: () => null },
    deferReply: fn(), editReply: fn(),
  };
  for (const permission of ['ReadMessageHistory', 'PinMessages']) {
    perms.add(permission);
    await execute(input);
    assert.match(input.editReply.calls.at(-1)[0].content, /Pin Messages/);
    perms.remove(permission);
  }
  assert.equal(doc.set.calls.length, 0);
  perms.remove('ManageMessages').add('ReadMessageHistory', 'PinMessages');
  await execute(input);
  assert.equal(doc.set.calls.length, 1);

  // Manual checks still fetch a live report without a saved schedule.
  input.options = { getSubcommand: () => 'check', getString: () => 'private' };
  await execute(input);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(input.editReply.calls.at(-1)[0].embeds.length, 1);
});
