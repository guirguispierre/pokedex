const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType } = require('discord.js');
const { fetchChannelMessages } = require('../utils/channelMessages');
const { planRetag, writeRetags } = require('../recipes/retag');
const firestore = require('../services/firestore');
const { getConfig } = require('../config/config');
const { extractTags, inferSource } = require('../recipes/extractors');
const { generateRecipeTags } = require('../services/recipeTagger');
const { canManageMessages } = require('../utils/permissions');
const { isPublicChannel } = require('../utils/publicChannel');
const { findStaffChannel } = require('../services/triage');
const { recipeLink, recipeTitle, serializeRecipe } = require('../recipes/public');

const APPROVAL_BATCH_SIZE = 200;
const GRAB_LIMIT = 50;
const MISSING_APPROVAL_CHANNEL = 'Ask an administrator to set `recipe_approval_channel` to a private staff channel using `/config set`.';

const commandData = new SlashCommandBuilder()
  .setName('recipes')
  .setDescription('Browse and manage community recipes')
  .addSubcommand(sub =>
    sub.setName('scrape')
      .setDescription('Import recipe links from a public forum or text channel')
      .addChannelOption(opt =>
        opt.setName('channel')
          .setDescription('Channel to scrape (defaults to #show-and-tell)')
          .addChannelTypes(ChannelType.GuildForum, ChannelType.GuildText)
          .setRequired(false))
      .addIntegerOption(opt =>
        opt.setName('limit')
          .setDescription('Max messages/threads to scan (default: 100)')
          .setMinValue(1)
          .setMaxValue(500)
          .setRequired(false))
      .addBooleanOption(opt =>
        opt.setName('auto-approve')
          .setDescription('Automatically approve new recipes (default: false)')
          .setRequired(false)))
  .addSubcommand(sub =>
    sub.setName('list')
      .setDescription('Show the top community recipes'))
  .addSubcommand(sub =>
    sub.setName('add')
      .setDescription('Submit a recipe link for approval')
      .addStringOption(opt =>
        opt.setName('url')
          .setDescription('The recipe URL')
          .setRequired(true))
      .addStringOption(opt =>
        opt.setName('title')
          .setDescription('Name for this recipe')
          .setRequired(false))
      .addStringOption(opt =>
        opt.setName('tags')
          .setDescription('Comma-separated tags such as travel, google-calendar, automation')
          .setRequired(false)))
  .addSubcommand(sub =>
    sub.setName('pending')
      .setDescription('Show recipes waiting for approval'))
  .addSubcommand(sub =>
    sub.setName('approve-all')
      .setDescription(`Approve up to ${APPROVAL_BATCH_SIZE} pending recipes, newest first`))
  .addSubcommand(sub =>
    sub.setName('grab')
      .setDescription('Import recipe links from this public thread or forum post')
      .addBooleanOption(opt =>
        opt.setName('auto-approve')
          .setDescription('Automatically approve new recipes (default: false)')
          .setRequired(false)))
  .addSubcommand(sub =>
    sub.setName('approve')
      .setDescription('Approve a recipe by ID')
      .addStringOption(opt =>
        opt.setName('id')
          .setDescription('Recipe ID to approve')
          .setRequired(true)
          .setAutocomplete(true)))
  .addSubcommand(sub =>
    sub.setName('delete')
      .setDescription('Delete a recipe you shared')
      .addStringOption(opt =>
        opt.setName('recipe')
          .setDescription('Recipe to delete')
          .setRequired(true)
          .setAutocomplete(true)))
  .addSubcommand(sub =>
    sub.setName('retag')
      .setDescription('Regenerate tags for all recipes via OpenRouter (mod only)')
      .addBooleanOption(option =>
        option
          .setName('preview')
          .setDescription('Dry-run: show what would change without writing')
          .setRequired(false),
      ));

const DELETE_DENIED = 'You can only delete recipes you shared, or you need **Manage Messages** permission.';

function canDeleteRecipe(interaction, recipe) {
  return canManageMessages(interaction) || recipe.sharedBy?.some(s => s.id === interaction.user.id);
}

async function execute(interaction) {
  const sub = interaction.options.getSubcommand();

  // Mod-only subcommands require ManageMessages
  const modOnly = ['scrape', 'pending', 'approve-all', 'grab', 'approve', 'retag'];
  if (modOnly.includes(sub) && !canManageMessages(interaction)) {
    return interaction.reply({ content: 'You need **Manage Messages** permission to use this command.', ephemeral: true });
  }

  if (sub === 'scrape') return executeScrape(interaction);
  if (sub === 'list') return executeList(interaction);
  if (sub === 'add') return executeAdd(interaction);
  if (sub === 'pending') return executePending(interaction);
  if (sub === 'approve-all') return executeApproveAll(interaction);
  if (sub === 'grab') return executeGrab(interaction);
  if (sub === 'approve') return executeApprove(interaction);
  if (sub === 'delete') return executeDelete(interaction);
  if (sub === 'retag') return executeRetag(interaction);
  return interaction.reply({ content: 'Unknown subcommand.', ephemeral: true });
}

// --- SCRAPE ---

async function executeScrape(interaction) {
  const channel = interaction.options.getChannel('channel')
    || interaction.guild.channels.cache.find(ch =>
      (ch.type === ChannelType.GuildForum || ch.type === ChannelType.GuildText) &&
      ch.name.toLowerCase().includes('show-and-tell'));

  if (!channel) {
    return interaction.reply({
      content: 'Could not find a #show-and-tell channel. Use the `channel` option to specify one.',
      ephemeral: true,
    });
  }

  if (!isPublicChannel(channel)) {
    return interaction.reply({ content: 'Only public channels and threads can be imported.', ephemeral: true });
  }
  const autoApprove = interaction.options.getBoolean('auto-approve') ?? false;

  const approvalChannel = autoApprove ? null : findApprovalChannel(interaction.guild);
  if (!autoApprove && !approvalChannel) {
    return interaction.reply({ content: MISSING_APPROVAL_CHANNEL, ephemeral: true });
  }

  await interaction.deferReply({ ephemeral: true });

  const maxMessages = interaction.options.getInteger('limit') || 100;
  const isForum = channel.type === ChannelType.GuildForum;
  const existing = await firestore.getAllRecipes(500);
  const { importLinks, stats } = createRecipeImporter(existing, {
    guildId: interaction.guild.id,
    reviewer: autoApprove ? interaction.user : null,
    approvalChannel,
  });
  const scraped = new Set(existing.map(r => isForum ? r.threadId : r.messageId).filter(Boolean));
  const { posts, fetchErrors } = isForum
    ? await fetchForumThreads(channel)
    : { posts: await fetchChannelMessages(channel, maxMessages), fetchErrors: 0 };
  const pending = posts.filter(post => !scraped.has(post.id));
  const toScan = pending.slice(0, maxMessages);
  const skipped = posts.length - pending.length;
  let readErrors = 0;
  let noLinks = 0;

  const unit = isForum ? 'post' : 'message';
  const progressEmbed = processed => new EmbedBuilder()
    .setTitle('Scraping Recipes...')
    .setColor(0xf0c840)
    .setDescription(
      `Processing **${isForum ? '' : '#'}${channel.name}** — ${processed}/${toScan.length} new ${unit}${toScan.length === 1 ? '' : 's'}\n` +
      buildProgressBar(Math.round(processed / Math.max(toScan.length, 1) * 100)) +
      (skipped ? `\n_${skipped} already-scraped ${unit}${skipped !== 1 ? 's' : ''} skipped_` : '')
    )
    .setTimestamp();

  await interaction.editReply({ embeds: [progressEmbed(0)] });
  const progressInterval = isForum ? 5 : 10;
  for (const [i, post] of toScan.entries()) {
    try {
      const messages = isForum ? await fetchRecipeMessages(post) : [post];
      const context = isForum
        ? { channel, thread: post, forumTags: getForumTags(post, channel) }
        : { channel };
      const before = stats.found;
      for (const msg of messages) await importLinks(msg, context);
      if (stats.found === before) noLinks++;
    } catch (err) {
      console.error(`Recipe scrape error (${post.id}):`, err.message);
      readErrors++;
    }

    if ((i + 1) % progressInterval === 0 || i === toScan.length - 1) {
      await interaction.editReply({ embeds: [progressEmbed(i + 1)] }).catch(() => {});
    }
  }

  const checked = toScan.length - readErrors;
  const embed = new EmbedBuilder()
    .setTitle('Recipe import results')
    .setColor(fetchErrors || readErrors || stats.failed || stats.missedAlerts ? 0xffa500 : 0x2ecc71)
    .setDescription(`Checked ${checked} ${unit}${checked === 1 ? '' : 's'} in **#${channel.name}**.`)
    .addFields(
      { name: 'Links Found', value: String(stats.found), inline: true },
      ...importFields(stats, autoApprove),
      { name: 'Already Scraped', value: String(skipped), inline: true },
      { name: 'Without Links', value: String(noLinks), inline: true },
      { name: 'Read Errors', value: String(readErrors + fetchErrors), inline: true },
    )
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

// --- LIST ---

function recipePageUrl() {
  const base = process.env.DASHBOARD_URL;
  if (!base || !URL.canParse(base)) return null;
  const { origin, pathname, protocol } = new URL(base);
  if (protocol !== 'https:' && protocol !== 'http:') return null;
  const path = pathname.replace(/\/+$/, '');
  return origin + (path.endsWith('/recipes') ? path : `${path}/recipes`);
}

async function executeList(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const recipes = (await firestore.getApprovedRecipes(25)).map(serializeRecipe).filter(Boolean);
  if (recipes.length === 0) {
    return interaction.editReply('No approved recipes to display. Submit one with `/recipes add`.');
  }

  const pageUrl = recipePageUrl();
  const lines = recipes.slice(0, 20).map((r, i) => {
    const shares = r.shareCount > 1 ? ` (${r.shareCount} shares)` : '';
    const src = r.source ? ` \`${r.source}\`` : '';
    return `**${i + 1}.** [${recipeTitle(r).slice(0, 50)}](${r.url})${src}${shares}`;
  });

  const embed = new EmbedBuilder()
    .setTitle('Community Recipes')
    .setColor(0xf0c840)
    .setDescription(lines.join('\n'))
    .setFooter({ text: `Showing ${lines.length} approved recipe${lines.length === 1 ? '' : 's'}` })
    .setTimestamp();
  if (pageUrl) embed.addFields({ name: 'Recipe Page', value: `[Browse recipes](${pageUrl})` });

  return interaction.editReply({ embeds: [embed] });
}

// --- ADD ---

async function executeAdd(interaction) {
  const url = recipeLink(interaction.options.getString('url').trim())?.url.href;
  const title = interaction.options.getString('title') || null;
  const tagsRaw = interaction.options.getString('tags') || '';

  if (!url) {
    return interaction.reply({ content: 'Use a share link from a supported recipe site, such as Poke, GitHub or Google Docs.', ephemeral: true });
  }

  // Check if already exists
  const existing = await firestore.getRecipeByUrl(url);
  if (existing) {
    const status = existing.status ? ` (status: **${existing.status}**)` : '';
    return interaction.reply({
      content: `This recipe already exists${status}.`,
      ephemeral: true,
    });
  }

  const approvalChannel = findApprovalChannel(interaction.guild);
  if (!approvalChannel) {
    return interaction.reply({ content: MISSING_APPROVAL_CHANNEL, ephemeral: true });
  }

  await interaction.deferReply({ ephemeral: true });

  const recipe = {
    url,
    title: title || extractTitleFromUrl(url),
    description: null,
    referCode: getPokeCode(url),
    sharedBy: [{ id: interaction.user.id, name: interaction.user.username, sharedAt: new Date().toISOString() }],
    channelId: interaction.channel?.id || null,
    channelName: interaction.channel?.name || null,
    guildId: interaction.guild.id,
    messageId: null,
    source: inferSource(url),
    tags: tagsRaw ? tagsRaw.split(',').map(t => t.trim().toLowerCase()).filter(Boolean) : [],
    status: 'pending',
  };

  const saved = await saveNewRecipe(recipe, approvalChannel);
  if (!saved) return interaction.editReply('This recipe already exists.');

  const embed = new EmbedBuilder()
    .setTitle('Recipe pending review')
    .setColor(0xf0c840)
    .setDescription(
      `[${recipe.title || url}](${url})\n\n` +
      (saved.missedAlert
        ? 'Saved for review, but I couldn’t notify staff. A moderator can find it with `/recipes pending`.'
        : 'I posted your recipe for staff review.')
    )
    .addFields(
      { name: 'Source', value: recipe.source || 'Unknown', inline: true },
      { name: 'Submitted By', value: interaction.user.username, inline: true },
    )
    .setTimestamp();

  if (recipe.tags.length > 0) {
    embed.addFields({ name: 'Tags', value: recipe.tags.map(t => `\`${t}\``).join(' '), inline: true });
  }

  return interaction.editReply({ embeds: [embed] });
}

// --- PENDING ---

async function executePending(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const recipes = await firestore.getPendingRecipes(25);
  if (recipes.length === 0) {
    return interaction.editReply('No recipes pending approval.');
  }

  const lines = recipes.map((r, i) => {
    const src = r.source ? ` \`${r.source}\`` : '';
    const by = r.sharedBy?.[0]?.name;
    return `**${i + 1}.** [${recipeTitle(r).slice(0, 50)}](${r.url})${src}${by ? ` — by ${by}` : ''}`;
  });

  const embed = new EmbedBuilder()
    .setTitle('Pending Recipe Approvals')
    .setColor(0xffa500)
    .setDescription(lines.join('\n'))
    .setFooter({ text: `Showing ${lines.length} pending recipe${lines.length === 1 ? '' : 's'}` })
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

// --- APPROVE ALL ---

async function executeApproveAll(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const pending = await firestore.getPendingRecipes(APPROVAL_BATCH_SIZE);
  if (pending.length === 0) {
    return interaction.editReply('No pending recipes to approve.');
  }

  let approved = 0;
  for (const recipe of pending) {
    try {
      await firestore.updateRecipeStatus(recipe.id, 'approved', interaction.user.id, interaction.user.username);
      approved++;
    } catch (err) {
      console.error(`Failed to approve recipe ${recipe.id}:`, err.message);
    }
  }

  const failed = pending.length - approved;
  const embed = new EmbedBuilder()
    .setTitle('Recipe approval results')
    .setColor(failed ? 0xffa500 : 0x2ecc71)
    .setDescription(`Approved **${approved} of ${pending.length}** pending recipes.` +
      (pending.length === APPROVAL_BATCH_SIZE ? '\nMore recipes may be waiting. Check `/recipes pending`.' : ''))
    .addFields(
      { name: 'Approved', value: String(approved), inline: true },
      { name: 'Failed', value: String(failed), inline: true },
    )
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

// --- GRAB (single thread) ---

async function executeGrab(interaction) {
  const channel = interaction.channel;

  // Must be inside a thread
  if (!channel.isThread()) {
    return interaction.reply({
      content: 'This command must be used inside a **thread** or **forum post**.',
      ephemeral: true,
    });
  }

  if (!isPublicChannel(channel)) {
    return interaction.reply({ content: 'Only public channels and threads can be imported.', ephemeral: true });
  }
  const autoApprove = interaction.options.getBoolean('auto-approve') ?? false;

  await interaction.deferReply({ ephemeral: true });

  const { importLinks, stats } = createRecipeImporter(await firestore.getAllRecipes(500), {
    guildId: interaction.guild.id,
    reviewer: autoApprove ? interaction.user : null,
    approvalChannel: autoApprove ? null : findApprovalChannel(interaction.guild),
    limit: GRAB_LIMIT,
  });
  for (const msg of await fetchRecipeMessages(channel)) {
    await importLinks(msg, { channel: channel.parent || channel, thread: channel });
  }
  if (stats.found === 0) return interaction.editReply('No supported recipe links found in this thread.');

  const recipes = stats.saved;
  const statusText = autoApprove ? 'approved' : 'pending review';
  const pageUrl = recipePageUrl();
  const truncationNote = stats.deferred
    ? `\nSkipped ${stats.deferred} after reaching the ${GRAB_LIMIT}-recipe limit. Run again to continue.`
    : '';
  const embed = new EmbedBuilder()
    .setTitle('Thread import results')
    .setColor(stats.failed || stats.missedAlerts ? 0xffa500 : 0x2ecc71)
    .setDescription(`Found **${stats.found}** link${stats.found !== 1 ? 's' : ''} in this thread.${truncationNote}`)
    .addFields(...importFields(stats, autoApprove))
    .setTimestamp();

  if (recipes.length > 0) {
    const lines = recipes.slice(0, 8).map(r => {
      const src = r.source ? ` \`${r.source}\`` : '';
      return `• [${recipeTitle(r).slice(0, 50)}](${r.url})${src}`;
    });
    if (recipes.length > 8) lines.push(`_...and ${recipes.length - 8} more_`);
    embed.addFields({ name: `Recipes (${statusText})`, value: lines.join('\n').slice(0, 1024) });
  }

  if (autoApprove && recipes.length && pageUrl) {
    embed.addFields({ name: 'Recipe Page', value: `[View on website](${pageUrl})` });
  }

  return interaction.editReply({ embeds: [embed] });
}

// --- APPROVE (single recipe) ---

async function executeApprove(interaction) {
  const recipeId = interaction.options.getString('id').trim();

  await interaction.deferReply({ ephemeral: true });

  const recipe = await firestore.getRecipeById(recipeId);
  if (!recipe) {
    return interaction.editReply(`Recipe \`${recipeId}\` not found.`);
  }

  if (recipe.status === 'approved') {
    return interaction.editReply(`Recipe \`${recipeId}\` is already approved.`);
  }

  await firestore.updateRecipeStatus(recipeId, 'approved', interaction.user.id, interaction.user.username);

  const embed = new EmbedBuilder()
    .setTitle('Recipe Approved')
    .setColor(0x2ecc71)
    .setDescription(`[${recipeTitle(recipe).slice(0, 80)}](${recipe.url})`)
    .addFields(
      { name: 'Source', value: recipe.source || 'Unknown', inline: true },
      { name: 'Approved By', value: interaction.user.username, inline: true },
    )
    .setTimestamp();

  if (recipe.referCode) {
    embed.addFields({ name: 'Code', value: `\`${recipe.referCode}\``, inline: true });
  }

  return interaction.editReply({ embeds: [embed] });
}

// --- DELETE (OP or mod) ---

async function executeDelete(interaction) {
  const recipeId = interaction.options.getString('recipe').trim();

  await interaction.deferReply({ ephemeral: true });

  const recipe = await firestore.getRecipeById(recipeId);
  if (!recipe) {
    return interaction.editReply('Recipe not found.');
  }

  if (!canDeleteRecipe(interaction, recipe)) {
    return interaction.editReply(DELETE_DENIED);
  }

  await firestore.deleteRecipe(recipeId);

  const embed = new EmbedBuilder()
    .setTitle('Recipe Deleted')
    .setColor(0xf43f5e)
    .setDescription(`**${recipeTitle(recipe).slice(0, 80)}** has been deleted.`)
    .addFields(
      { name: 'URL', value: (recipe.url || 'Unknown').slice(0, 200) },
      { name: 'Deleted By', value: interaction.user.username, inline: true },
    )
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

// --- RETAG (mod only) ---

async function executeRetag(interaction) {
  const preview = interaction.options.getBoolean('preview') ?? false;
  await interaction.deferReply({ ephemeral: true });

  const recipes = await firestore.getAllRecipesUncapped();
  const total = recipes.length;
  if (!total) return interaction.editReply({ content: 'There are no recipes to retag.' });
  await interaction.editReply({ content: `⏳ ${preview ? 'Previewing' : 'Retagging'} ${total} recipes via OpenRouter...` });

  const changes = [];
  const progressInterval = Math.max(1, Math.min(20, Math.floor(total / 10)));
  let processed = 0;

  for (const recipe of recipes) {
    const change = await planRetag(recipe.id, recipe);
    if (change) changes.push(change);

    processed++;
    if (processed % progressInterval === 0) {
      await interaction.editReply({
        content: `⏳ ${preview ? 'Previewing' : 'Retagging'}: ${processed}/${total}... (${changes.length} changes so far)`,
      }).catch(() => {});
    }
  }

  if (!changes.length) {
    return interaction.editReply({ content: `Checked ${total} recipe${total === 1 ? '' : 's'}. No tag or source changes found.` });
  }

  if (preview) {
    const sample = changes.slice(0, 5).map(c => {
      const fields = [];
      if (c.oldSource !== c.newSource) fields.push(`${c.oldSource || 'No source'} → ${c.newSource || 'No source'}`);
      if (c.tagsChanged) fields.push(`${JSON.stringify(c.oldTags)} → ${JSON.stringify(c.newTags)}`);
      return `• \`${c.id.slice(0, 8)}\`: ${fields.join(', ')}`;
    }).join('\n').slice(0, 1750);
    return interaction.editReply({
      content: `🔍 **Preview**: ${changes.length} of ${total} recipe${total === 1 ? '' : 's'} would change.\n${sample}\n\nRun \`/recipes retag preview:false\` to apply.`,
    });
  }

  const { succeeded, failed } = await writeRetags(changes);
  const summary = failed > 0
    ? `⚠️ Retagged ${succeeded} of ${changes.length} changed recipes (${failed} failed — see logs). Scanned ${total} total.`
    : `✅ Retagged ${succeeded} of ${total} recipes (${total - changes.length} unchanged).`;

  return interaction.editReply({ content: summary });
}

// --- Autocomplete for recipe approve / delete ---

async function autocomplete(interaction) {
  const sub = interaction.options.getSubcommand();
  const focused = interaction.options.getFocused().toLowerCase();

  try {
    if (sub === 'approve') {
      if (!canManageMessages(interaction)) return interaction.respond([]);
      const pending = await firestore.getPendingRecipes(50);
      const filtered = pending
        .filter(r =>
          r.id.toLowerCase().includes(focused) ||
          (r.title || '').toLowerCase().includes(focused) ||
          (r.url || '').toLowerCase().includes(focused) ||
          (r.referCode || '').toLowerCase().includes(focused)
        )
        .slice(0, 25)
        .map(r => ({
          name: [recipeTitle(r).slice(0, 60), r.source, r.id.slice(0, 8)].filter(Boolean).join(' | ').slice(0, 100),
          value: r.id,
        }));
      await interaction.respond(filtered);
    } else if (sub === 'delete') {
      const allRecipes = await firestore.getAllRecipes(200);
      const filtered = allRecipes
        .filter(recipe => canDeleteRecipe(interaction, recipe))
        .filter(r =>
          r.id.toLowerCase().includes(focused) ||
          (r.title || '').toLowerCase().includes(focused) ||
          (r.url || '').toLowerCase().includes(focused)
        )
        .slice(0, 25)
        .map(r => ({
          name: [recipeTitle(r).slice(0, 60), r.source, r.status].filter(Boolean).join(' | ').slice(0, 100),
          value: r.id,
        }));
      await interaction.respond(filtered);
    } else {
      await interaction.respond([]);
    }
  } catch {
    await interaction.respond([]);
  }
}

// --- Approval embed with buttons ---

async function postApprovalEmbed(channel, recipe, recipeId) {
  const code = recipe.referCode ? `\nCode: \`${recipe.referCode}\`` : '';
  const tags = (recipe.tags || []).length > 0
    ? `\nTags: ${recipe.tags.map(t => `\`${t}\``).join(' ')}`
    : '';
  const sharer = recipe.sharedBy?.[0]?.name;

  const embed = new EmbedBuilder()
    .setTitle('New Recipe — Awaiting Approval')
    .setColor(0xf0c840)
    .setDescription(
      `**[${recipeTitle(recipe).slice(0, 100)}](${recipe.url})**\n` +
      `Source: **${recipe.source}**${code}${tags}` +
      (sharer ? `\\nShared by: **${sharer}**` : '')
    )
    .addFields({ name: 'URL', value: recipe.url.slice(0, 200) })
    .setFooter({ text: `Recipe ID: ${recipeId}` })
    .setTimestamp();

  if (recipe.description) {
    embed.addFields({ name: 'Description', value: recipe.description.slice(0, 200) });
  }

  await channel.send({ embeds: [embed], components: [approvalButtons(recipeId)] });
}

// The pending record remains reviewable even when Discord cannot deliver the alert.
async function saveNewRecipe(recipe, approvalChannel) {
  const saved = await firestore.saveRecipe(recipe);
  if (saved.disabled) throw new Error('Recipe storage is unavailable.');
  if (saved.updated) return null;
  if (recipe.status === 'pending') {
    if (!approvalChannel) return { missedAlert: true };
    try {
      await postApprovalEmbed(approvalChannel, recipe, saved.id);
    } catch (err) {
      console.error('Failed to send recipe review alert:', err.message);
      return { missedAlert: true };
    }
  }
  return { missedAlert: false };
}

const DECISIONS = {
  approve: { label: 'Approve', result: 'Approved', emoji: '✅', style: ButtonStyle.Success, color: 0x2ecc71 },
  decline: { label: 'Decline', result: 'Declined', emoji: '❌', style: ButtonStyle.Danger, color: 0xf43f5e },
  delete: { label: 'Delete', result: 'Deleted', emoji: '🗑️', style: ButtonStyle.Secondary, color: 0x95a5a6 },
};

function approvalButtons(recipeId, disabled = false) {
  return new ActionRowBuilder().addComponents(
    Object.entries(DECISIONS).map(([action, { label, style, emoji }]) =>
      new ButtonBuilder()
        .setCustomId(`recipe_${action}_${recipeId}`)
        .setLabel(label)
        .setStyle(style)
        .setEmoji(emoji)
        .setDisabled(disabled)
    )
  );
}

async function handleRecipeButton(interaction) {
  const match = /^recipe_(approve|decline|delete)_(.+)$/.exec(interaction.customId);
  if (!match) return interaction.reply({ content: 'Unknown recipe action.', ephemeral: true });
  const [, action, recipeId] = match;
  if (action !== 'delete' && !canManageMessages(interaction)) {
    return interaction.reply({ content: 'You need **Manage Messages** permission to approve or decline recipes.', ephemeral: true });
  }

  const recipe = await firestore.getRecipeById(recipeId);
  if (!recipe) return interaction.reply({ content: 'Recipe not found.', ephemeral: true });

  const { result, emoji, color } = DECISIONS[action];
  if (action === 'delete') {
    if (!canDeleteRecipe(interaction, recipe)) {
      return interaction.reply({ content: DELETE_DENIED, ephemeral: true });
    }
    await firestore.deleteRecipe(recipeId);
  } else {
    if (recipe.status !== 'pending') {
      return interaction.reply({ content: recipe.status ? `This recipe has already been **${recipe.status}**.` : 'This recipe has no review status.', ephemeral: true });
    }
    await firestore.updateRecipeStatus(recipeId, result.toLowerCase(), interaction.user.id, interaction.user.username);
  }

  const embed = EmbedBuilder.from(interaction.message.embeds[0])
    .setTitle(`${emoji} Recipe ${result}`)
    .setColor(color)
    .addFields({
      name: `${result} By`,
      value: `${interaction.user.username} — <t:${Math.floor(Date.now() / 1000)}:R>`,
    });
  return interaction.update({ embeds: [embed], components: [approvalButtons(recipeId, true)] });
}

// --- Helpers ---

function findApprovalChannel(guild) {
  const configName = getConfig('recipe_approval_channel') || 'recipe-approval';
  return findStaffChannel(guild, configName);
}

async function fetchForumThreads(channel) {
  const threads = [];
  let fetchErrors = 0;
  try {
    const active = await channel.threads.fetchActive();
    threads.push(...active.threads.values());
  } catch (err) {
    fetchErrors++;
    console.error('Failed to fetch active threads:', err.message);
  }
  try {
    const archived = await channel.threads.fetchArchived({ limit: 100 });
    threads.push(...archived.threads.values());
  } catch (err) {
    fetchErrors++;
    console.error('Failed to fetch archived threads:', err.message);
  }
  return { posts: threads.sort((a, b) => b.createdTimestamp - a.createdTimestamp), fetchErrors };
}

async function fetchRecipeMessages(thread) {
  const messages = await fetchChannelMessages(thread);
  // The starter can be missing from the channel history, or already included.
  const starter = await thread.fetchStarterMessage().catch(() => null);
  if (starter) messages.unshift(starter);
  const seen = new Set();
  return messages.filter(msg => {
    if (msg.author.bot || seen.has(msg.id)) return false;
    seen.add(msg.id);
    return true;
  });
}

function getForumTags(thread, forumChannel) {
  return (thread.appliedTags || [])
    .map(id => forumChannel.availableTags?.find(tag => tag.id === id)?.name?.toLowerCase())
    .filter(Boolean);
}

function importFields(stats, autoApprove) {
  const fields = [
    { name: autoApprove ? 'Auto-Approved' : 'Pending Review', value: String(stats.saved.length), inline: true },
    { name: 'Duplicates', value: String(stats.duplicates), inline: true },
    { name: 'Failed Imports', value: String(stats.failed), inline: true },
  ];
  if (stats.missedAlerts) {
    fields.push({ name: 'Missed review alerts', value: `${stats.missedAlerts} saved without a staff notification. Check \`/recipes pending\`.` });
  }
  return fields;
}

function createRecipeImporter(existing, { guildId, reviewer, approvalChannel, limit = Infinity }) {
  const urls = new Set(existing.filter(r => r.url).map(r => normalizeUrl(r.url)));
  const codes = new Set(existing.map(r => r.referCode).filter(Boolean));
  const stats = { found: 0, saved: [], duplicates: 0, failed: 0, missedAlerts: 0, deferred: 0 };

  async function importLinks(msg, context, urlsInMessage = extractLinks(msg.content)) {
    for (const url of urlsInMessage) {
      stats.found++;
      const referCode = getPokeCode(url);
      if (isDuplicateRecipe(url, referCode, urls, codes)) {
        stats.duplicates++;
        continue;
      }
      if (stats.saved.length >= limit) {
        stats.deferred++;
        continue;
      }
      try {
        const recipe = await buildRecipe(url, referCode, msg, context);
        const result = await saveNewRecipe(recipe, approvalChannel);
        urls.add(normalizeUrl(url));
        if (referCode) codes.add(referCode);
        if (result) {
          stats.saved.push(recipe);
          if (result.missedAlert) stats.missedAlerts++;
        } else {
          stats.duplicates++;
        }
      } catch (err) {
        stats.failed++;
        console.error('Recipe import failed:', err.message);
      }
    }
  }

  async function buildRecipe(url, referCode, msg, { channel, thread, forumTags = [], sharedBy }) {
    const title = thread?.name || extractTitleFromMessage(msg.content, url);

    const description = cleanDescription(msg.content);
    const source = inferSource(url);
    const tags = await generateRecipeTags({ title, description, url, source });
    const recipe = {
      url, title, description, referCode, source, guildId,
      sharedBy: [sharedBy || { id: msg.author.id, name: msg.author.username, sharedAt: msg.createdAt.toISOString() }],
      channelId: thread?.parentId || channel.id,
      channelName: channel.name,
      messageId: msg.id,
      tags: [...new Set([...forumTags, ...tags])].sort(),
      status: reviewer ? 'approved' : 'pending',
    };
    if (thread) recipe.threadId = thread.id;
    if (reviewer) {
      recipe.reviewedBy = reviewer.username;
      recipe.reviewedById = reviewer.id;
    }

    return recipe;
  }

  return { importLinks, stats };
}

function extractLinks(text) {
  if (!text) return [];
  const matches = text.match(/https?:\/\/[^\s<>"')\]]+/gi) || [];
  const links = matches.map(u => recipeLink(u.replace(/[.,;:!?)]+$/, ''))?.url.href);
  return [...new Set(links.filter(Boolean))];
}

function extractTitleFromMessage(text, url) {
  if (!text) return extractTitleFromUrl(url);
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const firstLine = lines[0] || '';
  const cleaned = firstLine.replace(/https?:\/\/[^\s<>"')\]]+/gi, '').replace(/[<>[\]()]/g, '').trim();
  return cleaned.length > 5 ? cleaned.slice(0, 120) : extractTitleFromUrl(url);
}

function extractTitleFromUrl(url) {
  try {
    const u = new URL(url);
    const hostname = u.hostname.toLowerCase();
    const pathname = u.pathname;

    // Poke.com links — extract the code from the path
    if (hostname === 'poke.com' || hostname.endsWith('.poke.com')) {
      const parts = pathname.split('/').filter(Boolean);
      const code = parts[parts.length - 1];
      if (code) return `Poke Recipe ${code}`;
      return 'Poke Recipe';
    }

    const parts = pathname.split('/').filter(Boolean);
    if (parts.length > 0) {
      const last = parts[parts.length - 1];
      return decodeURIComponent(last)
        .replace(/[-_]/g, ' ')
        .replace(/\.\w+$/, '')
        .slice(0, 80) || u.hostname;
    }
    return u.hostname;
  } catch {
    return null;
  }
}

function cleanDescription(text) {
  if (!text) return null;
  const cleaned = text.replace(/https?:\/\/[^\s<>"')\]]+/gi, '').replace(/[<>[\]()]/g, '').trim();
  return cleaned.length > 10 ? cleaned.slice(0, 300) : null;
}

function getPokeCode(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    if (h !== 'poke.com' && !h.endsWith('.poke.com')) return null;
    // Extract the last path segment as the code (works for /r/, /refer/, /recipe/, etc.)
    const parts = u.pathname.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : null;
  } catch {
    return null;
  }
}

function buildProgressBar(pct) {
  const filled = Math.round(pct / 5);
  const empty = 20 - filled;
  return '`' + '\u2588'.repeat(filled) + '\u2591'.repeat(empty) + '`';
}

/**
 * Normalize a URL for duplicate comparison.
 * Strips trailing slashes, tracking params, fragments, and lowercases.
 */
function normalizeUrl(url) {
  try {
    const u = new URL(url);
    // Remove common tracking params
    const stripParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'ref', 'fbclid', 'gclid'];
    for (const p of stripParams) u.searchParams.delete(p);
    // Normalize
    let normalized = `${u.protocol}//${u.hostname}${u.pathname}`.toLowerCase();
    // Strip trailing slash
    normalized = normalized.replace(/\/+$/, '');
    // Keep meaningful query params
    const qs = u.searchParams.toString();
    if (qs) normalized += `?${qs}`;
    return normalized;
  } catch {
    return url.toLowerCase().replace(/\/+$/, '');
  }
}

/**
 * Check if a recipe is a duplicate by normalized URL or refer code.
 */
function isDuplicateRecipe(url, referCode, existingUrls, existingCodes) {
  // Check normalized URL
  if (existingUrls.has(normalizeUrl(url))) return true;
  // Check refer code (catches /r/X vs /refer/X for same recipe)
  if (referCode && existingCodes.has(referCode)) return true;
  return false;
}

module.exports = {
  data: commandData, execute, handleRecipeButton, autocomplete,
  requiresFirebase: true,
  requiresOpenRouter: ['retag'],
  // Exported for autoscrape trigger
  extractLinks, normalizeUrl, inferSource, extractTags, extractTitleFromMessage,
  extractTitleFromUrl, cleanDescription, getPokeCode,
  isDuplicateRecipe, findApprovalChannel, createRecipeImporter, getForumTags,
};
