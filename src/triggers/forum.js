const { EmbedBuilder } = require('discord.js');
const firestore = require('../services/firestore');
const { postIssueEmbed } = require('../services/triage');
const { refreshTriageEmbedForIssue } = require('../services/addContext');
const context = require('../services/contextEvaluator');
const {
  collectAttachments, classifyReport, classificationFields, findMatchingIssue, recordCapabilityGap,
} = require('../services/issueIntake');
const { applyThreadEvaluation, isFeedbackThread, runForumStarter } = require('./thread');
const { getStarterMessage } = require('../utils/getStarterMessage');

async function evaluateStarter(starterMessage, issue, mergedReport) {
  try {
    const history = context.buildConversationHistory([starterMessage], issue);
    const evaluation = await context.evaluateContext(mergedReport || issue, history);
    await applyThreadEvaluation(starterMessage, issue, evaluation);
  } catch (err) {
    console.error('Context evaluator failed for issue', issue.id, err);
  }
}

async function notifyMerge(thread, issue) {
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
    .setDescription("I've added your feedback to a similar issue.")
    .setTimestamp();
  await thread.send({ embeds: [embed] });
}

async function handleForumPost(thread) {
  if (!isFeedbackThread(thread)) return;
  return runForumStarter(thread.id, () => processForumPost(thread));
}

async function processForumPost(thread) {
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
  const forumTags = (thread.appliedTags || []).map(id => tags.find(t => t.id === id)?.name).filter(Boolean);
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
      await notifyMerge(thread, merged).catch(err => console.error('Merge notification failed:', err.message));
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
