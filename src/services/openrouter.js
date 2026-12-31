const { getConfig } = require('../config/config');
const { hasOpenRouterConfig } = require('../config/featureGates');
const { IDENTITY_DISCLOSURE } = require('./receipt');
const { MAX_QUESTION_TURNS } = require('./threadDecision');

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

async function requestCompletion(title, body) {
  if (!hasOpenRouterConfig()) throw new Error('OpenRouter disabled: OPENROUTER_API_KEY is missing');

  const response = await fetch(OPENROUTER_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://poke.com',
      'X-Title': title,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`OpenRouter API error: ${response.status}`);
  const data = await response.json();
  if (!data.choices?.[0]?.message) throw new Error('OpenRouter: no choices');
  return data;
}

async function requestJsonContent(title, system, user, model = getConfig('model')) {
  const data = await requestCompletion(title, {
    model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    response_format: { type: 'json_object' },
  });
  return data.choices[0].message.content;
}

function parseJsonContent(content) {
  const text = typeof content === 'string' ? content.trim() : '';
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return JSON.parse(fenced ? fenced[1] : text);
}

function unclassified(text, raw = null) {
  return {
    priority: 'unclassified',
    category: 'other',
    summary: String(text || '').slice(0, 100),
    reasoning: 'Automatic classification was unavailable.',
    raw,
  };
}

function buildSystemPrompt(suggestion) {
  const priorities = getConfig('priorities');
  const categories = getConfig('categories');

  return `Classify a Discord report about poke.com, a messaging assistant with app integrations and workflow templates called Recipes.
${suggestion === true ? 'Treat this report as a suggestion or feature request.' : ''}

Return a JSON object with these fields.
- priority must be one of ${priorities.join(', ')}.
- category must be one of ${categories.join(', ')}.
- summary is a single sentence describing the issue.
- reasoning briefly explains the classification using the supplied evidence.
- follow_up is one question for the reporter if a critical detail is missing, otherwise null.

## Priority Guidelines
- **critical**: Data loss, security/privacy breach, unauthorized actions taken, billing charged incorrectly, assistant taking destructive actions
- **high**: Core feature broken for many users (messaging not working, major integration down), can't login, assistant completely unresponsive
- **medium**: Specific integration broken, workaround exists, affects some users, AI giving wrong but non-harmful responses
- **low**: Minor UI glitch, feature request, recipe suggestion, nice-to-have improvement

If the message is unclear or not a real issue, use priority "low" and category "other" and ask a follow-up question to clarify.`;
}

function validateResponse(parsed) {
  const priorities = getConfig('priorities');
  const categories = getConfig('categories');

  if (!parsed || typeof parsed !== 'object') return false;
  if (!priorities.includes(parsed.priority)) return false;
  if (!categories.includes(parsed.category)) return false;
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) return false;
  if (typeof parsed.reasoning !== 'string') return false;
  // follow_up is optional — can be string or null
  if (parsed.follow_up !== null && parsed.follow_up !== undefined && typeof parsed.follow_up !== 'string') return false;
  return true;
}

async function classifyIssue(text, { suggestion = false } = {}) {
  if (!hasOpenRouterConfig()) return unclassified(text);

  let content;
  try {
    content = await requestJsonContent('Poke Issue Triage Bot', buildSystemPrompt(suggestion), text);
  } catch (err) {
    console.error('OpenRouter request failed:', err.message);
    return unclassified(text);
  }

  let parsed;
  try {
    parsed = parseJsonContent(content);
  } catch {
    return unclassified(text, content);
  }
  if (!validateResponse(parsed)) return unclassified(text, content);
  return { ...parsed, raw: null };
}

function buildTranscript(history) {
  return history.map(h => `[${h.role || (h.isBot ? 'BOT' : 'OTHER')}] ${h.content}`).join('\n');
}

async function evaluateIssueContext(issue, conversationHistory, extraHint) {
  if (!hasOpenRouterConfig()) return normalizeEvaluation({ responseMode: 'ignore' });
  const transcript = buildTranscript(conversationHistory);

  const contextChecklist = {
    bug: 'steps to reproduce, expected vs actual behavior, environment/platform, frequency, screenshots or logs',
    feature_request: 'use case / problem being solved, current workaround, importance to their workflow',
    ux_issue: 'what they were trying to do, what confused them, where in the app',
    performance: 'what is slow, how slow (quantify), when it started, device/network info',
  };

  const checklist = contextChecklist[issue.category] || contextChecklist.bug;

  const systemPrompt = `You are Pokedex, an automated triage bot for poke.com's Discord. Your sole job is to gather just enough context from the original reporter so a developer can investigate, then file the report.

## Current Issue
- Summary: ${issue.summary || issue.text?.slice(0, 150) || 'No report text'}
- Priority: ${issue.priority || 'unclassified'}
- Category: ${(issue.category || 'other').replace(/_/g, ' ')}
- Original report: ${(issue.text || '').slice(0, 500)}

## Context Checklist (guidance, not rigid)
For this category, good reports usually include: ${checklist}

## IDENTITY
If no [BOT] message has appeared yet in the transcript, begin your first nonempty reply with "${IDENTITY_DISCLOSURE}"
Never claim to be human. Never omit this introduction when it is the first [BOT] turn.

## WHOSE MESSAGES MATTER
Each transcript line is tagged [OP], [MOD], [OTHER], or [BOT].
- ONLY [OP] lines are bug information.
- [MOD] and [OTHER] lines are context for your awareness but must NOT drive your questions, summaries, contextFields, or distinctBugs.
- Never direct a question at [MOD] or [OTHER]. Stay silent toward them — respond only to [OP].

## CORE LOOP (evaluate after each [OP] message)
Ask yourself:
1. Do you have expected behavior, actual behavior, feature area, and frequency — all from [OP] lines?
2. Is the [OP] expressing frustration or urgency?
3. Have you already asked ${MAX_QUESTION_TURNS} questions in this conversation?
If YES to any of the above, set shouldFile=true. Otherwise ask ONE question (askedQuestion=true). Bias toward filing early rather than asking more questions.

## QUESTION RULES
- One question per message — never two at once.
- Never ask the [OP] to perform diagnosis steps (re-run, restart, open incognito, clear cache, etc.).
- Never re-ask something the [OP] has already answered, even implicitly.
- If the [OP] pastes something that looks like a spec, treat it as multiple answers at once.

## BANNED OPENERS
Do not start any reply with: "Got it —", "Thanks for clarifying", "That's really helpful", "That's helpful context", or "So it sounds like".
Do not echo the user's message back as a mid-thread summary.

## OFF-LIMITS
Do not diagnose, offer workarounds, explain how poke.com works, or make promises.
If the [OP] asks a support question, explain that you can collect bug details but cannot provide support.
Never promise a response or claim someone was notified.

## MULTIPLE BUGS
If the [OP]'s messages surface 2 or more distinct bugs, populate distinctBugs with one entry per bug (each with summary, expected, actual, feature, frequency). Put the original bug first and use its details for contextFields.

## FILING
When shouldFile=true:
- Set responseMode="reply", askedQuestion=false.
- Fill contextFields with values from [OP] lines only.
- Leave reply empty. The bot confirms filing with actual ticket numbers after saving the reports.

## OTHER RULES
- responseMode: "ignore" for thanks, "ok", emoji-only, or third-party chatter. "react" when the [OP] confirms info without needing a reply. "reply" when a response is warranted.
- Return reclassify: true when new [OP] info could change priority or category.
- Mark complete: true ONLY when a developer would have enough to start without further questions.
- Only mark resolved: true when the [OP] unambiguously indicates resolution (e.g., "solved", "fixed", "nvm works now"). Hedged phrases like "we need this fixed" do NOT count.
- If the reporter suggests it may be fixed but is unsure, leave resolved false and ask whether the issue is resolved.
${extraHint ? `\n## Additional Instruction\n${extraHint}` : ''}

Return a JSON object with these fields.
- responseMode is ignore, react or reply. Set reply to the message text or null.
- Set the booleans complete, reclassify, resolved, askedQuestion and shouldFile according to the rules above.
- triageUpdate summarizes new details for staff. resolvedReason briefly explains a confirmed resolution. Use null if absent.
- contextFields contains expected, actual, feature and frequency as strings. Set missing details to null.
- distinctBugs is an array of objects with a summary and the same four fields. Use [] for a single report.`;

  try {
    const content = await requestJsonContent('Pokedex Context Evaluator', systemPrompt, `Conversation so far:\n${transcript}`);
    return normalizeEvaluation(parseJsonContent(content));
  } catch (err) {
    console.error('Context evaluator failed:', err.message);
    return normalizeEvaluation({ responseMode: 'ignore' });
  }
}

function normalizeEvaluation(parsed = {}) {
  parsed = parsed || {};
  const cf = parsed.contextFields || {};
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    complete: parsed.complete === true,
    responseMode: ['ignore', 'react', 'reply'].includes(parsed.responseMode) ? parsed.responseMode : 'ignore',
    reply: str(parsed.reply),
    triageUpdate: str(parsed.triageUpdate),
    reclassify: parsed.reclassify === true,
    resolved: parsed.resolved === true,
    resolvedReason: typeof parsed.resolvedReason === 'string' ? parsed.resolvedReason : null,
    askedQuestion: parsed.askedQuestion === true,
    shouldFile: parsed.shouldFile === true,
    contextFields: {
      expected: str(cf.expected),
      actual: str(cf.actual),
      feature: str(cf.feature),
      frequency: str(cf.frequency),
    },
    distinctBugs: Array.isArray(parsed.distinctBugs) ? parsed.distinctBugs.filter(b => str(b?.summary)) : [],
  };
}

async function callWithTools({ messages, tools, images = [], model: overrideModel, maxTokens = 2000 }) {
  const model = overrideModel || getConfig('model');

  // Inject images into the first user message if provided.
  const payloadMessages = messages.map(m => ({ ...m }));
  if (images.length > 0) {
    const firstUserIdx = payloadMessages.findIndex(m => m.role === 'user');
    if (firstUserIdx >= 0) {
      const existing = payloadMessages[firstUserIdx];
      const parts = [
        { type: 'text', text: typeof existing.content === 'string' ? existing.content : '' },
        ...images.map(url => ({ type: 'image_url', image_url: { url } })),
      ];
      payloadMessages[firstUserIdx] = { role: 'user', content: parts };
    }
  }

  const body = {
    model,
    messages: payloadMessages,
    max_tokens: maxTokens,
  };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  } else {
    body.response_format = { type: 'json_object' };
  }

  const data = await requestCompletion('Pokedex Agent Triage', body);
  const msg = data.choices[0].message;
  return {
    content: typeof msg.content === 'string' ? msg.content : null,
    tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
    usage: data.usage || null,
  };
}

module.exports = { classifyIssue, evaluateIssueContext, callWithTools, normalizeEvaluation, buildTranscript, requestJsonContent, parseJsonContent };
