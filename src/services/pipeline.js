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

async function handleMentionType(message, text, classification) {
  if (classification.mentionType === 'chatter') return true;

  if (classification.mentionType === 'question_to_bot') {
    await message.reply({
      content: "I do bug triage for poke.com — if you have a bug or suggestion, describe it and I'll log it. Try `/help` for commands.",
      allowedMentions: { repliedUser: false },
    });
    return true;
  }

  const relatedId = classification.evidence?.related_issues?.[0];
  if (classification.mentionType !== 'followup_on_existing' || !relatedId) return false;
  const linked = await appendToExisting(relatedId, `[From mention by ${message.author.username}]: ${text}`);
  if (!linked) return false;
  await message.reply({
    content: `Linked to existing issue \`${relatedId}\`. Adding your note as context.`,
    allowedMentions: { repliedUser: false },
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
  const classification = await classifyReport(text, attachments, { ...context, guild: message.guild }, opts);

  if (!opts.force) {
    if (opts.trigger === 'mention' && await handleMentionType(message, text, classification)) return null;
    const match = await findMatchingIssue(classification, text);
    if (match) {
      const linked = await appendToExisting(
        match.issue.id, `[Duplicate report by ${message.author.username}]: ${message.content}`,
      );
      if (linked) {
        await handleDuplicate(message, classification, match);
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
    .setTitle(`${classification.priority.toUpperCase()} — ${classification.category.replace(/_/g, ' ')}`)
    .setDescription(classification.summary.slice(0, 4096))
    .setFooter({ text: `Issue ID: ${issueId}` });

  if (classification.follow_up) {
    const thread = message.channel.isThread?.() ? message.channel : await message.startThread({
      name: `${classification.category.replace(/_/g, ' ')}: ${classification.summary}`.slice(0, 100),
      autoArchiveDuration: 1440,
    });

    await firestore.updateIssueThreadId(issueId, thread.id);

    ackEmbed.addFields({ name: 'Follow-up', value: classification.follow_up.slice(0, 1024) });
    await thread.send({ embeds: [ackEmbed] });
    await thread.send({
      content: `<@${message.author.id}> ${classification.follow_up}`.slice(0, 2000),
      allowedMentions: { users: [message.author.id] },
    });
  } else {
    await message.reply({ embeds: [ackEmbed] });
  }
}

async function handleDuplicate(message, classification, match) {
  const existingIssue = match.issue;
  const similarity = Math.round(match.score * 100);

  // Build duplicate notification embed
  const embed = new EmbedBuilder()
    .setTitle('🔁 Possible Duplicate Detected')
    .setColor(0xffa500)
    .setDescription('This looks similar to an existing issue.')
    .addFields(
      { name: 'Your Report', value: classification.summary.slice(0, 1024), inline: false },
      { name: 'Existing Issue', value: (existingIssue.summary || 'No summary').slice(0, 1024), inline: false },
      { name: 'Match Confidence', value: `${similarity}%`, inline: true },
      { name: 'Status', value: existingIssue.status || 'open', inline: true },
      { name: 'Priority', value: existingIssue.priority || 'unknown', inline: true },
    )
    .setFooter({ text: `Existing Issue ID: ${existingIssue.id}` })
    .setTimestamp();

  // Add buttons so the user can override if it's NOT a duplicate
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`dupe_confirm_${existingIssue.id}_${message.id}`)
      .setLabel('Yes, same issue')
      .setEmoji('✅')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`dupe_new_${message.id}`)
      .setLabel('No, create new issue')
      .setEmoji('🆕')
      .setStyle(ButtonStyle.Primary),
  );

  await message.reply({ embeds: [embed], components: [row] });
}

module.exports = { processIssue, processIssueForced };
