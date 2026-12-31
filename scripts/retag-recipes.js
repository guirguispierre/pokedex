#!/usr/bin/env node
/**
 * Retroactively re-generate `source` and `tags` for every recipe in Firestore
 * using OpenRouter AI tagging with a canonical ~40-tag vocabulary.
 *
 * Falls back to keyword-based extractTags (from src/recipes/extractors.js) on
 * any OpenRouter failure so the script never fails silently on network errors.
 *
 * Usage:
 *   node scripts/retag-recipes.js           # dry run — logs changes, writes nothing
 *   node scripts/retag-recipes.js --write   # apply changes
 *
 * Requires:
 *   FIREBASE_SERVICE_ACCOUNT (JSON or base64), or
 *   FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY
 *   OPENROUTER_API_KEY
 *   OPENROUTER_MODEL (optional, defaults to 'openai/gpt-4o-mini')
 */

require('dotenv').config();
const admin = require('firebase-admin');
const { parseFirebaseCredentials } = require('../src/config/firebaseCredentials');
const { planRetag, writeRetags } = require('../src/recipes/retag');

const WRITE = process.argv.includes('--write');
const MODEL = process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini';

function initFirebase() {
  if (admin.apps.length > 0) return;
  const { credentials, missing } = parseFirebaseCredentials();
  if (!credentials) throw new Error(`Missing or invalid ${missing.join(', ')}`);
  admin.initializeApp({
    credential: admin.credential.cert(credentials),
  });
}

async function main() {
  initFirebase();
  const db = admin.firestore();

  console.log(WRITE ? '=== WRITE mode ===' : '=== DRY RUN (no changes will be written) ===');
  console.log(`Model: ${MODEL}`);

  const snap = await db.collection('recipes').get();
  console.log(`Scanning ${snap.size} recipes...\n`);

  const changes = [];
  let unchangedCount = 0;

  for (const doc of snap.docs) {
    const data = doc.data();
    const change = await planRetag(doc.id, data, {
      model: MODEL,
      appTitle: 'Pokedex Recipe Tagger (migration)',
    });
    if (!change) {
      unchangedCount++;
      continue;
    }

    const { oldSource, newSource, newTags, tagsChanged } = change;
    console.log(`[${doc.id.slice(0, 8)}] ${data.title?.slice(0, 50) ?? '<no title>'}`);
    if (oldSource !== newSource) {
      console.log(`  source: ${JSON.stringify(oldSource)} → ${JSON.stringify(newSource)}`);
    }
    if (tagsChanged) {
      console.log(`  tags:   ${JSON.stringify(data.tags)} → ${JSON.stringify(newTags)}`);
    }

    changes.push(change);
  }

  console.log('');
  console.log(`Total:     ${snap.size}`);
  console.log(`Changed:   ${changes.length}`);
  console.log(`Unchanged: ${unchangedCount}`);

  if (!WRITE) {
    console.log(`\n(dry run — re-run with --write to apply)`);
    return;
  }

  const { succeeded, failed } = await writeRetags(changes);
  console.log(`Written: ${succeeded}`);
  if (failed) throw new Error(`${failed} recipe updates failed`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
