// One vocabulary for the model prompt, response validation and offline fallback.
const TAG_PATTERNS = {
  productivity: /\bproductivity\b/i,
  travel: /\b(travel|flights?|trip)\b/i,
  finance: /\b(finance|tax|taxes|money|budget|expense)\b/i,
  food: /\b(food|recipe|restaurant)\b/i,
  music: /\b(music|playlist|song)\b/i,
  entertainment: /\b(entertainment|movie|tv)\b/i,
  research: /\b(research|study)\b/i,
  social: /\b(social|instagram)\b/i,
  games: /\b(games?|puzzle)\b/i,
  coding: /\b(code|coding|dev|developer|frontend|backend)\b/i,
  health: /\b(health|fitness|wellness)\b/i,
  news: /\bnews\b/i,
  shopping: /\b(shop|shopping)\b/i,
  education: /\b(learn|education|learning)\b/i,

  search: /\b(search|find)\b/i,
  monitoring: /\b(monitor|monitoring|watch)\b/i,
  summarizer: /\b(summary|summarize|summarizer)\b/i,
  tracker: /\b(track|tracker|tracking)\b/i,
  lookup: /\b(lookup|check)\b/i,
  automation: /\b(automate|automation)\b/i,
  notification: /\b(notify|notification|alert)\b/i,
  assistant: /\b(assistant|helper)\b/i,
  integration: /\b(integration|integrate)\b/i,

  gmail: /\b(gmail|email)\b/i,
  'google-calendar': /\bgoogle cal(endar)?\b/i,
  icloud: /\bicloud\b/i,
  notion: /\bnotion\b/i,
  linear: /\blinear\b/i,
  github: /\b(github|git)\b/i,
  tripit: /\btripit\b/i,
  spotify: /\bspotify\b/i,
  'apple-music': /\bapple music\b/i,
  youtube: /\byoutube\b/i,
  reddit: /\breddit\b/i,
  mcp: /\bmcp\b/i,

  proactive: /\bproactive\b/i,
  scheduled: /\b(scheduled|daily|weekly)\b/i,
  'on-demand': /\bon[ -]demand\b/i,
};

const CANONICAL_TAGS = Object.keys(TAG_PATTERNS);

function extractTags(text) {
  return text ? CANONICAL_TAGS.filter(tag => TAG_PATTERNS[tag].test(text)) : [];
}

function inferSource(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    const domainMatch = (domain) => hostname === domain || hostname.endsWith('.' + domain);
    if (domainMatch('poke.com')) return 'Poke';
    if (domainMatch('pokepast.es')) return 'Pokepaste';
    if (domainMatch('pokemonshowdown.com')) return 'Showdown';
    if (domainMatch('pastebin.com')) return 'Pastebin';
    if (domainMatch('paste.pokemon-online.eu')) return 'PO Paste';
    if (domainMatch('github.com')) return 'GitHub';
    if (domainMatch('docs.google.com')) return 'Google Docs';
    if (domainMatch('youtube.com') || domainMatch('youtu.be')) return 'YouTube';
    if (domainMatch('reddit.com')) return 'Reddit';
    if (domainMatch('notion.so') || domainMatch('notion.site')) return 'Notion';
    if (domainMatch('smogon.com')) return 'Smogon';
    if (domainMatch('marriland.com')) return 'Marriland';
    if (domainMatch('serebii.net')) return 'Serebii';
    if (domainMatch('bulbapedia.bulbagarden.net')) return 'Bulbapedia';
    if (domainMatch('pikalytics.com')) return 'Pikalytics';
    if (domainMatch('limitlesstcg.com') || domainMatch('limitlessvgc.com')) return 'Limitless';
    if (domainMatch('victoryroadvgc.com')) return 'Victory Road';
    // Unknown hostname: return null instead of promoting a domain prefix to a
    // first-class source. The front-end filter chips iterate unique r.source
    // values; returning null keeps unknown-host recipes from polluting them.
    return null;
  } catch {
    return null;
  }
}

module.exports = { CANONICAL_TAGS, extractTags, inferSource };
