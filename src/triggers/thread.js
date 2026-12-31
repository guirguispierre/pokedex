const firestore = require('../services/firestore');
const agentTriage = require('../services/agentTriage');
const { getConfig } = require('../config/config');
const context = require('../services/contextEvaluator');
const { fetchChannelMessages } = require('../utils/channelMessages');
const { decideThreadAction } = require('../services/threadDecision');
const { detectFrustration } = require('../services/frustration');
const { resolveAuthorRole } = require('../services/authorRole');
const { buildTurnCapNotice } = require('../services/receipt');

// Debounce map — wait a bit in case the user sends multiple messages quickly
const pendingUpdates = new Map();
const DEBOUNCE_MS = 5000;

const IDENTITY_DISCLOSURE = "I'm pokedex, an automated bot that collects bug details for the engineering team. I'm not support — I'll ask 1–3 quick questions, then file your report. A human follows up from there.";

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
      if (!issue.identityDisclosed) {
        await deps.firestore.setIdentityDisclosed(issueId);
        if (fileSender) await fileSender(IDENTITY_DISCLOSURE);
      }
      // Tell the reporter the question loop is over and where to add more later.
      // Only fires when the loop stopped because we hit the question cap — other
      // file reasons (sufficient info, frustration, model decision) get the
      // structured receipt by itself.
      if (decision.reason === 'turn-cap' && fileSender) {
        await fileSender(buildTurnCapNotice());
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
  if (issue?.id !== issueId || issue.initialProcessing) return;
  const role = resolveAuthorRole(message, issue);
  if (role !== 'OP') return;

  const startedAt = new Date().toISOString();
  const messages = await fetchChannelMessages(thread, 500);
  const participants = messages.filter(m => m.author?.id && !m.webhookId && !m.system
    && m.author.id === (m.author.bot ? message.client?.user?.id : message.author.id));
  const history = context.buildConversationHistory(participants, issue);
  const hint = await describeScreenshots(message, issue, history);

  // A merged ticket can include notes from other threads. Use only this thread's reporter messages.
  const threadContext = history.filter(m => m.role === 'OP').map(m => ({ text: m.content }));
  const report = { ...issue, threadContext };
  if (issue.channelId !== thread.id && issue.messageId !== thread.id) {
    report.text = threadContext.find(entry => entry.text)?.text || message.content;
    report.summary = report.text?.slice(0, 100) || 'Follow-up report';
  }
  const { text, summary, category, priority } = report;
  const evaluation = await context.evaluateContext({ text, summary, category, priority }, history, hint);

  if (context.shouldAutoResolve(evaluation, message.author.id, issue.reporterId)) {
    await context.processConversationResponse(message, issue, issueId, evaluation);
  } else {
    const updatedIssue = await context.processEvaluation(message.guild, report, issueId, evaluation);
    const send = content => thread.send(typeof content === 'string' ? { content } : content);
    await runThreadDecision({
      role, issue: updatedIssue, issueId, evaluation,
      frustration: detectFrustration(message.content),
      deps: {
        guild: message.guild,
        firestore,
        fileIssue: context.fileIssue,
        send: content => canBotReplyInThread(thread.id) && send(content),
        fileSend: send,
        react: emoji => message.react(emoji),
      },
    });
  }

  // Screenshots sent while evaluating belong to the next batch.
  await firestore.setIssueLastEvaluatedAt(issueId, startedAt);
}

async function handleThreadMessage(message) {
  if (!message.channel.isThread()) return false;
  const issue = await firestore.getIssueByThreadId(message.channel.id);
  if (!issue) return false;
  if (issue.initialProcessing || issue.excludedMessageIds?.includes(message.id)
      || issue.excludeModeUserIds?.includes(message.author.id)) return true;

  const text = message.content?.trim();
  if (text) {
    const prefix = message.author.id === issue.reporterId ? '' : `[${message.author.username}]: `;
    await firestore.appendThreadContext(issue.id, `${prefix}${text}`, message.id);
  } else if (!context.collectNewImageUrls([message]).length) {
    return true;
  }

  // Bystander messages are recorded without cancelling the reporter's pending evaluation.
  if (resolveAuthorRole(message, issue) !== 'OP') return true;
  clearTimeout(pendingUpdates.get(issue.id));
  pendingUpdates.set(issue.id, setTimeout(() => {
    pendingUpdates.delete(issue.id);
    evaluateThread(message, issue.id).catch(err => console.error('Error processing thread context update:', err));
  }, DEBOUNCE_MS));
  return true;
}

module.exports = {
  handleThreadMessage, canBotReplyInThread, _reset,
  shouldAutoResolve: context.shouldAutoResolve, runThreadDecision, IDENTITY_DISCLOSURE,
};
