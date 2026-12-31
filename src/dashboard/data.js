const { toIsoString } = require('../utils/timestamps');

function serializeRecord(record) {
  return {
    ...record,
    createdAt: toIsoString(record.createdAt),
    updatedAt: toIsoString(record.updatedAt),
  };
}

function serializeIssue(issue) {
  return { ...serializeRecord(issue), closedAt: toIsoString(issue.closedAt) };
}

function serializeRecipe(recipe) {
  const result = serializeRecord(recipe);
  if ('reviewedAt' in recipe) result.reviewedAt = toIsoString(recipe.reviewedAt);
  return result;
}

function queryLimit(value, fallback) {
  const limit = Number.parseInt(value, 10);
  return Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 500) : fallback;
}

function filterRecipes(recipes, { tag, source, search }) {
  const tagFilter = tag?.toLowerCase();
  const sourceFilter = source?.toLowerCase();
  const query = search?.toLowerCase();
  return recipes.filter(recipe => {
    const tags = Array.isArray(recipe.tags) ? recipe.tags : [];
    if (tagFilter && !tags.some(t => t.toLowerCase() === tagFilter)) return false;
    if (sourceFilter && recipe.source?.toLowerCase() !== sourceFilter) return false;
    return !query || [recipe.title, recipe.description, ...tags].some(value => value?.toLowerCase().includes(query));
  });
}

module.exports = { serializeIssue, serializeRecipe, queryLimit, filterRecipes };
