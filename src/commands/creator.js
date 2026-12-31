const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { license } = require('../../package.json');

const commandData = new SlashCommandBuilder()
  .setName('creator')
  .setDescription('Learn about the creator of Pokedex and the project');

async function execute(interaction) {
  const embed = new EmbedBuilder()
    .setTitle('🧑‍💻 About Pokedex')
    .setColor(0x5865f2)
    .setDescription('Pokedex helps Discord communities track issues, moderate conversations and run events.')
    .addFields(
      { name: 'Creator', value: '**Pierre Guirguis** (@guirguispierre)', inline: true },
      { name: 'License', value: license, inline: true },
      { name: 'Built with', value: 'Node.js · discord.js · Firebase' },
    );

  const buttons = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('Source on GitHub')
      .setStyle(ButtonStyle.Link)
      .setURL('https://github.com/guirguispierre/pokedex')
      .setEmoji('🐙'),
    new ButtonBuilder()
      .setLabel('@guirguispierre on X')
      .setStyle(ButtonStyle.Link)
      .setURL('https://x.com/guirguispierre')
      .setEmoji('🐦'),
  );

  await interaction.reply({ embeds: [embed], components: [buttons] });
}

module.exports = { data: commandData, execute };
