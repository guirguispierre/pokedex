const { requestJsonContent, parseJsonContent } = require('./openrouter');
const { hasOpenRouterConfig } = require('../config/featureGates');

const CLUSTER_LIMIT = 60;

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
  return JSON.stringify(issues.map((issue, i) => ({
    index: i + 1,
    category: issue.category,
    priority: issue.priority,
    summary: issue.summary,
    reporters: issue.reporterIds?.length || (issue.reporterId ? 1 : undefined),
  })));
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

  const systemPrompt = `Compare the new report to the numbered candidates.
Match only the same specific problem or request. A shared feature alone is insufficient.
Return a JSON object with isDuplicate (boolean), matchIndex (the matching candidate index or null),
and confidence (number from 0 to 100).`;

  try {
    const content = await requestJsonContent(
      'Pokedex Duplicate Detector', systemPrompt,
      `Candidates: ${issueList}\\nNew report: ${JSON.stringify({ summary: newSummary, category: newCategory })}`,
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
 * @returns {Promise<Array|null>} Verified groups, or null if the scan failed.
 */
async function findDuplicateClustersAI(issues) {
  if (!issues || issues.length < 2) return [];
  if (!hasOpenRouterConfig()) return null;

  const candidates = issues.slice(0, CLUSTER_LIMIT);
  const systemPrompt = `Group the numbered reports that describe the same specific problem or request.
A shared feature alone is insufficient. Each report can appear in at most one group.
Return a JSON object with a clusters array. Each group must include canonicalIndex (the index
of the most detailed report), duplicateIndices (an array of other matching indices) and a short reason.
Use {"clusters":[]} when no reports match.`;

  try {
    const content = await requestJsonContent('Pokedex Duplicate Cluster Detector', systemPrompt, formatIssues(candidates));
    const { clusters } = parseJsonContent(content);
    if (!Array.isArray(clusters)) return null;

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
    return clusters.length && !result.length ? null : result;
  } catch (err) {
    console.error('AI duplicate cluster detection failed:', err.message);
    return null;
  }
}

module.exports = { CLUSTER_LIMIT, findDuplicate, findDuplicateAI, findDuplicateClustersAI, jaccardSimilarity };
