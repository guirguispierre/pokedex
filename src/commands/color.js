const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const colorRoles = require('../services/colorRoles');
const { isCommunityRole } = require('../utils/communityRoles');

function isColorRole(guild, role) {
  return isCommunityRole(guild, role, { cosmetic: true });
}

function createColorRole(guild, name, color, reason) {
  return guild.roles.create({ name, colors: { primaryColor: color }, permissions: [], mentionable: false, reason });
}

const commandData = new SlashCommandBuilder()
  .setName('color')
  .setDescription('Pick a color role for your name')
  .addSubcommand(sub => sub.setName('list').setDescription('Show available preset colors'))
  .addSubcommand(sub =>
    sub.setName('set').setDescription('Use a preset color')
      .addStringOption(o => o.setName('name').setDescription('Preset color name').setRequired(true)))
  .addSubcommand(sub =>
    sub.setName('hex').setDescription('Use a custom hex color')
      .addStringOption(o => o.setName('code').setDescription('e.g. #ff8800').setRequired(true)))
  .addSubcommand(sub => sub.setName('clear').setDescription('Remove your color role'))
  .addSubcommand(sub =>
    sub.setName('add').setDescription('(Mods) Add a preset color')
      .addStringOption(o => o.setName('name').setDescription('Color name').setRequired(true))
      .addStringOption(o => o.setName('code').setDescription('Hex, e.g. #ff8800').setRequired(true)))
  .addSubcommand(sub =>
    sub.setName('remove').setDescription('(Mods) Remove a preset color')
      .addStringOption(o => o.setName('name').setDescription('Color name').setRequired(true)));

// In-process per-guild seed lock so two concurrent /color calls on a fresh server don't
// both run the seed loop and create 20 duplicate roles.
const seedLocks = new Map();

// Ensure the palette exists, seeding defaults the first time.
async function ensurePalette(guild) {
  if (await colorRoles.isPaletteSeeded()) {
    return (await colorRoles.getPalette()) || {};
  }
  if (!seedLocks.has(guild.id)) {
    seedLocks.set(guild.id, seedPalette(guild).finally(() => seedLocks.delete(guild.id)));
  }
  return seedLocks.get(guild.id);
}

// Create any default presets that don't exist yet, then mark the palette seeded.
// Resumable: skips names already present, so a previously-failed partial seed is
// completed rather than duplicated.
async function seedPalette(guild) {
  const palette = { ...((await colorRoles.getPalette()) || {}) };
  try {
    for (const [name, hex] of Object.entries(colorRoles.DEFAULT_PALETTE)) {
      if (palette[name]) continue;
      // Reuse a guild role that already matches this preset (e.g. created by a concurrent
      // seed on another shard, or a previous partial seed) instead of duplicating it.
      const wantColor = parseInt(hex.slice(1), 16);
      let role = guild.roles.cache.find(r => r.name === name && r.color === wantColor && isColorRole(guild, r));
      if (!role) {
        role = await createColorRole(guild, name, hex, 'Color role palette seed');
      }
      palette[name] = { hex, roleId: role.id };
      await colorRoles.setPaletteEntry(name, hex, role.id);
    }
    await colorRoles.markPaletteSeeded();
  } catch (err) {
    console.error('color palette seed failed:', err.message);
    throw err;
  }
  return palette;
}

async function applyColor(interaction, roleId) {
  const { guild, member } = interaction;
  const clearing = interaction.options.getSubcommand() === 'clear';
  const [allIds, roles] = await Promise.all([colorRoles.allColorRoleIds(), guild.roles.fetch()]);
  if (!clearing && !isColorRole(guild, roles.get(roleId))) {
    return interaction.editReply('That color role is unavailable. Ask a moderator to check the palette.');
  }
  const toStrip = colorRoles.rolesToStrip([...member.roles.cache.keys()], allIds)
    .filter(id => id !== roleId && isColorRole(guild, roles.get(id)));
  if (clearing && !toStrip.length) return interaction.editReply('You have no color role to remove.');
  try {
    if (!clearing) await member.roles.add(roleId, 'Color role');
    // Removing an array replaces the member's entire role list from a potentially stale cache.
    for (const id of toStrip) await member.roles.remove(id, 'Color role');
  } catch (err) {
    console.error('color apply failed:', err.message);
    return interaction.editReply('I could not change your color. My role must be **above** the color roles, and I need **Manage Roles**.');
  }
  return interaction.editReply(clearing ? '✅ Color cleared.' : '✅ Color updated!');
}

async function runColor(interaction) {
  const sub = interaction.options.getSubcommand();

  if (sub === 'list') {
    await interaction.deferReply({ ephemeral: true });
    const palette = await ensurePalette(interaction.guild);
    let lines = Object.entries(palette).map(([name, v]) => `• **${name}** — \`${v.hex}\``).join('\n');
    // Discord caps an embed description at 4096 chars; truncate defensively for huge palettes.
    if (lines.length > 3900) lines = lines.slice(0, 3900) + '\n… (list truncated)';
    const embed = new EmbedBuilder().setTitle('🎨 Available colors').setDescription(lines || '_none_').setColor(0x5865f2);
    return interaction.editReply({ embeds: [embed] });
  }

  if (sub === 'set') {
    await interaction.deferReply({ ephemeral: true });
    const name = interaction.options.getString('name');
    const palette = await ensurePalette(interaction.guild);
    const entry = Object.entries(palette).find(([n]) => n.toLowerCase() === name.toLowerCase());
    if (!entry) return interaction.editReply(`No preset color named "${name}". Try \`/color list\`.`);
    return applyColor(interaction, entry[1].roleId);
  }

  if (sub === 'hex') {
    await interaction.deferReply({ ephemeral: true });
    const hex = colorRoles.normalizeHex(interaction.options.getString('code'));
    if (!hex) return interaction.editReply('That is not a valid hex color. Example: `#ff8800`.');
    // Reuse any existing role of this color — preset or previously-created custom —
    // instead of making a duplicate. Seed the palette first so preset matches count.
    await ensurePalette(interaction.guild);
    let roleId = await colorRoles.findRoleIdByHex(hex);
    // If the cached role was deleted from the guild, forget it and recreate.
    if (roleId && !interaction.guild.roles.cache.has(roleId)) roleId = null;
    if (!roleId) {
      try {
        const role = await createColorRole(interaction.guild, hex, hex, 'Custom color role');
        roleId = role.id;
        await colorRoles.setCustomEntry(hex, roleId);
      } catch (err) {
        console.error('color hex create failed:', err.message);
        return interaction.editReply('I could not create that color role. I need **Manage Roles** and my role must be high enough.');
      }
    }
    return applyColor(interaction, roleId);
  }

  if (sub === 'clear') {
    await interaction.deferReply({ ephemeral: true });
    return applyColor(interaction);
  }

  // --- Admin subcommands ---
  if (sub === 'add' || sub === 'remove') {
    if (!interaction.member.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return interaction.reply({ content: 'You need the **Manage Roles** permission to manage the palette.', ephemeral: true });
    }
    await interaction.deferReply({ ephemeral: true });
    const name = interaction.options.getString('name');

    if (sub === 'add') {
      const hex = colorRoles.normalizeHex(interaction.options.getString('code'));
      if (!hex) return interaction.editReply('Invalid hex color. Example: `#ff8800`.');
      const palette = await ensurePalette(interaction.guild);
      // Reject a duplicate name (case-insensitive) so we don't orphan the existing role.
      const clash = Object.keys(palette).find(n => n.toLowerCase() === name.toLowerCase());
      if (clash) {
        return interaction.editReply(`A preset named **${clash}** already exists. Use \`/color remove ${clash}\` first, or pick another name.`);
      }
      try {
        const role = await createColorRole(interaction.guild, name, hex, 'Palette color added');
        await colorRoles.setPaletteEntry(name, hex, role.id);
      } catch (err) {
        console.error('palette add failed:', err.message);
        return interaction.editReply('Could not create the role. Check my permissions.');
      }
      return interaction.editReply(`✅ Added **${name}** (\`${hex}\`) to the palette.`);
    }

    // remove
    const palette = await colorRoles.getPalette() || {};
    const entry = Object.entries(palette).find(([n]) => n.toLowerCase() === name.toLowerCase());
    if (!entry) return interaction.editReply(`No preset named "${name}".`);
    const { guild, member, user } = interaction;
    const role = await guild.roles.fetch(entry[1].roleId, { force: true });
    if (isColorRole(guild, role)
        && (user.id === guild.ownerId || member.roles.highest.comparePositionTo(role) > 0)) {
      await role.delete('Palette color removed');
    }
    await colorRoles.deletePaletteEntry(entry[0]);
    return interaction.editReply(`✅ Removed **${entry[0]}** from the palette.`);
  }
}

async function execute(interaction) {
  try {
    return await runColor(interaction);
  } catch (err) {
    console.error('color command failed:', err.message);
    const msg = 'Something went wrong with that color command. Make sure I have **Manage Roles** and my role sits above the color roles.';
    if (interaction.deferred || interaction.replied) {
      return interaction.editReply(msg).catch(() => {});
    }
    return interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
  }
}

module.exports = { data: commandData, requiresFirebase: true, execute };
