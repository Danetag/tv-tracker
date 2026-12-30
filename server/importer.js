// Bulk import: the one way data comes in from anywhere else (CSV/JSON files,
// Netflix viewing history, Plex, put.io, agents via the CLI/MCP). Sources convert their
// data into rows; this resolves each row to a TMDB show and marks episodes.
//
// row: { tmdb_id | tvdb_id | imdb_id | title, year?, status?, progress?, episodes?, watched_at? }
//   progress:   "100%" | "40%" | "S03E04" (watched up to and including)
//   episodes:   [[season, episode]] | ["S01E02"] | [{ season, episode, watched_at? }]
//               | [{ title, season? | season_hint?, watched_at? }]  (matched by episode name;
//                 season narrows it, season_hint only prefers that season)
//   watched_at: date for this row's episodes (default: each episode's air date)
const { db, tx, stmt } = require("./db");
const tmdb = require("./tmdb");
const { parseCsv } = require("./csv");
const netflix = require("./netflix");

const STATUSES = ["following", "archived", "interested", "dropped"];
// Streaming histories list everything you started, even for five minutes. A show you
// only tried (one or two episodes, long ago, never finished) comes in as dropped.
const TRIED_MAX_EPISODES = 2;
const TRIED_OLDER_THAN = 60 * 24 * 3600 * 1000;
const onlyTried = (marks, airedCount, now = Date.now()) => {
  if (!marks.size || marks.size > TRIED_MAX_EPISODES || airedCount <= marks.size) return false;
  const latest = Math.max(...[...marks.values()].map((m) => (m.at ? m.at.getTime() : 0)));
  return latest > 0 && now - latest > TRIED_OLDER_THAN;
};
const epKey = (s, e) => s * 100000 + e;
const norm = (t) => String(t || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
// "Greys Anatomy" and "Grey's Anatomy" are the same title: compare without spaces
const sameTitle = (a, b) => !!norm(a) && norm(a).replace(/ /g, "") === norm(b).replace(/ /g, "");
const sqlTime = (d) => d.toISOString().slice(0, 19).replace("T", " ");

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

function parseEp(x) {
  if (Array.isArray(x)) return [Number(x[0]), Number(x[1])];
  const m = String(x).toUpperCase().match(/^S(\d+)\s*E(\d+)$/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

// CSV → rows. Netflix viewing-history files are recognised and converted.
function csvRows(text, { profile } = {}) {
  const records = parseCsv(text);
  if (netflix.detect(records)) return netflix.toRows(records, { profile });
  return records.map((r) => {
    const row = {};
    for (const [k, v] of Object.entries(r)) if (v !== "") row[k] = ["tmdb_id", "tvdb_id", "year"].includes(k) ? Number(v) : v;
    if (row.episodes) row.episodes = row.episodes.split(/[\s;|,]+/).filter(Boolean);
    return row;
  });
}

async function resolveShow(r) {
  if (r.tmdb_id) return Number(r.tmdb_id);
  if (r.tvdb_id) { const f = await tmdb.findByTvdbId(Number(r.tvdb_id)); if (f.tv_results?.[0]) return f.tv_results[0].id; }
  if (r.imdb_id) { const f = await tmdb.findByImdbId(String(r.imdb_id)); if (f.tv_results?.[0]) return f.tv_results[0].id; }
  if (r.title) {
    // TMDB's first hit isn't always right ("Dark" → "Dark Shadows"): prefer exact titles,
    // then the matching year, then the best-known show
    const want = norm(r.title), y = Number(r.year);
    const res = (await tmdb.search(String(r.title))).results || [];
    const score = (x) =>
      (sameTitle(x.name, want) || sameTitle(x.original_name, want) ? 100 : norm(x.name).startsWith(want) ? 10 : 0) +
      (y && Number((x.first_air_date || "").slice(0, 4)) === y ? 50 : 0) +
      Math.log10((x.vote_count || 0) + 1);
    const best = res.slice(0, 10).sort((a, b) => score(b) - score(a))[0];
    // a title-only guess (e.g. a Netflix row that may be a movie) must match exactly
    if (best && r.exact_title && score(best) < 100) return r.aliases ? byAlias(res.slice(0, 10), r.title) : null;
    return best?.id ?? null;
  }
  return null;
}

// Files can be named after a season ("Harry Potter and the Philosopher's Stone" is season 1
// of "Harry Potter") or another official title ("The Office US"): still an exact match.
async function byAlias(candidates, title) {
  const hits = await Promise.all(candidates.map(async (c) => {
    const [d, alt] = await Promise.all([tmdb.showDetails(c.id), tmdb.altTitles(c.id)]);
    return [...(d.seasons || []).map((s) => s.name), ...(alt.results || []).map((a) => a.title)].some((n) => sameTitle(n, title));
  }));
  const ids = candidates.filter((_, i) => hits[i]).map((c) => c.id);
  return ids.length === 1 ? ids[0] : null; // "CSI" is another title of several shows: skip it
}

// Find an episode by its name. `season` is a real season number; `hint` (Netflix's
// "Part 2" / "Volume 3", which don't line up with TMDB's seasons) only sets the order.
function matchByTitle(aired, title, season, hint) {
  const want = norm(title);
  if (!want) return null;
  // "Episode 3", "Chapter 3": a number standing in for a title. Only safe with a real season.
  const n = want.match(/^(?:episode|chapter|ep|part)\s*(\d+)$/);
  if (n) return season ? aired.find((x) => x.season_number === season && x.episode_number === Number(n[1])) || null : null;
  const first = season || hint;
  const pool = first ? [...aired.filter((x) => x.season_number === first), ...aired.filter((x) => x.season_number !== first)] : aired;
  const exact = pool.find((x) => norm(x.name) === want);
  if (exact) return exact;
  if (want.length < 5) return null;
  return pool.find((x) => { const t = norm(x.name); return t.length >= 5 && (t.startsWith(want) || want.startsWith(t)); }) || null;
}

async function tmdbAired(id, today) {
  const d = await tmdb.showDetails(id);
  const seasons = (d.seasons || []).filter((x) => x.season_number > 0).slice(0, 40);
  const payloads = await Promise.all(seasons.map((x) => tmdb.season(id, x.season_number).catch(() => ({ episodes: [] }))));
  return payloads.flatMap((p) => p.episodes || [])
    .filter((e) => e.air_date && e.air_date <= today)
    .map((e) => ({ season_number: e.season_number, episode_number: e.episode_number, air_date: e.air_date, name: e.name }));
}

function createImporter({ ensureTracked, ensureSynced, today, onChange }) {
  // one show at a time per TMDB id: two rows can resolve to the same show
  // ("Queen's Gambit" and "The Queen's Gambit") and must not race to add it
  const locks = new Map();
  const withLock = (id, fn) => {
    const run = (locks.get(id) || Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {});
    locks.set(id, tail);
    tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
    return run;
  };

  // Rows are imported a few at a time: each new show is several TMDB requests, and
  // one by one a long Netflix history takes minutes. onProgress({ done, total }).
  async function importRows(rows, { dry_run = false, onProgress = () => {}, concurrency = 8 } = {}) {
    if (!Array.isArray(rows) || !rows.length) throw badRequest("Nothing to import: send { shows: [...] }");
    if (rows.length > 2000) throw badRequest("At most 2000 shows per request");
    const results = new Array(rows.length);
    let added = 0, marked = 0, done = 0, next = 0, tried = 0;
    let lastTick = 0;
    const tick = () => {
      done++;
      if (done === rows.length || Date.now() - lastTick > 250) { lastTick = Date.now(); onProgress({ done, total: rows.length }); }
    };
    onProgress({ done: 0, total: rows.length });
    const worker = async () => {
      while (next < rows.length) {
        const i = next++;
        results[i] = await importOne(rows[i]);
        tick();
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker));
    if (!dry_run) onChange();
    return {
      added, episodes_marked: marked, only_tried: tried,
      failed: results.filter((x) => !x.ok).length,
      skipped: results.filter((x) => x.skipped).length,
      results,
    };

    async function importOne(r) {
      const label = r.title || r.tmdb_id || r.tvdb_id || r.imdb_id;
      try {
        const id = await resolveShow(r);
        if (!id) return r.maybe_movie ? { input: label, ok: true, skipped: "not a TV show" } : { input: label, ok: false, error: "not found on TMDB" };
        return await withLock(id, () => importShow(r, id, label));
      } catch (e) {
        return { input: label, ok: false, error: e.message || String(e) };
      }
    }

    async function importShow(r, id, label) {
        const existed = !!stmt.getShow.get(id);
        if (dry_run) {
          const d = await tmdb.showDetails(id);
          return { input: label, ok: true, id, name: d.name, year: (d.first_air_date || "").slice(0, 4), exists: existed,
            ...(Array.isArray(r.episodes) ? { episodes: r.episodes.length } : {}) };
        }
        const status = STATUSES.includes(r.status) ? r.status : "following";
        const aired = () => db.prepare(`SELECT season_number, episode_number, air_date, name FROM episodes
          WHERE show_id = ? AND season_number > 0 AND air_date IS NOT NULL AND air_date <= ?
          ORDER BY season_number, episode_number`).all(id, today());

        // existing shows keep their status unless one is given explicitly
        const tracked = () => ensureTracked(id, existed && !r.status ? null : status);
        // a "maybe a movie" title isn't added unless its episode names really match, so
        // read its episodes from TMDB without tracking it first
        const tentative = r.maybe_movie && !existed;
        if (!tentative) { await tracked(); await ensureSynced(id); }
        const list = tentative ? await tmdbAired(id, today()) : aired();

        const rowAt = r.watched_at ? new Date(r.watched_at) : null;
        if (rowAt && isNaN(rowAt)) throw badRequest(`Bad watched_at: ${r.watched_at}`);
        const marks = new Map(); // epKey → { episode, at }
        const put = (e, at) => {
          if (!e) return false;
          const k = epKey(e.season_number, e.episode_number), prev = marks.get(k);
          if (!prev || (at && (!prev.at || at < prev.at))) marks.set(k, { e, at }); // keep the first time it was watched
          return true;
        };

        const p = String(r.progress ?? "").trim().toUpperCase();
        const pct = p.match(/^(\d+(?:\.\d+)?)%$/);
        if (pct) list.slice(0, Math.round((list.length * Math.min(100, Number(pct[1]))) / 100)).forEach((e) => put(e, rowAt));
        else if (parseEp(p)) {
          const [s, n] = parseEp(p);
          list.slice(0, list.findIndex((x) => x.season_number === s && x.episode_number === n) + 1).forEach((e) => put(e, rowAt));
        }
        let unmatched = 0;
        if (Array.isArray(r.episodes)) {
          const byKey = new Map(list.map((x) => [epKey(x.season_number, x.episode_number), x]));
          for (const x of r.episodes) {
            const at = x && typeof x === "object" && !Array.isArray(x) && x.watched_at ? new Date(x.watched_at) : rowAt;
            const when = at && !isNaN(at) ? at : rowAt;
            let e = null;
            if (x && typeof x === "object" && !Array.isArray(x)) {
              if (Number.isInteger(Number(x.season)) && Number.isInteger(Number(x.episode)) && x.episode != null)
                e = byKey.get(epKey(Number(x.season), Number(x.episode)));
              if (!e && x.title) e = matchByTitle(list, x.title, Number(x.season) || null, Number(x.season_hint) || null);
            } else {
              const se = parseEp(x);
              if (se) e = byKey.get(epKey(se[0], se[1]));
            }
            if (!put(e, when)) unmatched++;
          }
        }

        if (tentative) {
          if (!marks.size) return { input: label, ok: true, skipped: "not a TV show" };
          await tracked();
          await ensureSynced(id);
        }
        if (!existed) added++;
        // history sources only (not hand-made lists, where status is a choice)
        const triedIt = !existed && !r.status && ["netflix", "plex", "jellyfin"].includes(r.source) && onlyTried(marks, list.length);
        if (triedIt) { await ensureTracked(id, "dropped"); tried++; }
        let n = 0;
        tx(() => {
          for (const { e, at } of marks.values())
            n += stmt.markWatchedAt.run({
              show_id: id, season_number: e.season_number, episode_number: e.episode_number,
              watched_at: at ? sqlTime(at) : e.air_date + " 20:00:00",
            }).changes;
        });
        marked += n;
        return { input: label, ok: true, id, name: stmt.getShow.get(id).name, added: !existed, episodes_marked: n,
          ...(triedIt ? { status: "dropped", only_tried: true } : {}),
          ...(unmatched ? { episodes_unmatched: unmatched } : {}) };
    }
  }
  return { importRows };
}

module.exports = { createImporter, resolveShow, csvRows, parseEp, matchByTitle, norm, sameTitle, onlyTried };
