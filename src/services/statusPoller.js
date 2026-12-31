'use strict';

const cron = require('node-cron');
const { normalize, diff } = require('./statusDiff');
const {
  buildSummaryEmbed,
  buildIncidentEmbed,
  buildTransitionEmbed,
} = require('./statusFormatter');

const ERR_UNKNOWN_MESSAGE = 10008;
const ERR_UNKNOWN_CHANNEL = 10003;
const ERR_MISSING_PERMS = 50013;
const pendingTicks = new WeakMap();

function createPoller({ guild, fetcher, store, config, logger = console }) {
  let cronTask = null;

  function statusPageUrl() {
    const apiUrl = config.getConfig('status_api_url') || 'https://status.poke.com/api/v2/summary.json';
    try { return new URL(apiUrl).origin; } catch { return 'https://status.poke.com'; }
  }

  async function applyToGuild(guildRecord, rawSummary) {
    const channelId = guildRecord.channelId;
    let channel;
    try {
      channel = await guild.channels.fetch(channelId);
    } catch (err) {
      if (err?.code === ERR_UNKNOWN_CHANNEL) {
        logger.info(`[status] channel ${channelId} gone for guild ${guild.id}; disabling`);
        await store.disable(guild.id);
        return;
      }
      logger.warn(`[status] failed to fetch channel ${channelId}: ${err?.message}`);
      return;
    }
    if (!channel) {
      logger.info(`[status] channel ${channelId} not found; disabling guild ${guild.id}`);
      await store.disable(guild.id);
      return;
    }

    const nextSnap = normalize(rawSummary);
    const prevSnap = guildRecord.lastSummary ? normalize(guildRecord.lastSummary) : null;
    const d = diff(prevSnap, nextSnap);
    const pageUrl = statusPageUrl();

    const { embed, row } = buildSummaryEmbed(nextSnap, { statusPageUrl: pageUrl });
    const payload = { embeds: [embed], components: [row] };
    let pinnedMessageId = guildRecord.pinnedMessageId;
    let summary;

    if (pinnedMessageId) {
      try {
        const msg = await channel.messages.fetch(pinnedMessageId);
        summary = await msg.edit(payload);
      } catch (err) {
        if (err?.code === ERR_UNKNOWN_MESSAGE) {
          logger.info(`[status] pinned msg ${pinnedMessageId} gone for guild ${guild.id}; creating new`);
          pinnedMessageId = null;
        } else if (err?.code === ERR_MISSING_PERMS) {
          logger.warn(`[status] missing permissions in channel ${channelId}`);
          return;
        } else {
          logger.warn(`[status] failed to edit pinned message: ${err?.message}`);
        }
      }
    }

    if (!pinnedMessageId) {
      try {
        summary = await channel.send(payload);
        pinnedMessageId = summary.id;
      } catch (err) {
        logger.warn(`[status] failed to create pinned message: ${err?.message}`);
        return;
      }
    }

    // Keep the message ID even if pinning fails. The next edit returns its current pin state.
    if (summary && !summary.pinned) {
      try { await summary.pin(); } catch (err) { logger.warn(`[status] could not pin: ${err?.message}`); }
    }

    for (const t of d.componentTransitions) {
      try {
        await channel.send({ embeds: [buildTransitionEmbed(t)] });
      } catch (err) {
        logger.warn(`[status] transition send failed: ${err?.message}`);
      }
    }

    const rolePrefix = guildRecord.alertRoleId ? `<@&${guildRecord.alertRoleId}>` : null;
    for (const inc of d.incidentsCreated) {
      try {
        await channel.send({
          content: rolePrefix ?? undefined,
          embeds: [buildIncidentEmbed(inc, { kind: 'new', statusPageUrl: pageUrl })],
          allowedMentions: rolePrefix ? { roles: [guildRecord.alertRoleId] } : undefined,
        });
      } catch (err) {
        logger.warn(`[status] new-incident send failed: ${err?.message}`);
      }
    }
    for (const { incident } of d.incidentsUpdated) {
      try {
        await channel.send({
          embeds: [buildIncidentEmbed(incident, { kind: 'update', statusPageUrl: pageUrl })],
        });
      } catch (err) {
        logger.warn(`[status] incident-update send failed: ${err?.message}`);
      }
    }
    for (const inc of d.incidentsResolved) {
      try {
        await channel.send({
          embeds: [buildIncidentEmbed(inc, { kind: 'resolved', statusPageUrl: pageUrl })],
        });
      } catch (err) {
        logger.warn(`[status] resolved-incident send failed: ${err?.message}`);
      }
    }

    await store.save(guild.id, {
      pinnedMessageId,
      lastSummary: rawSummary,
    });
  }

  // Manual checks and cron use separate pollers but must not post duplicate summaries.
  function runTick() {
    if (!pendingTicks.has(guild)) {
      pendingTicks.set(guild, poll().finally(() => pendingTicks.delete(guild)));
    }
    return pendingTicks.get(guild);
  }

  async function poll() {
    const record = await store.get(guild.id);
    if (!record?.enabled) return null;
    const summary = await fetchOnce();
    await applyToGuild(record, summary);
    return summary;
  }

  async function fetchOnce() {
    const apiUrl = config.getConfig('status_api_url') || 'https://status.poke.com/api/v2/summary.json';
    try {
      return await fetcher.fetchSummary(apiUrl);
    } catch (err) {
      const consecutive = fetcher.getConsecutiveFailures?.() ?? 1;
      logger.warn(`[status] fetch failed (${consecutive}): ${err?.message}`);
      if (consecutive === 3) logger.error('[status] 3 consecutive fetch failures');
      throw err;
    }
  }

  function start() {
    if (cronTask) return;
    const expr = config.getConfig('status_poll_cron') || '*/2 * * * *';
    cronTask = cron.schedule(expr, () => {
      if (!config.getConfig('status_enabled')) return;
      return runTick().catch(err => logger.error(`[status] tick error: ${err?.message}`));
    });
    logger.info(`[status] poller started with cron "${expr}"`);
  }

  function stop() {
    if (cronTask) {
      cronTask.stop();
      cronTask = null;
    }
  }

  return { runTick, fetchOnce, start, stop };
}

module.exports = { createPoller };
