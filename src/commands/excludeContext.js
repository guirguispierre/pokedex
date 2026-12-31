const { ContextMenuCommandBuilder, ApplicationCommandType, MessageFlags } = require('discord.js');
const firestore = require('../services/firestore');
const { canManageMessages } = require('../utils/permissions');

const data = new ContextMenuCommandBuilder()
  .setName('Exclude from Pokedex')
  .setType(ApplicationCommandType.Message);

async function execute(interaction) {
  const target = interaction.targetMessage;
  if (!canManageMessages(interaction) && target.author?.id !== interaction.user.id) {
    return interaction.reply({ content: 'You can only exclude your own messages.', flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const thread = interaction.channel;
  const issue = thread?.isThread?.() ? await firestore.getIssueByThreadId(thread.id) : null;
  if (!issue) {
    return interaction.editReply({ content: 'Run this on a message inside a Pokedex issue thread.' });
  }
  await firestore.addExcludedMessageIds(issue.id, [target.id]);
  return interaction.editReply({ content: 'Excluded that message from Pokedex context.' });
}

module.exports = { data, requiresFirebase: true, execute };
