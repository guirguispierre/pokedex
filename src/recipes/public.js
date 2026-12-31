const { inferSource } = require('./extractors');

function recipeLink(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
  const source = inferSource(value);
  if (!source) return null;
  const url = new URL(value);
  if (url.username || url.password || url.port) return null;
  // Keep only the identifiers needed for YouTube playback. Discard tracking
  // parameters and fragments from user-submitted share links.
  const query = new URLSearchParams();
  if (source === 'YouTube') {
    for (const key of ['v', 'list', 't']) {
      if (url.searchParams.has(key)) query.set(key, url.searchParams.get(key));
    }
  }
  url.search = query.toString();
  url.hash = '';
  return { source, url };
}

// Some older scraped descriptions still include Discord mentions or message links.
function displayText(value, limit) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/https?:\/\/\S+|(?:[\w-]+\.)?discord(?:app)?\.(?:com|net|gg)\/\S+/gi, '')
    .replace(/<?(?:@[!&]?|#)\d+>?|\b\d{17,20}\b/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, limit);
}

function recipeTitle(recipe) {
  const title = typeof recipe.title === 'string' ? recipe.title.trim() : '';
  if (title && !/^untitled( recipe)?$/i.test(title)) return title;
  return displayText(recipe.description, 80) || (recipe.source ? `${recipe.source} recipe` : 'Recipe');
}

// Only publish fields rendered by the community page. Never spread a Firestore
// document here: it includes Discord IDs, review history and original sharers.
function serializeRecipe(recipe) {
  if (recipe.status !== 'approved') return null;
  const link = recipeLink(recipe.url);
  if (!link) return null;
  const { source, url } = link;
  const tags = Array.isArray(recipe.tags) ? recipe.tags : [];
  const description = displayText(recipe.description, 150);
  const title = recipeTitle({ title: displayText(recipe.title, 80), source, description }).slice(0, 80);
  return {
    url: url.href,
    source,
    title,
    description,
    referCode: source === 'Poke' ? url.pathname.split('/').filter(Boolean).at(-1) || null : null,
    tags: tags.map(tag => displayText(tag, 80)).filter(Boolean),
    shareCount: Number.isSafeInteger(recipe.shareCount) && recipe.shareCount > 0 ? recipe.shareCount : 1,
  };
}

module.exports = { recipeLink, recipeTitle, serializeRecipe };
