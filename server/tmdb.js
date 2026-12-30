// TMDB v3 client: two-level cache (memory LRU + SQLite), stale-while-revalidate,
// in-flight de-duplication, a concurrency cap and 429/5xx retry.
const { stmt, settings } = require("./db");

const BASE = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p";
const HOUR = 3600_000;
const TTL = {
  show: 6 * HOUR,
  season: 12 * HOUR,
  search: 6 * HOUR,
  discover: 6 * HOUR,
  find: 30 * 24 * HOUR,
  recommend: 24 * HOUR,
};

const apiKey = () => settings.get("tmdb_api_key") || process.env.TMDB_API_KEY || "";
const hasKey = () => {
  const k = apiKey();
  return !!k && !k.includes("paste_your");
};

// ---- concurrency limiter ------------------------------------------------------
const MAX_IN_FLIGHT = 16; // TMDB allows ~40 req/s; this keeps imports fast without bursting past it
let inFlight = 0;
const waiting = [];
async function limited(fn) {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise((r) => waiting.push(r));
  inFlight++;
  try {
    return await fn();
  } finally {
    inFlight--;
    waiting.shift()?.();
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tmdbFetch(path, params = {}) {
  if (!hasKey()) throw Object.assign(new Error("Add your TMDB key in Settings."), { code: "NO_KEY" });
  const url = new URL(BASE + path);
  // TMDB's settings page shows two credentials: the short v3 "API Key" and the long
  // v4 "API Read Access Token" (a JWT). Accept either, so pasting the wrong one still works.
  const key = apiKey().trim();
  const headers = {};
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  else url.searchParams.set("api_key", key);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  for (let attempt = 0; ; attempt++) {
    const res = await limited(() => fetch(url, { headers, signal: AbortSignal.timeout(12_000) })).catch((e) => {
      throw new Error(e.name === "TimeoutError" ? "TMDB is taking too long to answer. Try again in a minute."
        : "Can't reach TMDB. Check your internet connection and try again.", { cause: e });
    });
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      const retryAfter = Number(res.headers.get("retry-after")) || 0;
      await sleep(Math.max(retryAfter * 1000, 400 * 2 ** attempt));
      continue;
    }
    const body = await res.text().catch(() => "");
    const err = new Error(
      res.status === 401 ? "TMDB rejected your key. Paste a new one in Settings."
      : res.status === 404 ? "TMDB doesn't have this anymore. It may have been removed or merged with another show."
      : res.status === 429 ? "TMDB is getting too many requests. Wait a minute and try again."
      : `TMDB is having problems (error ${res.status}). Try again in a few minutes.`);
    err.status = res.status;
    if (res.status === 401) err.code = "BAD_KEY";
    err.detail = `${path}: ${body.slice(0, 160)}`;
    throw err;
  }
}

// ---- cache -------------------------------------------------------------------
const MEM_MAX = 600;
const mem = new Map(); // insertion order = LRU order
const memGet = (k) => {
  const v = mem.get(k);
  if (v) { mem.delete(k); mem.set(k, v); }
  return v;
};
const memSet = (k, v) => {
  mem.set(k, v);
  if (mem.size > MEM_MAX) mem.delete(mem.keys().next().value);
};
const pending = new Map();

function refresh(key, fetcher) {
  if (pending.has(key)) return pending.get(key);
  const p = fetcher()
    .then((v) => {
      const t = Date.now();
      stmt.setCache.run({ cache_key: key, payload: JSON.stringify(v), fetched_at: t });
      memSet(key, { t, v });
      return v;
    })
    .finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

// Returns cached data immediately when present — stale entries are refreshed
// in the background (and served stale if TMDB is unreachable).
async function cached(key, ttl, fetcher, { maxStale = 14 * 24 * HOUR } = {}) {
  const now = Date.now();
  let hit = memGet(key);
  if (!hit) {
    const row = stmt.getCache.get(key);
    if (row) memSet(key, (hit = { t: row.fetched_at, v: JSON.parse(row.payload) }));
  }
  if (hit) {
    const age = now - hit.t;
    if (age < ttl) return hit.v;
    if (age < maxStale) {
      refresh(key, fetcher).catch(() => {});
      return hit.v;
    }
  }
  try {
    return await refresh(key, fetcher);
  } catch (e) {
    if (hit) return hit.v;
    throw e;
  }
}

function tmdb(path, params, ttl, opts) {
  return cached(path + JSON.stringify(params), ttl, () => tmdbFetch(path, params), opts);
}

const img = (size) => (p) => (p ? `${IMG}/${size}${p}` : null);

module.exports = {
  hasKey,
  apiKey,
  tmdbFetch,
  posterUrl: img("w342"),
  posterLarge: img("w500"),
  backdropUrl: img("w1280"),
  stillUrl: img("w300"),
  logoUrl: img("w92"),
  search: (query) => tmdb("/search/tv", { query, include_adult: false }, TTL.search),
  trending: (page = 1) => tmdb("/trending/tv/week", page > 1 ? { page } : {}, TTL.discover),
  // a platform's own shows with episodes since `from`, most popular first (no wrestling or award ceremonies)
  popularOn: (network, from, page = 1) =>
    tmdb("/discover/tv", { with_networks: network, "air_date.gte": from, "vote_count.gte": 20, without_keywords: "191498|204045", sort_by: "popularity.desc", page }, TTL.discover),
  topRated: (page = 1) => tmdb("/tv/top_rated", { page }, TTL.discover),
  // details for untracked shows (tracked ones live in the episodes table)
  showDetails: (id) => tmdb(`/tv/${id}`, { append_to_response: "watch/providers" }, TTL.show),
  season: (id, n) => tmdb(`/tv/${id}/season/${n}`, {}, TTL.season),
  // uncached variants used by the sync engine, which owns its own freshness
  showDetailsFresh: (id) => tmdbFetch(`/tv/${id}`, { append_to_response: "watch/providers" }),
  seasonFresh: (id, n) => tmdbFetch(`/tv/${id}/season/${n}`),
  altTitles: (id) => tmdb(`/tv/${id}/alternative_titles`, {}, TTL.find),
  findByTvdbId: (tvdbId) => tmdb(`/find/${tvdbId}`, { external_source: "tvdb_id" }, TTL.find),
  findByImdbId: (imdbId) => tmdb(`/find/${imdbId}`, { external_source: "imdb_id" }, TTL.find),
  recommendations: (id, page = 1) => tmdb(`/tv/${id}/recommendations`, page > 1 ? { page } : {}, TTL.recommend),
  // well-rated, reasonably known shows in one genre (recommendation candidates)
  discoverGenre: (genreId, page = 1, sort = "vote_average.desc") =>
    tmdb("/discover/tv", { with_genres: genreId, sort_by: sort, "vote_count.gte": 300, "first_air_date.gte": "2000-01-01", page }, TTL.recommend),
  // the same, for one network or theme (keyword): finds things the "viewers also liked" graph misses
  discoverBy: (field, id, page = 1, sort = "vote_average.desc") =>
    tmdb("/discover/tv", { [field]: id, sort_by: sort, "vote_count.gte": sort === "vote_average.desc" ? 150 : 25, page }, TTL.recommend),
  // series that premiere between two days: { with_networks | with_keywords } to narrow it down
  premieres: (from, to, page = 1, by = {}) =>
    tmdb("/discover/tv", { "first_air_date.gte": from, "first_air_date.lte": to, sort_by: "popularity.desc", ...by, page }, TTL.discover),
  tvCredits: (person) => tmdb(`/person/${person}/tv_credits`, {}, TTL.find),
  factsFresh: (id) => tmdbFetch(`/tv/${id}`, { append_to_response: "keywords" }),
  clearMemory: () => mem.clear(),
};
