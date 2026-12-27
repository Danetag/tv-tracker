// SQLite via Node's built-in node:sqlite — no native module, so the same code
// runs under plain `node` and inside Electron without any rebuild step.
const path = require("path");
const fs = require("fs");
const { DatabaseSync } = require("node:sqlite");

const dataDir = process.env.TVT_DATA_DIR || path.join(__dirname, "..", "data");
fs.mkdirSync(dataDir, { recursive: true });
const DB_PATH = path.join(dataDir, "tv.db");

const raw = new DatabaseSync(DB_PATH);
raw.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = OFF;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -16000;
  PRAGMA mmap_size = 134217728;
`);

raw.exec(`
  CREATE TABLE IF NOT EXISTS shows (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    overview TEXT,
    poster_path TEXT,
    backdrop_path TEXT,
    first_air_date TEXT,
    status TEXT,
    following INTEGER NOT NULL DEFAULT 1,
    list_status TEXT NOT NULL DEFAULT 'following',
    added_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS watched_episodes (
    show_id INTEGER NOT NULL,
    season_number INTEGER NOT NULL,
    episode_number INTEGER NOT NULL,
    watched_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (show_id, season_number, episode_number)
  );
  CREATE TABLE IF NOT EXISTS tmdb_cache (
    cache_key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS dismissed_shows (
    show_id INTEGER PRIMARY KEY,
    name TEXT,
    poster TEXT,
    dismissed_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- local copy of TMDB season/episode data for tracked shows, kept fresh by
  -- sync.js in the background so every screen is a local query
  CREATE TABLE IF NOT EXISTS seasons (
    show_id INTEGER NOT NULL,
    season_number INTEGER NOT NULL,
    name TEXT,
    episode_count INTEGER,
    air_date TEXT,
    poster_path TEXT,
    PRIMARY KEY (show_id, season_number)
  );
  CREATE TABLE IF NOT EXISTS episodes (
    show_id INTEGER NOT NULL,
    season_number INTEGER NOT NULL,
    episode_number INTEGER NOT NULL,
    name TEXT,
    overview TEXT,
    air_date TEXT,
    runtime INTEGER,
    still_path TEXT,
    PRIMARY KEY (show_id, season_number, episode_number)
  );
  -- what a show is about and who makes it (TMDB keyword, network and creator ids), for the
  -- taste model; covers passed-on and candidate shows too, not just the library
  CREATE TABLE IF NOT EXISTS show_facts (
    show_id INTEGER PRIMARY KEY,
    facts TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS episodes_air_date ON episodes(air_date);
  CREATE INDEX IF NOT EXISTS watched_at_idx ON watched_episodes(watched_at);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
`);

// ---- migrations -------------------------------------------------------------
const cols = (t) => new Set(raw.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
const dismissedCols = cols("dismissed_shows");
if (!dismissedCols.has("name")) raw.exec(`ALTER TABLE dismissed_shows ADD COLUMN name TEXT`);
if (!dismissedCols.has("poster")) raw.exec(`ALTER TABLE dismissed_shows ADD COLUMN poster TEXT`);
// TMDB features (genres, language, year, rating) of a dismissed show, for the taste model
if (!dismissedCols.has("features")) raw.exec(`ALTER TABLE dismissed_shows ADD COLUMN features TEXT`);
let showCols = cols("shows");
if (!showCols.has("list_status")) {
  raw.exec(`ALTER TABLE shows ADD COLUMN list_status TEXT NOT NULL DEFAULT 'following'`);
  raw.exec(`UPDATE shows SET list_status = CASE WHEN following = 1 THEN 'following' ELSE 'archived' END`);
}
for (const [c, type] of [
  ["genres", "TEXT"], // JSON array of names
  ["runtime", "INTEGER"], // typical episode runtime, minutes
  ["networks", "TEXT"],
  ["vote_average", "REAL"],
  ["providers", "TEXT"], // JSON: streaming providers (US)
  ["original_language", "TEXT"],
  ["vote_count", "INTEGER"],
  ["popularity", "REAL"],
  ["rating", "INTEGER"], // yours: 1 not for me, 2 liked it, 3 loved it, 4 all-time favorite
  ["synced_at", "INTEGER"], // ms epoch of last successful TMDB sync
]) {
  showCols = cols("shows");
  if (!showCols.has(c)) raw.exec(`ALTER TABLE shows ADD COLUMN ${c} ${type}`);
}

// ---- tiny statement wrapper -------------------------------------------------
// node:sqlite rejects unknown named params, undefined and booleans; normalise
// so call sites can pass whole objects like better-sqlite3 allowed.
function norm(v) {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}
function prep(sql) {
  const s = raw.prepare(sql);
  const names = [...new Set([...sql.matchAll(/@(\w+)/g)].map((m) => m[1]))];
  const bind = (args) => {
    if (names.length && args.length === 1 && args[0] && typeof args[0] === "object") {
      const o = {};
      for (const n of names) o[n] = norm(args[0][n]);
      return [o];
    }
    return args.map(norm);
  };
  return {
    run: (...a) => s.run(...bind(a)),
    get: (...a) => s.get(...bind(a)),
    all: (...a) => s.all(...bind(a)),
  };
}

function tx(fn) {
  raw.exec("BEGIN");
  try {
    const r = fn();
    raw.exec("COMMIT");
    return r;
  } catch (e) {
    raw.exec("ROLLBACK");
    throw e;
  }
}

const stmt = {
  upsertShow: prep(`
    INSERT INTO shows (id, name, overview, poster_path, backdrop_path, first_air_date, status, following, list_status,
                       genres, runtime, networks, vote_average, providers, synced_at)
    VALUES (@id, @name, @overview, @poster_path, @backdrop_path, @first_air_date, @status, @following, @list_status,
            @genres, @runtime, @networks, @vote_average, @providers, @synced_at)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, overview=excluded.overview, poster_path=excluded.poster_path,
      backdrop_path=excluded.backdrop_path, first_air_date=excluded.first_air_date, status=excluded.status,
      following=excluded.following, list_status=excluded.list_status`),
  updateShowMeta: prep(`
    UPDATE shows SET name=@name, overview=@overview, poster_path=@poster_path, backdrop_path=@backdrop_path,
      first_air_date=@first_air_date, status=@status, genres=@genres, runtime=@runtime, networks=@networks,
      vote_average=@vote_average, providers=@providers, synced_at=@synced_at,
      original_language=@original_language, vote_count=@vote_count, popularity=@popularity
    WHERE id=@id`),
  setListStatus: prep(`UPDATE shows SET following = @following, list_status = @list_status WHERE id = @id`),
  getShow: prep(`SELECT * FROM shows WHERE id = ?`),
  deleteShow: prep(`DELETE FROM shows WHERE id = ?`),
  deleteShowWatched: prep(`DELETE FROM watched_episodes WHERE show_id = ?`),
  deleteShowEpisodes: prep(`DELETE FROM episodes WHERE show_id = ?`),
  deleteShowSeasons: prep(`DELETE FROM seasons WHERE show_id = ?`),
  allTrackedShowIds: prep(`SELECT id, list_status FROM shows`),
  showsToSync: prep(`SELECT id, status, synced_at FROM shows`),

  watchedForShow: prep(`SELECT season_number, episode_number, watched_at FROM watched_episodes WHERE show_id = ?`),
  markWatched: prep(`
    INSERT OR IGNORE INTO watched_episodes (show_id, season_number, episode_number)
    VALUES (@show_id, @season_number, @episode_number)`),
  markWatchedAt: prep(`
    INSERT OR IGNORE INTO watched_episodes (show_id, season_number, episode_number, watched_at)
    VALUES (@show_id, @season_number, @episode_number, @watched_at)`),
  markUnwatched: prep(`
    DELETE FROM watched_episodes
    WHERE show_id = @show_id AND season_number = @season_number AND episode_number = @episode_number`),

  seasonsForShow: prep(`SELECT * FROM seasons WHERE show_id = ? ORDER BY season_number = 0, season_number`),
  episodesForShow: prep(`SELECT * FROM episodes WHERE show_id = ? ORDER BY season_number, episode_number`),
  episode: prep(`SELECT * FROM episodes WHERE show_id = ? AND season_number = ? AND episode_number = ?`),
  episodeCountsBySeason: prep(`SELECT season_number, COUNT(*) n, SUM(air_date IS NULL OR air_date >= @recent) live
                               FROM episodes WHERE show_id = @show_id GROUP BY season_number`),
  upsertSeason: prep(`
    INSERT INTO seasons (show_id, season_number, name, episode_count, air_date, poster_path)
    VALUES (@show_id, @season_number, @name, @episode_count, @air_date, @poster_path)
    ON CONFLICT(show_id, season_number) DO UPDATE SET name=excluded.name, episode_count=excluded.episode_count,
      air_date=excluded.air_date, poster_path=excluded.poster_path`),
  deleteSeasonsNotIn: (showId, nums) =>
    raw.prepare(`DELETE FROM seasons WHERE show_id = ? AND season_number NOT IN (${nums.map(() => "?").join(",") || "NULL"})`)
      .run(showId, ...nums),
  upsertEpisode: prep(`
    INSERT INTO episodes (show_id, season_number, episode_number, name, overview, air_date, runtime, still_path)
    VALUES (@show_id, @season_number, @episode_number, @name, @overview, @air_date, @runtime, @still_path)
    ON CONFLICT(show_id, season_number, episode_number) DO UPDATE SET name=excluded.name, overview=excluded.overview,
      air_date=excluded.air_date, runtime=excluded.runtime, still_path=excluded.still_path`),
  deleteSeasonEpisodes: prep(`DELETE FROM episodes WHERE show_id = ? AND season_number = ?`),

  getCache: prep(`SELECT payload, fetched_at FROM tmdb_cache WHERE cache_key = ?`),
  setCache: prep(`
    INSERT INTO tmdb_cache (cache_key, payload, fetched_at) VALUES (@cache_key, @payload, @fetched_at)
    ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at`),

  dismissShow: prep(`
    INSERT INTO dismissed_shows (show_id, name, poster) VALUES (@show_id, @name, @poster)
    ON CONFLICT(show_id) DO UPDATE SET name = excluded.name, poster = excluded.poster`),
  undismissShow: prep(`DELETE FROM dismissed_shows WHERE show_id = ?`),
  dismissedShowIds: prep(`SELECT show_id FROM dismissed_shows`),
  listDismissed: prep(`SELECT show_id, name, poster, dismissed_at FROM dismissed_shows ORDER BY dismissed_at DESC`),

  getSetting: prep(`SELECT value FROM settings WHERE key = ?`),
  setSetting: prep(`INSERT INTO settings (key, value) VALUES (@key, @value)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
};

const settings = {
  get: (k, d = null) => stmt.getSetting.get(k)?.value ?? d,
  set: (k, v) => stmt.setSetting.run({ key: k, value: v == null ? null : String(v) }),
};

module.exports = { db: raw, prep, tx, stmt, settings, DB_PATH, dataDir };
