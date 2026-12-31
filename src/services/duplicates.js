/**
 * Duplicate issue detection — Jaccard (fast) + AI-powered (accurate).
 */

const { requestJsonContent, parseJsonContent } = require('./openrouter');
const { hasOpenRouterConfig } = require('../config/featureGates');

function tokenize(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .filter(w => w.length > 2);
}

function jaccardSimilarity(a, b) {
  const setA = new Set(tokenize(a));
  const setB = new Set(tokenize(b));
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const word of setA) {
    if (setB.has(word)) intersection++;
  }

  const union = setA.size + setB.size - intersection;
  return intersection / union;
}

/**
 * Fast Jaccard-based duplicate finder (pre-filter).
 */
function findDuplicate(newSummary, newText, existingIssues, threshold = 0.4) {
  let bestMatch = null;
  let bestScore = 0;

  for (const issue of existingIssues) {
    const summarySim = jaccardSimilarity(newSummary, issue.summary || '');
    const textSim = jaccardSimilarity(newText, issue.text || '');
    const score = (summarySim * 0.6) + (textSim * 0.4);

    if (score > bestScore) {
      bestScore = score;
      bestMatch = { issue, score, summarySimilarity: summarySim, textSimilarity: textSim };
    }
  }

  if (bestMatch && bestScore >= threshold) {
    return bestMatch;
  }

  return null;
}

function formatIssues(issues) {
  return issues.map((issue, i) => {
    const reporters = (issue.reporterIds || []).length || 1;
    return `[${i + 1}] ID: ${issue.id} | Category: ${issue.category || 'other'} | Priority: ${issue.priority || 'medium'} | Reporters: ${reporters}\nSummary: ${issue.summary || 'No summary'}`;
  }).join('\n\n');
}

/**
 * AI-powered duplicate detection via OpenRouter.
 * Sends the new issue summary + category against a list of existing open issues
 * and asks the AI to identify if it's a duplicate.
 *
 * @param {string} newSummary - Summary of the new issue
 * @param {string} newCategory - Category of the new issue
 * @param {Array} existingIssues - Array of existing open issues (need id, summary, category)
 * @param {number} confidenceThreshold - Minimum confidence to consider a match (0-100), default 70
 * @returns {Object|null} { issue, score } or null
 */
async function findDuplicateAI(newSummary, newCategory, existingIssues, confidenceThreshold = 70) {
  if (!existingIssues || existingIssues.length === 0) return null;
  if (!hasOpenRouterConfig()) return null;

  const candidates = existingIssues.slice(0, 50);
  const issueList = formatIssues(candidates);

  const systemPrompt = `You are a duplicate issue detector for poke.com's issue tracker. Your job is to determine if a NEW issue is a duplicate of any EXISTING issue.

Two issues are duplicates if they describe the SAME specific problem or feature request. Issues in the same product area but about DIFFERENT problems are NOT duplicates.

Examples:
- "Gmail labels not applying" and "Labels fail when applied to threads" → DUPLICATE (same bug)
- "Gmail labels not applying" and "Gmail sync is slow" → NOT DUPLICATE (different problems in same area)
- "Add PayPal payouts" and "Add crypto payouts" → NOT DUPLICATE (different feature requests, though related)
- "iMessage not sending" and "Messages stuck in iMessage" → DUPLICATE (same core problem)

## Existing Issues
${issueList}

## New Issue
Category: ${newCategory || 'other'}
Summary: ${newSummary}

If the new issue is a duplicate of an existing one, return:
{"isDuplicate": true, "matchIndex": <1-based index from list>, "confidence": <0-100>, "reason": "brief explanation"}

If NOT a duplicate, return:
{"isDuplicate": false, "confidence": 0, "reason": "brief explanation"}

Return ONLY valid JSON.`;

  try {
    const content = await requestJsonContent(
      'Pokedex Duplicate Detector', systemPrompt,
      `Is this new issue a duplicate of any existing issue?\n\nNew issue summary: ${newSummary}\nCategory: ${newCategory}`,
    );
    const parsed = parseJsonContent(content);
    if (parsed.isDuplicate !== true || !Number.isFinite(parsed.confidence)
        || parsed.confidence < confidenceThreshold || parsed.confidence > 100
        || !Number.isInteger(parsed.matchIndex)) return null;

    const issue = candidates[parsed.matchIndex - 1];
    if (!issue) return null;
    return { issue, score: parsed.confidence / 100, reason: parsed.reason || 'AI-detected duplicate' };
  } catch (err) {
    console.error('AI duplicate detection failed:', err.message);
    return null;
  }
}

/**
 * AI-powered batch duplicate detection — finds all duplicate clusters among a set of issues.
 * Used by the /feedback-triage reorganize command.
 *
 * @param {Array} issues - All open issues to check for duplicates
 * @returns {Array} Array of clusters: [{ canonical: issue, duplicates: [issue, ...], reason }]
 */
async function findDuplicateClustersAI(issues) {
  if (!issues || issues.length < 2) return [];
  if (!hasOpenRouterConfig()) return [];

  const candidates = issues.slice(0, 60);
  const issueList = formatIssues(candidates);

  const systemPrompt = `You are a duplicate issue detector for poke.com's issue tracker. Analyze ALL of these issues and identify groups of duplicates — issues that describe the SAME specific problem or feature request.

Rules:
- Two issues are duplicates ONLY if they describe the SAME specific problem or request
- Issues in the same product area but about DIFFERENT problems are NOT duplicates
- Each group should have a "canonical" issue (the one with the most detail or most reporters) and "duplicates" (the others that should be merged into it)
- Issues that have no duplicates should NOT appear in any group

## Issues
${issueList}

Return ONLY valid JSON:
{
  "clusters": [
    {
      "canonicalIndex": <1-based index of the main issue to keep>,
      "duplicateIndices": [<1-based indices of issues to merge into canonical>],
      "reason": "Why these are the same issue"
    }
  ]
}

If no duplicates are found, return: {"clusters": []}`;

  try {
    const content = await requestJsonContent(
      'Pokedex Duplicate Cluster Detector', systemPrompt, 'Find all duplicate clusters in the issues listed above.',
    );
    const { clusters } = parseJsonContent(content);
    if (!Array.isArray(clusters)) return [];

    // Never merge an issue outside the submitted list or into more than one group.
    const assigned = new Set();
    const result = [];
    for (const group of clusters) {
      if (!Number.isInteger(group?.canonicalIndex) || !Array.isArray(group.duplicateIndices)) continue;
      const canonical = candidates[group.canonicalIndex - 1];
      if (!canonical || assigned.has(canonical.id)) continue;

      const duplicates = [];
      for (const index of group.duplicateIndices) {
        if (!Number.isInteger(index)) continue;
        const issue = candidates[index - 1];
        if (!issue || issue.id === canonical.id || assigned.has(issue.id)) continue;
        assigned.add(issue.id);
        duplicates.push(issue);
      }
      if (duplicates.length) {
        assigned.add(canonical.id);
        result.push({ canonical, duplicates, reason: group.reason || 'AI-detected duplicates' });
      }
    }
    return result;
  } catch (err) {
    console.error('AI duplicate cluster detection failed:', err.message);
    return [];
  }
}

module.exports = { findDuplicate, findDuplicateAI, findDuplicateClustersAI, jaccardSimilarity };
