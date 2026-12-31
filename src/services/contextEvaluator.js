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

  const completed = evaluation.complete && !issue.contextComplete;
  if (completed) {
    const fields = { contextComplete: true, contextCompletedAt: new Date().toISOString() };
    await firestore.updateIssueFields(issueId, fields);
    Object.assign(updated, fields);
  }

  // Apply badge, classification and context text in a single edit.
  if (completed || evaluation.triageUpdate || evaluation.reclassify) {
    const field = evaluation.triageUpdate
      ? { name: '💬 Context Update', value: evaluation.triageUpdate.slice(0, 1024) }
      : null;
    await updateContextBadge(guild, updated, issueId, { field });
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
      await message.channel.send({ content: 'Marked as resolved — reply if it comes back.' });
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

/**
 * Pure planning function: given an issue and an evaluation, compute what child
 * issues need to be created and what receipt text to show.  The caller
 * (`fileIssue`) is responsible for allocating real issue numbers for children;
 * this function uses sequential placeholder arithmetic (primary+1, primary+2, …)
 * so the receipt can be unit-tested without I/O.
 *
 * @param {Object} opts
 * @param {Object} opts.issue       - issue document (must have .number, .summary)
 * @param {Object} opts.evaluation  - evaluator output (contextFields, distinctBugs)
 * @returns {{ children: Object[], numbers: number[], receipt: string, fields: Object }}
 */
function buildFilePlan({ issue, evaluation }) {
  const bugs = Array.isArray(evaluation.distinctBugs) ? evaluation.distinctBugs : [];
  const primaryNumber = issue.number;

  // All bugs beyond the first become child issues (split from the primary).
  const children = bugs.slice(1).map(b => ({
    summary: b.summary,
    text: b.summary,
    reporterId: issue.reporterId ?? null,
    reporterName: issue.reporterName ?? null,
    target: issue.target || 'poke_product',
    splitFromIssueId: issue.id,
    contextComplete: true,
    contextFields: {
      expected: b.expected || null,
      actual: b.actual || null,
      feature: b.feature || null,
      frequency: b.frequency || null,
    },
  }));

  // Placeholder numbers for receipt rendering (real numbers allocated in fileIssue).
  const numbers = Number.isFinite(primaryNumber)
    ? Array.from({ length: children.length + 1 }, (_, i) => primaryNumber + i)
    : [];

  const cf = evaluation.contextFields || {};
  const fields = {
    summary: issue.summary || (bugs[0] && bugs[0].summary),
    expected: cf.expected,
    actual: cf.actual,
    scope: [cf.frequency, cf.feature].filter(Boolean).join(' / '),
  };

  return {
    children,
    numbers,
    receipt: buildReceipt(numbers, fields),
    fields,
  };
}

/**
 * Side-effectful: file an issue (idempotent), create child issues for any
 * extra distinct bugs, post a receipt in the thread, and refresh the triage embed.
 *
 * @param {Object} guild
 * @param {Object} issue       - full issue document
 * @param {string} issueId
 * @param {Object} evaluation  - evaluator output
 * @param {Object} deps        - injectable dependencies for testing
 * @param {Object} [deps.firestore]   - firestore service override
 * @param {Object} [deps.thread]      - Discord thread channel (with .send())
 */
async function fileIssue(guild, issue, issueId, evaluation, deps = {}) {
  const fs = deps.firestore || firestore;

  // Idempotency guard.
  if (issue.filedAt) return { ok: true, skipped: true };

  const plan = buildFilePlan({ issue, evaluation });

  // Allocate real issue numbers for child issues.
  const realNumbers = [issue.number];
  for (const child of plan.children) {
    const childId = await fs.saveIssue(child);
    const childDoc = await fs.getIssueById(childId);
    if (!Number.isFinite(childDoc?.number)) {
      console.warn(`fileIssue: child issue ${childId} created but its number could not be read back; it will be missing from the receipt`);
    }
    realNumbers.push(childDoc?.number);
    // Post a triage embed for the child so split tickets are visible to triage.
    try {
      const childForEmbed = childDoc || child;
      await postIssueEmbed(guild, childForEmbed, childId);
    } catch (err) {
      console.error(`fileIssue: failed to post triage embed for child ${childId}:`, err.message);
    }
  }

  // Persist the filing before telling the reporter that it succeeded.
  await fs.updateIssueFields(issueId, {
    contextComplete: true,
    contextFields: evaluation.contextFields || {},
    filedAt: new Date().toISOString(),
  });

  const receipt = buildReceipt(realNumbers.filter(Number.isFinite), plan.fields);
  if (deps.thread?.send) {
    try {
      await deps.thread.send({ content: receipt });
    } catch (err) {
      console.error('Could not post issue receipt:', err.message);
    }
  }

  await updateContextBadge(guild, { ...issue, contextComplete: true }, issueId);
  return { ok: true, receipt };
}

module.exports = { shouldAutoResolve, evaluateContext, processEvaluation, updateContextBadge, buildConversationHistory, buildTranscript, collectNewImageUrls, processConversationResponse, maybeMoveTriageEmbedAcrossChannels, buildFilePlan, fileIssue };
