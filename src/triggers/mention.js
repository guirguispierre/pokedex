const { EmbedBuilder } = require('discord.js');
const firestore = require('../services/firestore');
const { enqueue } = require('../services/queue');
const { processIssue } = require('../services/pipeline');

// Only a direct @bot user-ping should trigger issue creation.
// discord.js counts @everyone/@here, role pings, AND the replied-to user as a match by
// default. So a mod's @everyone, or someone merely *replying* to a Pokedex message
// (Discord auto-pings the author on reply), would spin up triage. Ignore all of those —
// only an explicitly typed @Pokedex still counts (it lands in parsedUsers).
function mentionsBotDirectly(message, botUser) {
  return message.mentions.has(botUser, {
    ignoreEveryone: true,
    ignoreRoles: true,
    ignoreRepliedUser: true,
  });
}

async function extractParentContext(message) {
  const refId = message?.reference?.messageId;
  if (!refId) return null;
  try {
    const parent = await message.channel.messages.fetch(refId);
    if (!parent) return null;
    return {
      content: String(parent.content || '').slice(0, 1000),
      author: parent.author?.username || 'unknown',
    };
  } catch {
    return null;
  }
}

// Per-user rate limiting for issue submissions (5 per 5 minutes)
const mentionRateLimits = new Map();
const MENTION_RATE_WINDOW_MS = 5 * 60_000;
const MENTION_RATE_MAX = 5;

function checkMentionRateLimit(userId) {
  const now = Date.now();
  const bucket = mentionRateLimits.get(userId);
  if (!bucket || now > bucket.resetAt) {
    mentionRateLimits.set(userId, { count: 1, resetAt: now + MENTION_RATE_WINDOW_MS });
    return true;
  }
  if (bucket.count >= MENTION_RATE_MAX) return false;
  bucket.count++;
  return true;
}

async function handleMention(message) {
  const text = message.content.replace(/<@!?\d+>/g, '').trim();

  if (!text) {
    const embed = new EmbedBuilder()
      .setTitle('Hey! I\'m Pokedex')
      .setColor(0x5865f2)
      .setDescription('I help identify and organize bugs for the engineering team. Here\'s how to use me:')
      .addFields(
        {
          name: 'Report an Issue',
          value: '**@mention me** with a description of the problem\nExample: `@Pokedex my gmail won\'t sync`',
        },
        {
          name: 'Flag a Message',
          value: 'React with 🐛 on any message to report it as an issue\nReact with 💡 to submit it as a suggestion',
        },
        {
          name: 'Commands',
          value: '`/help` — Full list of commands and settings\n`/config list` — View bot settings',
        },
      )
      .setFooter({ text: 'Identifying bugs so engineers don\'t have to hunt for them' });

    await message.reply({ embeds: [embed] });
    return;
  }

  if (!firestore.isEnabled()) {
    return message.reply('Issue reporting is unavailable because Firebase is not configured.');
  }

  // Rate limit issue submissions per user
  if (!checkMentionRateLimit(message.author.id)) {
    await message.reply('You\'re submitting issues too quickly. Please wait a few minutes before reporting another.');
    return;
  }

  const parent = await extractParentContext(message);
  enqueue(() => processIssue(message, text, {
    parentMessage: parent ? { ...parent, replierUsername: message.author.username } : null,
    trigger: 'mention',
  }));
}

module.exports = { handleMention, extractParentContext, mentionsBotDirectly };
