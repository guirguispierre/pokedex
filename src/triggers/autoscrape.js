const { recipeTitle } = require('../recipes/public');
const { isPublicChannel } = require('../utils/publicChannel');
const { ChannelType, EmbedBuilder } = require('discord.js');
const { getConfig } = require('../config/config');
const firestore = require('../services/firestore');
const { extractLinks, findApprovalChannel, createRecipeImporter, getForumTags } = require('../commands/recipes');
const { getStarterMessage } = require('../utils/getStarterMessage');

async function handleAutoScrape(thread) {
  if (!getConfig('autoscrape_recipes_enabled')) return;

  if (thread.parent?.type !== ChannelType.GuildForum || !isPublicChannel(thread)) return;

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

  const urls = extractLinks(starterMessage.content);
  if (urls.length === 0) return;

  const autoApprove = getConfig('autoscrape_recipes_auto_approve') || false;

  const approvalChannel = autoApprove ? null : findApprovalChannel(thread.guild);
  if (!autoApprove && !approvalChannel) {
    console.warn('Auto-scrape: no private review channel configured. Check /recipes pending.');
  }

  // Resolve the poster's name
  let posterName = 'unknown';
  try {
    const member = await thread.guild.members.fetch(thread.ownerId);
    posterName = member.user.username;
  } catch {
    posterName = starterMessage.author?.username || 'unknown';
  }

  const { importLinks, stats } = createRecipeImporter(await firestore.getAllRecipes(500), {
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
  await importLinks(starterMessage, context, urls);
  const { saved: addedRecipes, failed, duplicates, missedAlerts } = stats;
  const added = addedRecipes.length;
  console.log(`Auto-scrape saved ${added}, skipped ${duplicates} duplicates, failed ${failed}, missed ${missedAlerts} review alerts.`);
  if (!added && !failed) return;

  const recipeLines = addedRecipes.slice(0, 5).map(r => {
    const src = r.source ? ` \`${r.source}\`` : '';
    return `- [${recipeTitle(r).slice(0, 60)}](${r.url})${src}`;
  });
  if (addedRecipes.length > 5) {
    recipeLines.push(`_...and ${addedRecipes.length - 5} more_`);
  }

  const summary = [
    `${autoApprove ? 'Approved' : 'Saved for review'}: **${added}**`,
    duplicates ? `Duplicate links: **${duplicates}**` : '',
    failed ? `Couldn’t import: **${failed}**. Please retry those links with \`/recipes add\`.` : '',
  ].filter(Boolean);
  const embed = new EmbedBuilder()
    .setColor(failed ? 0xffa500 : autoApprove ? 0x2ecc71 : 0xf0c840)
    .setTitle('Recipe import results')
    .setDescription([...summary, '', ...recipeLines].join('\n').trim().slice(0, 4096))
    .setTimestamp();

  try {
    await thread.send({
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
  } catch (err) {
    console.error('Auto-scrape: failed to send notification in thread:', err.message);
  }
}

module.exports = { handleAutoScrape };
