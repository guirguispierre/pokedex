const { jaccardSimilarity } = require('../duplicates');
const { reportingChannel, inReportingChannel } = require('./reportScope');
const { toIsoString } = require('../../utils/timestamps');

async function searchIssues(args, ctx) {
  const query = String(args?.query || '').trim();
  const limit = Math.max(1, Math.min(10, Number(args?.limit) || 5));
  const channel = reportingChannel(ctx);
  if (!query || !channel) return [];

  let candidates = [];
  try {
    candidates = await ctx.firestore.searchOpenIssuesForAgent(query, 50);
  } catch (err) {
    console.error('[search_issues] firestore failed:', err.message);
    return [];
  }

  const visible = candidates.filter(issue => inReportingChannel(issue, channel));
  const scored = visible.map(issue => {
    const sumSim = jaccardSimilarity(query, issue.summary || '');
    const textSim = jaccardSimilarity(query, issue.text || '');
    const similarity = Math.max(sumSim, textSim * 0.8);
    return {
      id: issue.id,
      summary: (issue.summary || '').slice(0, 300),
      status: issue.status || 'open',
      priority: issue.priority || 'unknown',
      category: issue.category || 'other',
      createdAt: toIsoString(issue.createdAt),
      similarity: Math.round(similarity * 100) / 100,
    };
  });

  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.filter(issue => issue.similarity > 0).slice(0, limit);
}

const schema = {
  type: 'function',
  function: {
    name: 'search_issues',
    description: 'Search matching open issues in the same publicly readable channel or thread. Use this to find potential duplicates or related reports before classifying a new issue.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search text (keywords or a short phrase).' },
        limit: { type: 'integer', description: 'Max results (1-10).', default: 5 },
      },
      required: ['query'],
    },
  },
};

module.exports = { searchIssues, schema };
