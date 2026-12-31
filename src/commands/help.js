const {
  SlashCommandBuilder, EmbedBuilder, ApplicationCommandOptionType, ApplicationCommandType,
  MessageFlags, PermissionsBitField,
} = require('discord.js');
const { loadCommands } = require('../commandLoader');
const { getConfig } = require('../config/config');

const categories = {
  issues: {
    name: 'Issues & Triage',
    commands: ['pokedexbug', 'addcontext', 'exclude', 'issue', 'feedback', 'feedback-triage', 'merge', 'backfill-numbers'],
  },
  mod: {
    name: 'Moderation',
    commands: ['warn', 'mute', 'unmute', 'kick', 'ban', 'purge', 'slowmode', 'lock', 'unlock', 'lockall', 'unlockall', 'deletethread'],
  },
  automod: { name: 'AutoMod', commands: ['automod'] },
  community: {
    name: 'Community',
    commands: ['poll', 'suggest', 'color', 'reactionrole', 'giveaway', 'raffle', 'starboard', 'welcome'],
  },
  recipes: { name: 'Recipes', commands: ['recipes', 'autoscrape'] },
  fun: {
    name: 'Fun & Utility',
    commands: ['level', 'graveyard', 'afk', 'leaderboard', 'status', 'serverinfo', 'ping', 'changelog', 'creator', 'help'],
  },
  settings: { name: 'Settings', commands: ['config', 'xp-reindex'] },
};

const data = new SlashCommandBuilder()
  .setName('help')
  .setDescription('Browse commands, options and required permissions')
  .addStringOption(opt => opt.setName('category')
    .setDescription('Choose a category for details')
    .addChoices(...Object.entries(categories).map(([value, { name }]) => ({ name, value }))));

// Discord only declares permissions on top-level commands. These actions also check at runtime.
const actionPermissions = {
  issue: { default: 'Manage Messages', mine: 'Members', status: 'Members' },
  feedback: { analyze: 'Manage Messages' },
  exclude: { clear: 'Manage Messages' },
  color: { add: 'Manage Roles', remove: 'Manage Roles' },
  recipes: { default: 'Manage Messages', list: 'Members', add: 'Members', delete: 'Members' },
  status: { setup: 'Manage Channels', disable: 'Manage Channels' },
  suggest: { status: 'Manage Messages', channel: 'Manage Server' },
};

// Add detail where the short command picker text leaves out who can see a result.
const descriptions = {
  'exclude last': 'Exclude your own recent messages. Moderators can exclude any author',
  'exclude status': 'Check your exclusion setting. Moderators can see the whole thread',
  'issue mine': 'See your own recent reports privately',
  'issue close': 'Close an issue. The linked thread can see the reason',
  'issue revive': 'Reopen a report and invite the reporter to a private thread',
  'feedback status': 'See feedback counts. Only private staff replies include ticket details',
  'feedback analyze': 'Analyze forum feedback. Public replies show counts and sentiment only',
  'recipes scrape': 'Import recipe links from a public channel for review or publication',
  'recipes grab': 'Import recipe links from this public thread',
};

function permissionLabel(command, action) {
  const overrides = actionPermissions[command.name];
  const label = overrides?.[action] ?? overrides?.default;
  if (label) return label;
  const bits = new PermissionsBitField(command.default_member_permissions ?? 0n);
  return bits.toArray().filter(flag => flag !== 'ViewChannel')
    .map(flag => flag === 'ManageGuild' ? 'Manage Server' : flag.replace(/([a-z])([A-Z])/g, '$1 $2'))
    .join(', ') || 'Members';
}

function usage(command, option = command, path = command.name) {
  const args = option.options || [];
  const { Subcommand, SubcommandGroup } = ApplicationCommandOptionType;
  const children = args.filter(arg => arg.type === Subcommand || arg.type === SubcommandGroup);
  if (children.length) {
    return children.flatMap(child => usage(command, child, `${path} ${child.name}`));
  }

  const params = args.map(arg => arg.required ? `<${arg.name}>` : `[${arg.name}]`);
  const description = descriptions[path] ?? option.description
    .replace(/^\(Mods\) | \((?:admin|mod only|mods only|requires Manage Messages|requires Manage Server)\)$/i, '');
  const line = `\`/${[path, ...params].join(' ')}\` — ${description}`;
  return [{ permission: permissionLabel(command, option.name), line }];
}

// Read the registry once, after the loader has finished importing this command.
let registry;

function categoryDetails(category) {
  registry ??= loadCommands();
  const lines = category.commands.flatMap(name => usage(registry.get(name).data.toJSON()));
  const groups = Object.groupBy(lines, entry => entry.permission);
  const sections = [];
  if (category === categories.issues) {
    const menus = [...registry.values()].filter(cmd => cmd.data.type === ApplicationCommandType.Message);
    sections.push([
      `Mention the bot or react with ${getConfig('emoji_trigger')} for a bug or ${getConfig('suggestion_emoji')} for a suggestion.`,
      'Reports, replies and images may be stored and sent to an AI provider. Leave out credentials and private details.',
      'In a report thread, you can exclude your own messages. Original reporters can also add their own context.',
      `Right-click your message and open **Apps** → ${menus.map(cmd => `**${cmd.data.name}**`).join(' or ')}.`,
    ].join('\n'));
  }
  for (const [permission, actions] of Object.entries(groups)) {
    sections.push(`**${permission}**\n${actions.map(action => action.line).join('\n')}`);
  }
  return sections.join('\n\n');
}

async function execute(interaction) {
  const category = categories[interaction.options.getString('category')];
  const embed = new EmbedBuilder().setColor(0x5865f2);
  if (category) {
    embed.setTitle(category.name)
      .setDescription(categoryDetails(category))
      .setFooter({ text: '<required> · [optional] · Use /help for all categories' });
  } else {
    embed.setTitle('Pokedex commands')
      .setDescription('Choose a category in `/help` for options and required permissions. Some features depend on server settings.');
    for (const { name, commands } of Object.values(categories)) {
      embed.addFields({ name, value: commands.map(command => `\`/${command}\``).join(' · ') });
    }
  }
  return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

module.exports = { data, execute };
