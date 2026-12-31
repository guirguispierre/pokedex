const { ChannelType, EmbedBuilder } = require('discord.js');
const { getConfig } = require('../config/config');
const firestore = require('../services/firestore');
const { postIssueEmbed } = require('../services/triage');
const { refreshTriageEmbedForIssue } = require('../services/addContext');
const { evaluateContext, buildConversationHistory, processConversationResponse } = require('../services/contextEvaluator');
const {
  collectAttachments, classifyReport, classificationFields, findMatchingIssue, recordCapabilityGap,
} = require('../services/issueIntake');
const { canBotReplyInThread } = require('./thread');
const { getStarterMessage } = require('../utils/getStarterMessage');

async function evaluateStarter(starterMessage, issue, report = issue) {
  try {
    const history = buildConversationHistory([starterMessage], issue);
    const evaluation = await evaluateContext(report, history);
    await processConversationResponse(starterMessage, issue, issue.id, evaluation, {
      canReply: () => canBotReplyInThread(starterMessage.channel.id),
    });
  } catch (err) {
    console.error('Context evaluator failed for issue', issue.id, err);
  }
}

async function notifyMerge(thread, match, issue) {
  const reporterCount = (issue.reporterIds || []).length;
  await refreshTriageEmbedForIssue(thread.guild, issue, issue.id, {
    field: {
      name: 'Affected Users',
      value: `**${reporterCount}** unique reporter${reporterCount !== 1 ? 's' : ''}`,
      inline: true,
    },
  });

  const embed = new EmbedBuilder()
    .setColor(0xffa500)
    .setTitle('Linked to Existing Issue')
    .setDescription(
      "This feedback matches an existing issue. I've added your report as additional context.\n\n" +
      'Future messages here will automatically update the issue.'
    )
    .addFields({ name: 'Match', value: `${Math.round(match.score * 100)}%`, inline: true })
    .setTimestamp();
  await thread.send({ embeds: [embed] });
}

async function handleForumPost(thread) {
  if (thread.parent?.type !== ChannelType.GuildForum) return;
  const feedbackForum = getConfig('feedback_forum') || 'feedback';
  if (thread.parent.name.toLowerCase() !== feedbackForum.toLowerCase() && thread.parent.id !== feedbackForum) return;

  try {
    await thread.join();
  } catch (err) {
    console.error('Failed to join forum thread:', err.message);
    return;
  }

  const starter = await getStarterMessage(thread);
  const text = starter?.content?.trim();
  if (!text) {
    console.warn(`Forum thread ${thread.id} has no starter text after retries — skipping`);
    return;
  }

  const guild = thread.guild;
  const reporterName = starter.author?.username || 'unknown';
  const reporter = { reporterId: thread.ownerId, reporterName };
  // Claim the thread before classification so follow-ups cannot race the starter.
  const issueId = await firestore.saveIssue({
    source: 'forum',
    threadId: thread.id,
    channelId: thread.parentId,
    guildId: guild.id,
    messageId: starter.id,
    ...reporter,
    text,
    priority: 'unclassified',
    category: 'other',
    summary: text.slice(0, 100),
    reasoning: 'Pending classification',
    initialProcessing: true,
  });

  const tags = thread.parent.availableTags || [];
  const forumTags = (thread.appliedTags || []).map(id => tags.find(t => t.id === id)?.name || 'unknown');
  const attachments = collectAttachments(starter.attachments);
  const report = { ...reporter, guild, channel: thread, channelId: thread.id, messageId: starter.id };
  let classification;
  try {
    classification = await classifyReport(`${thread.name}\n\n${text}`, attachments, report);
  } catch (err) {
    await firestore.updateIssueFields(issueId, { initialProcessing: false, reasoning: 'Classification failed' });
    throw err;
  }

  const match = await findMatchingIssue(classification, text, report, issueId);
  if (match) {
    let merged;
    try {
      merged = await firestore.importForumContext(match.issue.id, {
        threadId: thread.id,
        placeholderId: issueId,
        reporters: [{ id: thread.ownerId, name: reporterName }],
        entries: [{
          sourceMessageId: starter.id,
          text: `[New feedback post "${thread.name}" by ${reporterName}]: ${text}`,
          addedAt: starter.createdAt.toISOString(),
        }],
        attachments,
      });
    } catch (err) {
      console.error('Forum merge failed, keeping new issue:', err.message);
    }

    // After deleting the placeholder, a Discord error must never resurrect it.
    if (merged) {
      await notifyMerge(thread, match, merged).catch(err => console.error('Merge notification failed:', err.message));
      await evaluateStarter(starter, merged, { ...classification, text });
      return;
    }
  }

  await firestore.updateIssueFields(issueId, {
    ...classificationFields(classification),
    forumTags,
    attachments,
    initialProcessing: false,
  });

  await firestore.saveFeedback({
    messageId: starter.id,
    threadId: thread.id,
    threadName: thread.name,
    authorId: thread.ownerId,
    authorName: reporterName,
    content: text,
    summary: classification.summary,
    category: classification.category,
    priority: classification.priority,
    forumTags,
    attachments: attachments.filter(a => a.isImage).map(a => ({ url: a.url, name: a.name })),
  });

  const issue = await firestore.getIssueById(issueId);
  if (!issue) return;
  issue.triageMessageId = await postIssueEmbed(guild, issue, issueId)
    .catch(err => console.error(`Could not post forum issue ${issueId} to triage:`, err.message));
  await recordCapabilityGap(classification.capability_gap, issueId, guild);
  await evaluateStarter(starter, issue);
}

module.exports = { handleForumPost };
