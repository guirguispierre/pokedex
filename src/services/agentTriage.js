const { getConfig } = require('../config/config');
const agentTools = require('./agentTools');
const { parseJsonContent } = require('./openrouter');

const VALID_PRIORITIES = ['critical', 'high', 'medium', 'low', 'unclassified'];
const VALID_TARGETS = ['poke_product', 'pokedex_bot'];

function buildSystemPrompt() {
  const priorities = getConfig('priorities') || ['critical', 'high', 'medium', 'low'];
  const categories = getConfig('categories') || ['bug', 'feature_request', 'ux_issue', 'performance', 'security', 'suggestion', 'other'];

  return `You are Pokedex, the Discord issue triage bot for poke.com.

## Platform Context
poke.com is a messaging assistant that connects to other apps. Recipes are workflow templates.

## Your job
Classify the report using the supplied text and any images. Only use tools when you need more evidence.

## Target routing
- target: "pokedex_bot" — the report concerns Pokedex, this Discord bot.
- target: "poke_product" — the complaint is about poke.com the product (integrations, AI behavior, messaging, etc.). This is the default.

## Capability gaps
If a missing capability prevented you from classifying this report, describe what was missing and why in capability_gap. Otherwise return null.

## Vision
If an image is attached, extract visible error text, which screen/app is shown, and any relevant app state. Put findings in evidence.screenshot_text.

## Mention type (only set when called for a mention trigger; otherwise omit)
Set mentionType to one of:
- "new_issue": the message (or its parent, on a reply) describes a real issue. Proceed with full classification.
- "followup_on_existing": this is conversation about an already-reported issue. Use search_issues to find a match. Include the returned ID in evidence.related_issues.
- "chatter": casual mention with no report or question.
- "question_to_bot": the user asks how to use Pokedex. The bot will send its help message.

## Output
Return a JSON object. Use null for missing optional fields.
- priority must be one of ${priorities.join(', ')}.
- category must be one of ${categories.join(', ')}.
- Include target, a one-line summary and brief reasoning based on the report.
- follow_up is a single question if more information is needed.
- evidence can include screenshot_text, related_issues (only IDs returned by search_issues), and active_incident (only from get_poke_status).
- capability_gap can contain a short title and a one-sentence detail.
- For mentions, include mentionType as described above.`;
}

function parseClassification(content) {
  let parsed;
  try { parsed = parseJsonContent(content); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  if (!VALID_PRIORITIES.includes(parsed.priority)) parsed.priority = 'unclassified';
  if (!VALID_TARGETS.includes(parsed.target)) parsed.target = 'poke_product';
  const validCategories = getConfig('categories') || ['bug', 'feature_request', 'ux_issue', 'performance', 'security', 'suggestion', 'other'];
  if (!validCategories.includes(parsed.category)) parsed.category = 'other';
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) return null;
  parsed.reasoning = typeof parsed.reasoning === 'string' ? parsed.reasoning : '';
  parsed.follow_up = typeof parsed.follow_up === 'string' ? parsed.follow_up.trim() || null : null;
  if (!parsed.evidence || typeof parsed.evidence !== 'object' || Array.isArray(parsed.evidence)) parsed.evidence = {};
  parsed.evidence.screenshot_text = parsed.evidence.screenshot_text || null;
  parsed.evidence.related_issues = Array.isArray(parsed.evidence.related_issues)
    ? parsed.evidence.related_issues.filter(id => typeof id === 'string' && id.trim()) : null;
  parsed.evidence.active_incident = parsed.evidence.active_incident || null;
  parsed.capability_gap = parsed.capability_gap && typeof parsed.capability_gap === 'object'
    ? { title: String(parsed.capability_gap.title || '').slice(0, 100), detail: String(parsed.capability_gap.detail || '').slice(0, 500) }
    : null;
  parsed.mentionType = ['new_issue', 'followup_on_existing', 'chatter', 'question_to_bot'].includes(parsed.mentionType)
    ? parsed.mentionType
    : null;
  return parsed;
}

function fallbackClassification(text, reason, meta = { toolCallsMade: 0, durationMs: 0 }) {
  return {
    priority: 'unclassified',
    category: 'other',
    target: 'poke_product',
    summary: String(text || '').slice(0, 100),
    reasoning: 'Automatic classification was unavailable.',
    follow_up: null,
    evidence: { screenshot_text: null, related_issues: null, active_incident: null },
    capability_gap: null,
    agentMeta: { fallbackReason: reason, ...meta },
  };
}

async function triageIssue({ text, images = [], ctx, openrouter, parentMessage = null, triggerHint = null }) {
  const or = openrouter || require('./openrouter');
  const configuredMax = getConfig('agent_max_tool_calls');
  const maxToolCalls = Number.isSafeInteger(configuredMax) && configuredMax >= 0 ? configuredMax : 5;
  const startedAt = Date.now();

  const triggerLine = triggerHint === 'mention' ? '(Trigger: mention. Set mentionType in your output.)\n\n' : '';
  const baseContent = parentMessage
    ? `PARENT MESSAGE (the mention was a reply to this — classify its content, not the reply wrapper):\n[${parentMessage.author}]: ${parentMessage.content}\n\nREPLY FROM ${parentMessage.replierUsername || 'replier'}:\n${text}`
    : text;
  const userContent = triggerLine + baseContent;

  const messages = [
    { role: 'system', content: buildSystemPrompt() + (triggerHint === 'suggestion'
      ? '\nThe suggestion reaction marked this message as a proposed change.' : '') },
    { role: 'user', content: userContent },
  ];

  const visibleIssueIds = new Set();
  let toolCallsMade = 0;
  let pendingImages = images;
  const metadata = () => ({ toolCallsMade, durationMs: Date.now() - startedAt, modelUsed: getConfig('model') });

  // Each pass either returns, retries once without images, or spends at least one tool call.
  while (true) {
    let response;
    try {
      response = await or.callWithTools({ messages, tools: agentTools.TOOL_SCHEMAS, images: pendingImages });
      pendingImages = [];
    } catch (err) {
      if (pendingImages.length) {
        pendingImages = [];
        continue;
      }
      return fallbackClassification(text, `openrouter_error: ${String(err.message).slice(0, 200)}`, metadata());
    }

    const calls = response.tool_calls;
    if (!calls?.length) {
      const classification = parseClassification(response.content);
      if (!classification) return fallbackClassification(text, 'invalid_json', metadata());
      // Only IDs returned by the scoped search can be used to link a follow-up.
      const related = classification.evidence.related_issues?.filter(id => visibleIssueIds.has(id));
      classification.evidence.related_issues = related?.length ? related : null;
      return { ...classification, agentMeta: metadata() };
    }

    // A parallel tool batch needs a response for every requested call. Reject it as a unit.
    if (toolCallsMade + calls.length > maxToolCalls) {
      return fallbackClassification(text, 'budget_exhausted', metadata());
    }
    if (calls.some(call => !call?.id || !call.function?.name)) {
      return fallbackClassification(text, 'invalid_tool_call', metadata());
    }
    messages.push({ role: 'assistant', content: response.content, tool_calls: calls });
    for (const call of calls) {
      let args;
      try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = {}; }
      const result = await agentTools.dispatch(call.function?.name, args, ctx);
      if (call.function.name === 'search_issues' && Array.isArray(result)) {
        for (const issue of result) visibleIssueIds.add(issue.id);
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 6000) });
      toolCallsMade++;
    }
  }
}

module.exports = { triageIssue, parseClassification, fallbackClassification };
