const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { version: BOT_VERSION } = require('../../package.json');

const commandData = new SlashCommandBuilder()
  .setName('ping')
  .setDescription('Check bot latency, uptime and version');

async function execute(interaction) {
  await interaction.deferReply();
  const roundtrip = Math.max(0, Date.now() - interaction.createdTimestamp);
  const ws = interaction.client.ws.ping;
  const uptime = interaction.client.uptime;
  const guilds = interaction.client.guilds.cache.size;

  const embed = new EmbedBuilder()
    .setTitle('🏓 Pong!')
    .setColor(roundtrip < 200 ? 0x00cc00 : roundtrip < 500 ? 0xffd700 : 0xff0000)
    .addFields(
      { name: '📡 Roundtrip', value: `${roundtrip}ms`, inline: true },
      { name: '💓 WebSocket', value: Number.isFinite(ws) && ws >= 0 ? `${Math.round(ws)}ms` : 'Unavailable', inline: true },
      { name: '⏱️ Uptime', value: Number.isFinite(uptime) && uptime >= 0 ? formatUptime(uptime) : 'Unavailable', inline: true },
      { name: '🏠 Cached Servers', value: `${guilds}`, inline: true },
      { name: '🔖 Version', value: `v${BOT_VERSION}`, inline: true },
    )
    .setTimestamp();

  const buttons = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('GitHub')
      .setStyle(ButtonStyle.Link)
      .setURL('https://github.com/guirguispierre/pokedex')
      .setEmoji('🐙'),
  );

  await interaction.editReply({ embeds: [embed], components: [buttons] });
}

function formatUptime(ms) {
  const seconds = Math.floor(ms / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${secs}s`);
  return parts.join(' ');
}

module.exports = { data: commandData, execute };
