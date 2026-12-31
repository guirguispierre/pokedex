const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const SEVERITY_COLORS = {
  none: 0x2ECC71,
  minor: 0xF1C40F,
  major: 0xE67E22,
  critical: 0xE74C3C,
  maintenance: 0x3498DB,
};

const COMPONENT_INDICATOR = {
  operational: 'none',
  degraded_performance: 'minor',
  partial_outage: 'major',
  major_outage: 'critical',
  under_maintenance: 'maintenance',
};

const INDICATOR_EMOJI = {
  none: '🟢',
  minor: '🟡',
  major: '🟠',
  critical: '🔴',
  maintenance: '🔵',
};

const COMPONENT_EMOJI = Object.fromEntries(
  Object.entries(COMPONENT_INDICATOR).map(([status, indicator]) => [status, INDICATOR_EMOJI[indicator]]),
);

const INCIDENT_PREFIX = {
  new: '🚨 New Incident',
  update: 'ℹ️ Incident Update',
  resolved: '✅ Resolved',
};

function colorForIndicator(indicator) {
  return SEVERITY_COLORS[indicator] ?? SEVERITY_COLORS.none;
}

function prettyStatus(s) {
  return String(s || '')
    .split('_')
    .map(word => word.length === 0 ? word : word[0].toUpperCase() + word.slice(1))
    .join(' ');
}

function truncate(text, max) {
  const s = String(text || '');
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

function buildSummaryEmbed(snapshot, { statusPageUrl, userId, isPublic }) {
  const indicator = snapshot.overall.indicator;
  const description = snapshot.overall.description || prettyStatus(indicator);
  const lines = snapshot.components.map(c => {
    const emoji = COMPONENT_EMOJI[c.status] ?? '⚪';
    return `${emoji}  **${c.name}** — ${prettyStatus(c.status)}`;
  });

  const activeIncidents = snapshot.incidents.filter(i => i.status !== 'resolved');
  const nowSecs = Math.floor(Date.now() / 1000);

  const embed = new EmbedBuilder()
    .setTitle(truncate(`${INDICATOR_EMOJI[indicator] ?? '⚪'} Poke Status — ${description}`, 256))
    .setColor(colorForIndicator(indicator))
    .setDescription(truncate(lines.join('\n'), 4096) || 'No component data available.')
    .addFields(
      { name: 'Active Incidents', value: String(activeIncidents.length), inline: true },
      { name: 'Last Checked', value: `<t:${nowSecs}:R>`, inline: true },
    )
    .setFooter({ text: 'Data: status.poke.com' })
    .setTimestamp();

  const buttons = [
    new ButtonBuilder()
      .setLabel('Open status page')
      .setStyle(ButtonStyle.Link)
      .setURL(statusPageUrl),
  ];

  if (activeIncidents.length > 0 && userId) {
    const visibility = isPublic ? 'pub' : 'priv';
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`status_incidents_${userId}_${visibility}`)
        .setLabel(`View Incidents (${activeIncidents.length})`)
        .setStyle(ButtonStyle.Primary),
    );
  }

  const row = new ActionRowBuilder().addComponents(...buttons);

  return { embed, row };
}

function relativeTime(value) {
  if (!value) return '';
  const seconds = Math.floor(new Date(value).getTime() / 1000);
  return Number.isFinite(seconds) ? `<t:${seconds}:R>` : '';
}

function incidentBase(incident, statusPageUrl, kind) {
  const impact = ['none', 'minor', 'major', 'critical'].includes(incident.impact) ? incident.impact : 'minor';
  const prefix = kind === 'list' ? INDICATOR_EMOJI[impact] : `${INCIDENT_PREFIX[kind] ?? 'Incident'}:`;
  const embed = new EmbedBuilder()
    .setTitle(truncate(`${prefix} ${incident.name}`, 256))
    .setColor(colorForIndicator(kind === 'resolved' ? 'none' : impact))
    .setURL(incident.shortlink || statusPageUrl)
    .addFields(
      { name: 'Impact', value: prettyStatus(incident.impact || 'unknown'), inline: true },
      { name: 'Status', value: prettyStatus(incident.status || 'unknown'), inline: true },
    )
    .setTimestamp();

  const created = relativeTime(incident.createdAt);
  if (created) embed.addFields({ name: 'Created', value: created, inline: true });
  return embed;
}

function buildIncidentListEmbeds(snapshot, { statusPageUrl }) {
  const active = snapshot.incidents.filter(i => i.status !== 'resolved');
  if (active.length === 0) {
    return [new EmbedBuilder()
      .setTitle('No Active Incidents')
      .setColor(SEVERITY_COLORS.none)
      .setDescription('All systems are operating normally.')
      .setTimestamp()];
  }

  return active.map(incident => {
    const embed = incidentBase(incident, statusPageUrl, 'list');
    const updated = relativeTime(incident.updatedAt);
    if (updated) embed.addFields({ name: 'Last Updated', value: updated, inline: true });

    // Show update timeline (most recent first, up to 5)
    const updates = (incident.updates || []).slice(0, 5);
    if (updates.length > 0) {
      const timeline = updates.map(u => {
        const ts = relativeTime(u.createdAt);
        const status = u.status ? `**${prettyStatus(u.status)}**` : '';
        const body = truncate(u.body || '', 200);
        return `${status} ${ts}\n> ${body}`.trim();
      }).join('\n\n');
      embed.setDescription(truncate(timeline, 4000));
    }

    embed.setFooter({ text: 'Incident data may be incomplete — status integration is not native to Poke and relies on their public status page API.' });

    return embed;
  });
}

function buildIncidentEmbed(incident, { kind, statusPageUrl }) {
  const embed = incidentBase(incident, statusPageUrl, kind);
  const latestUpdate = incident.updates?.[0];
  if (latestUpdate?.body) {
    embed.setDescription(`> ${truncate(latestUpdate.body, 500)}`);
  }

  return embed;
}

function buildTransitionEmbed(transition) {
  const emojiPrev = COMPONENT_EMOJI[transition.prev] ?? '⚪';
  const emojiNext = COMPONENT_EMOJI[transition.next] ?? '⚪';
  const severity = COMPONENT_INDICATOR[transition.next] ?? 'minor';

  return new EmbedBuilder()
    .setColor(colorForIndicator(severity))
    .setDescription(
      `${emojiNext} **${transition.name}**  ${emojiPrev} ${prettyStatus(transition.prev)} → ${emojiNext} ${prettyStatus(transition.next)}`,
    )
    .setTimestamp();
}

module.exports = {
  buildSummaryEmbed,
  buildIncidentEmbed,
  buildIncidentListEmbeds,
  buildTransitionEmbed,
  colorForIndicator,
  prettyStatus,
  SEVERITY_COLORS,
  COMPONENT_EMOJI,
  INDICATOR_EMOJI,
};
