const { SlashCommandBuilder, EmbedBuilder, ChannelType, PermissionFlagsBits } = require('discord.js');
const admin = require('firebase-admin');
const firestore = require('../services/firestore');
const { classifyIssue } = require('../services/openrouter');
const { mergeIssues } = require('../services/mergeIssues');
const { findDuplicateClustersAI } = require('../services/duplicates');
const { postIssueEmbed, priorityColor } = require('../services/triage');
const { refreshTriageEmbedForIssue } = require('../services/addContext');
const { collectAttachments, findMatchingIssue } = require('../services/issueIntake');
const { fetchChannelMessages } = require('../utils/channelMessages');

const commandData = new SlashCommandBuilder()
  .setName('feedback-triage')
  .setDescription('Triage a feedback forum post into an issue — finds duplicates, tracks reporters, and adds context')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
  .addSubcommand(sub =>
    sub.setName('run')
      .setDescription('Triage this forum post — AI classifies, detects duplicates, creates or merges issues'))
  .addSubcommand(sub =>
    sub.setName('merge')
      .setDescription('Manually merge this forum post into an existing issue (when AI misses the duplicate)')
      .addStringOption(opt =>
        opt.setName('target')
          .setDescription('Issue ID to merge this post into')
          .setRequired(true)
          .setAutocomplete(true)))
  .addSubcommand(sub =>
    sub.setName('scrape')
      .setDescription('Bulk-scrape all feedback forum posts — triage, deduplicate, and create issues automatically')
      .addChannelOption(opt =>
        opt.setName('forum')
          .setDescription('The feedback forum channel (defaults to #feedback)')
          .addChannelTypes(ChannelType.GuildForum)
          .setRequired(false))
      .addBooleanOption(opt =>
        opt.setName('include-archived')
          .setDescription('Also process archived/closed posts (default: false)')
          .setRequired(false))
      .addIntegerOption(opt =>
        opt.setName('limit')
          .setDescription('Max posts to process (default: 50, max: 200)')
          .setMinValue(1)
          .setMaxValue(200)
          .setRequired(false)))
  .addSubcommand(sub =>
    sub.setName('reorganize')
      .setDescription('AI-scan all open issues for duplicates and merge them automatically'));

async function execute(interaction) {
  const subcommand = interaction.options.getSubcommand();

  if (subcommand === 'merge') {
    return executeMerge(interaction);
  }

  if (subcommand === 'scrape') {
    return executeScrape(interaction);
  }

  if (subcommand === 'reorganize') {
    return executeReorganize(interaction);
  }

  return executeTriage(interaction);
}

async function executeTriage(interaction) {
  const channel = interaction.channel;

  // Must be used inside a forum thread
  if (!channel.isThread() || !channel.parent || channel.parent.type !== ChannelType.GuildForum) {
    return interaction.reply({
      content: 'This command must be used inside a **forum post** (e.g. #feedback).',
      ephemeral: true,
    });
  }

  await interaction.deferReply();

  const result = await processOneThread(interaction.guild, channel, channel.parent, 'feedback-triage');
  if (result.outcome === 'skipped') {
    return interaction.editReply('Could not fetch the starter message for this forum post.');
  }
  if (result.outcome === 'updated') return replyUpdated(interaction, result);
  if (result.outcome === 'merged') return replyMerged(interaction, result);
  return replyCreated(interaction, result);
}

/**
 * Manual merge — merge this forum post into an existing issue when AI didn't catch the duplicate.
 */
async function executeMerge(interaction) {
  const channel = interaction.channel;

  // Must be used inside a forum thread
  if (!channel.isThread() || !channel.parent || channel.parent.type !== ChannelType.GuildForum) {
    return interaction.reply({
      content: 'This command must be used inside a **forum post** (e.g. #feedback).',
      ephemeral: true,
    });
  }

  await interaction.deferReply();

  const targetId = interaction.options.getString('target').trim();
  const targetData = await firestore.getIssueById(targetId);
  if (!targetData) return interaction.editReply(`Issue \`${targetId}\` not found.`);

  if (targetData.status === 'closed' || targetData.status === 'merged') {
    return interaction.editReply(`Issue \`${targetId}\` is **${targetData.status}** — pick an open issue to merge into.`);
  }

  // Scrape this forum thread
  const { messages, starterMessage, reporters } = await scrapeThread(channel);
  if (!starterMessage) {
    return interaction.editReply('Could not fetch the starter message for this forum post.');
  }

  const threadTitle = channel.name;

  // Check if this thread already has a linked issue
  const existingLinked = await firestore.getIssueByThreadId(channel.id);

  if (existingLinked?.id === targetId) {
    return interaction.editReply('This forum post is already linked to the target issue.');
  }

  const attachments = [starterMessage, ...messages].flatMap(msg => collectAttachments(msg.attachments));
  const updatedIssue = await firestore.importForumContext(targetId, {
    threadId: channel.id,
    previousIssueId: existingLinked?.id,
    reporters,
    entries: contextEntries(messages, starterMessage, threadTitle),
    attachments,
    mergeRecord: {
      mergedAt: new Date().toISOString(),
      mergedBy: interaction.user.username,
      mergedByUserId: interaction.user.id,
      sourceThreadId: channel.id,
      sourceThreadName: threadTitle,
      reporterCount: reporters.length,
      reason: 'Manual merge via /feedback-triage merge',
    },
  });
  if (!updatedIssue) return interaction.editReply('The target issue is no longer available.');
  const reporterCount = updatedIssue.reporterIds.length;
  await refreshTriageEmbed(interaction.guild, updatedIssue, targetId, reporterCount);

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('🔀 Feedback Merged Into Issue')
    .setDescription(
      `This forum post has been merged into issue \`${targetId}\`.\n\n` +
      `Future messages in this thread will automatically update the target issue.`
    )
    .addFields(
      { name: 'Target Issue', value: `\`${targetId}\`\n${(targetData.summary || 'No summary').slice(0, 200)}` },
      { name: 'This Post', value: threadTitle, inline: true },
      { name: 'Reporters Added', value: `${reporterCount - (targetData.reporterIds?.length || 0)}`, inline: true },
      { name: 'Total Reporters', value: `**${reporterCount}**`, inline: true },
      { name: 'Attachments Added', value: `${attachments.length}`, inline: true },
      { name: 'Merged By', value: interaction.user.username, inline: true },
    );

  if (existingLinked) {
    embed.addFields({ name: 'Previous Issue', value: `\`${existingLinked.id}\` was marked as merged` });
  }

  embed.setFooter({ text: `Target Issue ID: ${targetId}` }).setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

/**
 * Bulk-scrape all posts in a feedback forum — triage each, deduplicate, create/merge issues.
 */
async function executeScrape(interaction) {
  const forumChannel = interaction.options.getChannel('forum')
    || interaction.guild.channels.cache.find(ch => ch.type === ChannelType.GuildForum && ch.name.toLowerCase().includes('feedback'));

  if (!forumChannel || forumChannel.type !== ChannelType.GuildForum) {
    return interaction.reply({
      content: 'Could not find a feedback forum channel. Use the `forum` option to specify one.',
      ephemeral: true,
    });
  }

  const includeArchived = interaction.options.getBoolean('include-archived') ?? false;
  const maxPosts = interaction.options.getInteger('limit') || 50;

  await interaction.deferReply();

  // --- Fetch all threads from the forum ---
  const threads = [];

  // Active threads
  try {
    const active = await forumChannel.threads.fetchActive();
    threads.push(...active.threads.values());
  } catch (err) {
    console.error('Failed to fetch active threads:', err.message);
  }

  // Archived threads (if requested)
  if (includeArchived) {
    try {
      let hasMore = true;
      let beforeTimestamp;
      while (hasMore && threads.length < maxPosts + 50) {
        const archived = await forumChannel.threads.fetchArchived({
          limit: 100,
          ...(beforeTimestamp && { before: beforeTimestamp }),
        });
        threads.push(...archived.threads.values());
        hasMore = archived.hasMore;
        if (archived.threads.size > 0) {
          const oldest = [...archived.threads.values()].pop();
          beforeTimestamp = oldest.archiveTimestamp;
        } else {
          hasMore = false;
        }
      }
    } catch (err) {
      console.error('Failed to fetch archived threads:', err.message);
    }
  }

  if (threads.length === 0) {
    return interaction.editReply(`No posts found in ${forumChannel}.`);
  }

  // Sort by creation date (oldest first) so duplicate detection builds up naturally
  threads.sort((a, b) => a.createdTimestamp - b.createdTimestamp);

  // --- Filter out already-scraped threads ---
  // Page through all issues with threadIds to know which posts are already linked
  const allIssuesWithThread = await firestore.getAllIssuesWithThreadId();
  const scrapedThreadIds = new Set(
    allIssuesWithThread.map(i => i.threadId)
  );

  const newThreads = threads.filter(t => !scrapedThreadIds.has(t.id));
  const alreadyScrapedCount = threads.length - newThreads.length;

  // Cap to limit
  const toProcess = newThreads.slice(0, maxPosts);

  // --- Progress embed ---
  const stats = { created: 0, merged: 0, updated: 0, skipped: 0, alreadyScraped: alreadyScrapedCount, errored: 0, total: toProcess.length };
  const results = []; // { thread, outcome, issueId, summary }

  const progressEmbed = () => {
    const processed = stats.created + stats.merged + stats.updated + stats.skipped + stats.errored;
    const pct = stats.total > 0 ? Math.round((processed / stats.total) * 100) : 100;
    const bar = buildProgressBar(pct);

    return new EmbedBuilder()
      .setTitle('Scraping Feedback Forum...')
      .setColor(0x5865f2)
      .setDescription(
        `Processing **${forumChannel.name}** — ${processed}/${stats.total} new posts\n${bar} ${pct}%` +
        (stats.alreadyScraped > 0 ? `\n_${stats.alreadyScraped} already-scraped post${stats.alreadyScraped !== 1 ? 's' : ''} skipped_` : '')
      )
      .addFields(
        { name: 'New Issues', value: `${stats.created}`, inline: true },
        { name: 'Merged', value: `${stats.merged}`, inline: true },
        { name: 'Updated', value: `${stats.updated}`, inline: true },
        { name: 'Skipped', value: `${stats.skipped}`, inline: true },
        { name: 'Errors', value: `${stats.errored}`, inline: true },
      )
      .setTimestamp();
  };

  await interaction.editReply({ embeds: [progressEmbed()] });

  // Update progress every 5 posts
  let lastUpdate = 0;
  const maybeUpdateProgress = async () => {
    const processed = stats.created + stats.merged + stats.updated + stats.skipped + stats.errored;
    if (processed - lastUpdate >= 5 || processed === stats.total) {
      lastUpdate = processed;
      try {
        await interaction.editReply({ embeds: [progressEmbed()] });
      } catch { /* interaction may have expired */ }
    }
  };

  // --- Process each thread ---
  for (const thread of toProcess) {
    try {
      const result = await processOneThread(interaction.guild, thread, forumChannel);
      results.push({ thread, outcome: result.outcome, issueId: result.issueId, summary: result.summary });
      stats[result.outcome]++;
    } catch (err) {
      console.error(`Scrape error on thread ${thread.id} (${thread.name}):`, err.message);
      results.push({ thread, outcome: 'errored', summary: err.message });
      stats.errored++;
    }
    await maybeUpdateProgress();
  }

  // --- Final summary ---
  const summaryEmbed = new EmbedBuilder()
    .setTitle('Feedback Scrape Complete')
    .setColor(stats.errored > 0 ? 0xffa500 : 0x2ecc71)
    .setDescription(
      `Processed **${stats.total}** new posts from **#${forumChannel.name}**` +
      (stats.alreadyScraped > 0 ? ` (${stats.alreadyScraped} already scraped)` : '')
    )
    .addFields(
      { name: 'New Issues Created', value: `${stats.created}`, inline: true },
      { name: 'Merged into Existing', value: `${stats.merged}`, inline: true },
      { name: 'Already Scraped', value: `${stats.alreadyScraped}`, inline: true },
      { name: 'Skipped (empty)', value: `${stats.skipped}`, inline: true },
      { name: 'Errors', value: `${stats.errored}`, inline: true },
    )
    .setTimestamp();

  // Add breakdown of created/merged issues (up to 15)
  const noteworthy = results.filter(r => r.outcome === 'created' || r.outcome === 'merged');
  if (noteworthy.length > 0) {
    const lines = noteworthy.slice(0, 15).map(r => {
      const icon = r.outcome === 'created' ? '🆕' : '🔀';
      const id = r.issueId ? ` \`${r.issueId}\`` : '';
      return `${icon} **${r.thread.name.slice(0, 40)}**${id} — ${(r.summary || 'No summary').slice(0, 80)}`;
    });
    if (noteworthy.length > 15) lines.push(`_...and ${noteworthy.length - 15} more_`);
    summaryEmbed.addFields({ name: 'Issue Breakdown', value: lines.join('\n').slice(0, 1024) });
  }

  // Show errored threads if any
  const errored = results.filter(r => r.outcome === 'errored');
  if (errored.length > 0) {
    const lines = errored.slice(0, 10).map(r =>
      `**${r.thread.name.slice(0, 30)}** — ${(r.summary || 'Unknown error').slice(0, 60)}`
    );
    summaryEmbed.addFields({ name: 'Errors', value: lines.join('\n').slice(0, 1024) });
  }

  await interaction.editReply({ embeds: [summaryEmbed] });
}

function contextEntries(messages, starter, title) {
  const entries = messages
    .filter(msg => !msg.author.bot && msg.content?.trim())
    .map(msg => ({
      text: `${msg.author.username}: ${msg.content.trim()}`,
      sourceMessageId: msg.id,
      addedAt: msg.createdAt.toISOString(),
    }));
  if (starter) {
    entries.unshift({
      text: `[Feedback post "${title}"]: ${starter.content?.trim() || ''}`,
      sourceMessageId: starter.id,
      addedAt: starter.createdAt.toISOString(),
    });
  }
  return entries;
}

async function processOneThread(guild, thread, forumChannel, source = 'feedback-scrape') {
  const { messages, starterMessage, reporters } = await scrapeThread(thread);
  const bulk = source === 'feedback-scrape';
  if (!starterMessage || (bulk && !starterMessage.content?.trim() && !messages.length)) {
    return { outcome: 'skipped', summary: 'Empty thread' };
  }
  const fullText = buildFullText(thread.name, starterMessage, messages);
  if (bulk && fullText.length < 20) return { outcome: 'skipped', summary: 'Too short' };

  const linked = await firestore.getIssueByThreadId(thread.id);
  const classification = linked ? null : await classifyIssue(fullText);
  const match = linked ? null : await findMatchingIssue(classification, fullText);
  const existing = linked || match?.issue;
  if (existing) {
    const issue = await firestore.importForumContext(existing.id, {
      threadId: thread.id,
      reporters,
      entries: contextEntries(messages, linked ? null : starterMessage, thread.name),
    });
    if (!issue) throw new Error('The linked issue is no longer available.');
    const reporterCount = issue.reporterIds.length;
    await refreshTriageEmbed(guild, issue, existing.id, reporterCount);
    const similarity = match ? Math.round(match.score * 100) : null;
    return {
      outcome: linked ? 'updated' : 'merged',
      issueId: existing.id,
      summary: linked ? issue.summary : `${similarity}% match → ${(issue.summary || 'Untitled').slice(0, 60)}`,
      issue, classification, similarity, reporterCount, contextCount: issue.threadContext?.length || 0,
    };
  }

  const attachments = [starterMessage, ...messages].flatMap(msg => collectAttachments(msg.attachments));
  const tags = new Map((forumChannel.availableTags || []).map(tag => [tag.id, tag.name]));
  const issueData = {
    source,
    threadId: thread.id,
    channelId: thread.parentId,
    guildId: guild.id,
    messageId: starterMessage.id,
    reporterId: thread.ownerId,
    reporterName: reporters.find(r => r.id === thread.ownerId)?.name || reporters[0]?.name || 'unknown',
    reporterIds: reporters.map(r => ({ ...r, addedAt: new Date().toISOString() })),
    text: fullText,
    forumTags: (thread.appliedTags || []).map(id => tags.get(id) || 'unknown'),
    priority: classification.priority,
    category: classification.category,
    summary: classification.summary,
    reasoning: classification.reasoning,
    attachments: attachments.length ? attachments : null,
  };
  if (classification.raw) issueData.rawAiResponse = classification.raw;
  const replies = contextEntries(messages);
  if (replies.length) issueData.threadContext = replies;

  const issueId = await firestore.saveIssue(issueData);
  const savedIssue = await firestore.getIssueById(issueId);
  await postIssueEmbed(guild, savedIssue, issueId);
  return {
    outcome: 'created', issueId, summary: classification.summary, classification,
    reporterCount: reporters.length, contextCount: replies.length,
  };
}

/**
 * Reorganize — AI-scan all open issues for duplicate clusters and merge them.
 */
async function executeReorganize(interaction) {
  await interaction.deferReply();

  // Fetch all open issues
  const openIssues = await firestore.getOpenIssues(100);
  if (openIssues.length < 2) {
    return interaction.editReply('Not enough open issues to check for duplicates.');
  }

  await interaction.editReply({
    embeds: [new EmbedBuilder()
      .setTitle('Reorganizing Issues...')
      .setColor(0x5865f2)
      .setDescription(`Scanning **${openIssues.length}** open issues for duplicates using AI...`)
      .setTimestamp()],
  });

  // AI-powered batch duplicate detection
  const clusters = await findDuplicateClustersAI(openIssues);

  if (clusters.length === 0) {
    return interaction.editReply({
      embeds: [new EmbedBuilder()
        .setTitle('No Duplicates Found')
        .setColor(0x2ecc71)
        .setDescription(`Scanned **${openIssues.length}** open issues — no duplicates detected.`)
        .setTimestamp()],
    });
  }

  let totalMerged = 0;
  const mergeResults = [];
  for (const cluster of clusters) {
    const { target, sources, error } = await mergeIssues(admin.firestore(), {
      targetId: cluster.canonical.id,
      sourceIds: cluster.duplicates.map(issue => issue.id),
      user: interaction.user,
      guildId: interaction.guildId || interaction.guild?.id,
      reason: `Reorganize: ${cluster.reason}`,
      automatic: true,
    });
    if (error) continue;
    totalMerged += sources.length;
    const reporterCount = target.reporterIds.length;
    await refreshTriageEmbed(interaction.guild, target, target.id, reporterCount);
    mergeResults.push({ target, sources, reason: cluster.reason, reporterCount });
  }

  // Build summary embed
  const embed = new EmbedBuilder()
    .setTitle('Reorganization Complete')
    .setColor(0x2ecc71)
    .setDescription(
      `Scanned **${openIssues.length}** open issues.\n` +
      `Found **${clusters.length}** duplicate group${clusters.length !== 1 ? 's' : ''} — merged **${totalMerged}** issue${totalMerged !== 1 ? 's' : ''}.`
    )
    .setTimestamp();

  let shown = 0;
  for (const { target, sources, reporterCount, reason } of mergeResults.slice(0, 10)) {
    const mergedList = sources.map(issue =>
      `\`${issue.id.slice(0, 8)}…\` ${(issue.summary || issue.id).slice(0, 50)}`
    ).join('\n');

    const group = {
      name: `\`${target.id.slice(0, 8)}…\` ${(target.summary || target.id).slice(0, 50)} (${reporterCount} reporters)`,
      value: `**Merged in:**\n${mergedList}\n*${reason}*`.slice(0, 1024),
    };
    if (embed.length + group.name.length + group.value.length > 5800) break;
    embed.addFields(group);
    shown++;
  }

  if (mergeResults.length > shown) {
    embed.addFields({ name: '...', value: `_and ${mergeResults.length - shown} more groups_` });
  }

  embed.setFooter({ text: `Reorganized by ${interaction.user.username}` });

  return interaction.editReply({ embeds: [embed] });
}

function buildProgressBar(pct) {
  const filled = Math.round(pct / 5);
  const empty = 20 - filled;
  return '`' + '█'.repeat(filled) + '░'.repeat(empty) + '`';
}

function replyUpdated(interaction, { issue, reporterCount, contextCount }) {
  const embed = new EmbedBuilder()
    .setColor(priorityColor(issue.priority))
    .setTitle('Issue Updated')
    .setDescription(
      `This post is already linked to issue \`${issue.id}\`.\n\n` +
      `I've refreshed the context and reporter list.`
    )
    .addFields(
      { name: 'Summary', value: issue.summary || 'N/A' },
      { name: 'Priority', value: issue.priority || 'unclassified', inline: true },
      { name: 'Status', value: (issue.status || 'open').toUpperCase(), inline: true },
      { name: 'Reporters', value: `**${reporterCount}** unique user${reporterCount !== 1 ? 's' : ''}`, inline: true },
      { name: 'Context Entries', value: `${contextCount}`, inline: true },
    )
    .setFooter({ text: `Issue ID: ${issue.id}` })
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

function replyMerged(interaction, { issue: existing, classification, similarity, reporterCount, contextCount }) {
  const embed = new EmbedBuilder()
    .setColor(0xffa500)
    .setTitle('Duplicate Found — Merged')
    .setDescription(
      `This feedback matches an existing issue. I've merged the context and linked this thread.\n\n` +
      `Future messages here will automatically update the issue.`
    )
    .addFields(
      { name: 'This Post', value: classification.summary, inline: false },
      { name: 'Existing Issue', value: existing.summary || 'No summary', inline: false },
      { name: 'Match', value: `${similarity}%`, inline: true },
      { name: 'Priority', value: existing.priority || 'unclassified', inline: true },
      { name: 'Reporters', value: `**${reporterCount}** unique user${reporterCount !== 1 ? 's' : ''}`, inline: true },
      { name: 'Context Entries', value: `${contextCount}`, inline: true },
    )
    .setFooter({ text: `Existing Issue ID: ${existing.id}` })
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

async function replyCreated(interaction, { issueId, classification, reporterCount, contextCount }) {
  const embed = new EmbedBuilder()
    .setColor(priorityColor(classification.priority))
    .setTitle('Issue Created from Feedback')
    .setDescription(
      `I've triaged this forum post into a new issue.\n\n` +
      `Future messages in this thread will automatically update the issue.`
    )
    .addFields(
      { name: 'Summary', value: classification.summary },
      { name: 'Priority', value: classification.priority, inline: true },
      { name: 'Category', value: (classification.category || 'other').replace(/_/g, ' '), inline: true },
      { name: 'Reporters', value: `**${reporterCount}** unique user${reporterCount !== 1 ? 's' : ''}`, inline: true },
      { name: 'Context Entries', value: `${contextCount}`, inline: true },
    )
    .setFooter({ text: `Issue ID: ${issueId}` })
    .setTimestamp();

  if (classification.follow_up) {
    embed.addFields({ name: 'Follow-up', value: classification.follow_up });
  }

  await interaction.editReply({ embeds: [embed] });

  // Post follow-up question if AI generated one
  if (classification.follow_up) {
    await interaction.channel.send(classification.follow_up);
  }
}

// --- Helpers ---

async function scrapeThread(thread) {
  const allMessages = await fetchChannelMessages(thread);
  let starterMessage = null;
  try {
    starterMessage = await thread.fetchStarterMessage() || allMessages[0] || null;
  } catch {
    // Fall back to first message
    starterMessage = allMessages[0] || null;
  }

  // Collect unique reporters (non-bot users who posted)
  const reporterMap = new Map();
  for (const msg of allMessages) {
    if (msg.author.bot) continue;
    if (!reporterMap.has(msg.author.id)) {
      reporterMap.set(msg.author.id, { id: msg.author.id, name: msg.author.username });
    }
  }
  if (starterMessage && !starterMessage.author.bot && !reporterMap.has(starterMessage.author.id)) {
    reporterMap.set(starterMessage.author.id, { id: starterMessage.author.id, name: starterMessage.author.username });
  }

  // Exclude the starter from follow-up messages
  const followUpMessages = starterMessage
    ? allMessages.filter(m => m.id !== starterMessage.id)
    : allMessages;

  return {
    messages: followUpMessages,
    starterMessage,
    reporters: [...reporterMap.values()],
  };
}

function buildFullText(threadTitle, starterMessage, followUpMessages) {
  let text = `${threadTitle}\n\n${starterMessage.content || ''}`;

  const humanFollowUps = followUpMessages.filter(m => !m.author.bot && m.content?.trim());
  if (humanFollowUps.length > 0) {
    text += '\n\n--- Additional context from thread ---\n';
    text += humanFollowUps.map(m => `${m.author.username}: ${m.content.trim()}`).join('\n');
  }

  return text.trim();
}

function refreshTriageEmbed(guild, issue, issueId, reporterCount) {
  return refreshTriageEmbedForIssue(guild, issue, issueId, {
    field: {
      name: 'Affected Users',
      value: `**${reporterCount}** unique reporter${reporterCount !== 1 ? 's' : ''}`,
      inline: true,
    },
  });
}

async function autocomplete(interaction) {
  const focused = interaction.options.getFocused().toLowerCase();
  try {
    const db = admin.firestore();
    const snapshot = await db.collection('issues')
      .where('status', 'in', ['open', 'acknowledged', 'escalated'])
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get();

    const filtered = snapshot.docs
      .filter(doc => {
        const d = doc.data();
        return doc.id.toLowerCase().includes(focused) || (d.summary || '').toLowerCase().includes(focused);
      })
      .slice(0, 25)
      .map(doc => {
        const d = doc.data();
        const reporters = (d.reporterIds || []).length;
        return {
          name: `${doc.id.slice(0, 8)}… | ${d.priority || '?'} | ${reporters} reporter${reporters !== 1 ? 's' : ''} | ${(d.summary || 'Untitled').slice(0, 50)}`,
          value: doc.id,
        };
      });
    await interaction.respond(filtered);
  } catch {
    await interaction.respond([]);
  }
}

module.exports = { data: commandData, requiresFirebase: true, requiresOpenRouter: ['run', 'scrape', 'reorganize'], execute, autocomplete };
