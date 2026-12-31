// Background sync: keeps the local seasons/episodes tables fresh for every
// tracked show, so requests never wait on TMDB.
const { EventEmitter } = require("events");
const { db, stmt, tx, settings } = require("./db");
const tmdb = require("./tmdb");

const events = new EventEmitter();
const HOUR = 3600_000;
const ENDED = new Set(["Ended", "Canceled"]);
const localDate = (d = new Date()) => d.toLocaleDateString("en-CA");

const state = { running: false, done: 0, total: 0, lastRun: Number(settings.get("last_sync_at")) || null, error: null };
const status = () => ({ ...state });

function providersFrom(details) {
  const region = settings.get("region", "US");
  const r = details["watch/providers"]?.results?.[region];
  if (!r) return null;
  const list = (r.flatrate || r.free || r.ads || []).slice(0, 12).map((p) => ({ name: p.provider_name, logo: p.logo_path }));
  return JSON.stringify({ link: r.link || null, list });
}

function metaFrom(details, now) {
  return {
    id: details.id,
    name: details.name,
    overview: details.overview,
    poster_path: details.poster_path,
    backdrop_path: details.backdrop_path,
    first_air_date: details.first_air_date,
    status: details.status,
    genres: JSON.stringify((details.genres || []).map((g) => g.name)),
    runtime: (details.episode_run_time || [])[0] || details.last_episode_to_air?.runtime || null,
    networks: JSON.stringify((details.networks || []).slice(0, 2).map((n) => n.name)),
    vote_average: details.vote_average ?? null,
    original_language: details.original_language || null,
    vote_count: details.vote_count ?? null,
    popularity: details.popularity ?? null,
    providers: providersFrom(details),
    synced_at: now,
  };
}

function writeSeason(showId, season) {
  const num = season.season_number;
  stmt.deleteSeasonEpisodes.run(showId, num);
  for (const e of season.episodes || []) {
    stmt.upsertEpisode.run({
      show_id: showId,
      season_number: num,
      episode_number: e.episode_number,
      name: e.name,
      overview: e.overview,
      air_date: e.air_date || null,
      runtime: e.runtime || null,
      still_path: e.still_path,
    });
  }
}

function writeShow(details, seasonPayloads, now) {
  tx(() => {
    stmt.updateShowMeta.run(metaFrom(details, now));
    const nums = (details.seasons || []).map((s) => s.season_number);
    for (const s of details.seasons || []) {
      stmt.upsertSeason.run({
        show_id: details.id,
        season_number: s.season_number,
        name: s.name,
        episode_count: s.episode_count,
        air_date: s.air_date,
        poster_path: s.poster_path,
      });
    }
    stmt.deleteSeasonsNotIn(details.id, nums);
    if (nums.length) db.prepare(`DELETE FROM episodes WHERE show_id = ? AND season_number NOT IN (${nums.map(() => "?").join(",")})`).run(details.id, ...nums);
    for (const sp of seasonPayloads) writeSeason(details.id, sp);
  });
}

// Which seasons need (re)fetching: never fetched, episode count changed, or
// containing episodes that are recent/unscheduled (air dates still move).
function seasonsNeedingFetch(details, force) {
  const recent = localDate(new Date(Date.now() - 21 * 24 * HOUR));
  const have = new Map(stmt.episodeCountsBySeason.all({ show_id: details.id, recent }).map((r) => [r.season_number, r]));
  return (details.seasons || [])
    .filter((s) => {
      if (force) return true;
      const h = have.get(s.season_number);
      if (!h) return true;
      if (h.n !== s.episode_count) return true;
      if (h.live > 0) return true;
      if (!s.air_date || s.air_date >= recent) return true;
      return false;
    })
    .map((s) => s.season_number);
}

const inProgress = new Map();
function syncShow(id, { force = false } = {}) {
  if (inProgress.has(id)) return inProgress.get(id);
  const p = (async () => {
    const details = await tmdb.showDetailsFresh(id);
    const nums = seasonsNeedingFetch(details, force);
    const payloads = await Promise.all(nums.map((n) => tmdb.seasonFresh(id, n)));
    if (!stmt.getShow.get(id)) return; // removed while syncing
    writeShow(details, payloads, Date.now());
  })().finally(() => inProgress.delete(id));
  inProgress.set(id, p);
  return p;
}

const isStale = (row, now) => {
  if (!row.synced_at) return true;
  const ttl = ENDED.has(row.status) ? 7 * 24 * HOUR : 8 * HOUR;
  return now - row.synced_at > ttl;
};

async function syncAll({ force = false } = {}) {
  if (state.running || !tmdb.hasKey()) return status();
  const now = Date.now();
  const rows = stmt.showsToSync.all().filter((r) => force || isStale(r, now));
  state.running = true;
  state.done = 0;
  state.total = rows.length;
  state.error = null;
  events.emit("sync", status());
  let failures = 0;
  let lastEmit = 0;
  // 4 shows at a time; tmdb.js caps total requests in flight anyway
  const queue = rows.slice();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let r; (r = queue.shift()); ) {
        try {
          await syncShow(r.id, { force });
        } catch (e) {
          failures++;
          state.error = e.message;
        }
        state.done++;
        if (Date.now() - lastEmit > 250) {
          lastEmit = Date.now();
          events.emit("sync", status());
        }
      }
    })
  );
  state.running = false;
  if (failures < rows.length || !rows.length) {
    state.lastRun = Date.now();
    settings.set("last_sync_at", state.lastRun);
  }
  events.emit("sync", status());
  if (rows.length) events.emit("library");
  return status();
}

let timer;
function start() {
  // one-time: re-fetch show details so new metadata columns (language, votes) fill in
  if (!settings.get("meta_v2")) {
    db.exec("UPDATE shows SET synced_at = NULL");
    settings.set("meta_v2", "1");
  }
  setTimeout(() => syncAll().catch(() => {}), 1500);
  clearInterval(timer);
  timer = setInterval(() => syncAll().catch(() => {}), HOUR);
  timer.unref?.();
}

module.exports = { start, syncAll, syncShow, status, events, writeShow, localDate };
