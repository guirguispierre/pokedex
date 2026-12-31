const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SeparatorBuilder,
  SlashCommandBuilder,
  TextDisplayBuilder,
} = require('discord.js');
const firestore = require('../services/firestore');

const raffles = new Map();
const pendingActions = new Set();
const RAFFLE_COLORS = {
  active: 0x5865f2,
  ended: 0x2ecc71,
  canceled: 0xe74c3c,
};
const MAX_ENTRANT_LIST_LENGTH = 1900;

function withoutMentionParsing(payload) {
  return {
    ...payload,
    allowedMentions: { parse: [] },
  };
}

function buildRaffleReplyPayload(content) {
  return withoutMentionParsing({ content });
}

function normalizeMaxEntrants(maxEntrants) {
  const value = Number(maxEntrants);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function raffleAction(name, description, optionDescription) {
  return subcommand => subcommand
    .setName(name)
    .setDescription(description)
    .addStringOption(option => option
      .setName('raffle')
      .setDescription(optionDescription)
      .setRequired(true)
      .setAutocomplete(true));
}

const data = new SlashCommandBuilder()
  .setName('raffle')
  .setDescription('Manage button-based raffles')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addSubcommand((subcommand) =>
    subcommand
      .setName('create')
      .setDescription('Create a raffle')
      .addStringOption((option) =>
        option
          .setName('title')
          .setDescription('Raffle title')
          .setRequired(true)
          .setMaxLength(256),
      )
      .addStringOption((option) =>
        option
          .setName('description')
          .setDescription('What people are entering for')
          .setRequired(true)
          .setMaxLength(2000),
      )
      .addIntegerOption((option) =>
        option
          .setName('duration_minutes')
          .setDescription('Optional auto-pick deadline in minutes')
          .setRequired(false)
          .setMinValue(1)
          .setMaxValue(10080),
      )
      .addAttachmentOption((option) =>
        option
          .setName('image')
          .setDescription('Optional raffle image')
          .setRequired(false),
      )
      .addRoleOption((option) =>
        option
          .setName('required_role')
          .setDescription('Only members with this role can join')
          .setRequired(false),
      )
      .addRoleOption((option) =>
        option
          .setName('blocked_role')
          .setDescription('Members with this role cannot join')
          .setRequired(false),
      )
      .addIntegerOption((option) =>
        option
          .setName('max_entrants')
          .setDescription('Optional cap on entrants')
          .setRequired(false)
          .setMinValue(1)
          .setMaxValue(10000),
      ),
  )
  .addSubcommand(raffleAction('pick', 'Pick a winner for an active raffle', 'Active raffle'))
  .addSubcommand(raffleAction('cancel', 'Cancel an active raffle', 'Active raffle'))
  .addSubcommand(raffleAction('reroll', 'Reroll a raffle that already has a winner', 'Picked raffle'))
  .addSubcommand(raffleAction('entrants', 'List entrants for a raffle', 'Raffle to inspect'));

function createRaffle({
  title,
  description,
  hostId,
  durationMinutes = null,
  imageUrl = null,
  requiredRoleId = null,
  blockedRoleId = null,
  maxEntrants = null,
  now = Date.now(),
}) {
  const endsAt = durationMinutes ? now + durationMinutes * 60_000 : null;
  return {
    title,
    description,
    hostId,
    imageUrl,
    requiredRoleId: requiredRoleId || null,
    blockedRoleId: blockedRoleId || null,
    maxEntrants: normalizeMaxEntrants(maxEntrants),
    guildId: null,
    channelId: null,
    messageId: null,
    createdAt: now,
    endsAt,
    entrants: new Map(),
    winnerId: null,
    endedAt: null,
    canceledAt: null,
    timeout: null,
  };
}

function serializeRaffle(messageId, raffle) {
  return {
    messageId,
    guildId: raffle.guildId,
    channelId: raffle.channelId,
    title: raffle.title,
    description: raffle.description,
    hostId: raffle.hostId,
    imageUrl: raffle.imageUrl || null,
    requiredRoleId: raffle.requiredRoleId || null,
    blockedRoleId: raffle.blockedRoleId || null,
    maxEntrants: normalizeMaxEntrants(raffle.maxEntrants),
    createdAt: raffle.createdAt || Date.now(),
    endsAt: raffle.endsAt || null,
    entrants: [...raffle.entrants.values()].map((entrant) => ({
      id: entrant.id,
      username: entrant.username || entrant.id,
      joinedAt: entrant.joinedAt || Date.now(),
    })),
    winnerId: raffle.winnerId || null,
    endedAt: raffle.endedAt || null,
    canceledAt: raffle.canceledAt || null,
  };
}

function hydrateRaffle(data) {
  const raffle = {
    title: data.title,
    description: data.description,
    hostId: data.hostId,
    imageUrl: data.imageUrl || null,
    requiredRoleId: data.requiredRoleId || null,
    blockedRoleId: data.blockedRoleId || null,
    maxEntrants: normalizeMaxEntrants(data.maxEntrants),
    guildId: data.guildId || null,
    channelId: data.channelId || null,
    messageId: data.messageId || data.id || null,
    createdAt: data.createdAt || Date.now(),
    endsAt: data.endsAt || null,
    entrants: new Map(),
    winnerId: data.winnerId || null,
    endedAt: data.endedAt || null,
    canceledAt: data.canceledAt || null,
    timeout: null,
  };

  for (const entrant of data.entrants || []) {
    if (!entrant?.id) continue;
    raffle.entrants.set(entrant.id, {
      id: entrant.id,
      username: entrant.username || entrant.id,
      joinedAt: entrant.joinedAt || raffle.createdAt,
    });
  }

  return raffle;
}

async function persistRaffle(messageId, raffle) {
  raffle.messageId = messageId;
  await firestore.saveRaffle(serializeRaffle(messageId, raffle));
}

function parseRaffleId(raffleId) {
  const raw = String(raffleId || '').trim();
  const [guildId, messageId] = raw.includes(':') ? raw.split(':') : [null, raw];
  return { guildId, messageId };
}

function makeRaffleId(messageId, raffle) {
  return raffle.guildId ? `${raffle.guildId}:${messageId}` : messageId;
}

async function loadRaffle(messageId) {
  if (!messageId) return null;
  const cached = raffles.get(messageId);
  if (cached) return cached;

  const saved = await firestore.getRaffle(messageId);
  // Another interaction may have loaded and changed this raffle during the read.
  if (raffles.has(messageId)) return raffles.get(messageId);
  if (!saved) return null;

  const raffle = hydrateRaffle(saved);
  raffles.set(messageId, raffle);
  return raffle;
}

function ticketCount(raffle) {
  return raffle.entrants.size;
}

function memberHasRole(member, roleId) {
  if (!member || !roleId) return false;
  const roles = member.roles;
  if (!roles) return false;
  if (roles.cache?.has?.(roleId)) return true;
  if (typeof roles.has === 'function' && roles.has(roleId)) return true;
  if (Array.isArray(roles)) return roles.includes(roleId) || roles.some((role) => role?.id === roleId);
  if (Array.isArray(roles.cache)) return roles.cache.some((role) => role?.id === roleId || role === roleId);
  return false;
}

function getRaffleEligibilityFailure(raffle, member) {
  if (raffle.maxEntrants && raffle.entrants.size >= raffle.maxEntrants) return 'full';
  if (raffle.blockedRoleId && memberHasRole(member, raffle.blockedRoleId)) return 'blocked_role';
  if (raffle.requiredRoleId && !memberHasRole(member, raffle.requiredRoleId)) return 'missing_required_role';
  return null;
}

function joinRaffle(raffle, user, now = Date.now(), member = null) {
  if (raffle.endedAt) return { ok: false, reason: 'ended' };
  if (raffle.entrants.has(user.id)) return { ok: false, reason: 'already_joined' };
  const eligibilityFailure = getRaffleEligibilityFailure(raffle, member);
  if (eligibilityFailure) return { ok: false, reason: eligibilityFailure };
  raffle.entrants.set(user.id, { id: user.id, username: user.username || user.tag || user.id, joinedAt: now });
  return { ok: true };
}

function leaveRaffle(raffle, userId) {
  if (raffle.endedAt) return { ok: false, reason: 'ended' };
  if (!raffle.entrants.delete(userId)) return { ok: false, reason: 'not_joined' };
  return { ok: true };
}

function closeRaffle(raffle, now) {
  raffle.endedAt = now;
  clearTimeout(raffle.timeout);
  raffle.timeout = null;
}

function pickWinner(raffle, random = Math.random, now = Date.now(), { reroll = false } = {}) {
  if (raffle.canceledAt) return { ok: false, reason: 'canceled' };
  if (raffle.endedAt && !reroll) return { ok: false, reason: 'ended', winnerId: raffle.winnerId };
  if (reroll && (!raffle.endedAt || !raffle.winnerId)) return { ok: false, reason: 'no_winner' };

  closeRaffle(raffle, now);

  let entrants = [...raffle.entrants.keys()];
  if (reroll && raffle.winnerId && entrants.length > 1) {
    entrants = entrants.filter((id) => id !== raffle.winnerId);
  }
  if (entrants.length === 0) return { ok: false, reason: 'no_entrants' };

  const index = Math.floor(random() * entrants.length);
  raffle.winnerId = entrants[Math.min(index, entrants.length - 1)];
  return { ok: true, winnerId: raffle.winnerId };
}

function cancelRaffle(raffle, now = Date.now()) {
  if (raffle.endedAt) return { ok: false, reason: 'ended' };
  closeRaffle(raffle, now);
  raffle.canceledAt = now;
  return { ok: true };
}

function getRaffleColor(raffle) {
  if (raffle.canceledAt) return RAFFLE_COLORS.canceled;
  if (raffle.endedAt) return RAFFLE_COLORS.ended;
  return RAFFLE_COLORS.active;
}

function buildRaffleStatus(raffle) {
  const count = raffle.maxEntrants ? `${ticketCount(raffle)}/${raffle.maxEntrants}` : ticketCount(raffle);
  const parts = [`🎟️ ${count} entered`];
  if (raffle.winnerId) {
    parts.push(`winner <@${raffle.winnerId}>`);
  } else if (raffle.canceledAt) {
    parts.push('canceled');
  } else if (raffle.endedAt) {
    parts.push('ended with no winner');
  } else if (raffle.endsAt) {
    parts.push(`ends in <t:${Math.floor(raffle.endsAt / 1000)}:R>`);
  }
  return `-# ${parts.join(' • ')}`;
}

function buildRaffleEligibilityLine(raffle) {
  const parts = [];
  if (raffle.requiredRoleId) parts.push(`requires <@&${raffle.requiredRoleId}>`);
  if (raffle.blockedRoleId) parts.push(`excludes <@&${raffle.blockedRoleId}>`);
  if (raffle.maxEntrants) parts.push(`max ${raffle.maxEntrants} entrant${raffle.maxEntrants === 1 ? '' : 's'}`);
  return parts.length ? `-# Eligibility: ${parts.join(' • ')}` : null;
}

function formatEntrantList(raffle) {
  const entrants = [...raffle.entrants.values()].sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
  if (entrants.length === 0) return `**${raffle.title}** has no entrants yet.`;

  const header = `**${raffle.title}** has ${entrants.length} entrant${entrants.length === 1 ? '' : 's'}:`;
  const lines = [];
  let length = header.length;

  for (const [index, entrant] of entrants.entries()) {
    const joined = entrant.joinedAt ? ` — joined <t:${Math.floor(entrant.joinedAt / 1000)}:R>` : '';
    const line = `${index + 1}. <@${entrant.id}>${joined}`;
    if (length + line.length + 1 > MAX_ENTRANT_LIST_LENGTH) {
      lines.push(`…and ${entrants.length - index} more.`);
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }

  return `${header}\n${lines.join('\n')}`;
}

function buildRaffleActionRow(messageId, raffleOrEnded = false) {
  const raffle = typeof raffleOrEnded === 'object' ? raffleOrEnded : null;
  const ended = raffle ? !!raffle.endedAt : !!raffleOrEnded;
  if (ended) return null;

  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`raffle_join_${messageId}`)
      .setLabel('Join Raffle')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`raffle_leave_${messageId}`)
      .setLabel('Leave Raffle')
      .setStyle(ButtonStyle.Secondary),
  );
}

function buildRaffleComponents(messageId, raffleOrEnded = false) {
  const raffle = typeof raffleOrEnded === 'object' ? raffleOrEnded : null;
  const row = buildRaffleActionRow(messageId, raffleOrEnded);
  if (!raffle) return row ? [row] : [];

  const container = new ContainerBuilder()
    .setAccentColor(getRaffleColor(raffle))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`# ${raffle.title}`))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(raffle.description));

  if (raffle.imageUrl) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL(raffle.imageUrl),
      ),
    );
  }

  const eligibilityLine = buildRaffleEligibilityLine(raffle);
  if (eligibilityLine) container.addTextDisplayComponents(new TextDisplayBuilder().setContent(eligibilityLine));

  container
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(buildRaffleStatus(raffle)));

  if (row) container.addActionRowComponents(row);

  return [
    new TextDisplayBuilder().setContent('A new raffle has been opened!'),
    container,
  ];
}

function buildRaffleMessagePayload(messageId, raffle) {
  return withoutMentionParsing({
    flags: MessageFlags.IsComponentsV2,
    components: buildRaffleComponents(messageId, raffle),
  });
}

async function refreshRaffleMessage(message, raffle) {
  await message.edit(buildRaffleMessagePayload(message.id, raffle));
}

async function announceWinner(message, winnerId, title) {
  await message.channel.send({
    content: `🎉 Congratulations <@${winnerId}> — you won **${title || message.embeds[0]?.title || 'the raffle'}**!`,
    allowedMentions: { users: [winnerId] },
  });
}

async function endRaffle(message, raffle, action = 'pick') {
  const result = action === 'cancel'
    ? cancelRaffle(raffle)
    : pickWinner(raffle, Math.random, Date.now(), { reroll: action === 'reroll' });

  // A draw without entrants still closes the raffle. A stale action changes nothing.
  if (!result.ok && result.reason !== 'no_entrants') return result;
  await persistRaffle(message.id, raffle);
  await refreshRaffleMessage(message, raffle);
  if (result.winnerId) await announceWinner(message, result.winnerId, raffle.title);
  return result;
}

function scheduleRaffleEnd(message, raffle) {
  if (!raffle.endsAt || raffle.endedAt) return;
  if (raffle.timeout) clearTimeout(raffle.timeout);

  raffle.timeout = setTimeout(() => {
    const liveRaffle = raffles.get(message.id) || raffle;
    if (liveRaffle.endedAt) return;
    endRaffle(message, liveRaffle).catch((err) => console.error('[raffle] auto-pick failed:', err));
  }, Math.max(0, raffle.endsAt - Date.now()));
}

async function resumeActiveRaffles(guild) {
  const savedRaffles = await firestore.listActiveRaffles();
  let resumed = 0;

  for (const saved of savedRaffles) {
    if (!saved.messageId || !saved.channelId || !isRaffleInGuild(saved, guild.id)) continue;
    const raffle = raffles.get(saved.messageId) || hydrateRaffle(saved);
    raffles.set(saved.messageId, raffle);

    if (!raffle.endsAt || raffle.endedAt) continue;

    try {
      const channel = await guild.channels.fetch(raffle.channelId);
      const message = await channel.messages.fetch(raffle.messageId);
      await refreshRaffleMessage(message, raffle);
      scheduleRaffleEnd(message, raffle);
      resumed++;
    } catch (err) {
      console.error(`[raffle] failed to resume ${saved.messageId}:`, err.message);
    }
  }

  if (resumed > 0) console.log(`[raffle] resumed ${resumed} active raffle deadline${resumed === 1 ? '' : 's'}`);
}

function isRaffleInGuild(raffle, interactionGuildId, requestedGuildId = null) {
  if (!interactionGuildId) return true;
  if (requestedGuildId && requestedGuildId !== interactionGuildId) return false;
  return !raffle.guildId || raffle.guildId === interactionGuildId;
}

async function listKnownRaffles() {
  const persisted = await firestore.listRaffles();
  const byId = new Map();

  for (const raffle of persisted) {
    if (!raffle.messageId && !raffle.id) continue;
    byId.set(raffle.messageId || raffle.id, hydrateRaffle(raffle));
  }
  for (const [id, raffle] of raffles) {
    byId.set(id, raffle);
  }

  return [...byId.entries()].map(([id, raffle]) => ({ id, raffle }));
}

function canUseRaffle(raffle, action) {
  if (!raffle) return false;
  if (action === 'entrants') return true;
  if (raffle.canceledAt) return false;
  if (action === 'reroll') return Boolean(raffle.endedAt && raffle.winnerId);
  return (action === 'pick' || action === 'cancel') && !raffle.endedAt;
}

function formatRaffleChoice(id, raffle) {
  const raffleId = makeRaffleId(id, raffle);
  const title = String(raffle.title || 'Untitled raffle').slice(0, Math.max(20, 97 - raffleId.length));
  return `${title} — ${raffleId}`.slice(0, 100);
}

async function execute(interaction) {
  const action = interaction.options.getSubcommand();
  if (action === 'create') return executeCreate(interaction);

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { guildId, messageId } = parseRaffleId(interaction.options.getString('raffle'));
  const raffle = await loadRaffle(messageId);
  if (raffle && !isRaffleInGuild(raffle, interaction.guildId, guildId)) {
    return interaction.editReply({ content: 'That raffle belongs to another server.' });
  }
  if (!canUseRaffle(raffle, action)) {
    const errors = {
      entrants: 'That raffle could not be found.',
      reroll: 'That raffle does not have a winner to reroll.',
    };
    return interaction.editReply({ content: errors[action] || 'That raffle is not active.' });
  }
  if (action === 'entrants') {
    return interaction.editReply(buildRaffleReplyPayload(formatEntrantList(raffle)));
  }

  if (pendingActions.has(messageId)) {
    return interaction.editReply({ content: 'Another action is already in progress for this raffle.' });
  }
  pendingActions.add(messageId);
  try {
    return await executeAction(interaction, raffle, action);
  } finally {
    pendingActions.delete(messageId);
  }
}

async function executeAction(interaction, raffle, action) {
  let message;
  try {
    const channel = await interaction.guild.channels.fetch(raffle.channelId || interaction.channelId);
    message = await channel.messages.fetch(raffle.messageId);
  } catch {
    return interaction.editReply({ content: 'I could not find the original raffle message. It may have been deleted.' });
  }

  // The deadline may have fired while Discord was fetching the message.
  const result = await endRaffle(message, raffle, action);
  if (!result.ok) {
    if (result.reason === 'no_entrants') {
      return interaction.editReply({ content: 'Raffle ended with no entrants.' });
    }
    return interaction.editReply({ content: 'That raffle is not active.' });
  }

  const title = `**${raffle.title}**`;
  if (action === 'cancel') {
    return interaction.editReply(buildRaffleReplyPayload(`Canceled ${title}.`));
  }
  const label = action === 'reroll' ? 'Rerolled' : 'Picked winner for';
  return interaction.editReply(buildRaffleReplyPayload(`${label} ${title}: <@${result.winnerId}>`));
}

async function executeCreate(interaction) {
  const durationMinutes = interaction.options.getInteger('duration_minutes');
  const image = interaction.options.getAttachment('image');
  const requiredRole = interaction.options.getRole('required_role');
  const blockedRole = interaction.options.getRole('blocked_role');
  const maxEntrants = interaction.options.getInteger('max_entrants');
  if (image && image.contentType && !image.contentType.startsWith('image/')) {
    await interaction.reply({ content: 'The raffle attachment must be an image.', ephemeral: true });
    return;
  }

  const raffle = createRaffle({
    title: interaction.options.getString('title'),
    description: interaction.options.getString('description'),
    hostId: interaction.user.id,
    durationMinutes,
    imageUrl: image?.url || null,
    requiredRoleId: requiredRole?.id || null,
    blockedRoleId: blockedRole?.id || null,
    maxEntrants,
  });

  const message = await interaction.reply({
    ...buildRaffleMessagePayload('pending', raffle),
    fetchReply: true,
  });

  raffle.guildId = interaction.guildId;
  raffle.channelId = interaction.channelId;
  raffle.messageId = message.id;
  raffles.set(message.id, raffle);
  await persistRaffle(message.id, raffle);
  await refreshRaffleMessage(message, raffle);
  scheduleRaffleEnd(message, raffle);
}

async function autocomplete(interaction) {
  const subcommand = interaction.options.getSubcommand();
  const focused = interaction.options.getFocused().toLowerCase();
  const choices = (await listKnownRaffles())
    .filter(({ raffle }) => canUseRaffle(raffle, subcommand))
    .filter(({ raffle }) => !raffle.guildId || raffle.guildId === interaction.guildId)
    .filter(({ id, raffle }) => `${raffle.title || ''} ${makeRaffleId(id, raffle)}`.toLowerCase().includes(focused))
    .slice(0, 25)
    .map(({ id, raffle }) => ({ name: formatRaffleChoice(id, raffle), value: makeRaffleId(id, raffle) }));
  await interaction.respond(choices);
}

async function handleRaffleButton(interaction) {
  const [, action, messageId] = interaction.customId.split('_');
  const raffle = await loadRaffle(messageId);

  if (!raffle || (raffle.guildId && raffle.guildId !== interaction.guildId)) {
    await interaction.reply({ content: 'This raffle is no longer active.', ephemeral: true });
    return;
  }

  if (action === 'join') {
    const result = joinRaffle(raffle, interaction.user, Date.now(), interaction.member);
    if (result.reason === 'ended') {
      await interaction.reply({ content: 'This raffle has already ended.', ephemeral: true });
      return;
    }
    if (result.reason === 'already_joined') {
      await interaction.reply({ content: 'You are already in this raffle. You still have 1 ticket.', ephemeral: true });
      return;
    }
    if (result.reason === 'full') {
      await interaction.reply({ content: 'This raffle is full.', ephemeral: true });
      return;
    }
    if (result.reason === 'blocked_role') {
      await interaction.reply({ content: 'You are not eligible to join this raffle.', ephemeral: true });
      return;
    }
    if (result.reason === 'missing_required_role') {
      await interaction.reply({
        ...buildRaffleReplyPayload(`You need <@&${raffle.requiredRoleId}> to join this raffle.`),
        ephemeral: true,
      });
      return;
    }

    await persistRaffle(messageId, raffle);
    await refreshRaffleMessage(interaction.message, raffle);
    await interaction.reply({
      ...buildRaffleReplyPayload(`You joined **${raffle.title}**. You have 1 raffle ticket.`),
      ephemeral: true,
    });
    return;
  }

  if (action === 'leave') {
    const result = leaveRaffle(raffle, interaction.user.id);
    if (result.reason === 'ended') {
      await interaction.reply({ content: 'This raffle has already ended.', ephemeral: true });
      return;
    }
    if (result.reason === 'not_joined') {
      await interaction.reply({ content: 'You are not in this raffle.', ephemeral: true });
      return;
    }

    await persistRaffle(messageId, raffle);
    await refreshRaffleMessage(interaction.message, raffle);
    await interaction.reply({
      ...buildRaffleReplyPayload(`You left **${raffle.title}**.`),
      ephemeral: true,
    });
    return;
  }

  await interaction.reply({ content: 'Use `/raffle pick`, `/raffle cancel`, or `/raffle reroll` for moderator actions.', ephemeral: true });
}

module.exports = {
  data,
  execute,
  autocomplete,
  handleRaffleButton,
  resumeActiveRaffles,
  createRaffle,
  serializeRaffle,
  hydrateRaffle,
  parseRaffleId,
  makeRaffleId,
  joinRaffle,
  leaveRaffle,
  pickWinner,
  cancelRaffle,
  memberHasRole,
  isRaffleInGuild,
  buildRaffleStatus,
  buildRaffleEligibilityLine,
  buildRaffleComponents,
  buildRaffleMessagePayload,
  buildRaffleReplyPayload,
  formatEntrantList,
  raffles,
  requiresFirebase: false,
};
