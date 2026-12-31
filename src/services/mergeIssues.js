const { FieldValue } = require('firebase-admin/firestore');

function combineReports(target, sources, mergedAt) {
  const reporterIds = new Map();
  const attachments = new Map();
  const threadContext = [];
  const seen = new Set();

  function append(entry) {
    if (entry.sourceMessageId && seen.has(entry.sourceMessageId)) return;
    if (entry.sourceMessageId) seen.add(entry.sourceMessageId);
    threadContext.push(entry);
  }

  for (const issue of [target, ...sources]) {
    const reporters = [...(issue.reporterIds || []), { id: issue.reporterId, name: issue.reporterName }];
    for (const reporter of reporters) {
      const id = typeof reporter === 'string' ? reporter : reporter?.id;
      if (!id || reporterIds.has(id)) continue;
      const name = reporter.name || (id === issue.reporterId && issue.reporterName) || 'unknown';
      reporterIds.set(id, { id, name, addedAt: reporter.addedAt || mergedAt });
    }
    for (const file of issue.attachments || []) attachments.set(file.url, file);
    if (issue !== target) {
      const entry = {
        text: `[Merged from ${issue.id} by ${issue.reporterName || 'unknown'}]: ${issue.text || issue.summary || ''}`,
        addedAt: mergedAt,
      };
      if (issue.messageId) entry.sourceMessageId = issue.messageId;
      append(entry);
    }
    for (const entry of issue.threadContext || []) append(entry);
  }

  const patch = { threadContext, reporterIds: [...reporterIds.values()] };
  if (attachments.size) patch.attachments = [...attachments.values()];
  for (const key of ['notes', 'additionalContext']) {
    const added = sources.flatMap(issue => issue[key] || []);
    if (added.length) patch[key] = [...(target[key] || []), ...added];
  }
  return patch;
}

async function mergeIssues(db, { targetId, sourceIds, user, guildId, reason, automatic = false }) {
  const ids = [...new Set(sourceIds)];
  if (!ids.length) return { error: 'Please provide at least one source issue ID to merge.' };
  if (ids.includes(targetId)) return { error: 'The target issue cannot also be a source issue.' };
  if ([targetId, ...ids].some(id => !id || Buffer.byteLength(id) > 1500 || id.includes('/') || id === '.' || id === '..')) {
    return { error: 'Please provide valid issue IDs.' };
  }

  const issues = db.collection('issues');
  const refs = [targetId, ...ids].map(id => issues.doc(id));
  return db.runTransaction(async tx => {
    // Recheck current documents, including on a retry after a concurrent merge.
    const docs = await tx.getAll(...refs);
    const [target, ...candidates] = docs.map(doc => doc.exists ? { ...doc.data(), id: doc.id } : null);
    const eligible = issue => issue && !issue.initialProcessing && !issue.mergedInto
      && !['merged', 'deleted'].includes(issue.status)
      && (!automatic || issue.status === 'open')
      && (!issue.guildId || issue.guildId === guildId);
    if (!target) return { error: `Target issue \`${targetId}\` not found.` };
    if (!eligible(target) || ['closed', 'fixed', 'resolved', 'wontfix'].includes(target.status)) {
      return { error: 'The target issue is no longer available for merging.' };
    }

    const sources = candidates.filter(eligible);
    if (!sources.length) return { error: 'No eligible source issues were found.' };
    const skipped = ids.filter((_, i) => !eligible(candidates[i]));

    const mergedAt = new Date().toISOString();
    const patch = combineReports(target, sources, mergedAt);
    const threadIds = sources.map(s => s.threadId).filter(Boolean);
    // Each issue has one active thread. Keep the other IDs in the merge history.
    if (threadIds.length && (automatic || !target.threadId)) patch.threadId = threadIds.at(-1);
    if (patch.threadId && target.source === 'recovered' && target.threadId && !target.originalThreadId) {
      patch.originalThreadId = target.threadId;
    }
    const audit = { mergedAt, mergedBy: user.username, mergedByUserId: user.id, reason, previousThreadId: target.threadId || null };
    const records = automatic
      ? sources.map(s => ({ ...audit, sourceIssueId: s.id, sourceSummary: (s.summary || '').slice(0, 100), sourceThreadId: s.threadId || null }))
      : [{ ...audit, sourceIssueIds: sources.map(s => s.id), sourceThreadIds: threadIds }];
    patch.mergeHistory = [...(target.mergeHistory || []), ...records];

    const updatedAt = FieldValue.serverTimestamp();
    tx.update(refs[0], { ...patch, updatedAt });
    for (const source of sources) {
      tx.update(issues.doc(source.id), {
        status: 'merged', mergedInto: targetId, threadId: null,
        closedBy: user.id, closedAt: updatedAt, updatedAt,
      });
    }
    return { target: { ...target, ...patch }, sources, skipped };
  });
}

module.exports = { mergeIssues };
