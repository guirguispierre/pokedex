const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const firestore = require('../src/services/firestore');
const issue = require('../src/commands/issue');

async function run(subcommand, options = {}) {
  const replies = [];
  await issue.execute({
    user: { id: 'reporter' },
    options: {
      getSubcommand: () => subcommand,
      getString: name => options[name],
      getInteger: name => options[name],
    },
    deferReply: async () => {},
    editReply: payload => replies.push(payload),
    followUp: payload => {
      assert.equal(payload.flags, MessageFlags.Ephemeral);
      replies.push(payload);
    },
  });
  return replies;
}

test('/issue list splits long results across private replies without dropping tickets', async t => {
  const issues = Array.from({ length: 25 }, (_, i) => ({
    id: String(i).padStart(20, '0'),
    summary: 'x'.repeat(80),
    priority: 'high',
    category: 'feature_request',
    assigneeName: 'moderator',
    guildId: '1'.repeat(19),
    channelId: '2'.repeat(19),
    messageId: '3'.repeat(19),
  }));
  const lookup = t.mock.method(firestore, 'getOpenIssues', async () => issues);
  const replies = await run('list', { filter: 'high', limit: 25 });
  assert.deepEqual(lookup.mock.calls[0].arguments, [25, 'high']);
  assert.equal(replies.length, 2);
  const fields = replies.flatMap(({ embeds: [embed] }) => {
    assert.ok(embed.length <= 6000);
    return embed.toJSON().fields;
  });
  assert.deepEqual(fields.map(field => field.value.split('`')[1]), issues.map(item => item.id));
});

test('/issue search preserves the full query for lookup while bounding both reply formats', async t => {
  const query = 'x'.repeat(4000);
  const search = t.mock.method(firestore, 'searchIssues', async () => []);
  const [empty] = await run('search', { query });
  assert.ok(empty.length <= 2000);
  assert.equal(search.mock.calls[0].arguments[0], query);

  search.mock.mockImplementation(async () => [{ id: 'issue', category: 'y'.repeat(2000) }]);
  const [result] = await run('search', { query });
  const { title, fields } = result.embeds[0].toJSON();
  assert.ok(title.length <= 256);
  assert.equal(fields[0].value.length, 1024);
});

test('/issue view formats Firestore note timestamps and skips invalid dates', async t => {
  t.mock.method(firestore, 'getIssueById', async () => ({
    notes: [
      { text: 'Investigating', createdAt: { toDate: () => new Date(1234000) } },
      { text: 'Following up', createdAt: 'invalid' },
    ],
  }));
  const [result] = await run('view', { id: 'issue' });
  const notes = result.embeds[0].toJSON().fields.find(field => field.name.startsWith('Internal Notes'));
  assert.match(notes.value, /<t:1234:R>/);
  assert.doesNotMatch(notes.value, /NaN/);
});
