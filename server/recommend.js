// Recommendations: candidates from TMDB's "viewers also liked" graph for the shows
// that matter most to you right now, plus well-rated shows in your genres, ranked by
// graph support + the learned taste model (taste.js) + quality.
const { db, stmt } = require("./db");
const tmdb = require("./tmdb");
const taste = require("./taste");

const json = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };


const GENRE_NAMES = {
  10759: "Action & Adventure", 16: "Animation", 35: "Comedy", 80: "Crime", 99: "Documentary", 18: "Drama",
  10751: "Family", 10762: "Kids", 9648: "Mystery", 10763: "News", 10764: "Reality", 10765: "Sci-Fi & Fantasy",
  10766: "Soap", 10767: "Talk", 10768: "War & Politics", 37: "Western",
};

let recMemo = { v: -1, t: 0, data: null };
const seenFeatures = new Map(); // tmdb id -> features, from any list we've served (used when you dismiss)
const remember = (r) => { if (r?.id && r.genre_ids) seenFeatures.set(r.id, taste.featuresOf(r)); };

// How much each library show should drive recommendations: real recent watching
// counts far more than imported back-catalog; following > archived.
function seedShows() {
  const bulk = taste.importDays();
  // days when many shows were added at once are imports too, not fresh interest
  const bulkAdds = new Set(db.prepare(`SELECT substr(added_at, 1, 10) d FROM shows GROUP BY d HAVING COUNT(*) >= 30`).all().map((r) => r.d));
  const rows = db.prepare(`
    SELECT s.id, s.name, s.list_status, s.genres, s.added_at, COUNT(w.show_id) AS n,
           MAX(CASE WHEN substr(w.watched_at, 1, 10) NOT IN (SELECT value FROM json_each(@bulk)) THEN w.watched_at END) AS last_real
    FROM shows s LEFT JOIN watched_episodes w ON w.show_id = s.id AND w.season_number > 0
    WHERE s.list_status IN ('following', 'archived', 'interested')
    GROUP BY s.id`).all({ bulk: JSON.stringify([...bulk]) });
  const now = Date.now();
  const ts = (x) => Date.parse(x.replace(" ", "T") + "Z");
  return rows
    .filter((r) => r.n > 0 || r.list_status !== "archived")
    .map((r) => {
      // most recent genuine signal: a real watch, or adding the show yourself
      const added = r.added_at && !bulkAdds.has(r.added_at.slice(0, 10)) ? ts(r.added_at) : 0;
      const last = Math.max(r.last_real ? ts(r.last_real) : 0, added);
      const days = last ? (now - last) / 86400_000 : Infinity;
      // following a show you haven't started yet is still a clear "I want this"
      const engagement = r.n ? 0.6 + 0.4 * Math.min(1, Math.log2(1 + r.n) / Math.log2(300)) : 0.55;
      const recency = 1 + 2.5 * Math.exp(-days / 45);
      const status = { following: 1, archived: 0.6, interested: 0.45 }[r.list_status];
      return { id: r.id, name: r.name, genres: json(r.genres) || [], weight: engagement * recency * status };
    })
    .sort((a, b) => b.weight - a.weight);
}

const SKIP_GENRES = new Set([10763, 10766, 10767]); // news, soap, talk

async function recommendations({ debug = false, version = 0 } = {}) {
  if (!debug && recMemo.data && recMemo.v === version && Date.now() - recMemo.t < 6 * 3600_000) return recMemo.data;
  const v = version;
  const seeds = seedShows().slice(0, 80);
  if (!seeds.length) return [];
  const tracked = new Set(stmt.allTrackedShowIds.all().map((r) => r.id));
  const dismissed = new Set(stmt.dismissedShowIds.all().map((r) => r.show_id));
  const model = taste.buildModel();

  const pool = new Map(); // id -> { show, graph, because: Map<name, weight> }
  const add = (r, w, because) => {
    remember(r);
    if (!r.name || !r.poster_path || tracked.has(r.id) || dismissed.has(r.id)) return;
    if ((r.vote_count || 0) < 40) return;
    if ((r.genre_ids || []).some((g) => SKIP_GENRES.has(g))) return;
    const year = Number((r.first_air_date || "").slice(0, 4));
    if (year && year < 1985 && (r.vote_count || 0) < 1500) return;
    const e = pool.get(r.id) || { show: r, graph: 0, because: new Map() };
    e.graph += w;
    e.because.set(because, (e.because.get(because) || 0) + w);
    pool.set(r.id, e);
  };

  // 1. TMDB's "people who liked X also liked" graph — rank-decayed, seed-weighted
  await Promise.all(
    seeds.map(async (seed) => {
      try {
        // strongest seeds get a second page, so the pool doesn't run dry after a few passes
        const pages = await Promise.all([tmdb.recommendations(seed.id, 1), seeds.indexOf(seed) < 25 ? tmdb.recommendations(seed.id, 2).catch(() => ({})) : {}]);
        const list = [...(pages[0].results || []), ...(pages[1].results || [])];
        list.forEach((r, i) => add(r, seed.weight * Math.max(0.15, 1 - i / 40), seed.name));
      } catch {}
    })
  );
  // 2. well-rated shows in the genres you actually keep
  const genreWeight = new Map();
  for (const s of seeds) for (const g of s.genres) if (taste.GENRE_IDS[g]) genreWeight.set(taste.GENRE_IDS[g], (genreWeight.get(taste.GENRE_IDS[g]) || 0) + s.weight);
  const topGenres = [...genreWeight.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([id]) => id);
  const avgW = seeds.reduce((a, s) => a + s.weight, 0) / seeds.length;
  await Promise.all(
    topGenres.map(async (g) => {
      try {
        const lists = await Promise.all(
          [1, 2, 3].flatMap((page) => ["vote_average.desc", "popularity.desc"].map((sort) => tmdb.discoverGenre(g, page, sort).catch(() => ({}))))
        );
        lists.forEach((d, li) => (d.results || []).forEach((r, i) => add(r, 0.35 * avgW * Math.max(0.2, 1 - (li * 20 + i) / 120), `Top ${GENRE_NAMES[g]}`)));
      } catch {}
    })
  );

  // 3. rank: graph support + learned taste + quality + a nudge toward newer shows
  const ranked = [...pool.values()].map((e) => {
    const f = taste.featuresOf(e.show);
    const t = Math.max(-6, Math.min(6, taste.tasteScore(model, f)));
    const q = ((e.show.vote_average || 0) - 7) * ((e.show.vote_count || 0) >= 300 ? 0.6 : 0.3);
    const r = f.y >= 2018 ? 0.4 : f.y && f.y < 2000 ? -0.4 : 0;
    const score = 1.6 * Math.log1p(e.graph) + 0.55 * t + q + r;
    return { e, score, t };
  });
  ranked.sort((a, b) => b.score - a.score);
  // Only confident matches: better a short list than filler. A show your taste
  // model clearly dislikes can't ride in on graph overlap alone (kids spin-offs etc).
  // (relative filters only: absolute score cut-offs drift as the model learns)
  const good = ranked.filter((x) => x.t > -0.25 && (x.e.show.vote_average || 0) >= 6.8);

  const TARGET = 72;
  const data = (debug ? ranked : good).slice(0, debug ? 80 : TARGET).map(({ e, score, t }) => {
    const because = [...e.because.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
    const seedNames = because.filter((n) => !n.startsWith("Top "));
    return {
      id: e.show.id,
      name: e.show.name,
      overview: e.show.overview,
      poster: tmdb.posterUrl(e.show.poster_path),
      first_air_date: e.show.first_air_date,
      vote_average: e.show.vote_average,
      list_status: null,
      because: seedNames.length ? seedNames.slice(0, 2).join(" & ") : null,
      because_label: seedNames.length ? null : because[0] || null,
      ...(debug ? { _score: +score.toFixed(2), _taste: +t.toFixed(2), _graph: +e.graph.toFixed(2), _why: taste.explain(model, taste.featuresOf(e.show)).slice(0, 4) } : {}),
    };
  });
  if (!debug) recMemo = { v, t: Date.now(), data };
  return data;
}

module.exports = { recommendations, remember, seenFeatures, SKIP_GENRES, GENRE_NAMES };
