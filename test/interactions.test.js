const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { loadCommands } = require('../src/commandLoader');
const { handleInteraction, unavailableService } = require('../src/interactions');
const { handleDuplicateButton, handleTriageButton } = require('../src/services/triageActions');
const { buildFeedbackThemeButtons } = require('../src/services/triage');
const { fakeStaffChannel, fakeStaffGuild } = require('./helpers/staffChannels');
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
  const channel = fakeStaffChannel();
  return {
    customId, isButton: () => true, isAutocomplete: () => false,
    user: { id: 'u', username: 'mod' },
    memberPermissions: new PermissionsBitField(PermissionFlagsBits.ManageMessages),
    channel, channelId: channel.id, guild: fakeStaffGuild({ channels: [channel] }),
    message: { id: 'prompt', embeds: [{ title: 'Issue' }], delete: t.mock.fn() },
    async deferUpdate() { this.deferred = true; },
    editReply: t.mock.fn(async () => {}),
    update: t.mock.fn(async () => {}),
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

test('current and legacy staff actions require Manage Messages before touching a ticket', async t => {
  t.mock.method(firestore, 'isEnabled', () => true);
  const write = t.mock.method(firestore, 'updateIssueStatus', async () => {});
  const read = t.mock.method(firestore, 'getIssueById', async () => {});
  for (const id of ['triage_fix_i', 'triage_gather_i', 'triage_delete_i', 'fb_ack_1', 'fb_delete_1', 'mcp_approve_i']) {
    const click = button(t, id);
    click.member = { permissions: click.memberPermissions };
    click.memberPermissions = new PermissionsBitField();
    if (id === 'triage_gather_i') await handleTriageButton(click);
    else await handleInteraction(click, commands);
    const [denial] = click.reply.mock.calls[0].arguments;
    assert.match(denial.content, /Manage Messages/);
    assert.equal(denial.flags, MessageFlags.Ephemeral);
    assert.equal(click.message.delete.mock.callCount(), 0);
    assert.equal(click.update.mock.callCount() + click.editReply.mock.callCount(), 0);
  }
  assert.equal(read.mock.callCount() + write.mock.callCount(), 0);
});

test('staff actions reject a channel made public, then work again in private', async t => {
  const click = button(t, 'fb_fix_1');
  click.channel.permissionsFor = () => ({ has: () => true });
  await handleTriageButton(click);
  assert.match(click.reply.mock.calls[0].arguments[0].content, /private/);
  assert.equal(click.update.mock.callCount(), 0);

  click.channel.permissionsFor = () => ({ has: () => false });
  const row = buildFeedbackThemeButtons(null, 1).toJSON();
  click.message.components = [{ components: row.components.map(button => ({ ...button, customId: button.custom_id })) }];
  await handleTriageButton(click);
  assert.equal(click.update.mock.callCount(), 1);
  const { components } = click.update.mock.calls[0].arguments[0].components[0].toJSON();
  assert.deepEqual(components.filter(item => !item.disabled).map(item => item.custom_id), ['fb_fix_1']);
});

test('only the reporter or a moderator may answer current or legacy duplicate prompts', async t => {
  const file = t.mock.method(pipeline, 'processIssueForced', async () => 'new');
  for (const id of ['dupe_confirm_42', 'dupe_confirm_ticket_with_underscores_42', 'dupe_new_42']) {
    const fetch = t.mock.fn(async id => ({ id, author: { id: 'op' }, content: 'report' }));
    for (const user of ['other', 'op', 'staff']) {
      const click = button(t, id);
      click.message.channel = { messages: { fetch } };
      click.message.embeds[0].fields = [{ name: 'Existing Issue', value: 'Private details' }];
      click.user.id = user;
      if (user !== 'staff') click.memberPermissions = new PermissionsBitField();
      await handleDuplicateButton(click);
      if (user === 'other') {
        assert.equal(click.followUp.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral);
        assert.equal(click.editReply.mock.callCount(), 0);
      } else {
        const [reply] = click.editReply.mock.calls[0].arguments;
        assert.deepEqual(reply.components, []);
        assert.doesNotMatch(JSON.stringify(reply), /Private details/);
      }
    }
    assert.ok(fetch.mock.calls.every(call => call.arguments[0] === '42'));
  }
  assert.equal(file.mock.callCount(), 2);
});

test('a missing report prevents a member deciding a legacy duplicate based only on the prompt', async t => {
  const click = button(t, 'dupe_confirm_legacy');
  click.memberPermissions = new PermissionsBitField();
  const fetch = t.mock.fn(async () => null);
  click.message.channel = { messages: { fetch } };
  click.message.reference = { messageId: 'real' };
  await handleDuplicateButton(click);
  assert.deepEqual(fetch.mock.calls[0].arguments, ['real']);
  assert.equal(click.followUp.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral);
  assert.equal(click.editReply.mock.callCount(), 0);
});

test('the dispatcher checks declared permissions before command execution or autocomplete', async t => {
  const config = commands.get('config');
  const execute = t.mock.method(config, 'execute', async () => {});
  const complete = t.mock.method(config, 'autocomplete', async () => {});
  const request = {
    commandName: 'config', isButton: () => false, isAutocomplete: () => false,
    isChatInputCommand: () => true, options: { getSubcommand: () => 'list' },
    member: { permissions: new PermissionsBitField(PermissionFlagsBits.Administrator) },
    memberPermissions: new PermissionsBitField(PermissionFlagsBits.ManageMessages),
    reply: t.mock.fn(), respond: t.mock.fn(),
  };
  await handleInteraction(request, commands);
  await handleInteraction({ ...request, isAutocomplete: () => true }, commands);
  assert.equal(execute.mock.callCount(), 0);
  assert.equal(complete.mock.callCount(), 0);
  assert.equal(request.reply.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral);
  assert.deepEqual(request.respond.mock.calls[0].arguments, [[]]);

  request.memberPermissions = new PermissionsBitField(PermissionFlagsBits.Administrator);
  await handleInteraction(request, commands);
  await handleInteraction({ ...request, isAutocomplete: () => true }, commands);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(complete.mock.callCount(), 1);
});

test('a local duplicate can be filed separately without a model key', async t => {
  delete process.env.OPENROUTER_API_KEY;
  t.mock.method(firestore, 'isEnabled', () => true);
  const file = t.mock.method(pipeline, 'processIssueForced', async () => 'saved');
  const click = button(t, 'dupe_new_42');
  click.message.channel = { messages: { fetch: async id => ({ id, content: 'Missing events' }) } };
  await handleInteraction(click, commands);
  assert.equal(file.mock.callCount(), 1);
  assert.match(click.editReply.mock.calls[0].arguments[0].embeds[0].data.description, /separate issue/);
});
