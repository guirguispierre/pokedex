const admin = require('firebase-admin');
const { parseFirebaseCredentials } = require('../config/firebaseCredentials');
const { createHash } = require('node:crypto');

let db;
let warnedDisabled = false;
let localIssueNumber = 0;

function init() {
  db = null;
  const { credentials, missing } = parseFirebaseCredentials();
  if (!credentials) {
    console.warn(`[firebase] disabled: missing or invalid ${missing.join(', ')}`);
    return;
  }

  try {
    if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(credentials) });
    db = admin.firestore();
  } catch (err) {
    console.warn(`[firebase] disabled: ${err.message}`);
  }
}

function isEnabled() {
  return !!db;
}

function warnDisabled(feature) {
  if (warnedDisabled) return;
  warnedDisabled = true;
  console.warn(`[firebase] ${feature} skipped because Firebase is disabled.`);
}

function localIssueId() {
  localIssueNumber += 1;
  return `local-${localIssueNumber}`;
}

function emptyIssueCounts() {
  return { open: 0, closed: 0, resolved: 0, total: 0, byPriority: {} };
}

function gate(fn, fallback, options = {}) {
  return async (...args) => {
    if (isEnabled() || (options.allowExplicitDb && args[0])) {
      return fn(...args);
    }
    warnDisabled(fn.name);
    return typeof fallback === 'function' ? fallback(...args) : fallback;
  };
}

async function isDuplicate(messageId) {
  const snapshot = await db.collection('issues')
    .where('messageId', '==', messageId)
    .limit(1)
    .get();
  return !snapshot.empty;
}

async function reserveIssueNumbers(database, tx, count) {
  const ref = database.collection('counters').doc('issues');
  const snap = await tx.get(ref);
  const current = snap.exists ? (snap.data().next ?? 0) : 0;
  tx.set(ref, { next: current + count });
  return current + 1;
}

function allocateIssueNumber(database = db) {
  return database.runTransaction(tx => reserveIssueNumbers(database, tx, 1));
}

function newIssue(data, number) {
  return { ...data, number, status: 'open', createdAt: admin.firestore.FieldValue.serverTimestamp() };
}

async function saveIssue(issueData) {
  const number = await allocateIssueNumber();
  const docRef = await db.collection('issues').add(newIssue(issueData, number));
  return docRef.id;
}

// Commit the parent and any split tickets together. A retry that sees filedAt
// must not create another set of children or send a second receipt.
function commitIssueFiling(issueId, fields, children) {
  const issues = db.collection('issues');
  const parent = issues.doc(issueId);
  return db.runTransaction(async tx => {
    const snapshot = await tx.get(parent);
    if (!snapshot.exists) throw new Error('Could not find the report to file');
    const issue = snapshot.data();
    if (issue.filedAt || issue.mergedInto || ['closed', 'deleted', 'resolved', 'fixed', 'wontfix'].includes(issue.status)) return null;

    const first = children.length ? await reserveIssueNumbers(db, tx, children.length) : null;
    const saved = children.map((child, index) => {
      const ref = issues.doc();
      const data = newIssue(child, first + index);
      tx.create(ref, data);
      return { ...data, id: ref.id };
    });
    tx.update(parent, fields);
    return { number: issue.number, children: saved };
  });
}

async function getIssuesSince(since) {
  const snapshot = await db.collection('issues')
    .where('createdAt', '>=', since)
    .orderBy('createdAt', 'desc')
    .get();
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

async function getAllConfigOverrides() {
  const snapshot = await db.collection('config').get();
  const overrides = {};
  snapshot.forEach(doc => {
    const data = doc.data();
    if (typeof data.key === 'string' && Object.hasOwn(data, 'value')) overrides[data.key] = data.value;
  });
  return overrides;
}

async function setConfigOverride(key, value, userId) {
  await db.collection('config').doc(key).set({
    key,
    value,
    updatedBy: userId,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

async function deleteConfigOverride(key) {
  await db.collection('config').doc(key).delete();
}

async function updateIssueThreadId(issueId, threadId) {
  await db.collection('issues').doc(issueId).update({ threadId });
}

async function getIssueByThreadId(threadId) {
  const snapshot = await db.collection('issues')
    .where('threadId', '==', threadId)
    .limit(1)
    .get();
  if (snapshot.empty) return null;
  const doc = snapshot.docs[0];
  return { id: doc.id, ...doc.data() };
}

// Firestore retries the read and write together when another report arrives concurrently.
async function editIssue(issueId, changes) {
  const ref = db.collection('issues').doc(issueId);
  return db.runTransaction(async tx => {
    const doc = await tx.get(ref);
    if (!doc.exists) return null;
    const data = doc.data();
    const patch = await changes(data, tx);
    if (patch) tx.update(ref, patch);
    return { ...data, ...patch, id: doc.id };
  });
}

function appendThreadContext(issueId, text, sourceMessageId) {
  const entry = { text, addedAt: new Date().toISOString() };
  if (sourceMessageId) entry.sourceMessageId = sourceMessageId;
  return editIssue(issueId, issue => {
    const context = issue.threadContext || [];
    if (sourceMessageId && context.some(item => item.sourceMessageId === sourceMessageId)) return null;
    return { threadContext: [...context, entry] };
  });
}

function mergeReporters(existing = [], incoming) {
  const ids = new Set(existing.map(r => r.id || r));
  const reporters = [...existing];
  for (const { id, name } of incoming) {
    if (!id || ids.has(id)) continue;
    ids.add(id);
    reporters.push({ id, name, addedAt: new Date().toISOString() });
  }
  return reporters;
}

// A repeated scrape must not count unrelated context entries as replies to this post.
function importForumContext(issueId, {
  threadId, reporters, entries, attachments, mergeRecord, previousIssueId, placeholderId,
}) {
  if (previousIssueId === issueId || placeholderId === issueId) throw new Error('Cannot merge an issue into itself');
  return editIssue(issueId, async (issue, tx) => {
    if (placeholderId) {
      const placeholder = db.collection('issues').doc(placeholderId);
      const pending = await tx.get(placeholder);
      if (!pending.data()?.initialProcessing || pending.data().threadId !== threadId) {
        throw new Error('Forum post is no longer pending');
      }
      tx.delete(placeholder);
    }
    const context = issue.threadContext || [];
    const seen = new Set(context.map(entry => entry.sourceMessageId).filter(Boolean));
    const legacy = new Set(context.filter(entry => !entry.sourceMessageId).map(entry => entry.text));
    const added = entries.filter(entry => !seen.has(entry.sourceMessageId) && !legacy.has(entry.text));
    const patch = {
      threadId,
      reporterIds: mergeReporters(issue.reporterIds || [], reporters),
      threadContext: [...context, ...added],
    };
    if (issue.source === 'recovered' && issue.threadId && !issue.originalThreadId) {
      patch.originalThreadId = issue.threadId;
    }
    if (attachments?.length) {
      const byUrl = new Map((issue.attachments || []).map(file => [file.url, file]));
      for (const file of attachments) byUrl.set(file.url, file);
      patch.attachments = [...byUrl.values()];
    }
    if (mergeRecord) {
      patch.mergeHistory = [...(issue.mergeHistory || []), mergeRecord];
      patch.updatedAt = admin.firestore.FieldValue.serverTimestamp();
    }
    if (previousIssueId) {
      tx.update(db.collection('issues').doc(previousIssueId), {
        threadId: null,
        status: 'merged',
        mergedInto: issueId,
        closedBy: mergeRecord.mergedByUserId,
        closedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    return patch;
  });
}

async function updateIssueClassification(issueId, classification) {
  await db.collection('issues').doc(issueId).update({
    priority: classification.priority,
    category: classification.category,
    summary: classification.summary,
    reasoning: classification.reasoning,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

async function getIssueById(issueId) {
  const doc = await db.collection('issues').doc(issueId).get();
  if (!doc.exists) return null;
  return { id: doc.id, ...doc.data() };
}

async function updateIssueStatus(issueId, status, actorId, threadId) {
  const update = {
    status,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (status === 'closed') {
    update.closedBy = actorId;
    update.closedAt = admin.firestore.FieldValue.serverTimestamp();
  } else if (status === 'deleted') {
    update.deletedAt = new Date().toISOString();
    update.deletedBy = actorId;
  } else if (status === 'open') {
    if (threadId) update.threadId = threadId;
    for (const key of ['deletedAt', 'deletedBy', 'closedAt', 'closedBy', 'resolvedAt', 'resolvedBy', 'resolvedReason']) {
      update[key] = admin.firestore.FieldValue.delete();
    }
  }
  await db.collection('issues').doc(issueId).update(update);
}

async function getOpenIssues(limit = 25, priority) {
  const query = db.collection('issues').where('status', '==', 'open').orderBy('createdAt', 'desc');
  // Page the existing status/date index so the priority filter applies before the result limit.
  const matches = [];
  const pageSize = priority ? Math.max(limit, 50) : limit;
  let cursor;
  while (matches.length < limit) {
    const page = await (cursor ? query.startAfter(cursor) : query).limit(pageSize).get();
    for (const doc of page.docs) {
      const issue = doc.data();
      if (!priority || issue.priority === priority) matches.push({ ...issue, id: doc.id });
    }
    if (page.size < pageSize) break;
    cursor = page.docs.at(-1);
  }
  return matches.slice(0, limit);
}

async function getIssueCounts() {
  const issues = db.collection('issues');
  const [openSnap, closedSnap, resolvedSnap] = await Promise.all([
    issues.where('status', '==', 'open').select('priority').get(),
    issues.where('status', '==', 'closed').count().get(),
    issues.where('status', '==', 'resolved').count().get(),
  ]);
  const open = openSnap.size;
  const closed = closedSnap.data().count;
  const resolved = resolvedSnap.data().count;

  // Count by priority
  const byPriority = {};
  openSnap.forEach(doc => {
    const p = doc.data().priority || 'unclassified';
    byPriority[p] = (byPriority[p] || 0) + 1;
  });

  return { open, closed, resolved, total: open + closed + resolved, byPriority };
}

async function getAllIssues(limit = 500) {
  const snapshot = await db.collection('issues')
    .orderBy('createdAt', 'desc')
    .limit(limit)
    .get();
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

async function getRecentIssuesByReporter(reporterId, options = {}) {
  const { status = 'all', limit = 10 } = options;
  const issues = await getAllIssues(500);

  return issues
    .filter(issue => issue.reporterId === reporterId)
    .filter(issue => status === 'all' ? true : (issue.status || 'open') === status)
    .slice(0, limit);
}

async function searchIssues(query, options = {}) {
  const { status = 'all', limit = 10 } = options;
  const terms = String(query || '')
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (terms.length === 0) return [];

  const issues = await getAllIssues(500);

  return issues
    .map(issue => {
      const summary = String(issue.summary || '').toLowerCase();
      const text = String(issue.text || '').toLowerCase();
      const category = String(issue.category || '').toLowerCase();
      const reporter = String(issue.reporterName || '').toLowerCase();
      let score = 0;

      for (const term of terms) {
        if (summary.includes(term)) score += 3;
        if (text.includes(term)) score += 2;
        if (category.includes(term)) score += 1;
        if (reporter.includes(term)) score += 1;
      }

      return { issue, score };
    })
    .filter(({ issue, score }) => score > 0 && (status === 'all' ? true : (issue.status || 'open') === status))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ issue }) => issue);
}

async function assignIssue(issueId, assignment) {
  await db.collection('issues').doc(issueId).update({
    assigneeId: assignment.assigneeId,
    assigneeName: assignment.assigneeName,
    assignedBy: assignment.assignedBy,
    assignedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

async function addIssueNote(issueId, note) {
  const storedNote = {
    text: note.text,
    authorId: note.authorId,
    authorName: note.authorName,
    createdAt: new Date().toISOString(),
  };

  const issue = await editIssue(issueId, data => ({
    notes: [...(Array.isArray(data.notes) ? data.notes : []), storedNote],
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }));
  return issue ? storedNote : null;
}

async function updateIssueFields(issueId, fields) {
  await db.collection('issues').doc(issueId).update(fields);
}

function addReporter(issueId, reporterId, reporterName) {
  return editIssue(issueId, issue => {
    const reporters = Array.isArray(issue.reporterIds) ? issue.reporterIds : [];
    const reporterIds = mergeReporters(reporters, [{ id: reporterId, name: reporterName }]);
    return reporterIds.length === reporters.length ? null : { reporterIds };
  });
}

async function getForumIssues(limit = 500) {
  const snapshot = await db.collection('issues')
    .where('source', '==', 'forum')
    .orderBy('createdAt', 'desc')
    .limit(limit)
    .get();
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

async function getAllIssuesWithThreadId() {
  const results = [];
  let lastDoc = null;
  const batchSize = 500;
  while (true) {
    let query = db.collection('issues')
      .where('threadId', '!=', null)
      .select('threadId')
      .orderBy('threadId')
      .limit(batchSize);
    if (lastDoc) {
      query = query.startAfter(lastDoc);
    }
    const snapshot = await query.get();
    if (snapshot.empty) break;
    snapshot.docs.forEach(doc => results.push({ id: doc.id, threadId: doc.get('threadId') }));
    lastDoc = snapshot.docs[snapshot.docs.length - 1];
    if (snapshot.size < batchSize) break;
  }
  return results;
}

// --- Recipes ---

async function saveRecipe(recipeData) {
  const recipes = db.collection('recipes');
  const normalizedUrl = recipeData.url.trim().toLowerCase().replace(/\/+$/, '');
  const id = createHash('sha256').update(normalizedUrl).digest('hex');
  const ref = recipes.doc(id);
  const sharers = [...new Map((recipeData.sharedBy || []).map(user => [user.id, user])).values()];
  return db.runTransaction(async tx => {
    let doc = await tx.get(ref);
    if (!doc.exists) {
      // Older recipes have random IDs. Update those documents in place.
      const legacy = await tx.get(recipes.where('url', '==', recipeData.url).limit(1));
      doc = legacy.docs[0];
    }

    const timestamp = admin.firestore.FieldValue.serverTimestamp();
    if (!doc) {
      tx.create(ref, {
        ...recipeData,
        sharedBy: sharers,
        shareCount: Math.max(1, sharers.length),
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      return { id, updated: false };
    }

    const known = new Set((doc.data().sharedBy || []).map(user => user.id));
    const added = sharers.filter(user => !known.has(user.id));
    if (added.length) {
      tx.update(doc.ref, {
        sharedBy: admin.firestore.FieldValue.arrayUnion(...added),
        shareCount: admin.firestore.FieldValue.increment(added.length),
        updatedAt: timestamp,
      });
    }
    return { id: doc.id, updated: true };
  });
}

async function getAllRecipes(limit = 200) {
  const snapshot = await db.collection('recipes')
    .orderBy('shareCount', 'desc')
    .limit(Math.min(limit, 500))
    .get();
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

/**
 * Iterate every recipe in the collection with no limit. Used by the retag
 * backfill command. Prefer getAllRecipes() for normal reads.
 *
 * NOTE: this reads the full collection into memory as a single array. Fine for
 * the current (~hundreds of docs) collection size. For collections above ~10k
 * docs, switch to a cursor-based iterator (orderBy + startAfter + limit) to
 * avoid memory pressure.
 */
async function getAllRecipesUncapped() {
  const snap = await db.collection('recipes').get();
  return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

async function getApprovedRecipes(limit = 200) {
  const snapshot = await db.collection('recipes')
    .where('status', '==', 'approved')
    .orderBy('shareCount', 'desc')
    .limit(Math.min(limit, 500))
    .get();
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

async function getPendingRecipes(limit = 50) {
  const snapshot = await db.collection('recipes')
    .where('status', '==', 'pending')
    .orderBy('createdAt', 'desc')
    .limit(Math.min(limit, 200))
    .get();
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

async function getRecipeById(recipeId) {
  const doc = await db.collection('recipes').doc(recipeId).get();
  if (!doc.exists) return null;
  return { id: doc.id, ...doc.data() };
}

async function getRecipeByUrl(url) {
  const snapshot = await db.collection('recipes')
    .where('url', '==', url)
    .limit(1)
    .get();
  if (snapshot.empty) return null;
  return { id: snapshot.docs[0].id, ...snapshot.docs[0].data() };
}

async function updateRecipeStatus(recipeId, status, reviewerId, reviewerName) {
  await db.collection('recipes').doc(recipeId).update({
    status,
    reviewedBy: reviewerName,
    reviewedById: reviewerId,
    reviewedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

async function deleteRecipe(recipeId) {
  await db.collection('recipes').doc(recipeId).delete();
}

// --- Agent triage helpers ---

async function setIssueLastEvaluatedAt(issueId, iso) {
  await db.collection('issues').doc(issueId).update({ lastEvaluatedAt: iso });
}

/**
 * Mark an issue as auto-resolved by the reporter.
 * Sets status to 'resolved' (a distinct terminal state from 'closed').
 * Note: existing dashboards/digests that filter on status will need to be
 * updated to recognize 'resolved' — out of scope for this helper.
 */
async function updateIssueResolution(issueId, { resolvedBy, resolvedReason }) {
  await db.collection('issues').doc(issueId).update({
    status: 'resolved',
    resolvedAt: new Date().toISOString(),
    resolvedBy,
    resolvedReason: resolvedReason || null,
  });
}

function searchOpenIssuesForAgent(_query, limit = 50) {
  // Ranking runs in the agent tool over this working set.
  return getOpenIssues(limit);
}

async function getGapByKey(normalizedKey) {
  const doc = await db.collection('capability_gaps').doc(normalizedKey).get();
  if (!doc.exists) return null;
  return { id: doc.id, ...doc.data() };
}

async function createGap(data) {
  if (!data?.normalizedKey) throw new Error('createGap: normalizedKey is required');
  await db.collection('capability_gaps').doc(data.normalizedKey).set({
    ...data,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return data.normalizedKey;
}

async function updateGap(normalizedKey, fields) {
  await db.collection('capability_gaps').doc(normalizedKey).update(fields);
}

// --- Backfill / additional-context helpers ---

// Scans all open issues and filters in memory. Fine at our scale (hundreds of
// open issues at most). If this grows past ~5k docs, add a paged scan or a
// queryable `hasNumber` flag.
async function listOpenIssuesMissingNumbers() {
  const snapshot = await db.collection('issues')
    .where('status', '==', 'open')
    .get();
  return snapshot.docs
    .map(doc => ({ id: doc.id, ...doc.data() }))
    .filter(doc => typeof doc.number !== 'number');
}

// Transactional set-if-missing. Returns true if this call wrote the number,
// false if the doc was missing OR another writer (e.g. concurrent saveIssue)
// already assigned one. Caller can drop the wasted counter value.
async function setIssueNumberIfMissing(issueId, number) {
  const ref = db.collection('issues').doc(issueId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    if (typeof snap.data().number === 'number') return false;
    tx.update(ref, { number });
    return true;
  });
}

async function appendAdditionalContext(issueId, entry) {
  const stored = {
    text: String(entry.text || '').trim(),
    authorId: entry.authorId || null,
    authorName: entry.authorName || null,
    addedAt: new Date().toISOString(),
    sourceMessageId: entry.sourceMessageId || null,
  };
  const docRef = db.collection('issues').doc(issueId);
  try {
    await docRef.update({ additionalContext: admin.firestore.FieldValue.arrayUnion(stored) });
  } catch (err) {
    if (err?.code === 5) return null; // NOT_FOUND
    throw err;
  }
  const fresh = await docRef.get();
  if (!fresh.exists) return null;
  return { id: fresh.id, ...fresh.data() };
}

// --- Per-thread exclusion helpers ---

async function addExcludedMessageIds(issueId, ids) {
  await db.collection('issues').doc(issueId).update({
    excludedMessageIds: admin.firestore.FieldValue.arrayUnion(...ids),
  });
}

async function setExcludeMode(issueId, userId, on) {
  await db.collection('issues').doc(issueId).update({
    excludeModeUserIds: on
      ? admin.firestore.FieldValue.arrayUnion(userId)
      : admin.firestore.FieldValue.arrayRemove(userId),
  });
}

async function clearExclusions(issueId) {
  await db.collection('issues').doc(issueId).update({ excludedMessageIds: [], excludeModeUserIds: [] });
}

// --- Context-evaluator helpers ---

async function incrementQuestionTurns(issueId) {
  await db.collection('issues').doc(issueId).update({
    questionTurns: admin.firestore.FieldValue.increment(1),
  });
}

async function setIdentityDisclosed(issueId) {
  await db.collection('issues').doc(issueId).update({ identityDisclosed: true });
}

// --- Feedback (public website) ---

async function saveFeedback(feedbackData) {
  const existing = await db.collection('feedback')
    .where('messageId', '==', feedbackData.messageId)
    .limit(1)
    .get();
  if (!existing.empty) {
    return { id: existing.docs[0].id, duplicate: true };
  }
  const ref = await db.collection('feedback').add({
    ...feedbackData,
    status: 'published',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { id: ref.id, duplicate: false };
}

// --- Raffles ---

async function saveRaffle(raffleData) {
  await db.collection('raffles').doc(raffleData.messageId).set({
    ...raffleData,
    updatedAt: Date.now(),
  }, { merge: true });
  return raffleData.messageId;
}

async function getRaffle(messageId) {
  const doc = await db.collection('raffles').doc(messageId).get();
  if (!doc.exists) return null;
  return { id: doc.id, ...doc.data() };
}

async function updateRaffle(messageId, patch) {
  await db.collection('raffles').doc(messageId).set({
    ...patch,
    updatedAt: Date.now(),
  }, { merge: true });
}

async function listActiveRaffles(limit = 100) {
  const snapshot = await db.collection('raffles')
    .where('endedAt', '==', null)
    .limit(Math.min(limit, 500))
    .get();
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

async function listRaffles(limit = 100) {
  const snapshot = await db.collection('raffles')
    .orderBy('updatedAt', 'desc')
    .limit(Math.min(limit, 500))
    .get();
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

const emptyArray = () => [];
const emptyObject = () => ({});

module.exports = {
  init,
  isEnabled,
  isDuplicate: gate(isDuplicate, false),
  allocateIssueNumber: gate(allocateIssueNumber, () => ++localIssueNumber, { allowExplicitDb: true }),
  saveIssue: gate(saveIssue, localIssueId),
  commitIssueFiling: gate(commitIssueFiling, null),
  getIssuesSince: gate(getIssuesSince, emptyArray),
  getAllConfigOverrides: gate(getAllConfigOverrides, emptyObject),
  setConfigOverride: gate(setConfigOverride),
  deleteConfigOverride: gate(deleteConfigOverride),
  updateIssueThreadId: gate(updateIssueThreadId),
  getIssueByThreadId: gate(getIssueByThreadId, null),
  appendThreadContext: gate(appendThreadContext, null),
  importForumContext: gate(importForumContext, null),
  updateIssueClassification: gate(updateIssueClassification),
  getIssueById: gate(getIssueById, null),
  updateIssueStatus: gate(updateIssueStatus),
  getOpenIssues: gate(getOpenIssues, emptyArray),
  getIssueCounts: gate(getIssueCounts, emptyIssueCounts),
  getAllIssues: gate(getAllIssues, emptyArray),
  getRecentIssuesByReporter: gate(getRecentIssuesByReporter, emptyArray),
  searchIssues: gate(searchIssues, emptyArray),
  assignIssue: gate(assignIssue),
  addIssueNote: gate(addIssueNote, null),
  updateIssueFields: gate(updateIssueFields),
  addReporter: gate(addReporter, null),
  getForumIssues: gate(getForumIssues, emptyArray),
  getAllIssuesWithThreadId: gate(getAllIssuesWithThreadId, emptyArray),
  saveRecipe: gate(saveRecipe, () => ({ id: localIssueId(), updated: false, disabled: true })),
  getAllRecipes: gate(getAllRecipes, emptyArray),
  getAllRecipesUncapped: gate(getAllRecipesUncapped, emptyArray),
  getApprovedRecipes: gate(getApprovedRecipes, emptyArray),
  getPendingRecipes: gate(getPendingRecipes, emptyArray),
  getRecipeById: gate(getRecipeById, null),
  getRecipeByUrl: gate(getRecipeByUrl, null),
  updateRecipeStatus: gate(updateRecipeStatus),
  deleteRecipe: gate(deleteRecipe),
  saveFeedback: gate(saveFeedback, () => ({ id: localIssueId(), duplicate: false, disabled: true })),
  saveRaffle: gate(saveRaffle),
  getRaffle: gate(getRaffle, null),
  updateRaffle: gate(updateRaffle),
  listActiveRaffles: gate(listActiveRaffles, emptyArray),
  listRaffles: gate(listRaffles, emptyArray),
  setIssueLastEvaluatedAt: gate(setIssueLastEvaluatedAt),
  updateIssueResolution: gate(updateIssueResolution),
  searchOpenIssuesForAgent: gate(searchOpenIssuesForAgent, emptyArray),
  getGapByKey: gate(getGapByKey, null),
  createGap: gate(createGap, null),
  updateGap: gate(updateGap),
  incrementQuestionTurns: gate(incrementQuestionTurns),
  setIdentityDisclosed: gate(setIdentityDisclosed),
  addExcludedMessageIds: gate(addExcludedMessageIds),
  setExcludeMode: gate(setExcludeMode),
  clearExclusions: gate(clearExclusions),
  listOpenIssuesMissingNumbers: gate(listOpenIssuesMissingNumbers, emptyArray),
  setIssueNumberIfMissing: gate(setIssueNumberIfMissing, false),
  appendAdditionalContext: gate(appendAdditionalContext, null),
};
