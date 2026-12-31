const { evaluateIssueContext: evaluateContext, classifyIssue, buildTranscript } = require('./openrouter');
const firestore = require('./firestore');
const { buildIssueEmbed, findTriageChannel, postIssueEmbed } = require('./triage');
const { resolveAuthorRole } = require('./authorRole');
const { buildReceipt } = require('./receipt');
const { refreshTriageEmbedForIssue: updateContextBadge, resolveTriageChannel } = require('./addContext');

async function processEvaluation(guild, issue, issueId, evaluation) {
  const updated = { ...issue };
  if (evaluation.reclassify) {
    const additionalInfo = (issue.threadContext || []).map(c => c.text).join('\n');
    const fullContext = `Original report: ${issue.text}\n\nAdditional information:\n${additionalInfo}`;
    const classification = await classifyIssue(fullContext);
    // A provider failure should not overwrite an existing classification.
    if (classification.priority !== 'unclassified') {
      await firestore.updateIssueClassification(issueId, classification);
      const { priority, category, summary, reasoning } = classification;
      const moved = await maybeMoveTriageEmbedAcrossChannels(guild, issue, classification, issueId);
      Object.assign(updated, { priority, category, summary, reasoning }, moved);
    }
  }

  const fields = {};
  if (evaluation.complete && !issue.contextComplete) {
    fields.contextComplete = true;
    fields.contextCompletedAt = new Date().toISOString();
  }
  if (evaluation.triageUpdate) fields.contextUpdate = evaluation.triageUpdate.slice(0, 1024);
  if (Object.keys(fields).length) {
    await firestore.updateIssueFields(issueId, fields);
    Object.assign(updated, fields);
  }
  if (Object.keys(fields).length || evaluation.reclassify) {
    await updateContextBadge(guild, updated, issueId);
  }
  return updated;
}

function buildConversationHistory(messages, issue = {}) {
  const excludedIds = new Set(issue.excludedMessageIds || []);
  const excludedUsers = new Set(issue.excludeModeUserIds || []);
  return messages
    .filter(m => !excludedIds.has(m.id) && !excludedUsers.has(m.author?.id))
    .map(m => ({
      id: m.id,
      role: resolveAuthorRole(m, issue),
      author: m.author?.username || 'unknown',
      isBot: m.author?.bot || false,
      content: m.content || '',
      attachments: [...(m.attachments?.values() || [])].map(a => ({ url: a.url, name: a.name, contentType: a.contentType })),
      createdAt: m.createdAt?.toISOString() || new Date().toISOString(),
    }));
}

function collectNewImageUrls(messages, sinceIso) {
  const cutoff = sinceIso ? Date.parse(sinceIso) : 0;
  const urls = [];
  for (const m of messages) {
    const createdAt = m.createdAt?.getTime?.() || Date.parse(m.createdAt) || 0;
    if (createdAt <= cutoff) continue;
    for (const a of m.attachments?.values() || []) {
      if ((a.contentType || '').startsWith('image/') && a.url) urls.push(a.url);
    }
  }
  return urls;
}

function shouldAutoResolve(evaluation, authorId, reporterId) {
  return evaluation?.resolved === true && Boolean(reporterId) && authorId === reporterId;
}

/**
 * Handle the conversational side-effects of an evaluator response:
 * - Auto-resolve when reporter indicates resolution
 * - responseMode: ignore | react | reply (rate-limited via canReply)
 *
 * @param {Message} message - the Discord message that triggered evaluation
 * @param {Object} issue - the current issue document
 * @param {string} issueId - the issue id
 * @param {Object} evaluation - the evaluator return shape (responseMode, resolved, etc.)
 * @param {Object} options
 * @param {Function} options.canReply - () => boolean, rate-limit check
 */
async function processConversationResponse(message, issue, issueId, evaluation, options = {}) {
  const canReply = typeof options.canReply === 'function' ? options.canReply : () => true;

  if (shouldAutoResolve(evaluation, message.author.id, issue.reporterId)) {
    try {
      await firestore.updateIssueResolution(issueId, {
        resolvedBy: 'reporter',
        resolvedReason: evaluation.resolvedReason,
      });
    } catch (err) {
      console.error('processConversationResponse: updateIssueResolution failed', err.message);
      return;
    }
    try {
      await message.channel.send({ content: 'Marked as resolved.' });
    } catch {}
    await updateContextBadge(message.guild, { ...issue, status: 'resolved' }, issueId);
    return;
  }

  // responseMode handling
  if (evaluation?.responseMode === 'reply' && evaluation.reply && canReply()) {
    try { await message.channel.send({ content: evaluation.reply }); } catch {}
  } else if (evaluation?.responseMode === 'react') {
    try { await message.react('✅'); } catch {}
  }
  // ignore: do nothing
}

/**
 * Detect when a re-classification has flipped the issue's target and move the
 * triage embed across channels. Used after processEvaluation when reclassify
 * was true and the new classification has a different target than the stored one.
 *
 * @param {Object} guild
 * @param {Object} oldIssue - previous issue state with old target/triageMessageId
 * @param {Object} newClassification - { target, priority, category, summary, ... }
 * @param {string} issueId
 */
async function maybeMoveTriageEmbedAcrossChannels(guild, oldIssue, newClassification, issueId) {
  const oldTarget = oldIssue.target || 'poke_product';
  const newTarget = newClassification.target || oldTarget;
  if (oldTarget === newTarget) return; // No move needed.

  const oldChannel = resolveTriageChannel(guild, oldIssue);
  const newChannel = findTriageChannel(guild, newTarget);
  if (!oldChannel || !newChannel || oldChannel.id === newChannel.id) return;

  let moved;
  try {
    moved = await postIssueEmbed(guild, { ...oldIssue, ...newClassification }, issueId);
    if (!moved) return;
    await firestore.updateIssueFields(issueId, { target: newTarget });
  } catch (err) {
    console.error('Could not move triage message:', err.message);
    return;
  }

  // Only replace the original once the new message exists.
  if (oldIssue.triageMessageId && resolveTriageChannel(guild, oldIssue)?.id === oldChannel.id) {
    try {
      const oldMsg = await oldChannel.messages.fetch(oldIssue.triageMessageId);
      const stubEmbed = buildIssueEmbed(
        { ...oldIssue, ...newClassification, summary: `[Moved to #${newChannel.name}]: ${newClassification.summary || oldIssue.summary}` },
        issueId
      );
      if (resolveTriageChannel(guild, oldIssue)?.id === oldChannel.id) {
        await oldMsg.edit({ embeds: [stubEmbed] });
      }
    } catch (err) {
      console.error('maybeMoveTriageEmbedAcrossChannels: edit old failed', err.message);
    }
  }
  return { target: newTarget, triageMessageId: moved, triageChannelId: newChannel.id };
}

function bugContext(bug, fallback) {
  const fields = {};
  for (const key of ['expected', 'actual', 'feature', 'frequency']) {
    const value = bug?.[key] ?? fallback?.[key];
    fields[key] = typeof value === 'string' && value.trim() ? value.trim() : null;
  }
  return fields;
}

// The original issue keeps the first bug. Child documents must not take over
// the parent's thread or copy its message, private notes or triage message IDs.
function buildFilePlan({ issue, evaluation }) {
  const bugs = Array.isArray(evaluation.distinctBugs) ? evaluation.distinctBugs : [];
  const children = bugs.slice(1).map(bug => ({
    summary: bug.summary,
    text: bug.summary,
    guildId: issue.guildId ?? null,
    reporterId: issue.reporterId ?? null,
    reporterName: issue.reporterName ?? null,
    priority: issue.priority || 'unclassified',
    category: issue.category || 'other',
    target: issue.target || 'poke_product',
    splitFromIssueId: issue.id,
    contextComplete: true,
    contextFields: bugContext(bug),
  }));

  const contextFields = bugContext(evaluation.contextFields, bugs[0]);
  const fields = {
    summary: issue.summary || bugs[0]?.summary,
    expected: contextFields.expected,
    actual: contextFields.actual,
    scope: [contextFields.frequency, contextFields.feature].filter(Boolean).join(' / '),
  };
  return { children, contextFields, fields };
}

async function fileIssue(guild, issue, issueId, evaluation, deps = {}) {
  if (issue.filedAt) return { ok: true, skipped: true };

  const fs = deps.firestore || firestore;
  const { children, contextFields, fields } = buildFilePlan({
    issue: { ...issue, id: issueId, guildId: issue.guildId || guild.id }, evaluation,
  });
  const patch = { contextComplete: true, contextFields, filedAt: new Date().toISOString() };
  const saved = await fs.commitIssueFiling(issueId, patch, children);
  if (!saved) return { ok: true, skipped: true };

  for (const child of saved.children) {
    try {
      await postIssueEmbed(guild, child, child.id);
    } catch (err) {
      console.error(`Could not post split issue ${child.id} to triage:`, err.message);
    }
  }

  const receipt = buildReceipt([saved.number, ...saved.children.map(child => child.number)], fields);
  if (deps.thread?.send) {
    try {
      await deps.thread.send({ content: receipt });
    } catch (err) {
      console.error('Could not post issue receipt:', err.message);
    }
  }

  await updateContextBadge(guild, { ...issue, ...patch, number: saved.number }, issueId);
  return { ok: true, receipt };
}

module.exports = { shouldAutoResolve, evaluateContext, processEvaluation, updateContextBadge, buildConversationHistory, buildTranscript, collectNewImageUrls, processConversationResponse, maybeMoveTriageEmbedAcrossChannels, buildFilePlan, fileIssue };
