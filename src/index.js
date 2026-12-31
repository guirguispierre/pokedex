require('dotenv/config');
const { Client, GatewayIntentBits, Partials, REST, Routes, ActivityType } = require('discord.js');
const firestore = require('./services/firestore');
const config = require('./config/config');
const triage = require('./services/triage');
const { handleMention, mentionsBotDirectly } = require('./triggers/mention');
const { handleReaction } = require('./triggers/reaction');
const { handleThreadMessage } = require('./triggers/thread');
const { handleForumPost } = require('./triggers/forum');
const { handleAutoScrape } = require('./triggers/autoscrape');
const automod = require('./services/automod');
const scamscan = require('./services/scamscan');
const { loadCommands, toRegistrationBody } = require('./commandLoader');
const { createFetcher } = require('./services/statusFetcher');
const { createStore: createStatusStore } = require('./services/statusStore');
const { createPoller: createStatusPoller } = require('./services/statusPoller');
const { syncPendingWebhookMessage } = require('./services/mcpApproval');
const { handleInteraction } = require('./interactions');
const { startDashboard } = require('./dashboard/server');
const { installShutdown } = require('./utils/shutdown');
const { hasDiscordConfig } = require('./config/featureGates');
const { guildEvents } = require('./utils/guildEvents');

if (!hasDiscordConfig()) {
  console.error('Set DISCORD_TOKEN, DISCORD_APP_ID and DISCORD_GUILD_ID to start the bot.');
  process.exit(1);
}

const commandMap = loadCommands();
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildMembers,
  ],
  allowedMentions: { parse: [], repliedUser: false },
  partials: [Partials.Message, Partials.Reaction],
});

installShutdown(client);
const onGuild = guildEvents(client, process.env.DISCORD_GUILD_ID);

async function runFirebaseFeature(label, fn) {
  if (!firestore.isEnabled()) return false;
  try {
    return await fn();
  } catch (err) {
    console.error(`Error in ${label}:`, err);
    return false;
  }
}

// Register slash commands guild-scoped
async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  await rest.put(
    Routes.applicationGuildCommands(process.env.DISCORD_APP_ID, process.env.DISCORD_GUILD_ID),
    { body: toRegistrationBody(commandMap) },
  );
  console.log('Slash commands registered.');
}

client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag}`);

  // Set rich presence
  client.user.setPresence({
    activities: [{ name: 'for bugs | /help', type: ActivityType.Watching }],
    status: 'online',
  });

  // Check for triage channel
  const guild = client.guilds.cache.get(process.env.DISCORD_GUILD_ID);
  if (!guild) {
    console.warn('Configured server is unavailable. Background jobs will not start.');
    return;
  }
  if (triage.isTriageEnabled()) {
    const triageChannel = triage.findTriageChannel(guild);
    if (!triageChannel) {
      console.warn('[triage] No unique private triage channel found. Check channel settings and permissions.');
    }

    // Start digest scheduler
    triage.startDigestScheduler(guild);
  } else {
    console.log('[triage] disabled (POKEDEX_DISABLE_TRIAGE=true)');
  }

  await runFirebaseFeature('resuming raffles', () => commandMap.get('raffle').resumeActiveRaffles(guild));

  if (firestore.isEnabled() && config.getConfig('status_enabled')) {
    try {
      const admin = require('firebase-admin');
      const statusStore = createStatusStore(admin.firestore());
      const statusFetcher = createFetcher({
        timeoutMs: config.getConfig('status_fetch_timeout_ms') || 10000,
      });
      const statusPoller = createStatusPoller({
        guild,
        fetcher: statusFetcher,
        store: statusStore,
        config,
      });
      statusPoller.start();
    } catch (err) {
      console.error('[status] failed to start poller:', err);
    }
  }
});

// Handle @mentions, thread follow-ups, and webhook pending messages
onGuild('messageCreate', async (message) => {
  if (message.webhookId) {
    const handled = await runFirebaseFeature('webhook pending', () => syncPendingWebhookMessage(message));
    if (handled) return;
  }

  if (message.author.bot) return;

  // AutoMod and scam scanning are Firebase-backed; skip them in local dev without Firebase.
  const automodResult = await runFirebaseFeature('automod', () => automod.handleMessage(message));
  if (automodResult) return;

  const scamResult = await runFirebaseFeature('scam scan', () => scamscan.handleMessage(message));
  if (scamResult) return;

  // AFK system — runs on every non-bot message (welcome back + mention notices)
  try {
    await commandMap.get('afk').handleAfkMentions(message);
  } catch (err) {
    console.error('Error handling AFK:', err);
  }

  // XP / Level system — Firebase-backed, so skip in local dev without Firebase.
  await runFirebaseFeature('awarding XP', () => commandMap.get('level').awardXP(message));

  // Check if this is a message in an issue thread — route ALL thread messages
  // through the thread handler first (even @mentions) to prevent duplicate issues
  if (message.channel.isThread()) {
    const handled = await runFirebaseFeature('thread message', () => handleThreadMessage(message));
    if (handled) return; // Was an issue thread — context appended, don't create new issue
    // Not an issue thread — fall through to mention handler if applicable
  }

  if (!mentionsBotDirectly(message, client.user)) return;

  try {
    await handleMention(message);
  } catch (err) {
    console.error('Error handling mention:', err);
  }
});

// Track deleted messages per author for the /graveyard leaderboard.
// Firebase-backed, so it no-ops in local dev without Firebase.
onGuild('messageDelete', async (message) => {
  await runFirebaseFeature('deleted message tracking', () => commandMap.get('graveyard').trackDeletedMessage(message));
});

onGuild('messageDeleteBulk', async (messages) => {
  await runFirebaseFeature('bulk deleted message tracking', () => commandMap.get('graveyard').trackBulkDeletedMessages(messages));
});

onGuild('threadCreate', async (thread) => {
  await runFirebaseFeature('forum post', () => handleForumPost(thread));
  await runFirebaseFeature('recipe auto-scrape', () => handleAutoScrape(thread));
});

// Handle emoji reactions
onGuild('messageReactionAdd', async (reaction, user) => {
  await runFirebaseFeature('reaction issue trigger', () => handleReaction(reaction, user));
  await runFirebaseFeature('starboard', () => commandMap.get('starboard').handleStarReaction(reaction, user));
  await runFirebaseFeature('reaction role add', () => commandMap.get('reactionrole').handleReactionRoleAdd(reaction, user));
});

// Reaction role removal
onGuild('messageReactionRemove', async (reaction, user) => {
  if (reaction.partial) await reaction.fetch().catch(() => {});
  await runFirebaseFeature('reaction role remove', () => commandMap.get('reactionrole').handleReactionRoleRemove(reaction, user));
});

// Welcome / Goodbye
onGuild('guildMemberAdd', async (member) => {
  // AutoMod raid detection is Firebase-backed; skip in local dev without Firebase.
  await runFirebaseFeature('automod raid check', () => automod.handleJoin(member));

  await runFirebaseFeature('member welcome', () => commandMap.get('welcome').handleMemberJoin(member));
});

onGuild('guildMemberRemove', async (member) => {
  await runFirebaseFeature('member leave', () => commandMap.get('welcome').handleMemberLeave(member));
});

onGuild('interactionCreate', interaction => handleInteraction(interaction, commandMap));

async function main() {
  firestore.init();
  config.setFirestoreService(firestore);
  await config.init();
  await registerCommands();
  startDashboard();
  await client.login(process.env.DISCORD_TOKEN);
}

main().catch(err => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
