// Firestore reads return Timestamp instances. Older records also use ISO text or epoch milliseconds.
function toDate(value) {
  try {
    if (typeof value?.toDate === 'function') value = value.toDate();
    if (typeof value === 'string' || typeof value === 'number') value = new Date(value);
    return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
  } catch {
    return null;
  }
}

function toIsoString(value) {
  return toDate(value)?.toISOString() ?? null;
}

module.exports = { toDate, toIsoString };
