[![Unit Tests](https://github.com/masonbesmer/lyra-sapphire/actions/workflows/unit-tests.yml/badge.svg?branch=develop)](https://github.com/masonbesmer/lyra-sapphire/actions/workflows/unit-tests.yml)

# Lyra

Lyra is a self-hosted Discord bot built with the [Sapphire framework][sapphire], TypeScript and discord.js. It plays music through
Lavalink, moderates servers, has a wake-word voice assistant, and comes with a web dashboard for all of it.

## Features

- **Music.** Lavalink playback from YouTube, SoundCloud, direct URLs and uploaded audio files, plus Spotify links resolved to YouTube.
  Queue controls, seek, volume, loop and autoplay, audio filters and an equalizer, lyrics, play history and stats, a DJ role, an
  interactive player message, and personal playlists that follow you across servers.
  See [COMMANDS.md](./docs/features/COMMANDS.md#music-commands).
- **Voice assistant.** Say the wake word in voice, then ask for music, the time, timers, alarms or the weather. Speech-to-text runs on a
  self-hosted Whisper sidecar (or Google), spoken replies on a Kokoro TTS sidecar. Members can opt out, and Lyra can follow them into
  voice. See [COMMANDS.md](./docs/features/COMMANDS.md#voice-assistant-commands).
- **Moderation.** Numbered cases for warn, timeout, kick, ban (with temp-bans), softban, purge, slowmode, lock, nick and timed roles;
  mod-log and event-log channels; AutoMod filters (words, invites, links, spam, phishing and more) with native Discord AutoMod mirroring;
  warn thresholds; voice moderation; reports, tickets/modmail and ban appeals; anti-raid. See [MODERATION.md](./docs/features/MODERATION.md).
- **Roles.** Self-assign role panels (buttons, select menus or reactions), auto-role on join, sticky roles.
  See [MODERATION.md](./docs/features/MODERATION.md#self-assign-roles).
- **Community.** Starboard ([STARBOARD.md](./docs/features/STARBOARD.md)), per-server keyword triggers, a message and voice-time
  leaderboard, voice recording.
- **Permissions.** Require a Discord role for any command or subcommand with `/permissions`.
  See [PERMISSIONS.md](./docs/features/PERMISSIONS.md).
- **Web dashboard.** A Svelte app served by the bot, with Discord OAuth login and live player state over WebSocket.
  See [Web dashboard](#web-dashboard).

Commands work as slash commands, with the `%` prefix (`%play …`), or by name (`Lyra, ping` / `Hey Lyra, ping`). A few, such as
`/playlist`, are slash-only.

## Commands at a glance

The full reference, with options and behaviour, is [docs/features/COMMANDS.md](./docs/features/COMMANDS.md).

- **Music:** `/play`, `/play-file`, `/play-file-multi`, `/search`, `/queue`, `/nowplaying`, `/skip`, `/skipto`, `/move`, `/remove`,
  `/shuffle`, `/seek`, `/pause`, `/volume`, `/loop`, `/filter`, `/lyrics`, `/history`, `/stop`, `/disconnect`, `/playlist`
- **Voice:** `/assistant` (`on`, `off`, `status`, `optout`, `optin`, `follow`), `/record`
- **Moderation:** `/warn`, `/timeout`, `/untimeout`, `/kick`, `/ban`, `/unban`, `/softban`, `/purge`, `/slowmode`, `/lock`, `/unlock`,
  `/nick`, `/role`, `/case`, `/modlogs`, `/note`, `/vmute`, `/vdeafen`, `/vkick`, `/vmove`
- **Moderation setup:** `/modconfig`, `/logconfig`, `/automod`, `/warnconfig`, `/antiraid`, `/modqueue`, `/roles`
- **Support:** `/report` (and the **Report message** context menu), `/ticket`
- **Server setup and utility:** `/config`, `/permissions`, `/starboard`, `/keyword`, `/leaderboard`, `/ping`
- **Owner only:** `/eval`, `/restart`, `/chaos`

## Running it locally

### Prerequisites

- **Node.js 24** (what the Docker image uses) and **Yarn 4** through Corepack (`corepack enable`)
- A **Lavalink 4** server for music. `docker compose -f docker-compose.lavalink.yml up -d` starts one on `localhost:2333`; see
  [LAVALINK.md](./docs/setup/LAVALINK.md)
- A Discord application and bot token, and for the dashboard its OAuth2 client ID and secret
- Optional: Docker with an NVIDIA GPU for the speech sidecars (CPU profiles exist, just slower)

### Setup

```bash
git clone https://github.com/masonbesmer/lyra-sapphire.git
cd lyra-sapphire
corepack enable
yarn install
cp src/.env.example src/.env   # then fill it in
yarn dev                       # tsup --watch, restarts the bot on change
```

`yarn install` can report `YN0009` build failures for native modules (`better-sqlite3`, `@discordjs/opus`, `@sapphire/type`) when
node-gyp can't download Node headers. Everything else still installs; run anything that needs those modules in Docker.

[QUICKSTART.md](./docs/setup/QUICKSTART.md) walks through the music setup step by step.

### Configuration

Everything is set in `src/.env`, and [`src/.env.example`](./src/.env.example) documents every variable. The main ones:

- `DISCORD_TOKEN` and `OWNERS`: always needed. `OWNERS` is a comma-separated list of user IDs allowed to use owner-only commands.
- `LAVALINK_HOST`, `LAVALINK_PASSWORD`, `LAVALINK_SECURE`, `LAVALINK_NODE_NAME`: music.
- `DISCORD_MUSIC_TOKEN`: optional second bot that owns music playback, so music and the voice assistant don't fight over one voice
  connection.
- `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `OAUTH_REDIRECT_URI`, `API_PORT`, `DASHBOARD_ORIGIN`: the web dashboard and REST API.
- `STT_URL`, `TTS_URL`, `VOICE_TIMEZONE`, `VOICE_HOME_LOCATION`: the voice assistant.
- `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`: Spotify links in `/play` (tracks are played from YouTube).
- `SQLITE_PATH`: database location. Defaults to `./data/word_triggers.db`; tables are created and migrated on startup.
- `BULK_OVERWRITE_GUILD_IDS`: development guild(s) to register slash commands in.

Per-server settings (DJ role, default volume, idle timeout, announcements, keyword exclusions, follow delay and so on) live in the
database and are changed with `/config` or the dashboard's Config tab.

### Scripts

- `yarn dev`: build in watch mode and run the bot
- `yarn web:dev`: run the dashboard on the Vite dev server
- `yarn build`: build the bot (`dist/`) and the dashboard (`dist/web/`)
- `yarn start`: run the built bot
- `yarn test`: run the Vitest suite in `tests/`
- `yarn check`: everything the pre-commit hook runs (Prettier, oxlint, type-check, tests, `yarn npm audit`, svelte-check)
- `yarn format` and `yarn lint:fix`: fix formatting and lint findings

## Web dashboard

The bot serves the dashboard from `dist/web` and its REST API (Sapphire's API plugin) on the same port, `API_PORT` (4000 by default).
Users sign in with Discord and see the servers they share with Lyra. Everyone gets the Player, History, Leaderboard and Playlists tabs.
Members with Manage Server also get Config and Audit, and moderators get Moderation (cases, member lookups, AutoMod, logging, anti-raid
and role panels).

To use it locally, add `http://localhost:4000/oauth/callback` as a redirect URI on the Discord application, set the OAuth variables,
run `yarn build`, and open `http://localhost:4000`. For dashboard work, `yarn web:dev` gives hot reload against the running bot.

## Project layout

```
src/
├── index.ts, LyraClient.ts   Entry point and the Sapphire client (Kazagumo/Shoukaku for Lavalink)
├── commands/                 General, Moderation, Support and music commands
├── listeners/                Discord events: player, AutoMod, event logs, leaderboard, roles, modmail…
├── preconditions/            OwnerOnly, DJOnly, InVoiceWithBot, RolePermission
├── routes/                   REST API for the dashboard (api/guilds/…), OAuth and /media
├── middlewares/              Serves the built dashboard
└── lib/                      Feature logic: music, playlists, moderation, AutoMod, anti-raid, starboard…
    └── voice/                Voice assistant: wake word, STT/TTS clients, intents, timers, weather
web/                          Svelte 5 + Vite dashboard
docker/stt, docker/tts        Whisper and Kokoro sidecars for the voice assistant
lavalink/                     Lavalink image and application.yml
tests/                        Vitest suite (lib, commands, listeners, preconditions, routes, web contracts)
docs/                         Feature, setup and development docs
```

Data is stored in SQLite through `better-sqlite3`. `src/lib/database.ts` creates every table and runs migrations at startup.

## Deployment

The bot ships as one Docker image (`ghcr.io/masonbesmer/lyra-sapphire`). The multi-stage [`Dockerfile`](./Dockerfile) builds the bot
and the dashboard on `node:24-slim` and bakes in the openWakeWord and VAD models.

[`docker-compose.prod.yml`](./docker-compose.prod.yml) is the production stack: Lavalink (built from `lavalink/`), the bot, and the STT
and TTS sidecars. The bot waits for Lavalink's health check before it starts. Mount a volume at `/app/data` to keep the database and
voice clips. [`docker-compose.yml`](./docker-compose.yml) is the same set of services for a stock Docker host with the NVIDIA Container
Toolkit, with `stt-cpu` and `tts-cpu` profiles for hosts without a GPU.

Production runs as a Komodo stack, and merging into `main` deploys it automatically through a webhook.

## Contributing

- `develop` is the default and integration branch; `main` is production. Open PRs against `develop`. Only `develop` may be merged into
  `main`, and CI enforces that.
- The pre-commit hook in `.githooks/` runs `yarn check`. Enable it with `git config core.hooksPath .githooks`.
- CI runs the unit tests and the Prettier check on PRs.
- Code conventions are in [.github/copilot-instructions.md](./.github/copilot-instructions.md), development notes in [docs/dev](./docs/dev).

## License

Dedicated to the public domain via the [Unlicense], courtesy of the Sapphire Community and its contributors.

[sapphire]: https://github.com/sapphiredev/framework
[unlicense]: https://github.com/sapphiredev/examples/blob/main/LICENSE.md
