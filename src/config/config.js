const fileDefaults = require('../../config.json');
let firestoreOverrides = {};
let firestoreService;

function setFirestoreService(service) {
  firestoreService = service;
}

function getConfig(key) {
  if (Object.hasOwn(firestoreOverrides, key)) return firestoreOverrides[key];
  if (Object.hasOwn(fileDefaults, key)) return fileDefaults[key];
}

function getOwnerId() {
  return getConfig('pokedex_owner_id') || process.env.POKEDEX_OWNER_ID || null;
}

function getAllConfig() {
  return { ...fileDefaults, ...firestoreOverrides };
}

function parseConfigValue(key, input) {
  if (!Object.hasOwn(fileDefaults, key)) throw new Error(`Unknown config key: ${key}`);
  const base = fileDefaults[key];
  if (typeof base === 'boolean') {
    if (input === 'true' || input === 'false') return input === 'true';
    throw new Error('Use true or false for this setting.');
  }
  if (typeof base === 'number') {
    const value = Number(input);
    if (!input.trim() || !Number.isSafeInteger(value) || value < 0) throw new Error('Use a non-negative integer.');
    return value;
  }
  if (Array.isArray(base)) return input.split(',').map(item => item.trim()).filter(Boolean);
  return input;
}

async function setConfigOverride(key, value, userId) {
  if (!Object.hasOwn(fileDefaults, key)) throw new Error(`Unknown config key: ${key}`);
  await firestoreService.setConfigOverride(key, value, userId);
  firestoreOverrides[key] = value;
}

async function resetConfigOverride(key) {
  if (!Object.hasOwn(fileDefaults, key)) throw new Error(`Unknown config key: ${key}`);
  await firestoreService.deleteConfigOverride(key);
  delete firestoreOverrides[key];
}

async function init() {
  firestoreOverrides = firestoreService ? await firestoreService.getAllConfigOverrides() : {};
  // Older /config writes stored numeric settings and single-entry lists as strings.
  for (const [key, value] of Object.entries(firestoreOverrides)) {
    if (typeof value !== 'string' || !Object.hasOwn(fileDefaults, key)) continue;
    try {
      firestoreOverrides[key] = parseConfigValue(key, value);
    } catch {
      console.warn(`Ignoring invalid override for ${key}`);
      delete firestoreOverrides[key];
    }
  }
}

module.exports = { init, parseConfigValue, getConfig, getAllConfig, getOwnerId, setConfigOverride, resetConfigOverride, setFirestoreService };
