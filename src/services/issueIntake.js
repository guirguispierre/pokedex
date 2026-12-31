const { getConfig, getOwnerId } = require('../config/config');
const agentTriage = require('./agentTriage');
const capabilityGap = require('./capabilityGap');
const { reportingChannel, inReportingChannel } = require('./agentTools/reportScope');
const { findDuplicate, findDuplicateAI } = require('./duplicates');
const firestore = require('./firestore');
const { classifyIssue } = require('./openrouter');

function collectAttachments(attachments = []) {
  return Array.from(attachments.values(), att => ({
    url: att.url,
    proxyUrl: att.proxyURL ?? null,
    name: att.name,
    size: att.size,
    contentType: att.contentType || '',
    width: att.width ?? null,
    height: att.height ?? null,
    isImage: att.contentType?.startsWith('image/') || false,
  }));
}

async function classifyReport(text, attachments, context, options = {}) {
  if (getConfig('agent_enabled') === false) {
    const result = await classifyIssue(text, { suggestion: options.trigger === 'suggestion' });
    return {
      ...result,
      target: 'poke_product',
      evidence: result.evidence || { screenshot_text: null, related_issues: null, active_incident: null },
    };
  }

  return agentTriage.triageIssue({
    text,
    images: attachments.filter(a => a.isImage).map(a => a.url),
    ctx: { firestore, ...context },
    parentMessage: options.parentMessage && reportingChannel(context) ? options.parentMessage : null,
    triggerHint: options.trigger || null,
  });
}

function classificationFields(classification) {
  return {
    priority: classification.priority,
    category: classification.category,
    summary: classification.summary,
    reasoning: classification.reasoning,
    target: classification.target || 'poke_product',
    evidence: classification.evidence || null,
    agentMeta: classification.agentMeta || null,
    lastEvaluatedAt: new Date().toISOString(),
  };
}

async function findMatchingIssue(classification, text, context, excludeId) {
  const channel = reportingChannel(context);
  if (!channel) return null;
  try {
    const issues = await firestore.getOpenIssues(100);
    const candidates = issues.filter(issue => issue.id !== excludeId && inReportingChannel(issue, channel, { local: true }));
    const match = findDuplicate(classification.summary, text, candidates);
    if (match) return match;
    const visible = candidates.filter(issue => inReportingChannel(issue, channel));
    return await findDuplicateAI(classification.summary, classification.category, visible);
  } catch (err) {
    console.error('Duplicate detection failed, proceeding with new issue:', err.message);
    return null;
  }
}

async function recordCapabilityGap(gap, issueId, guild) {
  if (!gap || !issueId) return;
  try {
    await capabilityGap.record({
      gap, issueId, guild, firestore,
      ownerId: getOwnerId(),
    });
  } catch (err) {
    console.error('Capability gap record failed:', err.message);
  }
}

module.exports = { collectAttachments, classifyReport, classificationFields, findMatchingIssue, recordCapabilityGap };
