const { serializeRecipe } = require('../recipes/public');
const { toIsoString } = require('../utils/timestamps');

function serializeIssue(issue) {
  return {
    ...issue,
    createdAt: toIsoString(issue.createdAt),
    updatedAt: toIsoString(issue.updatedAt),
    closedAt: toIsoString(issue.closedAt),
  };
}

function queryLimit(value, fallback) {
  const limit = Number.parseInt(value, 10);
  return Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 500) : fallback;
}

function publicRecipePage(records, { tag, source, search }) {
  const tagFilter = tag?.trim().toLowerCase();
  const sourceFilter = source?.trim().toLowerCase();
  const query = search?.trim().toLowerCase();
  const recipes = [];
  const contributors = new Set();
  for (const record of records) {
    const recipe = serializeRecipe(record);
    if (!recipe) continue;
    if (tagFilter && !recipe.tags.some(t => t.toLowerCase() === tagFilter)) continue;
    if (sourceFilter && recipe.source.toLowerCase() !== sourceFilter) continue;
    if (query && ![recipe.title, recipe.description, recipe.source, recipe.referCode, ...recipe.tags]
      .some(value => value?.toLowerCase().includes(query))) continue;
    recipes.push(recipe);
    if (Array.isArray(record.sharedBy)) {
      for (const user of record.sharedBy) {
        if (user?.id) contributors.add(user.id);
      }
    }
  }
  return { recipes, total: recipes.length, contributorCount: contributors.size };
}

module.exports = { serializeIssue, publicRecipePage, queryLimit };
