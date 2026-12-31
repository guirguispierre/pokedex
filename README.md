# Pokedex

Pokedex is a Discord bot for reporting bugs, managing a community and moderating conversations. Members can mention the bot, react to a message or post in a configured forum. Reports are saved in Firestore. When OpenRouter is configured, it can help classify reports and ask for missing details.

Built with discord.js 14, Express 5, Firebase/Firestore, and [OpenRouter](https://openrouter.ai) for AI classification. CommonJS, Node.js 22.

Run one worker per Discord server with its own Firestore database. Read [Public server setup](#public-server-setup) and the [reporting policy](SECURITY.md) before inviting the bot. See [Heroku worker setup](docs/heroku.md) for worker hosting.

## Features

### Issue triage
- **Multi-source capture** — `@mention`, 🐛/💡 reactions, new forum threads, or the `/pokedexbug` command
- **AI classification** — Priority (critical/high/medium/low) and category (bug/feature request/performance/security/etc.) via OpenRouter
- **Duplicate detection** — Compares new reports with recent open issues in the same channel or forum
- **Thread context** — Follow-up messages in tracked threads append to the originating issue
- **Sequential queue** — Processes one mention or reaction at a time. If 50 reports are waiting, new submissions receive a retry message.
- **Triage embeds** — Color-coded by priority, posted to a dedicated channel
- **Scheduled digests** — Optional daily/weekly summaries grouped by priority
- **Issue management** — Use `/issue` to list, view, close, reopen, assign or annotate reports. Combine duplicates with `/merge`.
- **Feedback triage** — Use `/feedback-triage` to import forum posts. `/feedback analyze` groups reports from the configured forum into themes and saves references to the source reports.

### Moderation
- **AutoMod** — Spam (rate/duplicate/mention), raid (join velocity), and content filters (caps, invites, blocklist) with escalating timeouts
- **Manual tools** — `/ban`, `/kick`, `/mute`, `/unmute`, `/warn`, `/purge`, `/lock`, `/unlock`, `/slowmode`, `/deletethread`
- **Infraction log** — Warnings persisted per user with reason and moderator

### Community & engagement
- **Leveling** — XP per message with cooldown; `/level`, `/leaderboard`
- **Message graveyard** — tracks deleted messages per user; `/graveyard board` (public) and `/graveyard check`
- **AFK** — `/afk` sets status; mentions auto-reply with the AFK message
- **Giveaways** — `/giveaway` with configurable winners and reroll
- **Raffles** — `/raffle create` with Join/Leave buttons, slash-command pick/cancel/reroll/entrant list, optional role eligibility, entrant caps, deadlines, and image galleries
- **Polls** — `/poll` with auto-close and results tally
- **Reaction roles** — `/reactionrole` to wire up self-assign menus
- **Starboard** — Configurable channel and star threshold
- **Suggestions** — `/suggest` with status tracking (pending/approved/denied/considering/implemented)

### Content
- **Recipes** — `/recipes` browses the community recipe collection; `/autoscrape` can import new posts from `#show-and-tell`

### Dashboard
- Express REST API at `/api/issues`, `/api/stats`, and `/api/recipes`
- Only `/api/recipes` is public. It returns reviewed recipe fields and aggregate counts. The issue dashboard cards count the reports loaded on the page (100 by default).
- Issue and stats routes require a loopback connection. Set `DASHBOARD_API_KEY` and send the `X-API-Key` header. Keyless access is for local development only.
- Rate limited to 60 requests per minute per connecting IP. A local proxy shares that quota.
- Static frontend in `src/dashboard/public/` (`index.html`, `recipes.html`)

### Configuration
- **Two-layer config** — Defaults from `config.json`, runtime overrides in Firestore via `/config set`

## Setup

### Prerequisites

- Node.js 22
- A [Discord bot application](https://discord.com/developers/applications)
- For persistence, a dedicated [Firebase project](https://console.firebase.google.com) with Firestore enabled
- For AI features, an [OpenRouter API key](https://openrouter.ai/keys)

### 1. Clone and install

```bash
git clone https://github.com/guirguispierre/pokedex.git
cd pokedex
npm ci
```

### 2. Configure environment

```bash
cp .env.example .env
```

| Variable | Required | Description |
|----------|----------|-------------|
| `DISCORD_TOKEN` | yes | Bot token from Discord Developer Portal |
| `DISCORD_APP_ID` | yes | Application ID |
| `DISCORD_GUILD_ID` | yes | Server ID (right-click server → Copy Server ID) |
| `OPENROUTER_API_KEY` | no | OpenRouter API key; AI classification/tagging falls back or disables when omitted |
| `FIREBASE_PROJECT_ID` | no | Firebase project ID; Firebase-backed persistence/features disable when omitted |
| `FIREBASE_CLIENT_EMAIL` | no | Service account email; Firebase-backed persistence/features disable when omitted |
| `FIREBASE_PRIVATE_KEY` | no | Private key from Firebase service account JSON; keep `\\n` escapes |
| `FIREBASE_SERVICE_ACCOUNT` | no | Complete service account JSON or its base64 encoding, instead of the three split variables |
| `DASHBOARD_API_KEY` | no | Required for issue and stats routes on Heroku and when `NODE_ENV=production`. Set this on shared hosts |
| `DASHBOARD_URL` | no | Base URL of a separately hosted recipe site |
| `DASHBOARD_PORT` | no | Dashboard port (default `3000`) |
| `POKEDEX_DISABLE_TRIAGE` | no | Set to `true` to skip posting issue embeds to the triage channel in local dev |

Local development can run without Firebase, OpenRouter, or a triage channel. Missing Firebase disables persistence-backed features such as issue storage, moderation state, reaction roles, starboard, levels, welcome config, forum/thread issue tracking, and Pokedex context actions. Missing OpenRouter disables AI-backed classification/deduplication/tagging and uses local fallbacks where available. `POKEDEX_DISABLE_TRIAGE=true` disables triage-channel checks and issue embed posting.

### 3. Discord Developer Portal

In your bot's **Bot** tab, enable:
- **Message Content Intent**
- **Server Members Intent**

### 4. Invite the bot

Replace `YOUR_APP_ID` with your Application ID:

```
https://discord.com/api/oauth2/authorize?client_id=YOUR_APP_ID&permissions=274877975552&scope=bot%20applications.commands
```

### 5. Create a triage channel

Create a private text channel called `#eng-triage` or set a different name with `/config set triage_channel <name>`. Hide it from `@everyone`, allow only trusted staff and the bot, and keep its name unique.

### 6. Run

```bash
npm start        # start the bot
npm test         # run the Node.js test suite
```

See [Testing notes](TESTING_NOTES.md) for focused tests and offline fixtures. The design notes in [docs/superpowers](docs/superpowers) are historical plans.

## Public server setup

- Set `DISCORD_GUILD_ID` to the one server served by this worker. Several collections are global. Never point two servers at the same database. Keep credentials in environment variables and use synthetic data for tests.
- Give the bot only the permissions needed for enabled features. Restrict **Manage Messages** to trusted moderators. This grants access to saved reports, search, feedback analysis, merges and staff actions. Declared command permissions are also checked at runtime, including during autocomplete. Members can privately check their own reports with `/issue mine` and see aggregate counts with `/issue status`.
- Keep `#eng-triage`, the optional `#pokedex-testing` and `#recipe-approval` hidden from `@everyone`. Check individual role overrides too. Missing, public or ambiguous destinations are skipped. Bot reports can fall back to private engineering triage. MCP approvals use engineering triage. Keep moderation and scam review channels private as well.
- For `/issue revive`, use a text channel accessible to the moderator and reporter. The bot needs **Create Private Threads** and **Send Messages in Threads**. Review who has **Manage Threads**.
- Use ordinary community roles for reaction menus and cosmetic roles for colors. Review channel overrides before making a role self-assignable. Recheck role menus after changing Discord permissions.
- Tell members which channels are monitored. Reports, referenced messages, tracked replies, screenshots, usernames and Discord IDs may be stored or sent to staff. When OpenRouter is enabled, reporting, tagging, moderation and staff analysis can send text or images to the selected model. Automatic history lookup is limited to the reporter's messages in the same publicly readable channel or thread. Exclusions do not erase data already sent.
- Keep recipe auto-approval disabled. Review the title, description, tags and destination before publishing. Recipe imports and starboard reposts require publicly readable channels. Supported link sources are listed in [extractors.js](src/recipes/extractors.js). Share URLs lose fragments and query parameters except for YouTube playback identifiers.
- Configure retention and deletion for Firestore, Discord and logs. The bot has no general automatic expiry for reports. Keep staff notes out of public replies, including close reasons.

### Dashboard and Firestore

The built-in HTTP server listens on `127.0.0.1`. To share recipes, expose only `/recipes`, `/dashboard.mjs`, and `/api/recipes` through a separate public frontend or an explicit proxy allowlist. **Never forward the whole listener.** A proxy on the same host can appear local. Keep the staff UI and all issue and statistics routes private. Enter the configured key in the staff page or send it in the `X-API-Key` header. URL keys are not accepted.

The bundled [Firestore rules](firestore.rules) deny all direct client reads and writes. The worker uses the Admin SDK with its service account. Check [server access and IAM](https://firebase.google.com/docs/firestore/security/get-started) separately. Existing sites reading Firestore directly need to switch to the filtered recipe API or a separately reviewed backend before deploying these rules. A Git checkout does not change live Firebase rules.

## Commands

Run `/help` for current options and permissions. The message actions **Add to Pokedex context** and **Exclude from Pokedex** are also available under **Apps** on a message.

| Category | Slash commands |
|---|---|
| Issues | `/issue`, `/addcontext`, `/exclude`, `/merge`, `/pokedexbug`, `/feedback`, `/feedback-triage`, `/backfill-numbers` |
| Moderation | `/automod`, `/ban`, `/kick`, `/mute`, `/unmute`, `/warn`, `/purge`, `/lock`, `/unlock`, `/lockall`, `/unlockall`, `/slowmode`, `/deletethread` |
| Community | `/poll`, `/suggest`, `/color`, `/reactionrole`, `/giveaway`, `/raffle`, `/starboard`, `/welcome` |
| Recipes | `/recipes`, `/autoscrape` |
| Utility | `/level`, `/graveyard`, `/afk`, `/leaderboard`, `/status`, `/serverinfo`, `/ping`, `/changelog`, `/creator`, `/help` |
| Settings | `/config`, `/xp-reindex` |

## Configuration

Edit `config.json` or use `/config set <key> <value>`. Firestore overrides win.

| Key | Default | Description |
|-----|---------|-------------|
| `model` | `anthropic/claude-sonnet-4` | OpenRouter model ID |
| `triage_channel` | `eng-triage` | Channel for issue embeds |
| `emoji_trigger` | 🐛 | Reaction that flags a message as a bug |
| `suggestion_emoji` | 💡 | Reaction that flags a message as a suggestion |
| `output_mode` | `embed` | `embed`, `summary`, or `both` |
| `acknowledge` | `true` | Reply to the reporter with the classification |
| `summary_interval` | `daily` | Digest frequency (`daily` / `weekly`) |
| `priorities` | `critical,high,medium,low` | Priority levels |
| `categories` | `bug,feature_request,ux_issue,performance,security,suggestion,other` | Issue categories |
| `level_announce` | `true` | Announce level-ups in chat |
| `feedback_forum` | `feedback` | Forum channel watched by the feedback pipeline |
| `recipe_approval_channel` | `recipe-approval` | Private channel for reviewing submitted links |
| `autoscrape_recipes_enabled` | `false` | Auto-ingest recipes from `#show-and-tell` |
| `autoscrape_recipes_auto_approve` | `false` | Skip manual approval for scraped recipes |

### Customizing the AI prompt

The system prompt in `src/services/openrouter.js` (`buildSystemPrompt`) contains platform-specific context. Update it to describe **your** product, common issues, and priority guidelines.

## Architecture

### Issue pipeline

Mentions and reactions enter a sequential queue. Forum posts and `/pokedexbug` use the same classification helpers with their own Discord responses. The bot records new issues in Firestore and posts them to the configured triage channel. Follow-ups in tracked threads run before mention handling so the same message does not start a second report.

### Adding a command

Export `data` and `execute` from a file under `src/commands/`. The loader registers the command by `data.name`. Export `autocomplete` when needed. Set `requiresFirebase` or `requiresOpenRouter` to `true` for a command that always needs that service, or list the subcommands that need it. For example, `/issue` uses `requiresOpenRouter: ['recover']` so listing issues works without a model key.

### Project structure

```
src/
  index.js                Entry point and Discord event listeners
  interactions.js         Command, autocomplete and button routing
  config/config.js        Two-layer config (file + Firestore)
  commands/               Slash commands and message context menus
  triggers/
    mention.js            @mention handler
    reaction.js           🐛 / 💡 reaction handler
    forum.js              New forum thread handler
    thread.js             Tracked-thread context appender
    autoscrape.js         Recipe auto-ingest from #show-and-tell
  services/
    pipeline.js           Handles mentions, reactions and duplicate overrides
    issueIntake.js        Shared classification and duplicate detection
    triageActions.js      Issue and feedback button handlers
    queue.js              Bounded queue for mentions and reactions
    openrouter.js         AI classification via OpenRouter
    duplicates.js         Jaccard similarity duplicate detection
    firestore.js          Issue, config, and collection storage
    triage.js             Embed building and scheduled digests
    automod.js            Spam / raid / content moderation
    contextEvaluator.js   Conversation context and ticket filing
    mcpApproval.js        Webhook-driven MCP approval workflow
  dashboard/
    server.js             Express REST API
    public/               Static frontend (index.html, recipes.html)
```

### Firestore collections

`issues`, `config`, `automod` (with `config` / `blocklist` / `links` / `exemptions` sub-documents), `levels`, `infractions`, `suggestions`, `suggest_config`, `giveaways`, `raffles`, `starboard_config`, `starboard_posts`, `recipes`, `feedback`, `reaction_roles`, `welcome_config`.

## License

MIT
