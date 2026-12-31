const { ChannelType } = require('discord.js');
const firestore = require('../services/firestore');
const agentTriage = require('../services/agentTriage');
const { getConfig } = require('../config/config');
const context = require('../services/contextEvaluator');
const { fetchChannelMessages } = require('../utils/channelMessages');
const { decideThreadAction } = require('../services/threadDecision');
const { detectFrustration } = require('../services/frustration');
const { resolveAuthorRole } = require('../services/authorRole');
const { IDENTITY_DISCLOSURE, buildTurnCapNotice } = require('../services/receipt');

const starters = new Map();
const evaluations = new Map();
const pendingUpdates = new Map();
const DEBOUNCE_MS = 5000;

function isFeedbackThread(thread) {
  if (thread.parent?.type !== ChannelType.GuildForum) return false;
  const forum = getConfig('feedback_forum') || 'feedback';
  return thread.parent.id === forum || thread.parent.name.toLowerCase() === forum.toLowerCase();
}

// Serialize model decisions per thread. The next job must still run after a failed evaluation.
function queueEvaluation(threadId, run) {
  const previous = evaluations.get(threadId) || Promise.resolve();
  const task = previous.then(run, run).finally(() => {
    if (evaluations.get(threadId) === task) evaluations.delete(threadId);
  });
  evaluations.set(threadId, task);
  return task;
}

function runForumStarter(threadId, run) {
  if (!starters.has(threadId)) {
    const task = queueEvaluation(threadId, run).finally(() => starters.delete(threadId));
    starters.set(threadId, task);
  }
  return starters.get(threadId);
}

function excluded(message, issue) {
  return issue.excludedMessageIds?.includes(message.id) || issue.excludeModeUserIds?.includes(message.author.id);
}

function isOriginalThread(thread, issue) {
  return issue.channelId === thread.id || issue.messageId === thread.id || issue.originalThreadId === thread.id;
}

// Rate-limit state: per-thread reply timestamps
const replyHistory = new Map(); // threadId -> [timestamps]

function canBotReplyInThread(threadId, nowMs = Date.now()) {
  const maxReplies = Number(getConfig('agent_max_replies_per_thread_per_10m')) || 3;
  const windowMs = 10 * 60 * 1000;
  const history = (replyHistory.get(threadId) || []).filter(t => nowMs - t < windowMs);
  if (history.length >= maxReplies) {
    replyHistory.set(threadId, history);
    return false;
  }
  history.push(nowMs);
  replyHistory.set(threadId, history);
  return true;
}

function _reset() { replyHistory.clear(); }

async function runThreadDecision({ role, issue, issueId, frustration, evaluation, deps }) {
  const decision = decideThreadAction({ role, issue, frustration, evaluation });
  switch (decision.action) {
    case 'file': {
      const fileSender = deps.fileSend || deps.send;
      try {
        if (!issue.identityDisclosed && fileSender && await fileSender(IDENTITY_DISCLOSURE) !== false) {
          await deps.firestore.setIdentityDisclosed(issueId);
        }
        if (decision.reason === 'turn-cap' && fileSender) await fileSender(buildTurnCapNotice());
      } catch (err) {
        // Delivery of the introduction or notice must not prevent saving the report.
        console.error('Could not post the filing notice:', err.message);
      }
      await deps.fileIssue(deps.guild, issue, issueId, evaluation, { thread: { send: fileSender }, firestore: deps.firestore });
      return decision;
    }
    case 'ask':
      // A rate-limited or empty reply should not cost the reporter a turn.
      if (!evaluation.reply || await deps.send(evaluation.reply) === false) return decision;
      if (!issue.identityDisclosed) await deps.firestore.setIdentityDisclosed(issueId);
      if (decision.incrementTurn) await deps.firestore.incrementQuestionTurns(issueId);
      return decision;
    case 'reply':
      if (evaluation.reply) await deps.send(evaluation.reply);
      return decision;
    case 'react':
      await deps.react('✅');
      return decision;
    default:
      return decision; // 'silent'
  }
}

async function describeScreenshots(message, issue, history) {
  if (getConfig('agent_enabled') === false) return;
  const images = context.collectNewImageUrls(history.filter(m => m.role === 'OP'), issue.lastEvaluatedAt);
  if (!images.length) return;
  try {
    const result = await agentTriage.triageIssue({
      text: 'Describe each screenshot briefly and extract visible error text.',
      images,
      ctx: {
        firestore, guild: message.guild, channel: message.channel, channelId: message.channel.id,
        reporterId: message.author.id, messageId: message.id,
        excludedMessageIds: issue.excludedMessageIds, excludeModeUserIds: issue.excludeModeUserIds,
      },
    });
    const summary = result?.evidence?.screenshot_text;
    if (summary) return `[Extracted from new screenshots]:\n${summary}`;
  } catch (err) {
    console.error('Thread vision pass failed:', err.message);
  }
}

async function evaluateThread(message, issueId) {
  const thread = message.channel;
  const issue = await firestore.getIssueByThreadId(thread.id);
  if (issue?.id !== issueId || issue.initialProcessing || excluded(message, issue)) return;
  if (resolveAuthorRole(message, issue) !== 'OP') return;

  const startedAt = new Date().toISOString();
  const messages = await fetchChannelMessages(thread, 500);
  const participants = messages.filter(m => m.author?.id && !m.webhookId && !m.system
    && m.author.id === (m.author.bot ? message.client?.user?.id : message.author.id));
  const history = context.buildConversationHistory(participants, issue);
  const hint = await describeScreenshots(message, issue, history);

  // A merged ticket can include notes from other threads. Use only this thread's reporter messages.
  const threadContext = history.filter(m => m.role === 'OP').map(m => ({ text: m.content }));
  const report = { ...issue, threadContext };
  if (!isOriginalThread(thread, issue)) {
    report.text = threadContext.find(entry => entry.text)?.text || message.content;
    report.summary = report.text?.slice(0, 100) || 'Follow-up report';
  }
  const { text, summary, category, priority } = report;
  const evaluation = await context.evaluateContext({ text, summary, category, priority }, history, hint);
  await applyThreadEvaluation(message, report, evaluation);

  // Screenshots sent while evaluating belong to the next batch.
  await firestore.setIssueLastEvaluatedAt(issueId, startedAt);
}

async function applyThreadEvaluation(message, issue, evaluation) {
  const role = resolveAuthorRole(message, issue);
  if (role !== 'OP') return;
  // A merged forum post can contribute context without filing or closing the other ticket.
  if (message.channel.parent?.type === ChannelType.GuildForum && !isOriginalThread(message.channel, issue)) {
    if (evaluation.shouldFile || evaluation.resolved || issue.filedAt) return;
    return context.processConversationResponse(message, issue, issue.id, evaluation, {
      canReply: () => canBotReplyInThread(message.channel.id),
    });
  }
  if (context.shouldAutoResolve(evaluation, message.author.id, issue.reporterId)) {
    return context.processConversationResponse(message, issue, issue.id, evaluation);
  }

  const updatedIssue = await context.processEvaluation(message.guild, issue, issue.id, evaluation);
  const send = content => message.channel.send(typeof content === 'string' ? { content } : content);
  return runThreadDecision({
    role, issue: updatedIssue, issueId: issue.id, evaluation,
    frustration: detectFrustration(message.content),
    deps: {
      guild: message.guild,
      firestore,
      fileIssue: context.fileIssue,
      send: content => canBotReplyInThread(message.channel.id) && send(content),
      fileSend: send,
      react: emoji => message.react(emoji),
    },
  });
}

async function handleThreadMessage(message) {
  const thread = message.channel;
  if (!thread.isThread()) return false;
  // Discord also emits messageCreate for the starter handled by threadCreate.
  if (message.id === thread.id && isFeedbackThread(thread)) return true;
  // The starter can merge into another ticket. Resolve the final owner only after it settles.
  const starter = starters.get(thread.id);
  if (starter) await starter.catch(() => {}); // The threadCreate handler reports failures.
  const issue = await firestore.getIssueByThreadId(thread.id);
  if (!issue) return false;
  if (message.id === issue.messageId || excluded(message, issue)) return true;

  const text = message.content?.trim();
  if (text) {
    const prefix = message.author.id === issue.reporterId ? '' : `[${message.author.username}]: `;
    await firestore.appendThreadContext(issue.id, `${prefix}${text}`, message.id);
  } else if (!context.collectNewImageUrls([message]).length) {
    return true;
  }

  // Bystander messages are recorded without cancelling the reporter's pending evaluation.
  if (issue.initialProcessing || resolveAuthorRole(message, issue) !== 'OP') return true;
  clearTimeout(pendingUpdates.get(thread.id));
  const timer = setTimeout(() => {
    queueEvaluation(thread.id, () => {
      // A newer reply may have arrived while this job waited behind an evaluation.
      if (pendingUpdates.get(thread.id) !== timer) return;
      pendingUpdates.delete(thread.id);
      return evaluateThread(message, issue.id);
    }).catch(err => console.error('Error processing thread context update:', err));
  }, DEBOUNCE_MS);
  pendingUpdates.set(thread.id, timer);
  return true;
}

module.exports = {
  handleThreadMessage, applyThreadEvaluation, isFeedbackThread, runForumStarter, canBotReplyInThread, _reset,
  shouldAutoResolve: context.shouldAutoResolve, runThreadDecision, IDENTITY_DISCLOSURE,
};
