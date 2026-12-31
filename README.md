<p align="center">
  <img src="build/icon.png" width="112" alt="">
</p>

<h1 align="center">TV Tracker</h1>

<p align="center">
  A fast, private TV show tracker for macOS, Windows and Linux.<br>
  Follow shows, check off episodes, see what's airing, and get recommendations that learn your taste.
</p>

<p align="center">
  <a href="https://github.com/Danetag/tv-tracker/actions/workflows/ci.yml"><img src="https://github.com/Danetag/tv-tracker/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-ffb547" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://github.com/Danetag/tv-tracker/releases/latest/download/TV-Tracker-mac-arm64.dmg"><img src="https://img.shields.io/badge/Download_for_macOS_(Apple_silicon)-1d1d1f?style=for-the-badge&logo=apple&logoColor=white" alt="Download for macOS (Apple silicon)"></a>
  <a href="https://github.com/Danetag/tv-tracker/releases/latest/download/TV-Tracker-mac-x64.dmg"><img src="https://img.shields.io/badge/macOS_(Intel)-1d1d1f?style=for-the-badge&logo=apple&logoColor=white" alt="macOS (Intel)"></a>
  <br>
  <a href="https://github.com/Danetag/tv-tracker/releases/latest/download/TV-Tracker-windows-setup.exe"><img src="https://img.shields.io/badge/Download_for_Windows-0078d4?style=for-the-badge&logo=windows&logoColor=white" alt="Download for Windows"></a>
  <a href="https://github.com/Danetag/tv-tracker/releases/latest/download/TV-Tracker-linux-x86_64.AppImage"><img src="https://img.shields.io/badge/Download_for_Linux-e95420?style=for-the-badge&logo=linux&logoColor=white" alt="Download for Linux"></a>
</p>

<p align="center"><sub>Always the latest version · free · <a href="#download">first-launch notes</a> · <a href="https://github.com/Danetag/tv-tracker/releases">all files</a></sub></p>

![Up next](docs/up-next.jpg)

TV Time shut down in July 2026 and took everyone's watch history with it. TV Tracker
is the replacement I built for myself: no account, no cloud, no ads. Your library
is a single SQLite file on your computer, and show data comes from [TMDB](https://www.themoviedb.org/).

## Features

- **Up next**: the next episode of everything you're watching, with one-click check-off (and undo).
- **Calendar**: upcoming episodes for the shows you follow, laid out like TV listings. Netflix-style season drops are grouped into one line.
- **My shows**: watching, not started, caught up, completed, interested, archived and dropped, with progress on every poster.
- **Show pages**: seasons and episodes, mark one, a whole season, or "watched up to here". Where to stream it in your region.
- **Ratings**: not for me, liked it, loved it or all-time favorite. Rate your whole library one poster at a time; it steers your recommendations.
- **Year in review**: hours, top shows, busiest month and longest binge, on a picture you can save.
- **Recommendations that learn**: every show you keep, pass on, drop or mark as seen trains a small taste model (themes, networks, creators, genre, language, era, how well known). Recent watching counts more than old history.
- **Stats**: episodes, time spent, completed shows, monthly and weekday activity, top genres.
- **Native app** for macOS, Windows and Linux: unwatched-episode badge (macOS dock, Linux launchers), an optional daily "airing today" notification, keyboard shortcuts, remembers its window.
- **Plex, Jellyfin and put.io sync**: episodes you finish there are checked off automatically. Sign in once; no Plex Pass needed.
- **Bring your history**: import your Netflix viewing history as downloaded, or lists from TV Time, Trakt and spreadsheets.
- **Play from Up next**: pick the services you have (Netflix, HBO Max, Apple TV, Prime Video, Disney+, Hulu) and **Play** opens the show there.
- **Yours**: JSON backup and restore; your data never leaves your machine except for TMDB lookups (and Plex, Jellyfin, put.io or Wikidata, if you turn those on).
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

### Download

The buttons at the top always download the latest release. Every file (Intel and ARM builds, `.zip`, `.tar.gz`, checksums) is on the [Releases page](https://github.com/Danetag/tv-tracker/releases).

| OS | File | First launch |
|---|---|---|
| macOS (Apple silicon or Intel) | `.dmg` | The app isn't notarized: open it once, then allow it in System Settings → Privacy & Security → "Open Anyway". |
| Windows 10/11 (x64 or ARM) | `-setup.exe` | The installer isn't signed: on the SmartScreen warning, click "More info" → "Run anyway". |
| Linux (x64 or arm64) | `.AppImage` or `.tar.gz` | `chmod +x TV-Tracker-*.AppImage` and run it. |

### From source

Requires [Node.js](https://nodejs.org/) 22.13 or newer (`.nvmrc` pins 24: `nvm use`).

```sh
git clone https://github.com/Danetag/tv-tracker.git
cd tv-tracker
npm install
npm run install-app     # macOS: builds TV Tracker.app and copies it to /Applications
npm run dist            # any OS: builds this OS's installers into dist/
```

`install-app` ad-hoc signs the app (no Apple Developer ID), which is fine for an app you built yourself.

### Without building

```sh
npm start               # run it in Electron straight from the repo
npm run serve           # or as a local web app at http://localhost:4321 (any OS)
```

## Plex

Settings → Plex → **Sign in with Plex** opens Plex's own sign-in page; approve TV Tracker and pick your server.
From then on TV Tracker reads the server's play history every 15 minutes (and on **Check Plex now**), and checks off
every episode you finished, dated to when you watched it. The first sync brings in your whole Plex history.

- Shows are matched by the TMDB, TVDB or IMDb ids Plex already has, falling back to the title.
- New shows are added as Following; shows you already track keep their status.
- TV Tracker asks Plex for your plays. Plex never needs to reach TV Tracker, so the app stays closed to your network,
  and Plex Pass (needed for webhooks) isn't required.
- Plex only shares play history with the server owner. On someone else's shared server, sign-in works but sync doesn't.
- Prefer not to sign in? Use **a server address and token instead** (your `X-Plex-Token`).

## Jellyfin

Settings → Jellyfin: enter your server's address (like `http://192.168.1.20:8096`), your username and password, then
**Connect**. Like Plex, TV Tracker then reads your played episodes every 15 minutes (and on **Check Jellyfin now**) and checks
them off, dated to when you watched them. The first sync brings in everything you've played.

- Shows are matched by the TMDB, TVDB or IMDb ids Jellyfin already has, falling back to the title.
- Your password goes to your Jellyfin server once. TV Tracker keeps only the sign-in token Jellyfin returns, and
  **Disconnect** signs it out on the server.
- Each Jellyfin user has their own plays: connect with the account whose history you want.

## put.io

Settings → put.io: paste an OAuth token and **Connect**. To get one, open [put.io's API page](https://app.put.io/oauth),
create an app, and click its key icon. Every 15 minutes (and on **Check put.io now**) TV Tracker looks for videos put.io
has marked as played and checks off the matching episodes.

Up next also shows which episodes are already on put.io, with a **Play** button that opens the video there, and a
notification tells you when the next episode of a show you're watching arrives (you can turn it off in Settings).

- put.io marks a video as played when you finish it in put.io's own apps. Other players (VLC, Infuse) may not report back.
- Shows are recognized from file and folder names, like `Severance.S02E05.mkv`, using the
  show's name, its other official titles or a season's name. Files that match none of these are skipped.
- put.io doesn't say when you finished a video, so an episode is dated to when TV Tracker noticed it. For videos played
  before you connected, it uses the day the file was first opened.
- A video deleted before the next check is missed. Files friends share with you aren't read.
- TV Tracker only reads your account. To revoke the token, delete the app on put.io.

## Importing your history

Settings → **Import a file…** (or the welcome screen, or `tvt import <file>`) takes any of these:

**Netflix viewing history.** On netflix.com: Account → Profiles → your profile → Viewing activity → **Download all**.
Import the CSV as it is. Episodes are matched by name and dated to when you watched them; movies are skipped. The
full account data download (`ViewingActivity.csv`) works too: you'll be asked which profile to import.

**A list from anywhere else** (TV Time, Trakt, Letterboxd, a spreadsheet):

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
- JSON works too: an array of the same fields, or `{ "shows": [...] }`. In JSON, `episodes` can also carry dates and
  names: `[{ "season": 1, "episode": 2, "watched_at": "2024-05-01" }]` or `[{ "title": "Half Loop", "season": 1 }]`.

### Other services

Most streaming services (Netflix, Max, Disney+, Prime Video, Apple TV) have no API for your watch history, so no
tracker can sync them live. Netflix's download is the best you can get from them; for the rest, check off episodes in
Up next, or have an agent turn whatever export or list you have into an import (see below).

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
tvt plex sync             # check Plex for new plays now
tvt jellyfin sync         # same for Jellyfin
tvt putio sync            # same for put.io
tvt export --path backup.json
tvt help                 # everything else; add --json to any command
```

Output is a table in a terminal and JSON when piped, so it composes with `jq` and scripts.

**MCP.** `tvt mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io) server over stdio with 23 tools:
library, show, up_next, calendar, history, stats, year, search, recommendations, explore, import_shows, mark_watched,
set_status, rate, pass, seen, plex, jellyfin, putio, export and more. Point any MCP client at it:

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
server/http.js       routing, JSON, static files, and the loopback/Host/JSON security guards
server/importer.js   one importer for every source: resolves shows on TMDB, marks episodes
server/netflix.js    Netflix viewing-history CSV → import rows
server/plex.js       Plex sign-in (PIN flow) and play-history sync
server/jellyfin.js   Jellyfin sign-in and played-episodes sync
server/putio.js      put.io played-videos sync and file-name parsing
server/streaming.js  Play links for streaming services, from Wikidata
server/recommend.js  recommendation candidates and ranking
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
so only confident matches show up: when you've been through them, the list says so instead of padding. Other work by
the creators of shows you loved, and new or upcoming series, are scored the same way. After 300 passes, new series lead and older ones come as
a few strong picks a week. Passing on a show you've already watched? Use **Seen it** instead: it
counts as a show you liked.

**Private.** The server only listens on 127.0.0.1, rejects foreign `Host` headers (DNS rebinding) and requires
JSON for writes (blocks cross-site form posts). Your TMDB key and Plex, Jellyfin and put.io tokens are stored in the local database and
never sent back to the page. Nothing leaves your computer except TMDB requests and, if you connect them, requests to your
Plex server and plex.tv, to your Jellyfin server, and to put.io. If you pick streaming services in Settings, the TMDB numbers of
the shows you follow are sent to Wikidata to find their links.

Data lives in one `tv.db` file in the app's folder, which the `tvt` CLI finds on its own:

| OS | Folder |
|---|---|
| macOS | `~/Library/Application Support/TV Tracker/` |
| Windows | `%APPDATA%\TV Tracker\` |
| Linux | `~/.config/TV Tracker/` |

`npm run serve` uses `./data/tv.db` instead; `TVT_DATA_DIR` overrides both. Settings → Backup exports everything as JSON.

## Development

```sh
npm install
npm start          # Electron, with the server in-process
npm run serve      # server only, http://localhost:4321 (PORT to change)
npm test           # API, security, MCP, importer and taste-model tests: no network or key needed
npm run icon       # re-render build/icon.png from build/icon.svg
npm run dist       # installers for this OS into dist/ (dist:mac, dist:win, dist:linux to pick)
```

Pushing a `v*` tag runs the Release workflow: it builds the Windows and Linux installers and creates a draft
GitHub release with them. Then, on a Mac, `scripts/release-mac.sh v2.2.0` builds the macOS installers and adds them
to the draft (GitHub's Mac runners are too often unavailable to build there), and you publish it.

For `npm run serve` you can put `TMDB_API_KEY=...` in a `.env` file instead of pasting it in Settings
(see `.env.example`).

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Feedback

- **Found a bug?** [Report it](https://github.com/Danetag/tv-tracker/issues/new?template=bug_report.yml), or use Help → Report a Bug in the app (it fills in your version and OS).
- **Missing something?** [Suggest a feature](https://github.com/Danetag/tv-tracker/issues/new?template=feature_request.yml), or start a [discussion](https://github.com/Danetag/tv-tracker/discussions).
- **Want a phone app that syncs?** [Vote for it here](https://github.com/Danetag/tv-tracker/discussions/7).

## Credits

<a href="https://www.themoviedb.org"><img src="docs/tmdb.svg" width="180" alt="The Movie Database (TMDB)"></a>

This product uses the TMDB API but is not endorsed or certified by TMDB. Show data and images © their respective
owners via TMDB.

Fonts: [Special Gothic](https://github.com/AlistairMcCready/Special-Gothic) and [IBM Plex Mono](https://github.com/IBM/plex),
both under the SIL Open Font License (see `public/fonts/`).

## License

[MIT](LICENSE) © Arnaud Tanielian
