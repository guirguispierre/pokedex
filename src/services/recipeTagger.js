const { setTimeout: delay } = require('node:timers/promises');
const { hasOpenRouterConfig } = require('../config/featureGates');
const { extractTags, CANONICAL_TAGS } = require('../recipes/extractors');

const { requestJsonContent, parseJsonContent } = require('./openrouter');

// Module-level throttle: serialize all calls to ~10 req/s regardless of caller.
// This protects us from 429s when multiple callers (retag batch, scrape path,
// auto-scrape trigger) fire concurrent requests.
const MIN_REQUEST_INTERVAL_MS = 100;
const MAX_TAGS = 6;
let lastRequestMs = 0;
let queueTail = Promise.resolve();

async function waitForRequestSlot() {
  // Chain onto the queue tail so calls run sequentially.
  const currentSpot = queueTail.then(async () => {
    const elapsed = Date.now() - lastRequestMs;
    const wait = Math.max(0, MIN_REQUEST_INTERVAL_MS - elapsed);
    if (wait > 0) {
      await delay(wait);
    }
    lastRequestMs = Date.now();
  });
  queueTail = currentSpot.catch(() => {}); // don't let one failure break the chain
  await currentSpot;
}

const CANONICAL_TAG_SET = new Set(CANONICAL_TAGS);

const SYSTEM_PROMPT = `Classify a poke.com recipe, a reusable workflow, using the supplied title and description.
Return a JSON object with a tags array containing up to ${MAX_TAGS} distinct tags from this list.

${CANONICAL_TAGS.join(', ')}

Include only tags supported by the recipe. If none fit, return {"tags":[]}.`;

function fallbackTags(title, description) {
  const text = [title, description].filter(Boolean).join(' ');
  return extractTags(text).slice(0, MAX_TAGS).sort();
}

// The migration supplies its own model, so it never needs the bot's runtime config.
async function generateRecipeTags({ title, description, source }, {
  model,
  appTitle = 'Pokedex Recipe Tagger',
} = {}) {
  if (!hasOpenRouterConfig()) {
    return fallbackTags(title, description);
  }

  const userContent = [
    `Title: ${title || 'unknown'}`,
    `Description: ${description || 'none'}`,
    `Source: ${source || 'unknown'}`,
  ].join('\n');

  try {
    await waitForRequestSlot();
    const content = await requestJsonContent(appTitle, SYSTEM_PROMPT, userContent, model);
    const parsed = parseJsonContent(content);
    if (!Array.isArray(parsed?.tags)) throw new Error('Missing tags array');

    if (parsed.tags.length === 0) return [];
    const tags = new Set();
    for (const value of parsed.tags) {
      if (typeof value !== 'string') continue;
      const tag = value.trim().toLowerCase();
      if (CANONICAL_TAG_SET.has(tag)) tags.add(tag);
      if (tags.size === MAX_TAGS) break;
    }
    if (tags.size) return [...tags].sort();
  } catch (err) {
    console.error('[recipeTagger] Using keyword fallback:', err.message);
  }
  return fallbackTags(title, description);
}

module.exports = { generateRecipeTags, CANONICAL_TAGS };
