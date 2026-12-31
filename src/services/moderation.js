const { EmbedBuilder } = require('discord.js');
const admin = require('firebase-admin');

function recordInfraction(interaction, { target, type, reason, ...details }) {
  return admin.firestore().collection('infractions').add({
    type,
    userId: target.id,
    username: target.username,
    guildId: interaction.guild.id,
    reason,
    ...details,
    moderatorId: interaction.user.id,
    moderatorName: interaction.user.username,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

// Discord has already applied the action. A warning, in contrast, only
// exists once its write succeeds and must call recordInfraction directly.
async function logAppliedAction(interaction, infraction) {
  try {
    await recordInfraction(interaction, infraction);
  } catch (err) {
    console.error(`Failed to log ${infraction.type} infraction:`, err);
  }
}

function reasonField(reason) {
  const text = reason || 'No reason provided';
  const value = text.length > 1024 ? text.slice(0, 1023) + '…' : text;
  return { name: 'Reason', value };
}

async function notifyUser(target, title, color, ...fields) {
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(color)
    .addFields(...fields)
    .setTimestamp();
  try {
    await target.send({ embeds: [embed] });
  } catch {
    // A member can disable server DMs.
  }
}

module.exports = { recordInfraction, logAppliedAction, reasonField, notifyUser };
