// tv-tracker API + static server. Plain node:http — no framework, no deps.
const fs = require("fs");
const path = require("path");

// Load the project's .env (dev / `node server`) before anything reads it.
const envFile = path.join(__dirname, "..", ".env");
if (fs.existsSync(envFile)) {
  try { process.loadEnvFile(envFile); } catch {}
}

const { db, prep, tx, stmt, settings, DB_PATH, dataDir } = require("./db");
const tmdb = require("./tmdb");
const sync = require("./sync");
const taste = require("./taste");
const { route, httpError, num, createServer } = require("./http");
const { yearReview } = require("./year");
const { comingSoon, weeklyPicks, wellTravelled, watchedLanguages, recommendations, remember, seenFeatures, passedTitles, sameTitle, SKIP_GENRES } = require("./recommend");
const { createImporter, csvRows } = require("./importer");
const plex = require("./plex");
const jellyfin = require("./jellyfin");
const putio = require("./putio");
const streaming = require("./streaming");

// First run with a key in .env: move it into the DB so the packaged app has it.
if (!settings.get("tmdb_api_key") && process.env.TMDB_API_KEY && !process.env.TMDB_API_KEY.includes("paste_your")) {
  settings.set("tmdb_api_key", process.env.TMDB_API_KEY);
}

const today = () => sync.localDate();
const json = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const epKey = (s, e) => s * 100000 + e;

// Library version: bumped on every change to what's tracked/dismissed, so the
// memoised recommendation list knows when to recompute.
let libVersion = 0;
const bump = () => { libVersion++; sse("library", { v: libVersion }); streaming.later(); };

// ---------------------------------------------------------------- queries

const Q = {
  library: prep(`
    SELECT s.id, s.name, s.poster_path, s.backdrop_path, s.first_air_date, s.status, s.list_status, s.added_at,
           s.genres, s.runtime, s.networks, s.synced_at, s.rating,
           COALESCE(a.aired, 0) AS aired, COALESCE(a.total, 0) AS total, a.next_air_date,
           COALESCE(w.watched, 0) AS watched, COALESCE(w.watched_aired, 0) AS watched_aired, w.last_watched_at, w.last_k
    FROM shows s
    LEFT JOIN (
      SELECT show_id, SUM(air_date IS NOT NULL AND air_date <= @today) AS aired, COUNT(*) AS total,
             MIN(CASE WHEN air_date > @today THEN air_date END) AS next_air_date
      FROM episodes WHERE season_number > 0 GROUP BY show_id
    ) a ON a.show_id = s.id
    LEFT JOIN (
      SELECT we.show_id, COUNT(*) AS watched, MAX(we.watched_at) AS last_watched_at,
             MAX(we.season_number * 100000 + we.episode_number) AS last_k,
             SUM(e.air_date IS NOT NULL AND e.air_date <= @today) AS watched_aired
      FROM watched_episodes we
      LEFT JOIN episodes e ON e.show_id = we.show_id AND e.season_number = we.season_number AND e.episode_number = we.episode_number
      WHERE we.season_number > 0 GROUP BY we.show_id
    ) w ON w.show_id = s.id
    WHERE (@id IS NULL OR s.id = @id)
    ORDER BY s.name COLLATE NOCASE`),

  upNext: prep(`
    WITH last AS (
      SELECT show_id, MAX(season_number * 100000 + episode_number) AS k, MAX(watched_at) AS last_at
      FROM watched_episodes WHERE season_number > 0 GROUP BY show_id
    )
    SELECT e.show_id, s.name AS show_name, s.poster_path, s.backdrop_path, s.providers, s.runtime AS show_runtime,
           MIN(e.season_number * 100000 + e.episode_number) AS k,
           e.season_number, e.episode_number, e.name, e.overview, e.air_date, e.runtime,
           COUNT(*) AS remaining, l.last_at, (l.k IS NOT NULL) AS started
    FROM episodes e
    JOIN shows s ON s.id = e.show_id AND s.list_status = 'following'
    LEFT JOIN last l ON l.show_id = e.show_id
    WHERE e.season_number > 0 AND e.air_date IS NOT NULL AND e.air_date <= @today
      AND e.season_number * 100000 + e.episode_number > COALESCE(l.k, 0)
      AND (@id IS NULL OR e.show_id = @id)
    GROUP BY e.show_id`),

  calendar: prep(`
    SELECT e.show_id, s.name AS show_name, s.poster_path, s.backdrop_path, s.networks,
           e.season_number, e.episode_number, e.name, e.air_date, e.still_path, e.runtime,
           (SELECT MAX(e2.episode_number) FROM episodes e2 WHERE e2.show_id = e.show_id AND e2.season_number = e.season_number) AS season_last,
           (w.show_id IS NOT NULL) AS watched
    FROM episodes e
    JOIN shows s ON s.id = e.show_id AND s.list_status = 'following'
    LEFT JOIN watched_episodes w ON w.show_id = e.show_id AND w.season_number = e.season_number AND w.episode_number = e.episode_number
    WHERE e.season_number > 0 AND e.air_date >= @from AND e.air_date <= @to
    ORDER BY e.air_date, s.name COLLATE NOCASE, e.season_number, e.episode_number`),

  history: prep(`
    SELECT w.show_id, w.season_number, w.episode_number, w.watched_at, s.name AS show_name, s.poster_path,
           e.name, e.still_path
    FROM watched_episodes w
    JOIN shows s ON s.id = w.show_id
    LEFT JOIN episodes e ON e.show_id = w.show_id AND e.season_number = w.season_number AND e.episode_number = w.episode_number
    WHERE w.season_number > 0 AND (@before IS NULL OR w.watched_at < @before)
    ORDER BY w.watched_at DESC, w.show_id, w.season_number DESC, w.episode_number DESC
    LIMIT @limit`),

  statsTotals: prep(`
    SELECT COUNT(*) AS episodes, SUM(COALESCE(e.runtime, s.runtime, 30)) AS minutes
    FROM watched_episodes w
    JOIN shows s ON s.id = w.show_id
    LEFT JOIN episodes e ON e.show_id = w.show_id AND e.season_number = w.season_number AND e.episode_number = w.episode_number
    WHERE w.season_number > 0`),
  statsMonthly: prep(`
    SELECT strftime('%Y-%m', watched_at, 'localtime') AS month, COUNT(*) AS n
    FROM watched_episodes WHERE season_number > 0 AND watched_at >= @since GROUP BY month ORDER BY month`),
  statsTopShows: prep(`
    SELECT w.show_id, s.name, s.poster_path, s.genres, COUNT(*) AS n,
           SUM(COALESCE(e.runtime, s.runtime, 30)) AS minutes
    FROM watched_episodes w
    JOIN shows s ON s.id = w.show_id
    LEFT JOIN episodes e ON e.show_id = w.show_id AND e.season_number = w.season_number AND e.episode_number = w.episode_number
    WHERE w.season_number > 0 GROUP BY w.show_id ORDER BY n DESC`),
  statsWeekday: prep(`
    SELECT CAST(strftime('%w', watched_at, 'localtime') AS INTEGER) AS dow, COUNT(*) AS n
    FROM watched_episodes WHERE season_number > 0 AND watched_at >= @since GROUP BY dow`),

  airedEpisodesThrough: prep(`
    SELECT season_number, episode_number FROM episodes
    WHERE show_id = @id AND season_number > 0 AND air_date IS NOT NULL AND air_date <= @today
      AND season_number * 100000 + episode_number <= @k`),
  airedInSeason: prep(`
    SELECT season_number, episode_number FROM episodes
    WHERE show_id = @id AND season_number = @season AND air_date IS NOT NULL AND air_date <= @today`),
  watchedInSeason: prep(`SELECT season_number, episode_number FROM watched_episodes WHERE show_id = @id AND season_number = @season`),
  hasSeasons: prep(`SELECT 1 FROM seasons WHERE show_id = ? LIMIT 1`),
};

function libraryRow(r) {
  const left = Math.max(0, r.aired - r.watched_aired);
  let state = r.list_status;
  if (state === "following") {
    if (!r.synced_at && !r.total) state = "watching";
    else if (r.watched === 0) state = "not_started";
    else if (left > 0) state = "watching";
    else if (r.status === "Ended" || r.status === "Canceled") state = "completed";
    else state = "caught_up";
  }
  return {
    id: r.id,
    name: r.name,
    poster: tmdb.posterUrl(r.poster_path),
    backdrop: tmdb.backdropUrl(r.backdrop_path),
    first_air_date: r.first_air_date,
    status: r.status,
    list_status: r.list_status,
    state,
    rating: r.rating,
    added_at: r.added_at,
    genres: json(r.genres) || [],
    networks: json(r.networks) || [],
    aired: r.aired,
    watched: r.watched_aired,
    left,
    progress: r.aired ? Math.min(1, r.watched_aired / r.aired) : 0,
    next_air_date: r.next_air_date,
    last_watched_at: r.last_watched_at,
    last_episode: r.last_k ? { season: Math.floor(r.last_k / 100000), episode: r.last_k % 100000 } : null,
  };
}
const libraryFor = (id) => {
  const r = Q.library.get({ today: today(), id });
  return r ? libraryRow(r) : null;
};

// Your own file on put.io first (that very episode), else the show's page on a service you have
function playFor(r) {
  const url = putio.playUrl(r.show_id, r.season_number, r.episode_number);
  return url ? { url, on: "put.io" } : streaming.playOn(r.show_id, json(r.providers)?.list);
}

function upNextRow(r) {
  return {
    show_id: r.show_id,
    show_name: r.show_name,
    poster: tmdb.posterUrl(r.poster_path),
    backdrop: tmdb.backdropUrl(r.backdrop_path),
    poster_large: tmdb.posterLarge(r.poster_path),
    season_number: r.season_number,
    episode_number: r.episode_number,
    name: r.name,
    overview: r.overview,
    air_date: r.air_date,
    runtime: r.runtime || r.show_runtime,
    remaining: r.remaining,
    started: !!r.started,
    last_at: r.last_at,
    play: playFor(r),
    sort: [r.last_at ? r.last_at.slice(0, 10) : "", r.air_date].sort().pop(),
  };
}
const upNextFor = (id) => {
  const r = Q.upNext.get({ today: today(), id });
  return r ? upNextRow(r) : null;
};

// Taste model memoised per library version (rebuilt only when something changes)
let modelMemo = { v: -1, m: null };
const currentModel = () => (modelMemo.v === libVersion ? modelMemo.m : (modelMemo = { v: libVersion, m: taste.buildModel() }).m);

function mapTmdbList(results, { hideTracked = false, curate = false } = {}) {
  const tracked = new Map(stmt.allTrackedShowIds.all().map((r) => [r.id, r.list_status]));
  const dismissed = hideTracked ? new Set(stmt.dismissedShowIds.all().map((r) => r.show_id)) : null;
  const passed = hideTracked ? passedTitles() : null;
  for (const r of results || []) remember(r);
  if (curate) {
    // Explore shelves: drop news/talk/soap and anything your taste clearly rejects
    const m = currentModel();
    const scored = (results || []).filter((r) => !(r.genre_ids || []).some((g) => SKIP_GENRES.has(g))).map((r) => ({ r, t: taste.tasteScore(m, taste.withFacts(taste.featuresOf(r), r.id)) }));
    const typical = taste.typicalScore(scored.map((x) => x.t));
    results = scored.filter((x) => x.t - typical > -0.75).map((x) => x.r);
  }
  return (results || [])
    .filter((r) => r.name && (!hideTracked || (!tracked.has(r.id) && !dismissed.has(r.id) && !passed.has(sameTitle(r.name)))))
    .map((r) => ({
      id: r.id,
      name: r.name,
      overview: r.overview,
      poster: tmdb.posterUrl(r.poster_path),
      backdrop: tmdb.backdropUrl(r.backdrop_path),
      first_air_date: r.first_air_date,
      vote_average: r.vote_average,
      list_status: tracked.get(r.id) || null,
    }));
}

// ---------------------------------------------------------------- show status

async function ensureTracked(id, listStatus) {
  const existing = stmt.getShow.get(id);
  const following = listStatus === "following" ? 1 : 0;
  if (existing) {
    if (listStatus && existing.list_status !== listStatus) stmt.setListStatus.run({ id, following, list_status: listStatus });
    return false;
  }
  const d = await tmdb.showDetails(id);
  stmt.upsertShow.run({
    id: d.id, name: d.name, overview: d.overview, poster_path: d.poster_path, backdrop_path: d.backdrop_path,
    first_air_date: d.first_air_date, status: d.status, following, list_status: listStatus || "following",
  });
  return true;
}

async function ensureSynced(id) {
  if (!Q.hasSeasons.get(id)) await sync.syncShow(id);
}

function applyWatched(id, eps, watched) {
  const changed = [];
  tx(() => {
    for (const [s, e] of eps) {
      const row = { show_id: id, season_number: s, episode_number: e };
      const r = watched ? stmt.markWatched.run(row) : stmt.markUnwatched.run(row);
      if (r.changes) changed.push([s, e]);
    }
  });
  return changed;
}

// ---------------------------------------------------------------- show detail

function seasonOut(num, name, episodes, watchedMap) {
  return {
    season_number: num,
    name: name || (num === 0 ? "Specials" : `Season ${num}`),
    episodes: episodes.map((e) => ({
      episode_number: e.episode_number,
      name: e.name,
      overview: e.overview,
      air_date: e.air_date || null,
      runtime: e.runtime || null,
      still: tmdb.stillUrl(e.still_path),
      watched_at: watchedMap.get(epKey(num, e.episode_number)) || null,
    })),
  };
}

async function showDetail(id) {
  const row = stmt.getShow.get(id);
  const watchedMap = new Map(stmt.watchedForShow.all(id).map((w) => [epKey(w.season_number, w.episode_number), w.watched_at]));
  const base = (d) => ({
    id,
    poster: tmdb.posterLarge(d.poster_path),
    backdrop: tmdb.backdropUrl(d.backdrop_path),
    list_status: row?.list_status || null,
    rating: row?.rating || null,
    library: row ? libraryFor(id) : null,
    up_next: row ? upNextFor(id) : null,
  });

  if (row && Q.hasSeasons.get(id)) {
    if (!row.synced_at || Date.now() - row.synced_at > 8 * 3600_000) sync.syncShow(id).then(() => sse("show", { id })).catch(() => {});
    const eps = stmt.episodesForShow.all(id);
    const bySeason = new Map();
    for (const e of eps) (bySeason.get(e.season_number) || bySeason.set(e.season_number, []).get(e.season_number)).push(e);
    const providers = json(row.providers);
    return {
      ...base(row),
      name: row.name,
      overview: row.overview,
      status: row.status,
      first_air_date: row.first_air_date,
      genres: json(row.genres) || [],
      networks: json(row.networks) || [],
      runtime: row.runtime,
      vote_average: row.vote_average,
      providers: providers && { link: providers.link, list: providers.list.slice(0, 4).map((p) => ({ name: p.name, logo: tmdb.logoUrl(p.logo) })) },
      seasons: stmt.seasonsForShow.all(id).map((s) => seasonOut(s.season_number, s.name, bySeason.get(s.season_number) || [], watchedMap)),
    };
  }

  // not tracked (or not synced yet): live from TMDB, all seasons in parallel
  const d = await tmdb.showDetails(id);
  if (row) sync.syncShow(id).then(() => sse("show", { id })).catch(() => {});
  const seasonList = (d.seasons || []).slice().sort((a, b) => (a.season_number === 0) - (b.season_number === 0) || a.season_number - b.season_number);
  const payloads = await Promise.all(seasonList.map((s) => tmdb.season(id, s.season_number).catch(() => ({ episodes: [] }))));
  const region = settings.get("region", "US");
  const pr = d["watch/providers"]?.results?.[region];
  return {
    ...base(d),
    name: d.name,
    overview: d.overview,
    status: d.status,
    first_air_date: d.first_air_date,
    genres: (d.genres || []).map((g) => g.name),
    networks: (d.networks || []).slice(0, 2).map((n) => n.name),
    runtime: (d.episode_run_time || [])[0] || null,
    vote_average: d.vote_average,
    providers: pr ? { link: pr.link, list: (pr.flatrate || pr.free || pr.ads || []).slice(0, 4).map((p) => ({ name: p.provider_name, logo: tmdb.logoUrl(p.logo_path) })) } : null,
    seasons: seasonList.map((s, i) => seasonOut(s.season_number, s.name, payloads[i].episodes || [], watchedMap)),
  };
}

// ---------------------------------------------------------------- SSE

const clients = new Set();
function sse(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
sync.events.on("sync", (s) => sse("sync", s));
sync.events.on("library", () => bump());

// ---------------------------------------------------------------- router

route("GET", "/api/library", () => Q.library.all({ today: today(), id: null }).map(libraryRow));

route("GET", "/api/up-next", () => {
  const rows = Q.upNext.all({ today: today(), id: null }).map(upNextRow);
  rows.sort((a, b) => b.sort.localeCompare(a.sort));
  return rows;
});

route("GET", "/api/calendar", ({ query }) => {
  const days = Math.min(365, Number(query.get("days")) || 90);
  const from = query.get("from") || today();
  const to = new Date(from + "T12:00:00");
  to.setDate(to.getDate() + days);
  return Q.calendar.all({ from, to: sync.localDate(to) }).map((r) => ({
    show_id: r.show_id,
    show_name: r.show_name,
    poster: tmdb.posterUrl(r.poster_path),
    still: tmdb.stillUrl(r.still_path),
    networks: json(r.networks) || [],
    season_number: r.season_number,
    episode_number: r.episode_number,
    name: r.name,
    air_date: r.air_date,
    runtime: r.runtime,
    premiere: r.episode_number === 1,
    finale: r.episode_number === r.season_last && r.episode_number > 1,
    watched: !!r.watched,
  }));
});

route("GET", "/api/shows/:id", ({ params }) => showDetail(num(params.id, "id")));

route("POST", "/api/shows/:id/status", async ({ params, body }) => {
  const id = num(params.id, "id");
  const status = body.status;
  if (!["following", "archived", "interested", "dropped"].includes(status)) throw httpError(400, "Unknown status");
  const created = await ensureTracked(id, status);
  stmt.undismissShow.run(id);
  bump();
  if (created) sync.syncShow(id).then(() => { sse("show", { id }); bump(); }).catch(() => {});
  return { ok: true, library: libraryFor(id) };
});

route("POST", "/api/shows/:id/rating", ({ params, body }) => {
  const id = num(params.id, "id");
  const rating = body.rating ?? null;
  if (![null, 1, 2, 3, 4].includes(rating)) throw httpError(400, "Rating must be 1 (not for me), 2 (liked it), 3 (loved it), 4 (all-time favorite) or null");
  if (!stmt.getShow.get(id)) throw httpError(404, "Add the show to your library before rating it");
  db.prepare(`UPDATE shows SET rating = ? WHERE id = ?`).run(rating, id);
  bump();
  return { ok: true, library: libraryFor(id) };
});

// Removing means "not for me": keep it out of recommendations (listed under
// Settings → Hidden, restorable). features '{}' = hidden without teaching the taste model,
// since a removal is often just "added by mistake". hide=false is a plain undo.
function removeShow(id, { hide = true } = {}) {
  const show = stmt.getShow.get(id);
  if (show && hide) {
    stmt.dismissShow.run({ show_id: id, name: show.name, poster: tmdb.posterUrl(show.poster_path) });
    db.prepare(`UPDATE dismissed_shows SET features = '{}' WHERE show_id = ? AND features IS NULL`).run(id);
  }
  stmt.deleteShowWatched.run(id);
  stmt.deleteShowEpisodes.run(id);
  stmt.deleteShowSeasons.run(id);
  stmt.deleteShow.run(id);
}
route("DELETE", "/api/shows/:id", ({ params, query }) => {
  const id = num(params.id, "id");
  tx(() => removeShow(id, { hide: query.get("hide") !== "0" }));
  bump();
  return { ok: true };
});

// Many shows at once (tidying up after an import): { ids: [...], action: "dropped" | "archived" | "following" | "remove" }
route("POST", "/api/shows/bulk", ({ body }) => {
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map((x) => num(x, "id")))];
  if (!ids.length || ids.length > 5000) throw httpError(400, "Send ids: a list of show ids");
  const action = body.action;
  if (!["dropped", "archived", "following", "interested", "remove"].includes(action)) throw httpError(400, "Unknown action");
  let changed = 0;
  tx(() => {
    for (const id of ids) {
      if (!stmt.getShow.get(id)) continue;
      if (action === "remove") removeShow(id);
      else stmt.setListStatus.run({ id, following: action === "following" ? 1 : 0, list_status: action });
      changed++;
    }
  });
  bump();
  return { ok: true, changed };
});

// Mark/unmark any set of episodes: { episodes: [[season, episode], ...], watched }
route("POST", "/api/shows/:id/episodes", async ({ params, body }) => {
  const id = num(params.id, "id");
  const watched = body.watched !== false;
  const eps = (body.episodes || []).map(([s, e]) => [num(s, "season"), num(e, "episode")]);
  if (!eps.length) throw httpError(400, "No episodes given");
  if (watched) {
    if (await ensureTracked(id, null)) bump();
    await ensureSynced(id);
    const t = today();
    for (const [s, e] of eps) {
      const ep = stmt.episode.get(id, s, e);
      if (!ep || !ep.air_date || ep.air_date > t) throw httpError(400, `S${s}E${e} hasn't aired yet.`);
    }
  }
  const changed = applyWatched(id, eps, watched);
  return { ok: true, changed, library: libraryFor(id), up_next: upNextFor(id) };
});

// Mark every aired episode up to and including {season, episode}
route("POST", "/api/shows/:id/watch-through", async ({ params, body }) => {
  const id = num(params.id, "id");
  const k = epKey(num(body.season, "season"), num(body.episode, "episode"));
  if (await ensureTracked(id, null)) bump();
  await ensureSynced(id);
  const eps = Q.airedEpisodesThrough.all({ id, today: today(), k }).map((r) => [r.season_number, r.episode_number]);
  const changed = applyWatched(id, eps, true);
  return { ok: true, changed, library: libraryFor(id), up_next: upNextFor(id) };
});

route("POST", "/api/shows/:id/seasons/:season/watched", async ({ params, body }) => {
  const id = num(params.id, "id");
  const season = num(params.season, "season");
  const watched = body.watched !== false;
  if (watched) {
    if (await ensureTracked(id, null)) bump();
    await ensureSynced(id);
  }
  const eps = (watched ? Q.airedInSeason : Q.watchedInSeason).all({ id, season, today: today() }).map((r) => [r.season_number, r.episode_number]);
  const changed = applyWatched(id, eps, watched);
  return { ok: true, changed, library: libraryFor(id), up_next: upNextFor(id) };
});

// ---- bulk import (server/importer.js): files, Netflix history, Plex, agents
const importer = createImporter({ ensureTracked, ensureSynced, today, onChange: () => bump() });
route("POST", "/api/import", ({ body }) => {
  const rows = typeof body.csv === "string" ? csvRows(body.csv, { profile: body.profile }) : body.shows;
  return importer.importRows(rows, { dry_run: !!body.dry_run, onProgress: (p) => sse("import", p) });
});

// ---- Plex (server/plex.js): watched-state sync from a Plex Media Server
const plexBump = () => sse("plex", plex.status());
route("GET", "/api/plex", () => plex.status());
route("POST", "/api/plex/pin", () => plex.startPin());
route("GET", "/api/plex/pin/:id", async ({ params }) => { const r = await plex.checkPin(params.id); plexBump(); return r; });
route("POST", "/api/plex/server", async ({ body }) => { const r = await plex.choose(String(body.id || "")); plexBump(); return r; });
route("POST", "/api/plex/connect", async ({ body }) => { const r = await plex.connectManual(body); plexBump(); return r; });
route("POST", "/api/plex/sync", async () => { const r = await plex.syncNow().finally(plexBump); return r; });
route("DELETE", "/api/plex", () => { const r = plex.disconnect(); plexBump(); return r; });

// ---- Jellyfin (server/jellyfin.js): watched-state sync from a Jellyfin server
const jellyfinBump = () => sse("jellyfin", jellyfin.status());
route("GET", "/api/jellyfin", () => jellyfin.status());
route("POST", "/api/jellyfin/connect", async ({ body }) => { const r = await jellyfin.connect(body); jellyfinBump(); return r; });
route("POST", "/api/jellyfin/sync", async () => { const r = await jellyfin.syncNow().finally(jellyfinBump); return r; });
route("DELETE", "/api/jellyfin", async () => { const r = await jellyfin.disconnect(); jellyfinBump(); return r; });

// ---- put.io (server/putio.js): videos marked as played in a put.io account
const putioBump = () => sse("putio", putio.status());
route("GET", "/api/putio", () => putio.status());
route("POST", "/api/putio/connect", async ({ body }) => { const r = await putio.connect(body); putioBump(); return r; });
route("POST", "/api/putio/sync", async () => { const r = await putio.syncNow().finally(putioBump); return r; });
route("DELETE", "/api/putio", () => { const r = putio.disconnect(); putioBump(); bump(); return r; });
// Videos came or went: refresh Up next, and announce a new one if it's the episode you're waiting for
function putioFiles(arrived) {
  bump();
  if (settings.get("notify_putio", "1") !== "1") return;
  const recent = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
  const ready = arrived
    .map((a) => ({ a, n: upNextFor(a.show_id) }))
    .filter(({ a, n }) => n && n.season_number === a.season_number && n.episode_number === a.episode_number && (n.started || n.air_date >= recent))
    .map(({ n }) => ({ show_id: n.show_id, show_name: n.show_name, season_number: n.season_number, episode_number: n.episode_number }));
  if (ready.length) process.parentPort?.postMessage({ type: "putio-ready", episodes: ready }); // the app shows it, window open or not
}

// ---- streaming services (server/streaming.js): which ones you have, for Play buttons
route("POST", "/api/streaming", ({ body }) => {
  if (!Array.isArray(body.services)) throw httpError(400, "Send { services: [...] }");
  return streaming.choose(body.services);
});

route("GET", "/api/history", ({ query }) => {
  const limit = Math.min(200, Number(query.get("limit")) || 60);
  return Q.history.all({ before: query.get("before") || null, limit }).map((r) => ({
    show_id: r.show_id,
    show_name: r.show_name,
    poster: tmdb.posterUrl(r.poster_path),
    still: tmdb.stillUrl(r.still_path),
    season_number: r.season_number,
    episode_number: r.episode_number,
    name: r.name,
    watched_at: r.watched_at,
  }));
});

route("GET", "/api/stats", () => {
  const since = new Date();
  since.setMonth(since.getMonth() - 11, 1);
  since.setHours(0, 0, 0, 0);
  const sinceStr = since.toISOString().slice(0, 19).replace("T", " ");
  const totals = Q.statsTotals.get();
  const top = Q.statsTopShows.all();
  const genres = new Map();
  for (const s of top) for (const g of json(s.genres) || []) genres.set(g, (genres.get(g) || 0) + s.n);
  const monthly = new Map(Q.statsMonthly.all({ since: sinceStr }).map((r) => [r.month, r.n]));
  const months = [];
  for (let i = 0; i < 12; i++) {
    const d = new Date(since.getFullYear(), since.getMonth() + i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    months.push({ month: key, n: monthly.get(key) || 0 });
  }
  const weekday = Array(7).fill(0);
  for (const r of Q.statsWeekday.all({ since: sinceStr })) weekday[r.dow] = r.n;
  return {
    episodes: totals.episodes || 0,
    minutes: totals.minutes || 0,
    months,
    weekday,
    top_shows: top.slice(0, 8).map((s) => ({ id: s.show_id, name: s.name, poster: tmdb.posterUrl(s.poster_path), episodes: s.n, minutes: s.minutes })),
    top_genres: [...genres.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, n]) => ({ name, n })),
  };
});

route("GET", "/api/year", ({ query }) => {
  const y = query.get("y");
  if (y && !/^\d{4}$/.test(y)) throw httpError(400, "y must be a year, like 2026");
  return yearReview(Number(y) || null);
});

route("GET", "/api/search", async ({ query }) => {
  const q = (query.get("q") || "").trim();
  if (!q) return [];
  const r = await tmdb.search(q);
  return mapTmdbList(r.results);
});

// TMDB network ids
const PLATFORMS = [[213, "Netflix"], [49, "HBO"], [2552, "Apple TV"], [1024, "Prime Video"], [2739, "Disney+"], [453, "Hulu"], [4330, "Paramount+"], [3353, "Peacock"]];
route("GET", "/api/explore", async () => {
  // several pages per shelf: after filtering out news/talk/soaps and what you've passed on, one page isn't enough
  const pages = (fn, n) => Promise.all(Array.from({ length: n }, (_, i) => fn(i + 1).catch(() => ({ results: [] }))))
    .then((ps) => { const seen = new Set(); return ps.flatMap((p) => p.results || []).filter((r) => !seen.has(r.id) && seen.add(r.id)); });
  // TMDB's charts count page views worldwide, so they fill up with decades-old soaps and shows nobody
  // has rated. Keep to the languages you watch, and to shows enough people have voted on and liked.
  const languages = watchedLanguages();
  const shelf = (list, minVotes) => mapTmdbList(list.filter((r) => r.poster_path && r.vote_count >= minVotes && r.vote_average >= 6.5 && (!languages.size || languages.has(r.original_language))),
    { hideTracked: true, curate: true }).slice(0, 20);
  const from = sync.localDate(new Date(Date.now() - 365 * 86400_000)); // on in the last year: between seasons still counts
  const [trending, topRated, ...platforms] = await Promise.all([pages(tmdb.trending, 10), pages(tmdb.topRated, 15),
    ...PLATFORMS.map(([id]) => pages((page) => tmdb.popularOn(id, from, page), 5))]);
  const top = shelf(trending, 20), seen = new Set(top.map((x) => x.id)), popular = [];
  // one from each platform in turn, so no single one takes over the row
  const queues = platforms.map((list, i) => shelf(list, 75).map((x) => ({ ...x, platform: PLATFORMS[i][1] })));
  for (let round = 0; round < 20 && popular.length < 24; round++)
    for (const q of queues) { const x = q[round]; if (x && !seen.has(x.id)) { seen.add(x.id); popular.push(x); } }
  return {
    weekly: wellTravelled(), // new shows lead, and older picks come a few a week
    trending: top,
    popular,
    top_rated: shelf(topRated, 300),
  };
});

route("GET", "/api/recommendations", ({ query }) =>
  query.get("debug") !== "1" && wellTravelled() ? weeklyPicks({ version: libVersion }) : recommendations({ debug: query.get("debug") === "1", version: libVersion }));

route("GET", "/api/coming-soon", () => comingSoon({ version: libVersion }));

route("POST", "/api/shows/:id/dismiss", ({ params, body }) => {
  const id = num(params.id, "id");
  stmt.dismissShow.run({ show_id: id, name: body.name || null, poster: body.poster || null });
  const f = seenFeatures.get(id);
  if (f) db.prepare(`UPDATE dismissed_shows SET features = ? WHERE show_id = ?`).run(JSON.stringify(f), id);
  else taste.backfillDismissed().catch(() => {});
  taste.ensureFacts([id]).catch(() => {});
  bump();
  return { ok: true };
});
route("POST", "/api/shows/:id/seen", async ({ params }) => {
  const id = num(params.id, "id");
  await ensureTracked(id, "archived");
  stmt.undismissShow.run(id);
  await ensureSynced(id);
  const eps = db.prepare(`SELECT season_number, episode_number, air_date FROM episodes
    WHERE show_id = ? AND season_number > 0 AND air_date IS NOT NULL AND air_date <= ?`).all(id, today());
  tx(() => {
    for (const e of eps)
      stmt.markWatchedAt.run({ show_id: id, season_number: e.season_number, episode_number: e.episode_number, watched_at: e.air_date + " 20:00:00" });
  });
  bump();
  return { ok: true, episodes: eps.length, library: libraryFor(id) };
});
route("POST", "/api/shows/:id/dismiss-related", async ({ params }) => {
  const id = num(params.id, "id");
  const tracked = new Set(stmt.allTrackedShowIds.all().map((r) => r.id));
  const rec = await tmdb.recommendations(id);
  const hide = (rec.results || []).filter((r) => r.name && !tracked.has(r.id)).slice(0, 12);
  tx(() => {
    for (const r of hide) {
      stmt.dismissShow.run({ show_id: r.id, name: r.name, poster: tmdb.posterUrl(r.poster_path) });
      // hidden, not judged: you dropped one show, not these ('{}' = doesn't teach the taste model)
      db.prepare(`UPDATE dismissed_shows SET features = '{}' WHERE show_id = ? AND features IS NULL`).run(r.id);
    }
  });
  bump();
  return { ok: true, hidden: hide.length };
});
route("POST", "/api/shows/:id/undismiss", ({ params }) => {
  stmt.undismissShow.run(num(params.id, "id"));
  bump();
  return { ok: true };
});
route("GET", "/api/dismissed", () =>
  stmt.listDismissed.all().map((r) => ({ id: r.show_id, name: r.name, poster: r.poster, dismissed_at: r.dismissed_at }))
);

// ---- settings / sync / backup

route("GET", "/api/settings", () => {
  const key = tmdb.apiKey();
  return {
    has_key: tmdb.hasKey(),
    key_hint: tmdb.hasKey() ? "••••" + key.slice(-4) : null,
    region: settings.get("region", "US"),
    notify: settings.get("notify", "1") === "1",
    notify_putio: settings.get("notify_putio", "1") === "1",
    db_path: DB_PATH,
    sync: sync.status(),
    plex: plex.status(),
    jellyfin: jellyfin.status(),
    putio: putio.status(),
    streaming: streaming.list(),
    version: require("../package.json").version,
  };
});

route("POST", "/api/settings", async ({ body }) => {
  if (typeof body.tmdb_api_key === "string") {
    const k = body.tmdb_api_key.trim();
    const prev = settings.get("tmdb_api_key");
    settings.set("tmdb_api_key", k);
    try {
      await tmdb.tmdbFetch("/configuration");
    } catch (e) {
      settings.set("tmdb_api_key", prev);
      throw httpError(400, e.status === 401 ? "TMDB didn't accept that key. Copy the whole “API Key” from themoviedb.org and paste it again." : e.message);
    }
    tmdb.clearMemory();
    sync.syncAll().catch(() => {});
  }
  if (typeof body.region === "string" && /^[A-Z]{2}$/.test(body.region)) {
    settings.set("region", body.region);
    db.exec("UPDATE shows SET synced_at = NULL");
    sync.syncAll().catch(() => {});
  }
  if (typeof body.notify === "boolean") settings.set("notify", body.notify ? "1" : "0");
  if (typeof body.notify_putio === "boolean") settings.set("notify_putio", body.notify_putio ? "1" : "0");
  return { ok: true };
});

route("GET", "/api/sync", () => sync.status());
route("POST", "/api/sync", ({ body }) => {
  sync.syncAll({ force: !!body.force }).catch(() => {});
  return sync.status();
});

route("GET", "/api/backup", ({ res }) => {
  res.setHeader("Content-Disposition", `attachment; filename="tv-tracker-backup-${today()}.json"`);
  return {
    app: "tv-tracker",
    format: 1,
    exported_at: new Date().toISOString(),
    shows: db.prepare(`SELECT id, name, poster_path, backdrop_path, first_air_date, status, list_status, added_at, rating FROM shows`).all(),
    watched: db.prepare(`SELECT show_id, season_number, episode_number, watched_at FROM watched_episodes`).all(),
    dismissed: db.prepare(`SELECT show_id, name, poster, dismissed_at, features FROM dismissed_shows`).all(),
  };
});

route("POST", "/api/restore", ({ body }) => {
  if (body.app !== "tv-tracker" || !Array.isArray(body.shows)) throw httpError(400, "That file isn't a tv-tracker backup.");
  let shows = 0, watched = 0;
  tx(() => {
    for (const s of body.shows) {
      if (!stmt.getShow.get(s.id)) {
        stmt.upsertShow.run({ ...s, following: s.list_status === "following" ? 1 : 0, list_status: s.list_status || "following" });
        shows++;
      }
      if ([1, 2, 3, 4].includes(s.rating)) db.prepare(`UPDATE shows SET rating = ? WHERE id = ? AND rating IS NULL`).run(s.rating, s.id);
    }
    for (const w of body.watched || []) watched += stmt.markWatchedAt.run(w).changes;
    for (const d of body.dismissed || []) {
      stmt.dismissShow.run({ show_id: d.show_id, name: d.name ?? null, poster: d.poster ?? null });
      // keep "removed" ('{}') apart from "passed on" (features), so restoring doesn't invent dislikes
      let f = null;
      try { f = JSON.parse(d.features); } catch {}
      if (f && typeof f === "object" && !Array.isArray(f))
        db.prepare(`UPDATE dismissed_shows SET features = ? WHERE show_id = ? AND features IS NULL`).run(d.features, d.show_id);
    }
  });
  bump();
  taste.backfillDismissed().then(bump).catch(() => {});
  sync.syncAll().catch(() => {});
  return { ok: true, shows, watched };
});

route("GET", "/api/events", ({ req, res }) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(`event: sync\ndata: ${JSON.stringify(sync.status())}\n\n`);
  clients.add(res);
  const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
  req.on("close", () => { clearInterval(ping); clients.delete(res); });
  return undefined; // streaming
});

const server = createServer();

function start({ port = Number(process.env.PORT ?? 4321), host = process.env.TVT_HOST || "127.0.0.1" } = {}) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      // let the CLI / MCP server find this instance (they talk to the same API)
      const portFile = path.join(dataDir, "server.json");
      try {
        fs.writeFileSync(portFile, JSON.stringify({ port: actual, pid: process.pid }));
        const cleanup = () => { try { if (JSON.parse(fs.readFileSync(portFile, "utf8")).pid === process.pid) fs.unlinkSync(portFile); } catch {} };
        process.once("exit", cleanup);
      } catch {}
      sync.start();
      plex.start({ importRows: (rows) => importer.importRows(rows), onChange: plexBump });
      jellyfin.start({ importRows: (rows) => importer.importRows(rows), onChange: jellyfinBump });
      streaming.start({ onChange: bump });
      putio.start({ importRows: (rows) => importer.importRows(rows), onChange: putioBump, onFiles: putioFiles });
      setTimeout(async () => {
        await taste.backfillDismissed().catch(() => {});
        // themes and networks: about a minute the first time for a long history, then next to nothing
        await taste.backfillFacts().catch(() => {});
        bump();
      }, 3000);
      resolve(actual);
    });
  });
}

module.exports = { start, server };

if (require.main === module || process.parentPort) {
  start()
    .then((port) => {
      if (process.parentPort) process.parentPort.postMessage({ type: "ready", port });
      else console.log(`tv-tracker running at http://localhost:${port}`);
    })
    .catch((e) => {
      if (process.parentPort) process.parentPort.postMessage({ type: "error", message: e.message, code: e.code });
      else console.error(e);
      process.exitCode = 1;
    });
}
