// Recommendations: candidates from TMDB's "viewers also liked" graph for the shows
// that matter most to you right now, plus well-rated shows in your genres, themes and networks, ranked by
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

const MEMO_MS = 6 * 3600_000;
const MIN_RATING = 6.8, MIN_VOTES = 40;
const FAV_MIN_RATING = 5.5, FAV_MIN_VOTES = 15; // near an all-time favorite: some genres (reality) just score low
const LOW_SCORE = 1; // but they need a stronger match to rank as high
const MAX_VERSIONS = 3; // per show
const FRONT = 300, MIN_LIST = 40;
// TMDB lists remakes and national versions separately under one title: passing on one covers them all
const sameTitle = (name) => String(name || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const passedTitles = () => new Set(db.prepare(`SELECT name FROM dismissed_shows`).all().map((r) => sameTitle(r.name)).filter(Boolean));
// "Love Is Blind: Sweden" or a second "The Office" is a version of one you loved; "Dark Matter" isn't one of "Dark"
const isVersion = (base, name) => {
  base = base.trim().toLowerCase(); name = String(name || "").trim().toLowerCase();
  return name.startsWith(base) && /^($|\s*[:,(–—]|\s+-\s)/.test(name.slice(base.length));
};
const themeName = (s) => (s = String(s || "").replace(/\s*\(.*\)$/, ""), s.charAt(0).toUpperCase() + s.slice(1));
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
    SELECT s.id, s.name, s.list_status, s.rating, s.genres, s.added_at, COUNT(w.show_id) AS n,
           MAX(CASE WHEN substr(w.watched_at, 1, 10) NOT IN (SELECT value FROM json_each(@bulk)) THEN w.watched_at END) AS last_real
    FROM shows s LEFT JOIN watched_episodes w ON w.show_id = s.id AND w.season_number > 0
    WHERE s.list_status IN ('following', 'archived', 'interested') AND COALESCE(s.rating, 2) > 1
    GROUP BY s.id`).all({ bulk: JSON.stringify([...bulk]) });
  const now = Date.now();
  const ts = (x) => Date.parse(x.replace(" ", "T") + "Z");
  return rows
    .filter((r) => r.n > 0 || r.list_status !== "archived")
    .map((r) => {
      // most recent genuine signal: a real watch, or adding the show yourself (not archiving
      // one you'd already seen: "Seen it" isn't fresh interest)
      const added = r.added_at && r.list_status !== "archived" && !bulkAdds.has(r.added_at.slice(0, 10)) ? ts(r.added_at) : 0;
      const last = Math.max(r.last_real ? ts(r.last_real) : 0, added);
      const days = last ? (now - last) / 86400_000 : Infinity;
      // following a show you haven't started yet is still a clear "I want this"
      const engagement = r.n ? 0.6 + 0.4 * Math.min(1, Math.log2(1 + r.n) / Math.log2(300)) : 0.55;
      const recency = 1 + 2.5 * Math.exp(-days / 45);
      // an all-time favorite says as much about you archived as followed
      const status = r.rating === 4 ? 1 : { following: 1, archived: 0.6, interested: 0.45 }[r.list_status];
      return { id: r.id, name: r.name, watched: r.n > 0, rating: r.rating, genres: json(r.genres) || [], weight: engagement * recency * status * ({ 3: 1.8, 4: 2.5 }[r.rating] || 1) };
    })
    .sort((a, b) => b.weight - a.weight);
}

// Greedy re-rank so one show or genre mix can't fill the first screen: each repeat of the
// same main source or genre set costs a little.
function diversify(ranked, count) {
  const left = ranked.slice(0, count * 4), out = [], sources = new Map(), mixes = new Map();
  while (left.length && out.length < count) {
    let best = 0, bestScore = -Infinity;
    left.forEach((x, i) => {
      const s = x.score - 0.2 * (sources.get(x.source) || 0) - 0.12 * (mixes.get(x.mix) || 0);
      if (s > bestScore) { best = i; bestScore = s; }
    });
    const [x] = left.splice(best, 1);
    sources.set(x.source, (sources.get(x.source) || 0) + 1);
    mixes.set(x.mix, (mixes.get(x.mix) || 0) + 1);
    out.push(x);
  }
  return out;
}

const SKIP_GENRES = new Set([10763, 10766, 10767]); // news, soap, talk

async function recommendations({ debug = false, version = 0 } = {}) {
  if (!debug && recMemo.data && recMemo.v === version && Date.now() - recMemo.t < MEMO_MS) return recMemo.data;
  const v = version;
  const allSeeds = seedShows(), seeds = allSeeds.slice(0, 80);
  if (!seeds.length) return [];
  const tracked = new Set(stmt.allTrackedShowIds.all().map((r) => r.id));
  const dismissed = new Set(stmt.dismissedShowIds.all().map((r) => r.show_id));
  const passed = passedTitles();
  const model = taste.buildModel();

  const pool = new Map(); // id -> { show, graph, because: Map<seed or genre, weight> }
  const failures = [];
  const failed = (e) => { if (e.status !== 404) failures.push(e); return {}; }; // 404: TMDB dropped the show
  const available = (r) => r.name && r.poster_path && !tracked.has(r.id) && !dismissed.has(r.id) && !passed.has(sameTitle(r.name));
  const add = (r, w, because) => {
    remember(r);
    if (!available(r)) return;
    const fav = because.rating === 4;
    if ((r.vote_count || 0) < (fav ? FAV_MIN_VOTES : MIN_VOTES)) return;
    if ((r.genre_ids || []).some((g) => SKIP_GENRES.has(g))) return;
    const year = Number((r.first_air_date || "").slice(0, 4));
    if (year && year < 1985 && (r.vote_count || 0) < 1500) return;
    const e = pool.get(r.id) || { show: r, graph: 0, because: new Map() };
    e.graph += w;
    e.fav ||= fav;
    e.because.set(because, (e.because.get(because) || 0) + w);
    pool.set(r.id, e);
  };

  // 1. TMDB's "people who liked X also liked" graph — rank-decayed, seed-weighted
  await Promise.all(
    seeds.map(async (seed) => {
      try {
        // strongest seeds get a second page, so the pool doesn't run dry after a few passes
        const pages = await Promise.all([tmdb.recommendations(seed.id, 1), seeds.indexOf(seed) < 25 ? tmdb.recommendations(seed.id, 2).catch(failed) : {}]);
        const list = [...(pages[0].results || []), ...(pages[1].results || [])];
        list.forEach((r, i) => add(r, seed.weight * Math.max(0.15, 1 - i / 40), seed));
      } catch (e) { failed(e); }
    })
  );
  // 2. well-rated shows in the genres you actually keep
  const genreWeight = new Map();
  for (const s of seeds) for (const g of s.genres) if (taste.GENRE_IDS[g]) genreWeight.set(taste.GENRE_IDS[g], (genreWeight.get(taste.GENRE_IDS[g]) || 0) + s.weight);
  const topGenres = [...genreWeight.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([id]) => id);
  const avgW = seeds.reduce((a, s) => a + s.weight, 0) / seeds.length;
  await Promise.all(
    topGenres.map(async (g) => {
      const label = { label: `Highly rated · ${GENRE_NAMES[g]}` };
      const lists = await Promise.all(
        [1, 2, 3].flatMap((page) => ["vote_average.desc", "popularity.desc"].map((sort) => tmdb.discoverGenre(g, page, sort).catch(failed)))
      );
      lists.forEach((d, li) => (d.results || []).forEach((r, i) => add(r, 0.35 * avgW * Math.max(0.2, 1 - (li * 20 + i) / 120), label)));
    })
  );
  // 3. the networks and themes you lean towards
  await Promise.all([...taste.favourites(model, "w", 8).map((x) => ["with_networks", x, { label: `More from ${x.name}` }]), ...taste.favourites(model, "k", 16).map((x) => ["with_keywords", x, { label: `Theme · ${themeName(x.name)}` }])]
    .flatMap(([field, { id }, label]) => [1, 2].map(async (page) => {
      const d = await tmdb.discoverBy(field, id, page).catch(failed);
      (d.results || []).forEach((r, i) => add(r, 0.25 * avgW * (1 - (i + (page - 1) * 20) / 50), label));
    })));
  // 4. other versions of the shows you loved. TMDB doesn't call them similar, so look them up by name
  const versions = new Map();
  await Promise.all(allSeeds.filter((s) => s.rating >= 3).map(async (seed) => {
    const d = await tmdb.search(seed.name).catch(failed);
    (d.results || [])
      .filter((r) => available(r) && isVersion(seed.name, r.name) && (r.vote_count || 0) > 0
        && (r.genre_ids || []).some((g) => seed.genres.some((n) => taste.GENRE_IDS[n] === g)))
      .sort((a, b) => b.vote_count - a.vote_count).slice(0, MAX_VERSIONS)
      .forEach((r) => {
        remember(r);
        versions.set(r.id, { show: r, graph: 0, because: new Map([[{ label: `You loved ${seed.name}` }, 1]]) });
        pool.delete(r.id);
      });
  }));
  // TMDB unreachable: say so, rather than "no matches"
  if (!pool.size && !versions.size && failures.length && failures[0].code !== "NO_KEY")
    throw failures[0].status ? failures[0] : Object.assign(new Error("Can't reach TMDB. Check your connection and try again."), { status: 502 });

  // 5. rank: graph support + learned taste + quality + a nudge toward newer shows. First roughly,
  // then the front-runners again with their themes and networks (one TMDB call each, kept for good).
  const rank = (entries) => entries.map((e) => {
    const f = taste.withFacts(taste.featuresOf(e.show), e.show.id);
    const t = Math.max(-6, Math.min(6, taste.tasteScore(model, f)));
    const q = ((e.show.vote_average || 0) - 7) * ((e.show.vote_count || 0) >= 300 ? 0.6 : 0.3);
    const r = f.y >= 2018 ? 0.4 : f.y && f.y < 2000 ? -0.4 : 0;
    const score = 0.8 * Math.log1p(e.graph) + t + q + r - ((e.show.vote_average || 0) < MIN_RATING ? LOW_SCORE : 0);
    const source = [...e.because.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return { e, score, t, source, mix: [...f.g].sort().join() };
  }).sort((a, b) => b.score - a.score);
  const front = rank([...pool.values()].filter((e) => (e.show.vote_average || 0) >= (e.fav ? FAV_MIN_RATING : MIN_RATING))).slice(0, FRONT);
  await taste.ensureFacts(front.map((x) => x.e.show.id));
  const ranked = rank(front.map((x) => x.e));
  // Only confident matches: better a short list than filler. A show your taste
  // model clearly dislikes can't ride in on graph overlap alone (kids spin-offs etc).
  // (relative filters only: absolute score cut-offs drift as the model learns)
  // With enough passes the bar is what most of them scored, eased so it can't leave a near-empty list.
  const least = taste.typicalScore(ranked.map((x) => x.t)) - 0.25;
  const nth = ranked.map((x) => x.t).sort((a, b) => b - a)[MIN_LIST] ?? -Infinity;
  const bar = model.bar == null ? least : Math.max(least, Math.min(model.bar, nth));
  const good = ranked.filter((x) => x.t > bar);

  // Versions of shows you loved skip that bar, and sit near the top whatever their genre usually earns
  const place = good.length ? good[Math.min(9, good.length - 1)].score : 0;
  const withVersions = [...good, ...rank([...versions.values()]).map((x) => ({ ...x, score: Math.max(x.score, place) }))].sort((a, b) => b.score - a.score);

  const TARGET = 72;
  const data = (debug ? ranked : diversify(withVersions, TARGET)).map(({ e, score, t }) => {
    const because = [...e.because.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
    const names = (list) => list.slice(0, 2).map((s) => s.name).join(" & ");
    const watched = because.filter((s) => s.name && s.watched), saved = because.filter((s) => s.name && !s.watched);
    return {
      id: e.show.id,
      name: e.show.name,
      overview: e.show.overview,
      poster: tmdb.posterUrl(e.show.poster_path),
      first_air_date: e.show.first_air_date,
      vote_average: e.show.vote_average,
      list_status: null,
      because: watched.length ? names(watched) : null,
      because_label: watched.length ? null : saved.length ? `Because you added ${names(saved)}` : because[0].label,
      ...(debug ? { _score: +score.toFixed(2), _taste: +t.toFixed(2), _graph: +e.graph.toFixed(2), _why: taste.explain(model, taste.featuresOf(e.show)).slice(0, 4) } : {}),
    };
  });
  // some lists failed: serve what we have, but try again in a minute
  if (!debug && !failures.some((e) => e.code === "NO_KEY")) recMemo = { v, t: Date.now() - (failures.length ? MEMO_MS - 60_000 : 0), data };
  return data;
}

module.exports = { recommendations, passedTitles, sameTitle, isVersion, diversify, remember, seenFeatures, SKIP_GENRES, GENRE_NAMES };
