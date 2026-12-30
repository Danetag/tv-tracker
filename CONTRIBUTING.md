# Contributing to TV Tracker

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Before you start

- **Bugs**: open an issue with the bug template. Steps to reproduce help most.
- **Features**: open an issue first for anything bigger than a small fix, so we can agree on the approach
  before you spend time on it.
- **Security issues**: report them privately (see [SECURITY.md](SECURITY.md)), not in an issue.

## Setup

You need Node 22.13 or newer (for the built-in `node:sqlite`); `.nvmrc` pins Node 24, the version Electron bundles, so `nvm use` picks it up and a free [TMDB API key](https://www.themoviedb.org/settings/api).

```sh
git clone https://github.com/Danetag/tv-tracker.git
cd tv-tracker
npm install
npm start          # the Electron app
npm run serve      # or just the server, at http://localhost:4321
npm test
```

`npm run serve` keeps its data in `./data/`, separate from the installed app's library.

## How the code is organised

See [How it works](README.md#how-it-works) in the README. In short: `server/` is the local API (plain `node:http`
and `node:sqlite`), `public/` is the UI (vanilla JS, no build step), `electron/` is the shell, `cli/` is the
`tvt` command line and MCP server.

## Guidelines

- **No runtime dependencies.** The server and UI run on what Node, Electron and the browser provide. If a change
  really needs a package, say why in the pull request.
- **Every screen about your library is a local query.** Don't add TMDB calls to Up next, Calendar, My shows or
  Stats; the background sync keeps the local tables fresh.
- **Keep it private.** The server listens on 127.0.0.1 only. Don't log or return the TMDB key, or the Plex, Jellyfin and put.io tokens, and
  don't add analytics or calls to new services without discussing it first.
- **Tests.** Add or update tests in `test/` for server behaviour. They must run without a network or a TMDB key.
- **Style.** Match the code around you: 2-space indent, double quotes, semicolons, small functions. UI copy is
  sentence case and says what a control does ("Mark watched", not "Submit").

## Pull requests

1. Fork the repo and create a branch from `main`.
2. Make your change, with tests where it makes sense.
3. Run `npm test`.
4. Open the pull request and fill in the template. Screenshots for anything visual.

CI runs the tests on Linux with Node 22 and 24 (both required) and on Windows with Node 24. There's no macOS job: GitHub's Mac runners are too often unavailable, so run `npm test` on your Mac if you have one. `main` is protected: every pull request needs CI to pass
and one approving review before it's merged.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
