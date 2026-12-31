const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { fakeMessage, fakeChannel } = require('./helpers/mocks');
const { fakeStaffChannel, fakeStaffGuild } = require('./helpers/staffChannels');
const firestore = require('../src/services/firestore');
const recipes = require('../src/commands/recipes');
const { generateRecipeTags } = require('../src/services/recipeTagger');
const { planRetag, writeRetags } = require('../src/recipes/retag');

function publicChannel(type) {
  return { type, guild: fakeStaffGuild(), permissionsFor: () => ({ has: () => true }) };
}

function interaction({ moderator = false, user = 'u1' } = {}) {
  return {
    member: { permissions: { has: bit => moderator && bit === PermissionFlagsBits.ManageMessages } },
    user: { id: user, username: 'tester' },
    guild: { id: 'guild1' },
    message: { embeds: [{ title: 'New Recipe' }] },
    reply: async payload => payload,
    deferReply: async () => {},
    editReply: async payload => payload,
    update: async payload => payload,
  };
}

function withApiKey(t, value) {
  const previous = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = value;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previous;
  });
}

test('approval and decline require Manage Messages even for a sharer', async t => {
  const lookup = t.mock.method(firestore, 'getRecipeById', async () => ({ sharedBy: [{ id: 'u1' }] }));
  for (const action of ['approve', 'decline']) {
    const result = await recipes.handleRecipeButton({ ...interaction(), customId: `recipe_${action}_abc` });
    assert.match(result.content, /Manage Messages/);
    assert.equal(result.ephemeral, true);
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test('moderators can decide pending recipes, preserving IDs and disabling every button', async t => {
  const recipe = { status: 'pending' };
  t.mock.method(firestore, 'getRecipeById', async () => recipe);
  const update = t.mock.method(firestore, 'updateRecipeStatus', async () => {});
  for (const action of ['approve', 'decline']) {
    const payload = await recipes.handleRecipeButton({
      ...interaction({ moderator: true }), customId: `recipe_${action}_one_two`,
    });
    assert.deepEqual(update.mock.calls.at(-1).arguments, ['one_two', action + 'd', 'u1', 'tester']);
    const buttons = payload.components[0].toJSON().components;
    assert.deepEqual(buttons.map(b => b.custom_id), ['recipe_approve_one_two', 'recipe_decline_one_two', 'recipe_delete_one_two']);
    assert.ok(buttons.every(b => b.disabled));
  }
  recipe.status = 'approved';
  const result = await recipes.handleRecipeButton({ ...interaction({ moderator: true }), customId: 'recipe_decline_one_two' });
  assert.match(result.content, /already/);
  assert.equal(update.mock.callCount(), 2);
});

test('delete button checks a single recipe snapshot and permits only sharers or moderators', async t => {
  const lookup = t.mock.method(firestore, 'getRecipeById', async () => ({ sharedBy: [{ id: 'u2' }, { id: 'u1' }] }));
  const remove = t.mock.method(firestore, 'deleteRecipe', async () => {});
  const click = options => recipes.handleRecipeButton({ ...interaction(options), customId: 'recipe_delete_one' });
  assert.match((await click({ user: 'other' })).content, /only delete recipes you shared/);
  assert.equal(remove.mock.callCount(), 0);
  for (const options of [{ user: 'u1' }, { user: 'other', moderator: true }]) {
    assert.match((await click(options)).embeds[0].data.title, /Deleted/);
  }
  assert.equal(lookup.mock.callCount(), 3);
  assert.equal(remove.mock.callCount(), 2);
});

test('thread grab credits the first author, skips bot and repeated starter, and resumes past the first 50', async t => {
  withApiKey(t, '');
  const saved = [];
  t.mock.method(firestore, 'getAllRecipes', async () => saved);
  t.mock.method(firestore, 'saveRecipe', async recipe => {
    saved.push(recipe);
    return { id: recipe.messageId, updated: false };
  });
  const messages = Array.from({ length: 51 }, (_, i) =>
    fakeMessage({ id: `m${i}`, content: `https://poke.com/r/${i}`, createdAt: new Date(i) }));
  messages.push(fakeMessage({ id: 'repeat', authorId: 'u2', content: messages[0].content }));
  messages.push(fakeMessage({ id: 'bot', isBot: true, content: 'https://poke.com/r/bot' }));
  const request = {
    ...interaction({ moderator: true }),
    options: { getSubcommand: () => 'grab', getBoolean: () => true },
    channel: { ...fakeChannel({ messages }), ...publicChannel(ChannelType.PublicThread), isThread: () => true, fetchStarterMessage: async () => messages[0] },
  };
  const first = await recipes.execute(request);
  assert.match(first.embeds[0].data.description, /52\*\* links/);
  assert.equal(saved.length, 50);
  assert.equal(saved[0].sharedBy[0].id, 'u1');
  assert.equal(saved[0].messageId, 'm0');
  await recipes.execute(request);
  assert.equal(saved.length, 51);
  assert.equal(saved[50].messageId, 'm50');
});

test('list and auto-approved grab link to the same recipe page for base and collection URLs', async t => {
  const previous = process.env.DASHBOARD_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.DASHBOARD_URL;
    else process.env.DASHBOARD_URL = previous;
  });
  withApiKey(t, '');
  const url = 'https://poke.com/r/demo';
  t.mock.method(firestore, 'getApprovedRecipes', async () => [{ url, status: 'approved' }]);
  t.mock.method(firestore, 'getAllRecipes', async () => []);
  t.mock.method(firestore, 'saveRecipe', async () => ({ id: 'demo' }));
  const channel = {
    ...fakeChannel(), ...publicChannel(ChannelType.PublicThread), isThread: () => true,
    fetchStarterMessage: async () => fakeMessage({ content: url }),
  };
  for (const base of ['https://example.org', 'https://example.org/community']) {
    for (const suffix of ['', '/', '/recipes', '/recipes/']) {
      process.env.DASHBOARD_URL = base + suffix;
      for (const sub of ['list', 'grab']) {
        const result = await recipes.execute({
          ...interaction({ moderator: true }), channel,
          options: { getSubcommand: () => sub, getBoolean: () => true },
        });
        const fields = result.embeds[0].data.fields;
        assert.ok(fields.some(field => field.value.endsWith(`](${base}/recipes)`)), `${sub} with ${base}${suffix}`);
      }
    }
  }
});

test('forum scraping skips known codes, merges forum tags, and treats existing Firestore writes as duplicates', async t => {
  withApiKey(t, '');
  t.mock.method(firestore, 'getAllRecipes', async () => [{ url: 'https://poke.com/r/A', referCode: 'A' }]);
  const save = t.mock.method(firestore, 'saveRecipe', async () => ({ id: 'already', updated: true }));
  const post = {
    ...fakeChannel({ messages: [fakeMessage({ content: 'https://poke.com/refer/A https://poke.com/r/B' })] }),
    appliedTags: ['1'], name: 'Travel', fetchStarterMessage: async () => null,
  };
  const forum = {
    ...publicChannel(ChannelType.GuildForum), id: 'forum', name: 'show-and-tell', availableTags: [{ id: '1', name: 'Custom' }],
    threads: { fetchActive: async () => ({ threads: [post] }), fetchArchived: async () => ({ threads: [] }) },
  };
  const result = await recipes.execute({
    ...interaction({ moderator: true }),
    options: { getSubcommand: () => 'scrape', getChannel: () => forum, getBoolean: () => true, getInteger: () => 20 },
  });
  assert.equal(save.mock.callCount(), 1);
  const [record] = save.mock.calls[0].arguments;
  assert.equal(record.referCode, 'B');
  assert.deepEqual(record.tags, ['custom', 'travel']);
  const fields = result.embeds[0].data.fields;
  assert.equal(fields.find(f => f.name === 'Auto-Approved').value, '0');
  assert.equal(fields.find(f => f.name === 'Duplicates').value, '2');
});

test('bot and migration normalize fenced model responses, honor the selected model, and skip unchanged data', async t => {
  withApiKey(t, 'test-key');
  const content = '```json\n{"tags":[" TRAVEL ", "travel", null, "junk", "GMAIL"]}\n```';
  const request = t.mock.method(global, 'fetch', async () => Response.json({ choices: [{ message: { content } }] }));
  const recipe = { title: 'Travel', tags: ['travel', 'gmail'], url: 'https://poke.com/r/abc', source: 'Poke' };
  assert.deepEqual(await generateRecipeTags(recipe), ['gmail', 'travel']);
  assert.equal(await planRetag('abc', recipe, { model: 'migration' }), null);
  assert.equal(JSON.parse(request.mock.calls[1].arguments[1].body).model, 'migration');
  assert.deepEqual(recipe.tags, ['travel', 'gmail']);
});

test('keyword fallback is bounded and sorted when no API key is configured or JSON is malformed', async t => {
  withApiKey(t, '');
  const request = t.mock.method(global, 'fetch', async () => Response.json({ choices: [{ message: { content: '{' } }] }));
  t.mock.method(console, 'error', () => {});
  const recipe = { title: 'travel food music research health games finance' };
  const fallback = await generateRecipeTags(recipe);
  assert.equal(request.mock.callCount(), 0);
  assert.equal(fallback.length, 6);
  assert.deepEqual(fallback, [...fallback].sort());
  process.env.OPENROUTER_API_KEY = 'test-key';
  assert.deepEqual(await generateRecipeTags(recipe), fallback);
  assert.equal(request.mock.callCount(), 1);
});

test('retagging batches at 500 writes and reports failures without skipping the next batch', async t => {
  t.mock.method(console, 'error', () => {});
  const sizes = [];
  const db = {
    collection: () => ({ doc: id => id }),
    batch() {
      const updates = [];
      return {
        update: (id, fields) => updates.push([id, fields]),
        commit: async () => {
          sizes.push(updates.length);
          if (sizes.length === 1) throw new Error('failed batch');
        },
      };
    },
  };
  const changes = Array.from({ length: 501 }, (_, id) => ({ id, newTags: ['music'], newSource: 'Poke' }));
  assert.deepEqual(await writeRetags(changes, db), { succeeded: 1, failed: 500 });
  assert.deepEqual(sizes, [500, 1]);
});

test('automatic scraping preserves ownership and forum tags, posting one approval for duplicate links', async t => {
  withApiKey(t, '');
  const config = require('../src/config/config');
  t.mock.method(config, 'getConfig', key => key === 'autoscrape_recipes_enabled');
  const { handleAutoScrape } = require('../src/triggers/autoscrape');
  t.mock.method(firestore, 'getAllRecipes', async () => []);
  const save = t.mock.method(firestore, 'saveRecipe', async () => ({ id: 'new', updated: false }));
  const approval = fakeStaffChannel({ name: 'recipe-approval', send: t.mock.fn() });
  const thread = {
    ...publicChannel(ChannelType.PublicThread),
    id: 't1', ownerId: 'owner', name: 'Travel', parentId: 'f1', appliedTags: ['1'],
    parent: { type: ChannelType.GuildForum, name: 'show-and-tell', availableTags: [{ id: '1', name: 'Featured' }] },
    guild: {
      ...fakeStaffGuild({ channels: [approval] }), members: { fetch: async () => ({ user: { username: 'Poster' } }) },
    },
    join: async () => {},
    fetchStarterMessage: async () => fakeMessage({ content: 'https://poke.com/r/A https://poke.com/refer/A' }),
    send: t.mock.fn(),
  };
  await handleAutoScrape(thread);
  assert.equal(save.mock.callCount(), 1);
  const [record] = save.mock.calls[0].arguments;
  assert.equal(record.sharedBy[0].id, 'owner');
  assert.equal(record.status, 'pending');
  assert.deepEqual(record.tags, ['featured', 'travel']);
  assert.equal(approval.send.mock.callCount(), 1);
  assert.equal(thread.send.mock.callCount(), 1);
  const notice = thread.send.mock.calls[0].arguments[0].embeds[0].data;
  assert.match(notice.description, /Saved for review: \*\*1/);
  assert.match(notice.description, /Duplicate links: \*\*1/);
  assert.equal(notice.footer, undefined);
});

test('retag preview reports source-only changes without committing', async t => {
  withApiKey(t, 'test-key');
  t.mock.method(global, 'fetch', async () => Response.json({ choices: [{ message: { content: '{"tags":["music"]}' } }] }));
  t.mock.method(firestore, 'getAllRecipesUncapped', async () => [
    { id: 'abc', url: 'https://poke.com/r/ABC', tags: ['music'] },
  ]);
  const result = await recipes.execute({
    ...interaction({ moderator: true }),
    options: { getSubcommand: () => 'retag', getBoolean: () => true },
  });
  assert.match(result.content, /1 of 1 recipe would change/);
  assert.match(result.content, /→ Poke/);
});

test('links stay local during submission and only public share fields are kept', async t => {
  const request = t.mock.method(global, 'fetch', async () => { throw new Error('Unexpected network call'); });
  const approval = fakeStaffChannel({ name: 'recipe-approval', send: t.mock.fn() });
  const save = t.mock.method(firestore, 'saveRecipe', async () => ({ id: 'new' }));
  t.mock.method(firestore, 'getRecipeByUrl', async () => null);
  const options = { getSubcommand: () => 'add', getString: key => key === 'url' ? 'https://poke.com/r/abc?ref=me#section' : null };
  const deferReply = t.mock.fn();
  await recipes.execute({ ...interaction(), guild: fakeStaffGuild({ channels: [approval] }), options, deferReply });
  assert.equal(request.mock.callCount(), 0);
  assert.equal(save.mock.calls[0].arguments[0].url, 'https://poke.com/r/abc');
  assert.equal(save.mock.calls[0].arguments[0].status, 'pending');
  assert.equal(deferReply.mock.calls[0].arguments[0].ephemeral, true);
  assert.equal(approval.send.mock.callCount(), 1);
});

test('scraping accepts reviewed sources and retains YouTube video IDs', () => {
  assert.deepEqual(recipes.extractLinks([
    'https://discord.com/channels/a/b/c',
    'https://example.com/private',
    'https://youtube.com/watch?v=abc&utm_medium=social',
    'https://poke.com/r/code?ref=abc',
    'https://poke.com/r/code#share',
  ].join(' ')), ['https://youtube.com/watch?v=abc', 'https://poke.com/r/code']);
});

test('a public review channel is not an approval destination', () => {
  const channel = fakeStaffChannel({ name: 'recipe-approval', permissionsFor: () => ({ has: () => true }) });
  assert.equal(recipes.findApprovalChannel(fakeStaffGuild({ channels: [channel] })), null);
});

test('private threads cannot be imported or reposted to the starboard', async t => {
  const { handleStarReaction } = require('../src/commands/starboard');
  const { handleAutoScrape } = require('../src/triggers/autoscrape');
  t.mock.method(require('../src/config/config'), 'getConfig', () => true);
  const load = t.mock.method(firestore, 'getAllRecipes', async () => []);
  for (const channel of [
    publicChannel(ChannelType.PrivateThread),
    { ...publicChannel(ChannelType.PublicThread), permissionsFor: () => ({ has: () => false }) },
  ]) {
    channel.isThread = () => true;
    channel.parent = { type: ChannelType.GuildForum, name: 'show-and-tell' };
    channel.join = t.mock.fn();
    const result = await recipes.execute({
      ...interaction({ moderator: true }), channel, options: { getSubcommand: () => 'grab' },
    });
    assert.match(result.content, /Only public/);
    await handleAutoScrape(channel);
    assert.equal(channel.join.mock.callCount(), 0);
    const fetch = t.mock.fn();
    await handleStarReaction({ emoji: { name: '⭐' }, message: { channel, partial: true, fetch } }, { bot: false });
    assert.equal(fetch.mock.callCount(), 0);
  }
  assert.equal(load.mock.callCount(), 0);
});

test('a valid empty model tag list overrides keyword suggestions', async t => {
  withApiKey(t, 'test-key');
  const request = t.mock.method(global, 'fetch', async () => Response.json({
    choices: [{ message: { content: '{"tags":[]}' } }],
  }));
  assert.deepEqual(await generateRecipeTags({ title: 'Travel' }), []);
  const prompt = JSON.parse(request.mock.calls[0].arguments[1].body).messages[0].content;
  assert.match(prompt, /"tags":\s*\[\]/);
  assert.doesNotMatch(prompt, /tag1|Return 0/);
});

test('an import continues after a failed save and distinguishes missed review alerts from duplicates', async t => {
  withApiKey(t, '');
  t.mock.method(console, 'error', () => {});
  const approval = fakeStaffChannel({ name: 'recipe-approval', send: async () => { throw new Error('offline'); } });
  const channel = {
    ...fakeChannel({ messages: [fakeMessage({ content: 'https://poke.com/r/A https://poke.com/r/B https://poke.com/r/C' })] }),
    ...publicChannel(ChannelType.GuildText),
  };
  t.mock.method(firestore, 'getAllRecipes', async () => [{ url: 'https://poke.com/r/B' }]);
  t.mock.method(firestore, 'saveRecipe', async recipe => {
    if (recipe.referCode === 'A') throw new Error('failed');
    return { id: 'C', updated: false };
  });
  const result = await recipes.execute({
    ...interaction({ moderator: true }), guild: fakeStaffGuild({ channels: [approval] }),
    options: { getSubcommand: () => 'scrape', getChannel: () => channel, getBoolean: () => false, getInteger: () => 20 },
  });
  const embed = result.embeds[0].data;
  const fields = Object.fromEntries(embed.fields.map(field => [field.name, field.value]));
  assert.equal(fields['Links Found'], '3');
  assert.equal(fields['Pending Review'], '1');
  assert.equal(fields.Duplicates, '1');
  assert.equal(fields['Failed Imports'], '1');
  assert.match(fields['Missed review alerts'], /1 saved.*\/recipes pending/);
});

test('a saved submission reports a failed staff notification without requesting resubmission', async t => {
  t.mock.method(console, 'error', () => {});
  const approval = fakeStaffChannel({ name: 'recipe-approval', send: async () => { throw new Error('offline'); } });
  t.mock.method(firestore, 'getRecipeByUrl', async () => null);
  t.mock.method(firestore, 'saveRecipe', async () => ({ id: 'new' }));
  const result = await recipes.execute({
    ...interaction(), guild: fakeStaffGuild({ channels: [approval] }),
    options: { getSubcommand: () => 'add', getString: key => key === 'url' ? 'https://poke.com/r/demo' : null },
  });
  assert.match(result.embeds[0].data.description, /Saved for review, .*notify staff/);
});

test('a duplicate-only thread grab reports zero approvals without a publication claim', async t => {
  const url = 'https://poke.com/r/duplicate';
  t.mock.method(firestore, 'getAllRecipes', async () => [{ url }]);
  const result = await recipes.execute({
    ...interaction({ moderator: true }),
    options: { getSubcommand: () => 'grab', getBoolean: () => true },
    channel: {
      ...fakeChannel(), ...publicChannel(ChannelType.PublicThread), isThread: () => true,
      fetchStarterMessage: async () => fakeMessage({ content: url }),
    },
  });
  const embed = result.embeds[0].data;
  assert.doesNotMatch(embed.title, /Published/);
  assert.equal(embed.fields.find(f => f.name === 'Auto-Approved').value, '0');
  assert.equal(embed.fields.find(f => f.name === 'Duplicates').value, '1');
});

test('bulk approval reports unsuccessful writes and the actual query cap', async t => {
  t.mock.method(console, 'error', () => {});
  const pending = t.mock.method(firestore, 'getPendingRecipes', async () => [{ id: 'a' }, { id: 'b' }]);
  t.mock.method(firestore, 'updateRecipeStatus', async id => {
    if (id === 'a') throw new Error('failed');
  });
  const result = await recipes.execute({
    ...interaction({ moderator: true }), options: { getSubcommand: () => 'approve-all' },
  });
  const embed = result.embeds[0].data;
  assert.equal(pending.mock.calls[0].arguments[0], 200);
  assert.equal(embed.fields.find(f => f.name === 'Approved').value, '1');
  assert.equal(embed.fields.find(f => f.name === 'Failed').value, '1');
  assert.doesNotMatch(embed.title + embed.description, /All Recipes Approved|live on/i);
});

test('recipe listing counts only displayed results', async t => {
  t.mock.method(firestore, 'getApprovedRecipes', async () =>
    Array.from({ length: 25 }, (_, i) => ({ url: `https://poke.com/r/${i}`, status: 'approved' })));
  const result = await recipes.execute({ ...interaction(), options: { getSubcommand: () => 'list' } });
  const embed = result.embeds[0].data;
  assert.equal(embed.description.split('\n').length, 20);
  assert.match(embed.footer.text, /Showing 20 approved/);
});

test('autoscrape keeps the existing approval policy when omitted, and reports configuration errors', async t => {
  const config = require('../src/config/config');
  const command = require('../src/commands/autoscrape');
  const save = t.mock.method(config, 'setConfigOverride', async () => {});
  t.mock.method(config, 'getConfig', () => true);
  const request = {
    ...interaction({ moderator: true }),
    options: { getSubcommand: () => 'recipes', getBoolean: key => key === 'enabled' ? true : null },
  };
  const result = await command.execute(request);
  assert.match(result.embeds[0].data.fields.find(f => f.name === 'Auto-Approve').value, /Yes/);
  assert.equal(save.mock.callCount(), 1);
  save.mock.mockImplementation(async () => { throw new Error('failed'); });
  assert.match((await command.execute(request)).content, /Could not save/);
});

test('retag preview does not invite a write when no changes were found', async t => {
  withApiKey(t, 'test-key');
  t.mock.method(global, 'fetch', async () => Response.json({ choices: [{ message: { content: '{"tags":[]}' } }] }));
  t.mock.method(firestore, 'getAllRecipesUncapped', async () => [
    { id: 'abc', url: 'https://poke.com/r/ABC', source: 'Poke', tags: [] },
  ]);
  const result = await recipes.execute({
    ...interaction({ moderator: true }),
    options: { getSubcommand: () => 'retag', getBoolean: () => true },
  });
  assert.match(result.content, /No tag or source changes/);
  assert.doesNotMatch(result.content, /preview:false/);
});
