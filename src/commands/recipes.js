const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits } = require('discord.js');
const { fetchChannelMessages } = require('../utils/channelMessages');
const { planRetag, writeRetags } = require('../recipes/retag');
const firestore = require('../services/firestore');
const { getConfig } = require('../config/config');
const { extractTags, inferSource } = require('../recipes/extractors');
const { generateRecipeTags } = require('../services/recipeTagger');

// URL regex — matches http/https links (no g flag to avoid stateful .test() failures)
const URL_REGEX = /https?:\/\/[^\s<>"')\]]+/i;

const commandData = new SlashCommandBuilder()
  .setName('recipes')
  .setDescription('Community recipe collection from #show-and-tell')
  .addSubcommand(sub =>
    sub.setName('scrape')
      .setDescription('Scrape #show-and-tell for recipe links — sends each for approval before publishing')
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
          .setDescription('Skip approval — publish all scraped recipes directly to the website')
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
          .setDescription('Comma-separated tags (e.g. "competitive, rain team, ou")')
          .setRequired(false)))
  .addSubcommand(sub =>
    sub.setName('pending')
      .setDescription('Show recipes waiting for approval'))
  .addSubcommand(sub =>
    sub.setName('approve-all')
      .setDescription('Bulk-approve all pending recipes'))
  .addSubcommand(sub =>
    sub.setName('grab')
      .setDescription('Scrape this thread for recipe links and send to the website')
      .addBooleanOption(opt =>
        opt.setName('auto-approve')
          .setDescription('Publish directly without approval (default: false)')
          .setRequired(false)))
  .addSubcommand(sub =>
    sub.setName('approve')
      .setDescription('Approve a specific pending recipe by ID')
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

function canManageRecipes(interaction) {
  return interaction.member?.permissions?.has(PermissionFlagsBits.ManageMessages);
}

function canDeleteRecipe(interaction, recipe) {
  return canManageRecipes(interaction) || recipe.sharedBy?.some(s => s.id === interaction.user.id);
}

async function execute(interaction) {
  const sub = interaction.options.getSubcommand();

  // Mod-only subcommands require ManageMessages
  const modOnly = ['scrape', 'pending', 'approve-all', 'grab', 'approve', 'retag'];
  if (modOnly.includes(sub) && !canManageRecipes(interaction)) {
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

  const autoApprove = interaction.options.getBoolean('auto-approve') ?? false;

  // Find the approval channel (only needed if not auto-approving)
  let approvalChannel = null;
  if (!autoApprove) {
    approvalChannel = findApprovalChannel(interaction.guild);
    if (!approvalChannel) {
      return interaction.reply({
        content: 'Could not find a recipe approval channel. Set one with `/config set recipe_approval_channel <channel-name>` or create a #recipe-approval channel.\n\nOr use `auto-approve: true` to skip approval.',
        ephemeral: true,
      });
    }
  }

  await interaction.deferReply();

  const maxMessages = interaction.options.getInteger('limit') || 100;
  const isForum = channel.type === ChannelType.GuildForum;
  const existing = await firestore.getAllRecipes(500);
  const importRecipe = createRecipeImporter(existing, {
    guildId: interaction.guild.id,
    reviewer: autoApprove ? interaction.user : null,
    approvalChannel,
  });
  const scraped = new Set(existing.map(r => isForum ? r.threadId : r.messageId).filter(Boolean));
  const posts = isForum ? await fetchForumThreads(channel) : await fetchChannelMessages(channel, maxMessages);
  const pending = posts.filter(post => !scraped.has(post.id));
  const toScan = pending.slice(0, maxMessages);
  const skipped = posts.length - pending.length;
  const stats = { found: 0, new: 0, duplicate: 0, skipped, noLinks: 0, errored: 0 };

  const unit = isForum ? 'post' : 'message';
  const progressEmbed = processed => new EmbedBuilder()
    .setTitle('Scraping Recipes...')
    .setColor(0xf0c840)
    .setDescription(
      `Processing **${isForum ? '' : '#'}${channel.name}** — ${processed}/${toScan.length} new ${unit}s\n` +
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
      for (const msg of messages) {
        for (const url of extractLinks(msg.content)) {
          stats.found++;
          const recipe = await importRecipe(url, msg, context);
          if (recipe) stats.new++;
          else stats.duplicate++;
        }
      }
      if (stats.found === before) stats.noLinks++;
    } catch (err) {
      console.error(`Recipe scrape error (${post.id}):`, err.message);
      stats.errored++;
    }

    if ((i + 1) % progressInterval === 0 || i === toScan.length - 1) {
      await interaction.editReply({ embeds: [progressEmbed(i + 1)] }).catch(() => {});
    }
  }

  // Final summary
  const statusLabel = autoApprove ? 'Auto-Approved' : 'Sent for Approval';
  const statusDesc = autoApprove
    ? `All new recipes are **live on the website** now.`
    : `All new recipes have been sent to ${approvalChannel} for review.`;

  const embed = new EmbedBuilder()
    .setTitle('Recipe Scrape Complete')
    .setColor(stats.errored > 0 ? 0xffa500 : 0x2ecc71)
    .setDescription(`Scraped **#${channel.name}** for recipe links.\n\n${statusDesc}`)
    .addFields(
      { name: 'Links Found', value: `${stats.found}`, inline: true },
      { name: statusLabel, value: `${stats.new}`, inline: true },
      { name: 'Duplicates', value: `${stats.duplicate}`, inline: true },
      { name: 'Already Scraped', value: `${stats.skipped}`, inline: true },
      { name: 'No Links', value: `${stats.noLinks}`, inline: true },
      { name: 'Errors', value: `${stats.errored}`, inline: true },
    )
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

// --- LIST ---

async function executeList(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const recipes = await firestore.getApprovedRecipes(25);
  if (recipes.length === 0) {
    return interaction.editReply('No approved recipes yet! Use `/recipes scrape` to import from #show-and-tell, then approve them.');
  }

  const dashboardUrl = process.env.DASHBOARD_URL || 'http://localhost:3000';
  const lines = recipes.slice(0, 20).map((r, i) => {
    const shares = r.shareCount > 1 ? ` (${r.shareCount} shares)` : '';
    const src = r.source ? ` \`${r.source}\`` : '';
    return `**${i + 1}.** [${(r.title || 'Untitled').slice(0, 50)}](${r.url})${src}${shares}`;
  });

  const embed = new EmbedBuilder()
    .setTitle('Community Recipes')
    .setColor(0xf0c840)
    .setDescription(lines.join('\n'))
    .addFields({ name: 'Full Collection', value: `[View all recipes on the web](${dashboardUrl}/recipes)` })
    .setFooter({ text: `${recipes.length} approved recipes` })
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

// --- ADD ---

async function executeAdd(interaction) {
  const url = interaction.options.getString('url').trim();
  const title = interaction.options.getString('title') || null;
  const tagsRaw = interaction.options.getString('tags') || '';

  if (!URL_REGEX.test(url)) {
    return interaction.reply({ content: 'That doesn\'t look like a valid URL.', ephemeral: true });
  }

  // Check if already exists
  const existing = await firestore.getRecipeByUrl(url);
  if (existing) {
    const status = existing.status || 'approved';
    return interaction.reply({
      content: `This recipe already exists (status: **${status}**).`,
      ephemeral: true,
    });
  }

  const approvalChannel = findApprovalChannel(interaction.guild);
  if (!approvalChannel) {
    return interaction.reply({
      content: 'Could not find a recipe approval channel. Set one with `/config set recipe_approval_channel <channel-name>`.',
      ephemeral: true,
    });
  }

  await interaction.deferReply();

  const recipe = {
    url,
    title: title || await fetchPageTitle(url) || extractTitleFromUrl(url),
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

  const saved = await firestore.saveRecipe(recipe);
  if (saved.updated) return interaction.editReply('This recipe already exists.');
  await postApprovalEmbed(approvalChannel, recipe, saved.id);

  const embed = new EmbedBuilder()
    .setTitle('Recipe Submitted for Approval')
    .setColor(0xf0c840)
    .setDescription(
      `[${recipe.title || url}](${url})\n\n` +
      `Your recipe has been sent to ${approvalChannel} for review. It will appear on the recipe page once approved.`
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
    const by = r.sharedBy?.[0]?.name || 'unknown';
    return `**${i + 1}.** [${(r.title || 'Untitled').slice(0, 50)}](${r.url})${src} — by ${by}`;
  });

  const embed = new EmbedBuilder()
    .setTitle('Pending Recipe Approvals')
    .setColor(0xffa500)
    .setDescription(lines.join('\n'))
    .setFooter({ text: `${recipes.length} pending` })
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

// --- APPROVE ALL ---

async function executeApproveAll(interaction) {
  await interaction.deferReply();

  const pending = await firestore.getPendingRecipes(500);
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

  const embed = new EmbedBuilder()
    .setTitle('All Recipes Approved')
    .setColor(0x2ecc71)
    .setDescription(`**${approved}** recipe${approved !== 1 ? 's' : ''} approved and now live on the website.`)
    .addFields(
      { name: 'Approved By', value: interaction.user.username, inline: true },
      { name: 'Total Approved', value: `${approved}`, inline: true },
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

  const autoApprove = interaction.options.getBoolean('auto-approve') ?? false;

  await interaction.deferReply();

  const importRecipe = createRecipeImporter(await firestore.getAllRecipes(500), {
    guildId: interaction.guild.id,
    reviewer: autoApprove ? interaction.user : null,
    approvalChannel: autoApprove ? null : findApprovalChannel(interaction.guild),
  });

  const MAX_URLS_PER_GRAB = 50;
  const recipes = [];
  const stats = { found: 0, duplicate: 0 };
  let truncated = false;
  for (const msg of await fetchRecipeMessages(channel)) {
    for (const url of extractLinks(msg.content)) {
      stats.found++;
      // Count only new links against the limit so a second grab can make progress.
      if (recipes.length >= MAX_URLS_PER_GRAB) {
        truncated = true;
        continue;
      }
      const recipe = await importRecipe(url, msg, { channel: channel.parent || channel, thread: channel });
      if (recipe) recipes.push(recipe);
      else stats.duplicate++;
    }
  }

  if (stats.found === 0) {
    return interaction.editReply('No links found in this thread.');
  }

  const statusText = autoApprove ? 'live on the website' : 'sent for approval';
  const dashboardUrl = process.env.DASHBOARD_URL || 'https://pokedex-recipes.vercel.app';
  const truncationNote = truncated
    ? `\n_(limited to ${MAX_URLS_PER_GRAB} new recipes — run again to process the rest)_`
    : '';

  const embed = new EmbedBuilder()
    .setTitle(autoApprove ? 'Recipes Published' : 'Recipes Submitted')
    .setColor(autoApprove ? 0x2ecc71 : 0xf0c840)
    .setDescription(`Found **${stats.found}** link${stats.found !== 1 ? 's' : ''} in this thread.${truncationNote}`)
    .addFields(
      { name: autoApprove ? 'Published' : 'Pending Approval', value: `${recipes.length}`, inline: true },
      { name: 'Duplicates', value: `${stats.duplicate}`, inline: true },
    )
    .setTimestamp();

  // Show what was found
  if (recipes.length > 0) {
    const lines = recipes.slice(0, 8).map(r => {
      const src = r.source ? ` \`${r.source}\`` : '';
      return `• [${(r.title || 'Untitled').slice(0, 50)}](${r.url})${src}`;
    });
    if (recipes.length > 8) lines.push(`_...and ${recipes.length - 8} more_`);
    embed.addFields({ name: `Recipes (${statusText})`, value: lines.join('\n').slice(0, 1024) });
  }

  if (autoApprove) {
    embed.addFields({ name: 'Recipe Page', value: `[View on website](${dashboardUrl})` });
  }

  return interaction.editReply({ embeds: [embed] });
}

// --- APPROVE (single recipe) ---

async function executeApprove(interaction) {
  const recipeId = interaction.options.getString('id').trim();

  await interaction.deferReply();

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
    .setDescription(`[${(recipe.title || 'Untitled').slice(0, 80)}](${recipe.url})`)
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
    .setDescription(`**${(recipe.title || 'Untitled').slice(0, 80)}** has been deleted.`)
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

  if (preview) {
    // Just report what would change — no writes
    const sample = changes.slice(0, 5).map(c => {
      const fields = [];
      if (c.oldSource !== c.newSource) fields.push(`${c.oldSource || '?'} → ${c.newSource || '?'}`);
      if (c.tagsChanged) fields.push(`${JSON.stringify(c.oldTags)} → ${JSON.stringify(c.newTags)}`);
      return `• \`${c.id.slice(0, 8)}\`: ${fields.join(', ')}`;
    }).join('\n').slice(0, 1750);
    return interaction.editReply({
      content: `🔍 **Preview**: ${changes.length} of ${total} recipes would change.\n${sample}\n\nRun \`/recipes retag preview:false\` to apply.`,
    });
  }

  const { succeeded, failed } = await writeRetags(changes);
  const summary = failed > 0
    ? `⚠️ Retagged ${succeeded} of ${changes.length} changed recipes (${failed} failed — see logs). Scanned ${total} total.`
    : `✅ Retagged ${succeeded} of ${total} recipes (${total - changes.length} already correct).`;

  return interaction.editReply({ content: summary });
}

// --- Autocomplete for recipe approve / delete ---

async function autocomplete(interaction) {
  const sub = interaction.options.getSubcommand();
  const focused = interaction.options.getFocused().toLowerCase();

  try {
    if (sub === 'approve') {
      if (!canManageRecipes(interaction)) return interaction.respond([]);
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
          name: `${(r.title || 'Untitled').slice(0, 60)} | ${r.source || '?'} | ${r.id.slice(0, 8)}…`,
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
          name: `${(r.title || 'Untitled').slice(0, 60)} | ${r.source || '?'} | ${r.status}`,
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
  const sharer = recipe.sharedBy?.[0]?.name || 'unknown';

  const embed = new EmbedBuilder()
    .setTitle('New Recipe — Awaiting Approval')
    .setColor(0xf0c840)
    .setDescription(
      `**[${(recipe.title || 'Untitled Recipe').slice(0, 100)}](${recipe.url})**\n` +
      `Source: **${recipe.source || 'Unknown'}**${code}${tags}\n` +
      `Shared by: **${sharer}**`
    )
    .addFields(
      { name: 'URL', value: (recipe.url || 'Unknown').slice(0, 200) },
    )
    .setFooter({ text: `Recipe ID: ${recipeId}` })
    .setTimestamp();

  if (recipe.description) {
    embed.addFields({ name: 'Description', value: recipe.description.slice(0, 200) });
  }

  try {
    await channel.send({ embeds: [embed], components: [approvalButtons(recipeId)] });
  } catch (err) {
    console.error('Failed to post recipe approval embed:', err.message);
  }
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
  if (action !== 'delete' && !canManageRecipes(interaction)) {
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
      return interaction.reply({ content: `This recipe has already been **${recipe.status}**.`, ephemeral: true });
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
  return guild.channels.cache.find(ch =>
    ch.isTextBased() && !ch.isThread() &&
    (ch.name === configName || ch.name.toLowerCase().includes(configName.toLowerCase()))
  );
}

async function fetchForumThreads(channel) {
  const threads = [];
  try {
    const active = await channel.threads.fetchActive();
    threads.push(...active.threads.values());
  } catch (err) {
    console.error('Failed to fetch active threads:', err.message);
  }
  try {
    const archived = await channel.threads.fetchArchived({ limit: 100 });
    threads.push(...archived.threads.values());
  } catch (err) {
    console.error('Failed to fetch archived threads:', err.message);
  }
  return threads.sort((a, b) => b.createdTimestamp - a.createdTimestamp);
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

// One duplicate index per scrape. Avoid title and AI calls for links we've already seen.
function createRecipeImporter(existing, { guildId, reviewer, approvalChannel }) {
  const urls = new Set(existing.filter(r => r.url).map(r => normalizeUrl(r.url)));
  const codes = new Set(existing.map(r => r.referCode).filter(Boolean));

  return async function importRecipe(url, msg, { channel, thread, forumTags = [], sharedBy }) {
    const referCode = getPokeCode(url);
    if (isDuplicateRecipe(url, referCode, urls, codes)) return null;

    let title = thread?.name || extractTitleFromMessage(msg.content, url);
    if (thread && isPokeLink(url) && title === extractTitleFromUrl(url)) {
      title = await fetchPageTitle(url) || title;
    }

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

    const saved = await firestore.saveRecipe(recipe);
    urls.add(normalizeUrl(url));
    if (referCode) codes.add(referCode);
    // A different scrape may have inserted this URL since the initial query.
    if (saved.updated) return null;
    if (!reviewer && approvalChannel) await postApprovalEmbed(approvalChannel, recipe, saved.id);
    return recipe;
  };
}

function extractLinks(text) {
  if (!text) return [];
  // Use a new regex with g flag for matchAll (URL_REGEX is g-free for .test() usage)
  const matches = text.match(/https?:\/\/[^\s<>"')\]]+/gi) || [];
  return [...new Set(matches.map(u => u.replace(/[.,;:!?)]+$/, '')))];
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
    return 'Untitled Recipe';
  }
}

/**
 * Fetch the <title> tag from a URL for better recipe names.
 */
async function fetchPageTitle(url) {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': 'Pokedex-Bot/1.0' },
      redirect: 'follow',
    });

    if (!res.ok) return null;

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) return null;

    const html = await res.text();
    const match = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (match && match[1]) {
      const title = match[1].trim()
        .replace(/\s+/g, ' ')
        .replace(/\|.*$/, '')  // Remove "| Site Name" suffixes
        .replace(/-\s*$/, '')
        .trim();
      return title.length > 3 ? title.slice(0, 150) : null;
    }
    return null;
  } catch {
    return null;
  }
}

function cleanDescription(text) {
  if (!text) return null;
  const cleaned = text.replace(/https?:\/\/[^\s<>"')\]]+/gi, '').replace(/[<>[\]()]/g, '').trim();
  return cleaned.length > 10 ? cleaned.slice(0, 300) : null;
}

function isPokeLink(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === 'poke.com' || h.endsWith('.poke.com');
  } catch {
    return false;
  }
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
  extractTitleFromUrl, fetchPageTitle, cleanDescription, getPokeCode, isPokeLink,
  isDuplicateRecipe, findApprovalChannel, postApprovalEmbed, createRecipeImporter, getForumTags,
};
