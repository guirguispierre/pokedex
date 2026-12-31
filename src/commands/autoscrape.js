const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } = require('discord.js');
const config = require('../config/config');

const commandData = new SlashCommandBuilder()
  .setName('autoscrape')
  .setDescription('Configure automatic recipe scraping')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
  .addSubcommand(sub =>
    sub.setName('recipes')
      .setDescription('Toggle automatic recipe scraping from #show-and-tell')
      .addBooleanOption(opt =>
        opt.setName('enabled')
          .setDescription('Enable or disable auto-scraping')
          .setRequired(true))
      .addBooleanOption(opt =>
        opt.setName('auto_approve')
          .setDescription('Approve new recipes automatically. Omit to keep the current setting.')
          .setRequired(false)));

async function execute(interaction) {
  const sub = interaction.options.getSubcommand();
  if (sub === 'recipes') return executeRecipes(interaction);
  return interaction.reply({ content: 'Unknown subcommand.', ephemeral: true });
}

async function executeRecipes(interaction) {
  const enabled = interaction.options.getBoolean('enabled');
  const autoApprove = interaction.options.getBoolean('auto_approve');

  try {
    // Apply the review policy before enabling imports.
    if (autoApprove !== null) {
      await config.setConfigOverride('autoscrape_recipes_auto_approve', autoApprove, interaction.user.id);
    }
    await config.setConfigOverride('autoscrape_recipes_enabled', enabled, interaction.user.id);
  } catch {
    return interaction.reply({
      content: 'Could not save all settings. Check `/config get` for `autoscrape_recipes_enabled` and `autoscrape_recipes_auto_approve`.',
      ephemeral: true,
    });
  }

  const currentAutoApprove = config.getConfig('autoscrape_recipes_auto_approve');
  const embed = new EmbedBuilder()
    .setTitle('Automatic recipe imports')
    .setColor(enabled ? 0x2ecc71 : 0xf43f5e)
    .setDescription(enabled
      ? 'The bot checks the first message of each new public #show-and-tell forum post for supported recipe links.'
      : 'The bot will skip new #show-and-tell posts.')
    .addFields(
      { name: 'Enabled', value: enabled ? 'Yes' : 'No', inline: true },
      { name: 'Auto-Approve', value: currentAutoApprove ? 'Yes (skip approval)' : 'No (requires approval)', inline: true },
    )
    .setFooter({ text: `Updated by ${interaction.user.username}` })
    .setTimestamp();

  return interaction.reply({ embeds: [embed] });
}

module.exports = { data: commandData, requiresFirebase: true, execute };
