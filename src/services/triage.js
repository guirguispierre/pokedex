const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const cron = require('node-cron');
const { getConfig, getOwnerId } = require('../config/config');
const firestore = require('./firestore');

const PRIORITY_COLORS = {
  critical: 0xff0000,
  high: 0xff8c00,
  medium: 0xffd700,
  low: 0x00cc00,
  unclassified: 0x808080,
};

function priorityColor(priority) {
  return PRIORITY_COLORS[priority] ?? PRIORITY_COLORS.unclassified;
}

function isTriageEnabled() {
  return process.env.POKEDEX_DISABLE_TRIAGE !== 'true' && getConfig('triage_enabled') !== false;
}

const BUTTONS = {
  ack: { label: 'Acknowledged', emoji: '👀', style: ButtonStyle.Primary },
  fix: { label: 'Fixed', emoji: '✅', style: ButtonStyle.Success },
  wontfix: { label: "Won't Fix", emoji: '🚫', style: ButtonStyle.Secondary },
  escalate: { label: 'Escalate', emoji: '🔺', style: ButtonStyle.Danger },
  delete: { label: 'Delete', emoji: '🗑️', style: ButtonStyle.Danger },
  gather: { label: 'Gather Context', emoji: '💬', style: ButtonStyle.Secondary },
};
const STATUS_ACTIONS = ['ack', 'fix', 'wontfix', 'escalate'];

function buttonRow(prefix, id, actions) {
  const buttons = actions.map(action => {
    const { label, emoji, style } = BUTTONS[action];
    return new ButtonBuilder()
      .setCustomId(`${prefix}_${action}_${id}`)
      .setLabel(label)
      .setEmoji(emoji)
      .setStyle(style);
  });
  return new ActionRowBuilder().addComponents(buttons);
}

function buildTriageButtons(issueId) {
  return [
    buttonRow('triage', issueId, STATUS_ACTIONS),
    buttonRow('triage', issueId, ['delete', 'gather']),
  ];
}

function buildFeedbackThemeButtons(issueId, themeIndex) {
  return buttonRow(issueId ? 'triage' : 'fb', issueId || themeIndex, [...STATUS_ACTIONS, 'delete']);
}

function buildIssueEmbed(issue, issueId, { usedFallback = false } = {}) {
  const isSelf = issue?.target === 'pokedex_bot';
  const priority = issue.priority || 'unclassified';
  const color = isSelf ? 0x8b5cf6 : priorityColor(priority);
  const selfPrefix = isSelf ? (usedFallback ? '[Pokedex self → fallback] ' : '[Pokedex self] ') : '';
  // isFinite excludes NaN/Infinity/string — only real ticket numbers get the prefix.
  const hasNumber = Number.isFinite(issue.number);
  const numberPrefix = hasNumber ? `#${issue.number} — ` : '';

  const hasOriginalMessageLink = issue.guildId
    && issue.channelId
    && issue.messageId
    && issue.channelId !== 'mcp'
    && !String(issue.messageId).startsWith('mcp-');
  const messageLink = hasOriginalMessageLink
    ? `https://discord.com/channels/${issue.guildId}/${issue.channelId}/${issue.messageId}`
    : null;

  const embed = new EmbedBuilder()
    .setTitle(`${numberPrefix}${selfPrefix}${issue.summary || '(no summary)'}`.slice(0, 256))
    .setColor(color)
    .addFields(
      { name: 'Priority', value: priority, inline: true },
      { name: 'Category', value: issue.category?.replace(/_/g, ' ') || 'other', inline: true },
      { name: 'Reporter', value: issue.reporterName || 'unknown', inline: true },
      { name: 'Reasoning', value: (issue.reasoning || '(no reasoning provided)').slice(0, 1024) },
    )
    .setFooter({ text: hasNumber ? `Ticket #${issue.number} | Issue ID: ${issueId}` : `Issue ID: ${issueId}` })
    .setTimestamp();

  if (issue.assigneeName) {
    embed.addFields({ name: 'Assigned To', value: issue.assigneeName, inline: true });
  }

  if (messageLink) {
    embed.addFields({ name: 'Original Message', value: `[Jump to message](${messageLink})` });
  } else if (issue.source === 'mcp') {
    embed.addFields({ name: 'Source', value: 'MCP Agent' });
  }

  // Attach first image as embed image
  if (issue.attachments?.length > 0) {
    const firstImage = issue.attachments.find(a => a.isImage);
    if (firstImage) {
      embed.setImage(firstImage.url);
    }

    // List all attachments
    const attLinks = issue.attachments.map(a => {
      const icon = a.isImage ? '🖼️' : '📎';
      const size = a.size ? ` (${Math.round(a.size / 1024)}KB)` : '';
      return `${icon} [${a.name}](${a.url})${size}`;
    });
    embed.addFields({ name: 'Attachments', value: attLinks.join('\n').slice(0, 1024) });
  }

  if (issue.contextComplete === true) {
    embed.addFields({ name: '✅ Context Complete', value: 'Enough info for a developer to investigate' });
  } else if (issue.source === 'forum') {
    embed.addFields({ name: '⏳ Gathering Context', value: 'Pokedex is talking to the reporter' });
  }

  if (Array.isArray(issue.additionalContext) && issue.additionalContext.length > 0) {
    // Defensive: drop null/undefined entries (Firestore round-trips can leave holes).
    const entries = issue.additionalContext.filter(e => e && typeof e === 'object');
    if (entries.length > 0) {
      // Show most recent first so the latest addition is always at the top.
      const lines = [...entries].reverse().map(entry => {
        const who = entry.authorName ? `**${entry.authorName}**` : '_someone_';
        const text = String(entry.text || '').trim();
        return `${who}: ${text}`;
      });
      let value = lines.join('\n');
      if (value.length > 1024) value = `${value.slice(0, 1021)}…`;
      embed.addFields({ name: '📝 Additional Context', value });
    }
  }

  return embed;
}

function findTriageChannel(guild, target = 'poke_product') {
  const engName = getConfig('triage_channel') || 'eng-triage';
  const selfName = getConfig('pokedex_self_channel') || 'pokedex-testing';

  if (target === 'pokedex_bot') {
    const selfChan = guild?.channels?.cache?.find?.(c => c.name === selfName && c.isTextBased?.());
    if (selfChan) return selfChan;
  }
  return guild?.channels?.cache?.find?.(c => c.name === engName && c.isTextBased?.()) || null;
}

async function postIssueEmbed(guild, issue, issueId) {
  if (!isTriageEnabled()) return null;

  const outputMode = getConfig('output_mode');
  if (outputMode === 'summary') return null;

  const target = issue.target || 'poke_product';
  const selfName = getConfig('pokedex_self_channel') || 'pokedex-testing';
  const channel = findTriageChannel(guild, target);
  if (!channel) {
    console.error(`Triage channel "${getConfig('triage_channel')}" not found`);
    return null;
  }

  // Detect if we fell back from the pokedex-self channel to eng-triage.
  const usedFallback = target === 'pokedex_bot' && channel.name !== selfName;

  const embed = buildIssueEmbed(issue, issueId, { usedFallback });

  // Build owner mention for high/critical pokedex_bot issues.
  const ownerId = getOwnerId();
  const mentionLine = (target === 'pokedex_bot' && ['critical', 'high'].includes(issue.priority) && ownerId)
    ? `<@${ownerId}>`
    : '';

  const buttons = buildTriageButtons(issueId);
  const msg = await channel.send({
    content: mentionLine || undefined,
    embeds: [embed],
    components: buttons,
    allowedMentions: ownerId ? { users: [ownerId] } : undefined,
  });

  // A failed metadata write must not cause callers to send the same embed twice.
  try {
    await firestore.updateIssueFields(issueId, { triageMessageId: msg.id, triageChannelId: channel.id });
  } catch (err) {
    console.error(`Issue ${issueId} posted to ${channel.id}/${msg.id}, but saving its location failed:`, err.message);
  }

  return msg.id;
}

function buildDigestEmbed(issues) {
  const grouped = {};
  for (const issue of issues) {
    const key = issue.priority;
    if (!grouped[key]) grouped[key] = [];
    grouped[key].push(issue);
  }

  const embed = new EmbedBuilder()
    .setTitle('Issue Digest')
    .setColor(0x5865f2)
    .setTimestamp();

  const priorityOrder = ['critical', 'high', 'medium', 'low', 'unclassified'];
  for (const priority of priorityOrder) {
    const items = grouped[priority];
    if (!items || items.length === 0) continue;

    const lines = items.map(i => {
      const link = `https://discord.com/channels/${i.guildId}/${i.channelId}/${i.messageId}`;
      return `• [${i.category}] ${i.summary} ([link](${link}))`;
    });
    embed.addFields({ name: `${priority.toUpperCase()} (${items.length})`, value: lines.join('\n').slice(0, 1024) });
  }

  if (issues.length === 0) {
    embed.setDescription('No new issues since last digest.');
  }

  return embed;
}

async function postDigest(guild) {
  const channel = findTriageChannel(guild);
  if (!channel) return;

  const interval = getConfig('summary_interval');
  const since = new Date();
  if (interval === 'weekly') {
    since.setDate(since.getDate() - 7);
  } else {
    since.setDate(since.getDate() - 1);
  }

  const issues = await firestore.getIssuesSince(since);
  const embed = buildDigestEmbed(issues);
  await channel.send({ embeds: [embed] });
}

function startDigestScheduler(guild) {
  if (!isTriageEnabled()) return null;

  const outputMode = getConfig('output_mode');
  if (outputMode !== 'summary' && outputMode !== 'both') return null;

  const interval = getConfig('summary_interval');
  const cronExpr = interval === 'weekly' ? '0 9 * * 1' : '0 9 * * *';

  return cron.schedule(cronExpr, () => {
    postDigest(guild).catch(err => console.error('Digest failed:', err));
  }, { timezone: 'UTC' });
}

module.exports = {
  priorityColor, postIssueEmbed, startDigestScheduler, findTriageChannel,
  buildIssueEmbed, buildTriageButtons, buildFeedbackThemeButtons, isTriageEnabled,
};
