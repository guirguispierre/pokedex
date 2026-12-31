const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ApplicationCommandType, ApplicationCommandOptionType, Collection, MessageFlags } = require('discord.js');
const { loadCommands, toRegistrationBody } = require('../src/commandLoader');

const commands = loadCommands();

async function help(category) {
  const result = await commands.get('help').execute({
    options: { getString: () => category },
    reply: payload => payload,
  });
  assert.equal(result.flags, MessageFlags.Ephemeral);
  const [embed] = result.embeds;
  assert.ok(embed.length <= 6000);
  const data = embed.toJSON();
  assert.ok(data.description.length <= 4096);
  return data;
}

test('/help lists all slash commands exactly once and documents message menus separately', async () => {
  const overview = await help(null);
  const registered = toRegistrationBody(commands);
  const slashNames = registered.filter(cmd => cmd.type !== ApplicationCommandType.Message).map(cmd => cmd.name);
  const names = overview.fields.flatMap(({ value }) => {
    assert.ok(value.length <= 1024);
    return [...value.matchAll(/`\/([\w-]+)`/g)].map(match => match[1]);
  });
  assert.deepEqual(names.sort(), slashNames.sort());

  const choices = commands.get('help').data.toJSON().options[0].choices;
  for (const { name, value } of choices) {
    const page = await help(value);
    assert.equal(page.title, name);
    const field = overview.fields.find(f => f.name === name);
    for (const [, command] of field.value.matchAll(/`\/([\w-]+)`/g)) {
      const data = commands.get(command).data.toJSON();
      const { Subcommand, SubcommandGroup } = ApplicationCommandOptionType;
      const options = data.options.filter(opt => opt.type === Subcommand || opt.type === SubcommandGroup);
      for (const child of options.length ? options : [null]) {
        const path = child ? `/${command} ${child.name}` : `/${command}`;
        assert.ok(page.description.includes(`\`${path}`), path);
      }
    }
  }
  const issues = await help('issues');
  for (const menu of registered.filter(cmd => cmd.type === ApplicationCommandType.Message)) {
    assert.ok(issues.description.includes(menu.name));
  }
  assert.match(issues.description, /AI provider/);
});

test('/help shows actual arguments, nested commands and permission boundaries', async () => {
  const issues = (await help('issues')).description;
  const [members, staff] = issues.split('**Manage Messages**');
  assert.match(members, /\/issue mine \[status\] \[limit\]/);
  assert.doesNotMatch(members, /\/issue (view|note|search)/);
  assert.match(staff, /\/issue note <id> <note>/);
  assert.match(staff, /\/issue revive <id> \[user\]/);
  const mod = (await help('mod')).description;
  assert.match(mod, /\/ban <user> \[reason\] \[delete_days\]/);
  assert.match(mod, /\/lockall exclude add <channel>/);
  const community = (await help('community')).description;
  assert.match(community, /\*\*Manage Server\*\*\n`\/suggest channel <channel>/);
  assert.match(community, /\*\*Manage Roles\*\*\n`\/color add <name> <code>/);
  assert.match((await help('settings')).description, /\*\*Administrator\*\*\n`\/config set <key> <value>/);
});

test('/creator credits the project author and links to the source repository', async t => {
  const reply = t.mock.fn();
  await commands.get('creator').execute({ reply });
  const [{ embeds, components }] = reply.mock.calls[0].arguments;
  assert.match(embeds[0].data.fields[0].value, /Pierre Guirguis.*@guirguispierre/);
  assert.equal(components[0].toJSON().components[0].url, 'https://github.com/guirguispierre/pokedex');
});

test('/serverinfo never presents a partial member cache as a complete breakdown', async t => {
  const cache = new Collection([['bot', { user: { bot: true } }]]);
  const fetch = t.mock.fn(async () => { throw new Error('Unavailable'); });
  const guild = {
    id: 'guild', name: 'Example', ownerId: 'owner', memberCount: 10, createdTimestamp: 1000,
    iconURL: () => null, bannerURL: () => null, premiumTier: 0,
    members: { cache, fetch }, channels: { cache: new Collection() },
    roles: { cache }, emojis: { cache }, stickers: { cache },
  };
  const editReply = t.mock.fn();
  async function members() {
    await commands.get('serverinfo').execute({ guild, editReply, deferReply: async () => {} });
    return editReply.mock.calls.at(-1).arguments[0].embeds[0].toJSON().fields[0].value;
  }
  assert.match(await members(), /10\*\* total\nMember breakdown unavailable/);
  cache.set('human', { user: { bot: false } });
  guild.memberCount = cache.size;
  assert.match(await members(), /1 human · 1 bot$/);
  assert.equal(fetch.mock.callCount(), 1);
});
