const admin = require('firebase-admin');
const { inferSource } = require('./extractors');
const { generateRecipeTags } = require('../services/recipeTagger');

// Both preview modes use the same comparison as their write modes.
async function planRetag(id, recipe, options) {
  const oldTags = Array.isArray(recipe.tags) ? [...recipe.tags].sort() : [];
  const oldSource = recipe.source ?? null;
  const newSource = inferSource(recipe.url);
  const newTags = await generateRecipeTags({ ...recipe, source: newSource }, options);
  const tagsChanged = oldTags.length !== newTags.length || oldTags.some((tag, i) => tag !== newTags[i]);
  if (!tagsChanged && oldSource === newSource) return null;
  return { id, oldTags, newTags, oldSource, newSource, tagsChanged };
}

async function writeRetags(changes, db = admin.firestore()) {
  const batchSize = 500;
  let succeeded = 0;
  for (let i = 0; i < changes.length; i += batchSize) {
    const slice = changes.slice(i, i + batchSize);
    const batch = db.batch();
    for (const { id, newTags, newSource } of slice) {
      batch.update(db.collection('recipes').doc(id), {
        tags: newTags,
        source: newSource,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    try {
      await batch.commit();
      succeeded += slice.length;
    } catch (err) {
      console.error(`[retag] batch ${i / batchSize + 1} failed:`, err);
    }
  }
  return { succeeded, failed: changes.length - succeeded };
}

module.exports = { planRetag, writeRetags };
