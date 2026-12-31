const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const admin = require('firebase-admin');
const { recordInfraction, reasonField, notifyUser } = require('../services/moderation');

function userInfractions(guildId, userId) {
  return admin.firestore().collection('infractions')
    .where('guildId', '==', guildId)
    .where('userId', '==', userId);
}

const commandData = new SlashCommandBuilder()
  .setName('warn')
  .setDescription('Manage user warnings')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addSubcommand(sub =>
    sub.setName('add')
      .setDescription('Warn a user')
      .addUserOption(opt => opt.setName('user').setDescription('User to warn').setRequired(true))
      .addStringOption(opt => opt.setName('reason').setDescription('Reason for warning').setRequired(true)))
  .addSubcommand(sub =>
    sub.setName('list')
      .setDescription('View warnings for a user')
      .addUserOption(opt => opt.setName('user').setDescription('User to check').setRequired(true)))
  .addSubcommand(sub =>
    sub.setName('remove')
      .setDescription('Remove a specific warning by ID')
      .addStringOption(opt => opt.setName('id').setDescription('Warning ID to remove').setRequired(true).setAutocomplete(true)))
  .addSubcommand(sub =>
    sub.setName('clear')
      .setDescription('Clear all warnings for a user')
      .addUserOption(opt => opt.setName('user').setDescription('User to clear warnings for').setRequired(true)));

async function execute(interaction) {
  await interaction.deferReply();
  const sub = interaction.options.getSubcommand();
  if (sub === 'add') return handleAdd(interaction);
  if (sub === 'list') return handleList(interaction);
  if (sub === 'remove') return handleRemove(interaction);
  if (sub === 'clear') return handleClear(interaction);
}

async function handleAdd(interaction) {
  const target = interaction.options.getUser('user');
  const reason = interaction.options.getString('reason');
  const guildId = interaction.guild.id;

  if (target.bot) {
    return interaction.editReply('You cannot warn a bot.');
  }

  const docRef = await recordInfraction(interaction, { type: 'warn', target, reason });

  let count = 'Unavailable';
  try {
    const snapshot = await userInfractions(guildId, target.id).where('type', '==', 'warn').count().get();
    count = snapshot.data().count;
  } catch (err) {
    console.error('Failed to count warnings:', err);
  }

  const embed = new EmbedBuilder()
    .setTitle('⚠️ Warning Issued')
    .setColor(0xffd700)
    .addFields(
      { name: 'User', value: `${target} (${target.username})`, inline: true },
      { name: 'Moderator', value: `${interaction.user}`, inline: true },
      reasonField(reason),
      { name: 'Total Warnings', value: `**${count}**`, inline: true },
      { name: 'Warning ID', value: `\`${docRef.id}\``, inline: true },
    )
    .setTimestamp();

  await notifyUser(target, `⚠️ You have been warned in ${interaction.guild.name}`, 0xffd700,
    reasonField(reason), { name: 'Total Warnings', value: String(count) });

  await interaction.editReply({ embeds: [embed] });
}

async function handleList(interaction) {
  const target = interaction.options.getUser('user');
  const guildId = interaction.guild.id;

  const snapshot = await userInfractions(guildId, target.id)
    .orderBy('createdAt', 'desc')
    .limit(25)
    .get();

  if (snapshot.empty) {
    return interaction.editReply(`${target.username} has no infractions on record.`);
  }

  let description = '';
  let shown = 0;
  for (const doc of snapshot.docs) {
    const data = doc.data();
    const ts = data.createdAt ? `<t:${Math.floor(data.createdAt.toDate().getTime() / 1000)}:R>` : 'unknown';
    const line = `**${data.type.toUpperCase()}** — ${reasonField(data.reason).value}\n> By ${data.moderatorName} ${ts} · ID: \`${doc.id}\``;
    const next = description ? `${description}\n\n${line}` : line;
    if (next.length > 4096) break;
    description = next;
    shown++;
  }

  const embed = new EmbedBuilder()
    .setTitle(`📋 Infractions for ${target.username}`)
    .setColor(0x5865f2)
    .setDescription(description)
    .setFooter({ text: `Showing ${shown} of ${snapshot.size} recent infraction(s)` })
    .setTimestamp();

  await interaction.editReply({ embeds: [embed] });
}

async function handleRemove(interaction) {
  const id = interaction.options.getString('id');

  const doc = await admin.firestore().collection('infractions').doc(id).get();

  if (!doc.exists) {
    return interaction.editReply(`No infraction found with ID \`${id}\`.`);
  }

  const data = doc.data();
  if (data.guildId !== interaction.guild.id) {
    return interaction.editReply('That infraction does not belong to this server.');
  }

  await doc.ref.delete();

  const embed = new EmbedBuilder()
    .setTitle('🗑️ Infraction Removed')
    .setColor(0x2ecc71)
    .addFields(
      { name: 'Type', value: data.type.toUpperCase(), inline: true },
      { name: 'User', value: data.username, inline: true },
      reasonField(data.reason),
    )
    .setTimestamp();

  await interaction.editReply({ embeds: [embed] });
}

async function handleClear(interaction) {
  const target = interaction.options.getUser('user');
  const guildId = interaction.guild.id;

  const snapshot = await userInfractions(guildId, target.id).get();

  if (snapshot.empty) {
    return interaction.editReply(`${target.username} has no infractions to clear.`);
  }

  const batch = admin.firestore().batch();
  snapshot.forEach(doc => batch.delete(doc.ref));
  await batch.commit();

  const embed = new EmbedBuilder()
    .setTitle('🧹 Infractions Cleared')
    .setColor(0x2ecc71)
    .setDescription(`Cleared **${snapshot.size}** infraction(s) for ${target}.`)
    .setTimestamp();

  await interaction.editReply({ embeds: [embed] });
}

async function autocomplete(interaction) {
  const focused = interaction.options.getFocused().toLowerCase();
  const guildId = interaction.guild.id;
  const snapshot = await admin.firestore().collection('infractions')
    .where('guildId', '==', guildId)
    .orderBy('createdAt', 'desc')
    .limit(25)
    .get();

  const choices = [];
  for (const doc of snapshot.docs) {
    const { type, username, reason } = doc.data();
    if ([doc.id, username, reason].some(value => value?.toLowerCase().includes(focused))) {
      choices.push({
        name: `${type.toUpperCase()} | ${username} | ${(reason || '').slice(0, 50)}`.slice(0, 100),
        value: doc.id,
      });
    }
  }
  await interaction.respond(choices);
}

module.exports = { data: commandData, requiresFirebase: true, execute, autocomplete };
