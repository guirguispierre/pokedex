const { MessageFlags } = require('discord.js');
const { hasOpenRouterConfig } = require('./config/featureGates');
const firestore = require('./services/firestore');
const { processPendingDecision } = require('./services/mcpApproval');
const { hasPermission, canManageMessages, denyStaffAction } = require('./utils/permissions');
const { handleTriageButton, handleDuplicateButton } = require('./services/triageActions');
const { safeInteractionReply } = require('./utils/safeInteractionReply');

function requiresService(requirement, interaction) {
  return Array.isArray(requirement)
    ? requirement.includes(interaction.options.getSubcommand(false))
    : requirement;
}

function unavailableService(command, interaction) {
  if (requiresService(command.requiresFirebase, interaction) && !firestore.isEnabled()) {
    return 'Firebase';
  }
  if (requiresService(command.requiresOpenRouter, interaction) && !hasOpenRouterConfig()) {
    return 'OpenRouter';
  }
}

async function handleInteraction(interaction, commands) {
  const autocomplete = interaction.isAutocomplete();
  try {
    if (interaction.isButton()) return await handleButton(interaction, commands);
    if (!autocomplete && !interaction.isChatInputCommand() && !interaction.isMessageContextMenuCommand()) return;

    const command = commands.get(interaction.commandName);
    if (!command) return;
    // Guild overrides can change command visibility. Enforce the declared
    // permissions here too, before even looking up autocomplete choices.
    const required = command.data.default_member_permissions;
    if (required != null && !hasPermission(interaction, BigInt(required))) {
      if (autocomplete) return await interaction.respond([]);
      return safeInteractionReply(interaction, 'You do not have permission to use this command here.');
    }
    const missing = unavailableService(command, interaction);
    if (autocomplete) {
      if (missing || !command.autocomplete) return await interaction.respond([]);
      return await command.autocomplete(interaction);
    }
    if (missing) {
      return safeInteractionReply(interaction, `This command is unavailable because ${missing} is not configured.`);
    }
    await command.execute(interaction);
  } catch (error) {
    console.error(`Failed to handle ${interaction.commandName || interaction.customId}:`, error);
    if (autocomplete) {
      if (!interaction.responded) await interaction.respond([]).catch(() => {});
    } else if (interaction.isButton() && interaction.deferred && !interaction.ephemeral) {
      // A deferred update targets the original public message. Never overwrite it with an error.
      await interaction.followUp({ content: 'Failed to process action.', flags: MessageFlags.Ephemeral }).catch(() => {});
    } else {
      await safeInteractionReply(interaction, 'An error occurred.');
    }
  }
}

async function handleButton(interaction, commands) {
  const { customId } = interaction;
  if (customId.startsWith('changelog_')) return commands.get('changelog').handleChangelogButton(interaction);
  if (customId.startsWith('raffle_')) return commands.get('raffle').handleRaffleButton(interaction);

  if (!/^(status_incidents|recipe|triage|fb|dupe|mcp)_/.test(customId)) return;
  if (!firestore.isEnabled()) {
    return safeInteractionReply(interaction, 'This button is unavailable because Firebase is not configured.');
  }
  if ((customId.startsWith('triage_gather_') || customId.startsWith('dupe_new_')) && !hasOpenRouterConfig()) {
    return safeInteractionReply(interaction, 'This button is unavailable because OpenRouter is not configured.');
  }
  if (customId.startsWith('status_incidents_')) return commands.get('status').handleIncidentButton(interaction);
  if (customId.startsWith('recipe_')) return commands.get('recipes').handleRecipeButton(interaction);
  if (customId.startsWith('dupe_')) return handleDuplicateButton(interaction);
  if (customId.startsWith('mcp_')) return handlePendingDecision(interaction);
  return handleTriageButton(interaction);
}

async function handlePendingDecision(interaction) {
  const match = /^mcp_(approve|decline|delete)_(.+)$/.exec(interaction.customId);
  if (!match) return;
  if (!canManageMessages(interaction)) return denyStaffAction(interaction);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await processPendingDecision({
    guild: interaction.guild,
    channel: interaction.channel,
    issueId: match[2],
    decision: match[1] === 'approve' ? 'approve' : 'decline',
    user: interaction.user,
  });
  await interaction.editReply({ content: result.ok ? result.message : result.error });
}

module.exports = { handleInteraction, unavailableService };
