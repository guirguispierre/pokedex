const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const { loadCommands } = require('../src/commandLoader');
const { handleInteraction, unavailableService } = require('../src/interactions');
const { handleDuplicateButton } = require('../src/services/triageActions');
const firestore = require('../src/services/firestore');
const pipeline = require('../src/services/pipeline');
const { fetchChannelMessages } = require('../src/utils/channelMessages');

const commands = loadCommands();

test('gate only the command actions that require each service', t => {
  delete process.env.OPENROUTER_API_KEY;
  const enabled = t.mock.method(firestore, 'isEnabled', () => false);
  function missing(name, sub) {
    return unavailableService(commands.get(name), { options: { getSubcommand: () => sub } });
  }
  for (const name of ['lockall', 'unlockall', 'automod', 'autoscrape', 'color', 'Add to Pokedex context']) {
    assert.equal(missing(name), 'Firebase', name);
  }
  assert.equal(missing('raffle', 'create'), undefined);
  assert.equal(missing('config', 'get'), undefined);
  assert.equal(missing('config', 'reset'), 'Firebase');
  enabled.mock.mockImplementation(() => true);
  assert.equal(missing('issue', 'recover'), 'OpenRouter');
  assert.equal(missing('issue', 'close'), undefined);
  assert.equal(missing('feedback-triage', 'merge'), undefined);
  assert.equal(missing('feedback', 'status'), undefined);
  assert.equal(missing('recipes', 'retag'), 'OpenRouter');
  assert.equal(missing('recipes', 'list'), undefined);
});

test('context menus dispatch by registered name, and gated autocomplete returns no choices', async t => {
  const commandName = 'Add to Pokedex context';
  const execute = t.mock.method(commands.get(commandName), 'execute', async () => {});
  const enabled = t.mock.method(firestore, 'isEnabled', () => true);
  const interaction = {
    commandName, isButton: () => false, isAutocomplete: () => false,
    isChatInputCommand: () => false, isMessageContextMenuCommand: () => true,
  };
  await handleInteraction(interaction, commands);
  assert.equal(execute.mock.callCount(), 1);
  enabled.mock.mockImplementation(() => false);
  const respond = t.mock.fn(async () => {});
  await handleInteraction({ ...interaction, commandName: 'issue', isAutocomplete: () => true, respond }, commands);
  assert.deepEqual(respond.mock.calls[0].arguments, [[]]);
});

function button(t, customId) {
  return {
    customId, isButton: () => true, isAutocomplete: () => false,
    user: { id: 'u', username: 'mod' },
    message: { id: 'prompt', embeds: [{ title: 'Issue' }], delete: t.mock.fn() },
    async deferUpdate() { this.deferred = true; },
    editReply: t.mock.fn(async () => {}),
    followUp: t.mock.fn(async () => {}),
    reply: t.mock.fn(async () => {}),
  };
}

test('a failed status write leaves the original message and buttons untouched', async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(firestore, 'isEnabled', () => true);
  t.mock.method(firestore, 'updateIssueStatus', async () => { throw new Error('write failed'); });
  for (const action of ['fix', 'delete']) {
    const click = button(t, `triage_${action}_issue_1`);
    await handleInteraction(click, commands);
    assert.equal(click.deferred, true);
    assert.equal(click.editReply.mock.callCount(), 0);
    assert.equal(click.message.delete.mock.callCount(), 0);
    assert.equal(click.followUp.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral);
  }
});

test('a transition preserves issue IDs with underscores and the original buttons', async t => {
  t.mock.method(firestore, 'isEnabled', () => true);
  const update = t.mock.method(firestore, 'updateIssueStatus', async () => {});
  const click = button(t, 'triage_fix_issue_1');
  click.message.embeds[0].fields = [
    { name: 'Priority', value: 'high' },
    ...Array.from({ length: 24 }, (_, i) => ({ name: '👀 Acknowledged', value: String(i) })),
  ];
  await handleInteraction(click, commands);
  assert.deepEqual(update.mock.calls[0].arguments, ['issue_1', 'fixed', 'u']);
  const [payload] = click.editReply.mock.calls[0].arguments;
  assert.equal(payload.components, undefined);
  const fields = payload.embeds[0].toJSON().fields;
  assert.equal(fields.length, 25);
  assert.equal(fields[0].name, 'Priority');
  assert.equal(fields.at(-1).name, '✅ Fixed');
});

test('duplicate overrides allow retries after a missing report and file once for concurrent clicks', async t => {
  const click = button(t, 'dupe_new_42');
  const fetch = t.mock.fn(async () => null);
  click.message.channel = { messages: { fetch } };
  const file = t.mock.method(pipeline, 'processIssueForced', async () => 'ticket');
  await handleDuplicateButton(click);
  assert.equal(file.mock.callCount(), 0);
  assert.equal(click.editReply.mock.callCount(), 0);
  fetch.mock.mockImplementation(async id => ({ id, content: '<@123> lost data' }));
  await Promise.all([handleDuplicateButton(click), handleDuplicateButton({ ...click })]);
  assert.equal(file.mock.callCount(), 1);
  assert.equal(file.mock.calls[0].arguments[1], 'lost data');
  assert.equal(click.editReply.mock.callCount(), 1);
  assert.equal(click.reply.mock.callCount(), 1);
});

test('message pagination respects a partial final page and returns chronological results', async t => {
  const fetch = t.mock.fn(async ({ limit, before = 300 }) => {
    const page = Array.from({ length: limit }, (_, i) => ({ id: before - i - 1, createdTimestamp: before - i - 1 }));
    return { size: page.length, values: () => page.values(), last: () => page.at(-1) };
  });
  const results = await fetchChannelMessages({ messages: { fetch } }, 115);
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [{ limit: 100 }, { limit: 15, before: 200 }]);
  assert.equal(results.length, 115);
  assert.equal(results[0].id, 185);
  assert.equal(results.at(-1).id, 299);
});
