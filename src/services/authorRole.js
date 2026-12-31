const { PermissionFlagsBits } = require('discord.js');

// Best-effort role for a Discord message relative to an issue. Never throws.
function resolveAuthorRole(message, issue) {
  const authorId = message?.author?.id;
  if (message?.author?.bot) return 'BOT';

  // Firestore stores reporter records, while older tickets may contain bare IDs.
  const reporters = Array.isArray(issue?.reporterIds) ? issue.reporterIds : [];
  if (authorId && (authorId === issue?.reporterId || reporters.some(r => (r?.id ?? r) === authorId))) return 'OP';

  try {
    if (message?.member?.permissions?.has?.(PermissionFlagsBits.ManageMessages)) return 'MOD';
  } catch {
    // ignore — fall through to OTHER
  }
  return 'OTHER';
}

module.exports = { resolveAuthorRole };
