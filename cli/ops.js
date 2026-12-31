// Every operation the CLI and the MCP server expose, defined once.
// Each op: { name, description, params (JSON Schema properties), required, run(args) }.
// Outputs are compact JSON (no image URLs unless they carry meaning) so they stay cheap for agents.
const { get, post, del, resolveId, parseEp } = require("./client");

const show = { type: "string", description: "Show name or TMDB id. Names match your library first, then TMDB search." };
const status = { type: "string", enum: ["following", "interested", "archived", "dropped"] };
const epList = {
  type: "array",
  items: { type: "string" },
  description: 'Episodes like ["S01E01", "S01E02"]',
};
const ep = (s, e) => `S${String(s).padStart(2, "0")}E${String(e).padStart(2, "0")}`;

const ratingName = { 1: "not_for_me", 2: "liked", 3: "loved", 4: "favorite" };
const libRow = (s) => ({
  id: s.id,
  name: s.name,
  year: (s.first_air_date || "").slice(0, 4) || null,
  state: s.state,
  status: s.list_status,
  my_rating: ratingName[s.rating] || null,
  progress: `${s.watched}/${s.aired}`,
  left: s.left,
  last_watched: s.last_episode ? ep(s.last_episode.season, s.last_episode.episode) : null,
  last_watched_at: s.last_watched_at,
  next_air_date: s.next_air_date,
  show_status: s.status,
  genres: s.genres,
});
const listItem = (s) => ({
  id: s.id,
  name: s.name,
  year: (s.first_air_date || "").slice(0, 4) || null,
  rating: s.vote_average ? +s.vote_average.toFixed(1) : null,
  in_library: s.list_status || null,
  ...(s.because ? { because: s.because } : {}),
  overview: s.overview ? (s.overview.length > 220 ? s.overview.slice(0, 217) + "…" : s.overview) : undefined,
});

const ops = [
  // ------------------------------------------------------------------ read
  {
    name: "library",
    description: "List shows in the library with progress. Filter by state (watching, not_started, caught_up, completed) or status (following, interested, archived, dropped), or by name.",
    params: {
      state: { type: "string", enum: ["watching", "not_started", "caught_up", "completed", "interested", "archived", "dropped"] },
      query: { type: "string", description: "Case-insensitive substring of the show name" },
    },
    run: async ({ state, query }) => {
      let lib = await get("/api/library");
      if (state) lib = lib.filter((s) => s.state === state || s.list_status === state);
      if (query) lib = lib.filter((s) => s.name.toLowerCase().includes(query.toLowerCase()));
      return lib.map(libRow);
    },
  },
  {
    name: "show",
    description: "Details for one show: facts, your progress, where to watch, and a per-season summary. Pass season to list that season's episodes with watched dates.",
    params: { show, season: { type: "number", description: "Season number to list episodes for" } },
    required: ["show"],
    run: async ({ show: ref, season }) => {
      const d = await get(`/api/shows/${await resolveId(ref)}`);
      const out = {
        id: d.id, name: d.name, year: (d.first_air_date || "").slice(0, 4) || null, status: d.status,
        in_library: d.list_status || null, my_rating: ratingName[d.rating] || null, genres: d.genres, networks: d.networks, runtime: d.runtime,
        rating: d.vote_average ? +d.vote_average.toFixed(1) : null, overview: d.overview,
        where_to_watch: d.providers?.list?.map((p) => p.name) || [],
        seasons: d.seasons.map((s) => {
          const aired = s.episodes.filter((e) => e.air_date && e.air_date <= new Date().toISOString().slice(0, 10));
          return { season: s.season_number, name: s.name, episodes: s.episodes.length, aired: aired.length, watched: s.episodes.filter((e) => e.watched_at).length };
        }),
      };
      if (season != null) {
        const s = d.seasons.find((x) => x.season_number === Number(season));
        if (!s) throw new Error(`No season ${season}`);
        out.episodes = s.episodes.map((e) => ({ episode: ep(s.season_number, e.episode_number), name: e.name, air_date: e.air_date, runtime: e.runtime, watched_at: e.watched_at }));
      }
      return out;
    },
  },
  {
    name: "up_next",
    description: "The next unwatched aired episode for every show you're watching.",
    run: async () =>
      (await get("/api/up-next")).map((u) => ({
        show_id: u.show_id, show: u.show_name, next: ep(u.season_number, u.episode_number),
        title: u.name, aired: u.air_date, runtime: u.runtime, left: u.remaining, last_watched_at: u.last_at, ...(u.play ? { play_on: u.play.on, play_url: u.play.url } : {}),
      })),
  },
  {
    name: "calendar",
    description: "Upcoming (or past, with from) episodes for shows you follow.",
    params: { days: { type: "number", description: "How many days ahead (default 30, max 365)" }, from: { type: "string", description: "Start date YYYY-MM-DD (default today)" } },
    run: async ({ days = 30, from }) =>
      (await get(`/api/calendar?days=${days}${from ? `&from=${from}` : ""}`)).map((e) => ({
        date: e.air_date, show_id: e.show_id, show: e.show_name, episode: ep(e.season_number, e.episode_number),
        title: e.name, network: e.networks[0] || null, premiere: e.premiere, finale: e.finale, watched: e.watched,
      })),
  },
  {
    name: "history",
    description: "Recently watched episodes, newest first.",
    params: { limit: { type: "number", description: "Max rows (default 50, max 200)" }, before: { type: "string", description: "Only entries before this timestamp (for paging)" } },
    run: async ({ limit = 50, before }) =>
      (await get(`/api/history?limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ""}`)).map((h) => ({
        watched_at: h.watched_at, show_id: h.show_id, show: h.show_name, episode: ep(h.season_number, h.episode_number), title: h.name,
      })),
  },
  {
    name: "stats",
    description: "Totals (episodes, time watched, completed), activity per month and weekday, top shows and genres.",
    run: async () => {
      const s = await get("/api/stats");
      if (Array.isArray(s.top_shows)) s.top_shows = s.top_shows.map(({ poster, ...x }) => x);
      return s;
    },
  },
  {
    name: "year",
    description: "Year in review: hours, episodes, top shows, busiest month and longest binge. Leaves out episodes imported or checked off in bulk (not_counted). Defaults to this year.",
    params: { year: { type: "number", description: "Like 2026" } },
    run: async ({ year }) => {
      const d = await get("/api/year" + (year ? `?y=${year}` : ""));
      d.top_shows = d.top_shows.map(({ poster, rating, ...x }) => x);
      return d;
    },
  },
  {
    name: "search",
    description: "Search TMDB for TV shows. Results say whether each is already in your library.",
    params: { query: { type: "string" } },
    required: ["query"],
    run: async ({ query }) => (await get(`/api/search?q=${encodeURIComponent(query)}`)).map(listItem),
  },
  {
    name: "recommendations",
    description: "Personal recommendations (older shows), learned from what you keep, pass on and drop. A few a week once hundreds have been passed on; see coming_soon for new ones.",
    params: { limit: { type: "number", description: "Max results (default 20)" } },
    run: async ({ limit = 20 }) => (await get("/api/recommendations")).slice(0, limit).map(listItem),
  },
  {
    name: "coming_soon",
    description: "Shows that premiered in the last few months or haven't yet, and match the user's taste. Best match first.",
    run: async () => (await get("/api/coming-soon")).map((s) => ({ ...listItem(s), premieres: s.first_air_date })),
  },
  {
    name: "explore",
    description: "Trending shows, what's popular on each streaming platform, and top-rated shows (minus what you have or passed on).",
    run: async () => {
      const e = await get("/api/explore");
      return { trending: e.trending.map(listItem), popular: e.popular.map(listItem), top_rated: e.top_rated.map(listItem) };
    },
  },
  {
    name: "hidden",
    description: "Shows hidden from recommendations (passed on or removed).",
    run: async () => (await get("/api/dismissed")).map(({ poster, ...d }) => d),
  },
  {
    name: "export",
    description: "Full backup of the library as JSON (shows, every watched episode with dates, hidden shows). Re-importable with restore.",
    params: { path: { type: "string", description: "Write to this file instead of returning it (recommended: it can be large)" } },
    run: async ({ path: file }) => {
      const b = await get("/api/backup");
      if (!file) return b;
      require("fs").writeFileSync(file, JSON.stringify(b, null, 2));
      return { written: file, shows: b.shows?.length, watched: b.watched?.length };
    },
  },

  // ------------------------------------------------------------------ write
  {
    name: "import_shows",
    description:
      "Bulk-add shows and watch progress from any source (TV Time, Trakt, Letterboxd, spreadsheets, notes). Identify each show by tmdb_id, tvdb_id, imdb_id or title (+ year to disambiguate). " +
      'progress: "100%", "40%" or "S03E04" (watched through). episodes: specific ones like ["S01E01"]. Marked episodes are dated watched_at or, by default, to when they aired. ' +
      "Safe to repeat. Use dry_run first to check how titles resolve. " +
      "Alternatively pass csv: the text of a CSV file with those columns, or a Netflix viewing-history CSV as downloaded (recognised automatically; episodes matched by name, movies skipped).",
    params: {
      shows: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" }, year: { type: "number" }, tmdb_id: { type: "number" }, tvdb_id: { type: "number" }, imdb_id: { type: "string" },
            status, progress: { type: "string" }, episodes: epList, watched_at: { type: "string", description: "ISO date" },
          },
        },
      },
      csv: { type: "string", description: "CSV text instead of shows (including Netflix viewing history)" },
      profile: { type: "string", description: "Netflix full data export only: which profile to import" },
      dry_run: { type: "boolean", description: "Only resolve the shows, change nothing" },
    },
    run: ({ shows, csv, profile, dry_run }) => {
      if (!shows && typeof csv !== "string") throw new Error("Pass shows or csv.");
      return post("/api/import", csv !== undefined ? { csv, profile, dry_run } : { shows, dry_run });
    },
  },
  {
    name: "add_show",
    description: "Add a show to the library (default status: following).",
    params: { show, status },
    required: ["show"],
    run: async ({ show: ref, status: st = "following" }) => {
      const id = await resolveId(ref);
      const r = await post(`/api/shows/${id}/status`, { status: st });
      return r.library ? libRow(r.library) : r;
    },
  },
  {
    name: "set_status",
    description: "Change a show's status: following, interested (watch later), archived (stop tracking, keep history) or dropped (gave up on it).",
    params: { show, status },
    required: ["show", "status"],
    run: async ({ show: ref, status: st }) => {
      const r = await post(`/api/shows/${await resolveId(ref)}/status`, { status: st });
      return r.library ? libRow(r.library) : r;
    },
  },
  {
    name: "rate",
    description: "Rate a show in the library: not_for_me, liked, loved, favorite (all-time), or clear to remove the rating. Ratings steer recommendations and count more than how much was watched.",
    params: { show, rating: { type: "string", enum: ["not_for_me", "liked", "loved", "favorite", "clear"] } },
    required: ["show", "rating"],
    run: async ({ show: ref, rating }) => {
      const value = { not_for_me: 1, liked: 2, loved: 3, favorite: 4, clear: null }[rating];
      if (value === undefined) throw new Error("rating must be not_for_me, liked, loved, favorite or clear");
      const r = await post(`/api/shows/${await resolveId(ref)}/rating`, { rating: value });
      return libRow(r.library);
    },
  },
  {
    name: "remove_show",
    description: "Delete a show and its watch history from the library. It's also hidden from recommendations. Prefer set_status archived to keep history.",
    params: { show },
    required: ["show"],
    run: async ({ show: ref }) => del(`/api/shows/${await resolveId(ref)}`),
  },
  {
    name: "mark_watched",
    description: "Mark episodes watched. Give episodes, a whole season, or through (every aired episode up to and including it). Optionally date them with watched_at.",
    params: { show, episodes: epList, season: { type: "number" }, through: { type: "string", description: "e.g. S03E04" }, watched_at: { type: "string", description: "ISO date; default now" } },
    required: ["show"],
    run: async ({ show: ref, episodes, season, through, watched_at }) => {
      const id = await resolveId(ref);
      if (!episodes?.length && season == null && !through) throw new Error("Give episodes, season or through");
      if (watched_at || (episodes?.length && (season != null || through))) {
        const list = [...(episodes || [])];
        if (season != null) {
          const d = await get(`/api/shows/${id}`);
          for (const e of d.seasons.find((x) => x.season_number === Number(season))?.episodes || []) list.push(ep(season, e.episode_number));
        }
        return post("/api/import", { shows: [{ tmdb_id: id, episodes: list, progress: through, watched_at: watched_at || new Date().toISOString() }] });
      }
      if (through) { const [s, e] = parseEp(through); return post(`/api/shows/${id}/watch-through`, { season: s, episode: e }).then(summ); }
      if (season != null) return post(`/api/shows/${id}/seasons/${season}/watched`, { watched: true }).then(summ);
      return post(`/api/shows/${id}/episodes`, { episodes: episodes.map(parseEp), watched: true }).then(summ);
    },
  },
  {
    name: "unmark_watched",
    description: "Mark episodes (or a whole season) as not watched.",
    params: { show, episodes: epList, season: { type: "number" } },
    required: ["show"],
    run: async ({ show: ref, episodes, season }) => {
      const id = await resolveId(ref);
      if (season != null) return post(`/api/shows/${id}/seasons/${season}/watched`, { watched: false }).then(summ);
      if (!episodes?.length) throw new Error("Give episodes or season");
      return post(`/api/shows/${id}/episodes`, { episodes: episodes.map(parseEp), watched: false }).then(summ);
    },
  },
  {
    name: "pass",
    description: "Not interested: hide a show from recommendations. Teaches the taste model.",
    params: { show },
    required: ["show"],
    run: async ({ show: ref }) => post(`/api/shows/${await resolveId(ref)}/dismiss`, {}),
  },
  {
    name: "seen",
    description: "Already watched this whole show: adds it as archived with every aired episode watched (dated to air dates). Counts as a show you liked.",
    params: { show },
    required: ["show"],
    run: async ({ show: ref }) => {
      const r = await post(`/api/shows/${await resolveId(ref)}/seen`, {});
      return { episodes_marked: r.episodes, show: r.library ? libRow(r.library) : null };
    },
  },
  {
    name: "unhide",
    description: "Bring a hidden show back into recommendations.",
    params: { show },
    required: ["show"],
    run: async ({ show: ref }) => post(`/api/shows/${await resolveId(ref)}/undismiss`, {}),
  },
  {
    name: "sync",
    description: "Refresh every show's episodes and air dates from TMDB now (normally automatic every hour).",
    run: async () => post("/api/sync", {}),
  },
  {
    name: "plex",
    description: "Plex connection: status (default), or sync: check Plex's play history now and mark new plays watched (normally automatic every 15 minutes). Connect Plex in the app's Settings.",
    params: { action: { type: "string", enum: ["status", "sync"] } },
    run: async ({ action = "status" }) => {
      const p = action === "sync" ? await post("/api/plex/sync", {}) : await get("/api/plex");
      return { connected: p.connected, server: p.server, last_sync: p.last_sync ? new Date(p.last_sync).toISOString() : null, last_result: p.last_result, error: p.error };
    },
  },
  {
    name: "jellyfin",
    description: "Jellyfin connection: status (default), or sync: check Jellyfin for newly played episodes now and mark them watched (normally automatic every 15 minutes). Connect Jellyfin in the app's Settings.",
    params: { action: { type: "string", enum: ["status", "sync"] } },
    run: async ({ action = "status" }) => {
      const p = action === "sync" ? await post("/api/jellyfin/sync", {}) : await get("/api/jellyfin");
      return { connected: p.connected, server: p.server, user: p.user, last_sync: p.last_sync ? new Date(p.last_sync).toISOString() : null, last_result: p.last_result, error: p.error };
    },
  },
  {
    name: "putio",
    description: "put.io connection: status (default), or sync: check put.io for newly played episodes now and mark them watched (normally automatic every 15 minutes). Connect put.io in the app's Settings.",
    params: { action: { type: "string", enum: ["status", "sync"] } },
    run: async ({ action = "status" }) => {
      const p = action === "sync" ? await post("/api/putio/sync", {}) : await get("/api/putio");
      return { connected: p.connected, user: p.user, last_sync: p.last_sync ? new Date(p.last_sync).toISOString() : null, last_result: p.last_result, error: p.error };
    },
  },
  {
    name: "settings",
    description: "Read settings, or change them: region (2-letter country for where-to-watch), notify (daily airing notification), tmdb_api_key.",
    params: { region: { type: "string" }, notify: { type: "boolean" }, tmdb_api_key: { type: "string" } },
    run: async (args) => {
      const changes = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
      if (changes.region) changes.region = changes.region.toUpperCase();
      if (Object.keys(changes).length) await post("/api/settings", changes);
      const { sync, ...st } = await get("/api/settings");
      return st;
    },
  },
];

function summ(r) {
  return { changed: r.changed, show: r.library ? libRow(r.library) : undefined, up_next: r.up_next ? ep(r.up_next.season_number, r.up_next.episode_number) : null };
}

module.exports = { ops };
