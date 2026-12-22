<p align="center">
  <img src="build/icon.png" width="112" alt="">
</p>

<h1 align="center">TV Tracker</h1>

<p align="center">
  A fast, private TV show tracker for macOS.<br>
  Follow shows, check off episodes, see what's airing, and get recommendations that learn your taste.
</p>

<p align="center">
  <a href="https://github.com/Danetag/tv-tracker/actions/workflows/ci.yml"><img src="https://github.com/Danetag/tv-tracker/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-ffb547" alt="MIT license"></a>
</p>

![Up next](docs/up-next.jpg)

TV Time shut down in July 2026 and took everyone's watch history with it. TV Tracker
is the replacement I built for myself: no account, no cloud, no ads. Your library
is a single SQLite file on your Mac, and show data comes from [TMDB](https://www.themoviedb.org/).

## Features

- **Up next**: the next episode of everything you're watching, with one-click check-off (and undo).
- **Calendar**: upcoming episodes for the shows you follow, laid out like TV listings. Netflix-style season drops are grouped into one line.
- **My shows**: watching, not started, caught up, completed, interested, archived and dropped, with progress on every poster.
- **Show pages**: seasons and episodes, mark one, a whole season, or "watched up to here". Where to stream it in your region.
- **Recommendations that learn**: every show you keep, pass on, drop or mark as seen trains a small taste model (genre, language, era, rating, how well known). Recent watching counts more than old history.
- **Stats**: episodes, time spent, completed shows, monthly and weekday activity, top genres.
- **Native app**: dock badge for unwatched episodes, an optional daily "airing today" notification, keyboard shortcuts, remembers its window.
- **Yours**: JSON backup and restore, CSV/JSON import, data never leaves your machine except for TMDB lookups.
- **Scriptable**: a `tvt` command line and an MCP server, so you (or an AI agent) can query, update and import into your library.

| | |
|---|---|
| ![Show page](docs/show.jpg) | ![Explore](docs/explore.jpg) |
| ![Calendar](docs/calendar.jpg) | |

## Install

TV Tracker needs a free TMDB API key. The first launch walks you through getting one, step by step: it takes about
two minutes, and either of TMDB's credentials (the API Key or the longer API Read Access Token) works.

| | |
|---|---|
| ![Welcome](docs/onboarding.jpg) | ![Connect TMDB](docs/onboarding-tmdb.jpg) |

### From source (recommended for now)

Requires macOS and [Node.js](https://nodejs.org/) 22.13 or newer.

```sh
git clone https://github.com/Danetag/tv-tracker.git
cd tv-tracker
npm install
npm run install-app     # builds TV Tracker.app for your Mac and copies it to /Applications
```

The app is ad-hoc signed (no Apple Developer ID), which is fine for an app you built yourself.

### Without building

```sh
npm start               # run it in Electron straight from the repo
npm run serve           # or as a local web app at http://localhost:4321 (any OS)
```

## Importing your shows

Got a list from TV Time, Trakt, Letterboxd or a spreadsheet? Use the import button on the welcome screen, or the command line:

```csv
title,year,tmdb_id,tvdb_id,imdb_id,progress,status
Severance,,95396,,,S02E05,
The Bear,,,,,100%,
Twin Peaks,1990,,70533,,100%,archived
Dark,2017,,,,S02E03,
Lost,,,,tt0411008,30%,dropped
```

```sh
tvt import my-shows.csv --dry-run    # check how every row resolves first
tvt import my-shows.csv
```

- Each row needs one of `title`, `tmdb_id`, `tvdb_id` or `imdb_id`. IDs are exact; titles prefer an exact match and use `year`
  to break ties. TV Time used TheTVDB ids, so `tvdb_id` works well for TV Time exports.
- `progress`: `100%`, `40%`, `S03E04` (watched up to and including), or empty. `episodes`: specific ones, e.g. `S01E01 S01E04`.
- `status`: `following` (default), `archived`, `interested` or `dropped`.
- Episodes are dated to when they aired, or to `watched_at` if you give one. Importing the same file twice changes nothing.
- JSON works too: an array of the same fields, or `{ "shows": [...] }`.

## Command line and agents (MCP)

Everything the app does is available from a terminal and to AI agents. Both talk to the same local API as the app:
when TV Tracker is open, its window updates live; when it's closed, they work on the library directly.

```sh
npm link                 # once, from the repo: puts `tvt` on your PATH
tvt up-next
tvt show severance --season 2
tvt watched severance S02E06
tvt watched "the bear" --through S03E04
tvt add "slow horses" --status interested
tvt calendar --days 14
tvt recs --limit 10
tvt export --path backup.json
tvt help                 # everything else; add --json to any command
```

Output is a table in a terminal and JSON when piped, so it composes with `jq` and scripts.

**MCP.** `tvt mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io) server over stdio with 22 tools:
library, show, up_next, calendar, history, stats, search, recommendations, explore, import_shows, mark_watched,
set_status, pass, seen, export and more. Point any MCP client at it:

```sh
claude mcp add tv-tracker -- node /path/to/tv-tracker/cli/tvt.js mcp     # Claude Code
```

```json
{ "mcpServers": { "tv-tracker": { "command": "node", "args": ["/path/to/tv-tracker/cli/tvt.js", "mcp"] } } }
```

Then ask things like "what should I watch tonight?", "mark everything up to S3E4 of The Bear as watched", or "here's
my old TV Time export, import it". `import_shows` takes rows extracted from anything an agent can read, with a dry
run to check matches first.

## Keyboard shortcuts

| | |
|---|---|
| <kbd>⌘1</kbd>–<kbd>⌘5</kbd> | Up next, Calendar, My shows, Explore, Stats |
| <kbd>⌘K</kbd> | Search |
| <kbd>⌘,</kbd> | Settings |
| <kbd>⌘[</kbd> / <kbd>⌘]</kbd> | Back / forward |
| <kbd>⌘⇧R</kbd> | Refresh everything from TMDB |

## How it works

```
electron/main.js     window, menus, dock badge, notifications; runs the server in a utility process
electron/preload.js  tiny bridge (badge + notifications)
server/index.js      node:http JSON API + static files, bound to 127.0.0.1
server/db.js         node:sqlite (built into Node and Electron: no native modules to rebuild)
server/sync.js       background sync: TMDB → local seasons/episodes tables (hourly; ended shows weekly)
server/tmdb.js       TMDB client: memory LRU + SQLite cache, stale-while-revalidate, request cap, retries
server/taste.js      recommendation taste model
public/              the UI: vanilla JS, no framework, no build step
cli/                 `tvt` command line and MCP server (one set of operations for both)
scripts/             app install
test/                node:test suite
```

**Fast by design.** Every screen about your shows (Up next, Calendar, My shows, Stats, show pages) is a local
SQL query that answers in a few milliseconds. TMDB is only called live for search, Explore and shows you haven't
added; everything else is kept fresh by a background sync. The UI paints from cache first, updates
optimistically, and prefetches show pages on hover.

**Zero runtime dependencies.** The server is plain `node:http` and `node:sqlite`. Electron and electron-builder
are the only dev dependencies.

**Recommendations.** Candidates come from TMDB's "viewers also liked" graph for your most relevant shows
(recent watching and follows weigh most) plus well-rated shows in the genres you keep. Each candidate is
scored by a naive-Bayes taste model trained on what you kept versus what you passed on or dropped, then filtered
so only confident matches show up. Passing on a show you've already watched? Use **Seen it** instead: it
counts as a show you liked.

**Private.** The server only listens on 127.0.0.1, rejects foreign `Host` headers (DNS rebinding) and requires
JSON for writes (blocks cross-site form posts). Your TMDB key is stored in the local database. Nothing is sent
anywhere except TMDB API requests.

Data lives in `~/Library/Application Support/TV Tracker/tv.db` (`./data/tv.db` with `npm run serve`; override
with `TVT_DATA_DIR`). Settings → Backup exports everything as JSON.

## Development

```sh
npm install
npm start          # Electron, with the server in-process
npm run serve      # server only, http://localhost:4321 (PORT to change)
npm test           # API, security, MCP and taste-model tests: no network or key needed
npm run icon       # re-render build/icon.png from build/icon.svg
npm run dist       # .dmg + .zip for arm64 and x64 into dist/
```

For `npm run serve` you can put `TMDB_API_KEY=...` in a `.env` file instead of pasting it in Settings
(see `.env.example`).

Issues and pull requests are welcome. Please run `npm test` before sending one.

## Credits

<img src="https://www.themoviedb.org/assets/2/v4/logos/v2/blue_short-8e7b30f73a4020692ccca9c88bafe5dcb6f8a62a4c6bc55cd9ba82bb2cd95f6c.svg" width="140" alt="TMDB">

This product uses the TMDB API but is not endorsed or certified by TMDB. Show data and images © their respective
owners via TMDB.

Fonts: [Bricolage Grotesque](https://github.com/ateliertriay/bricolage) and [IBM Plex Mono](https://github.com/IBM/plex),
both under the SIL Open Font License (see `public/fonts/`).

## License

[MIT](LICENSE) © Arnaud Tanielian
