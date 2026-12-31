const { isPublicChannel } = require('../utils/publicChannel');
const { ChannelType, EmbedBuilder } = require('discord.js');
const { getConfig } = require('../config/config');
const firestore = require('../services/firestore');
const { extractLinks, findApprovalChannel, createRecipeImporter, getForumTags } = require('../commands/recipes');
const { getStarterMessage } = require('../utils/getStarterMessage');

async function handleAutoScrape(thread) {
  // Check if autoscrape is enabled
  const enabled = getConfig('autoscrape_recipes_enabled');
  if (!enabled) return;

  // Only handle forum channel threads
  if (thread.parent?.type !== ChannelType.GuildForum || !isPublicChannel(thread)) return;

  // Check if this is a show-and-tell forum
  const parentName = thread.parent.name.toLowerCase();
  if (!parentName.includes('show-and-tell')) return;

  // Join the thread so the bot can send messages
  try {
    await thread.join();
  } catch (err) {
    console.error('Auto-scrape: failed to join thread:', err.message);
    return;
  }

  const starterMessage = await getStarterMessage(thread);
  if (!starterMessage || !starterMessage.content?.trim()) {
    return;
  }

  const text = starterMessage.content.trim();
  const urls = extractLinks(text);
  if (urls.length === 0) return;

  const autoApprove = getConfig('autoscrape_recipes_auto_approve') || false;

  // Find approval channel (only needed if not auto-approving)
  let approvalChannel = null;
  if (!autoApprove) {
    approvalChannel = findApprovalChannel(thread.guild);
    if (!approvalChannel) {
      console.warn('Auto-scrape: no approval channel found, recipes will be saved as pending without approval embed');
    }
  }

  // Resolve the poster's name
  let posterName = 'unknown';
  try {
    const member = await thread.guild.members.fetch(thread.ownerId);
    posterName = member.user.username;
  } catch {
    posterName = starterMessage.author?.username || 'unknown';
  }

  const importRecipe = createRecipeImporter(await firestore.getAllRecipes(500), {
    guildId: thread.guild.id,
    reviewer: autoApprove ? { username: 'Auto-Scrape', id: null } : null,
    approvalChannel,
  });
  const context = {
    thread,
    channel: thread.parent,
    forumTags: getForumTags(thread, thread.parent),
    sharedBy: { id: thread.ownerId, name: posterName, sharedAt: new Date().toISOString() },
  };
  const addedRecipes = [];
  for (const url of urls) {
    const recipe = await importRecipe(url, starterMessage, context);
    if (recipe) addedRecipes.push(recipe);
  }

  const added = addedRecipes.length;
  const skipped = urls.length - added;
  if (added > 0) {
    console.log(`Auto-scrape: added ${added} recipe(s), skipped ${skipped} duplicate(s) from #${thread.parent.name} post "${thread.name}"`);

    // Notify the user in the thread
    const statusText = autoApprove
      ? 'automatically added to the recipe collection'
      : 'submitted for approval';

    const recipeLines = addedRecipes.slice(0, 5).map(r => {
      const src = r.source ? ` \`${r.source}\`` : '';
      return `- [${(r.title || 'Untitled').slice(0, 60)}](${r.url})${src}`;
    });
    if (addedRecipes.length > 5) {
      recipeLines.push(`_...and ${addedRecipes.length - 5} more_`);
    }

    const description = (
      `Found **${added}** recipe link${added !== 1 ? 's' : ''} in your post — ${statusText}.\n\n` +
      recipeLines.join('\n')
    ).slice(0, 4096);

    const embed = new EmbedBuilder()
      .setColor(autoApprove ? 0x2ecc71 : 0xf0c840)
      .setTitle(autoApprove ? 'Recipes Added' : 'Recipes Submitted for Approval')
      .setDescription(description)
      .setFooter({ text: autoApprove ? 'Live on the recipe page now' : 'A moderator will review shortly' })
      .setTimestamp();

    try {
      await thread.send({
        embeds: [embed],
        allowedMentions: { parse: [] },
      });
    } catch (err) {
      console.error('Auto-scrape: failed to send notification in thread:', err.message);
    }
  } else if (skipped > 0) {
    console.log(`Auto-scrape: all ${skipped} link(s) were duplicates from #${thread.parent.name} post "${thread.name}"`);
  }
}

module.exports = { handleAutoScrape };
