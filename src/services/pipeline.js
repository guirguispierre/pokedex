const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const firestore = require('./firestore');
const triage = require('./triage');
const { getConfig } = require('../config/config');
const {
  collectAttachments, classifyReport, classificationFields, findMatchingIssue, recordCapabilityGap,
} = require('./issueIntake');

async function appendToExisting(issueId, text) {
  try {
    return await firestore.appendThreadContext(issueId, text);
  } catch (err) {
    console.error(`Could not link report to ${issueId}, filing separately:`, err.message);
    return null;
  }
}

function replyWithHelp(message) {
  const content = firestore.isEnabled()
    ? `Mention me with what happened and what you expected. Leave out passwords and private information.\n` +
      `React with ${getConfig('emoji_trigger')} to report a bug or ${getConfig('suggestion_emoji')} to suggest a change.\n` +
      'Check your reports with `/issue mine`. Use `/help` for more commands.'
    : 'Issue reporting is unavailable on this server. Use `/help` to see the commands.';
  return message.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
}

async function handleMentionType(message, text, classification) {
  if (classification.mentionType === 'chatter') return true;

  if (classification.mentionType === 'question_to_bot') {
    await replyWithHelp(message);
    return true;
  }

  const relatedId = classification.evidence?.related_issues?.[0];
  if (classification.mentionType !== 'followup_on_existing' || !relatedId) return false;
  const linked = await appendToExisting(relatedId, `[From mention by ${message.author.username}]: ${text}`);
  if (!linked) return false;
  await message.reply({
    content: 'I linked your note to an existing issue.',
    allowedMentions: { parse: [], repliedUser: false },
  });
  return true;
}

async function processIssue(message, text, opts = {}) {
  // Even a manual override must not file the same Discord message twice.
  if (await firestore.isDuplicate(message.id)) return null;

  const context = {
    channelId: message.channel.id,
    reporterId: message.author.id,
    reporterName: message.author.username,
  };
  const attachments = collectAttachments(message.attachments);
  const report = { ...context, guild: message.guild, channel: message.channel, messageId: message.id };
  const classification = await classifyReport(text, attachments, report, opts);
  if (opts.trigger === 'suggestion' && classification.priority === 'unclassified') {
    classification.category = 'suggestion';
  }

  if (!opts.force) {
    if (opts.trigger === 'mention' && await handleMentionType(message, text, classification)) return null;
    const match = await findMatchingIssue(classification, text, report);
    if (match) {
      const linked = await appendToExisting(
        match.issue.id, `[Duplicate report by ${message.author.username}]: ${message.content}`,
      );
      if (linked) {
        await handleDuplicate(message);
        return null;
      }
    }
  }

  const issueData = {
    ...context,
    messageId: message.id,
    guildId: message.guild.id,
    text,
    attachments: attachments.length ? attachments : null,
    ...classificationFields(classification),
  };
  if (classification.raw) issueData.rawAiResponse = classification.raw;

  let issueId;
  try {
    issueId = await firestore.saveIssue(issueData);
  } catch (err) {
    if (!opts.force) {
      await message.reply('Failed to save your report. Please try again in a moment.')
        .catch(replyErr => console.error('Failed to notify reporter:', replyErr.message));
    }
    throw err;
  }

  try {
    await triage.postIssueEmbed(message.guild, issueData, issueId);
  } catch (err) {
    console.error(`Could not post saved issue ${issueId} to triage:`, err.message);
  }
  await recordCapabilityGap(classification.capability_gap, issueId, message.guild);

  const ack = getConfig('acknowledge');
  if (!opts.force && (ack === true || ack === 'true')) {
    await acknowledgeIssue(message, classification, issueId)
      .catch(err => console.error(`Could not acknowledge issue ${issueId}:`, err.message));
  }
  return issueId;
}

function processIssueForced(message, text) {
  return processIssue(message, text, { force: true });
}

async function acknowledgeIssue(message, classification, issueId) {
  const color = triage.priorityColor(classification.priority);
  const ackEmbed = new EmbedBuilder()
    .setColor(color)
    .setTitle(classification.priority === 'unclassified'
      ? 'Report saved'
      : `${classification.priority.toUpperCase()} — ${classification.category.replace(/_/g, ' ')}`)
    .setDescription(classification.summary.slice(0, 4096));

  if (classification.follow_up) {
    const thread = message.channel.isThread?.() ? message.channel : await message.startThread({
      name: `${classification.category.replace(/_/g, ' ')}: ${classification.summary}`.slice(0, 100),
      autoArchiveDuration: 1440,
    });

    await firestore.updateIssueThreadId(issueId, thread.id);

    await thread.send({
      embeds: [ackEmbed],
      content: `<@${message.author.id}> ${classification.follow_up}`.slice(0, 2000),
      allowedMentions: { parse: [], users: [message.author.id] },
    });
  } else {
    await message.reply({ embeds: [ackEmbed] });
  }
}

async function handleDuplicate(message) {
  // Keep internal issue IDs, summaries and reporter details out of public replies and button IDs.
  const embed = new EmbedBuilder()
    .setTitle('Report linked')
    .setColor(0xffa500)
    .setDescription('I added your message to a similar report. If this is a different problem, you can also file it separately.')
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`dupe_confirm_${message.id}`)
      .setLabel('Keep linked')
      .setEmoji('✅')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`dupe_new_${message.id}`)
      .setLabel('File separately')
      .setEmoji('🆕')
      .setStyle(ButtonStyle.Primary),
  );

  await message.reply({ embeds: [embed], components: [row], allowedMentions: { parse: [], repliedUser: false } });
}

module.exports = { processIssue, processIssueForced, replyWithHelp };
