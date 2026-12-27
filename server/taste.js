// Taste model for recommendations: naive-Bayes log-odds over TMDB features (genre,
// language, era, fame, and above all themes and networks), learned from shows you kept
// (positives) vs shows you passed on or dropped (negatives). Every "not interested" makes
// it sharper.
const { db, stmt, settings } = require("./db");
const tmdb = require("./tmdb");

const GENRE_IDS = {
  "Action & Adventure": 10759, Animation: 16, Comedy: 35, Crime: 80, Documentary: 99, Drama: 18,
  Family: 10751, Kids: 10762, Mystery: 9648, News: 10763, Reality: 10764, "Sci-Fi & Fantasy": 10765,
  Soap: 10766, Talk: 10767, "War & Politics": 10768, Western: 37,
};

// Compact feature record from any TMDB-shaped object (list result, details, or our shows row).
function featuresOf(x) {
  if (!x) return null;
  let genres = x.genre_ids;
  if (!genres && Array.isArray(x.genres)) genres = x.genres.map((g) => (typeof g === "object" ? g.id : GENRE_IDS[g])).filter(Boolean);
  if (!genres && typeof x.genres === "string") {
    try { genres = JSON.parse(x.genres).map((g) => GENRE_IDS[g]).filter(Boolean); } catch { genres = []; }
  }
  return {
    g: genres || [],
    l: x.original_language || null,
    y: x.first_air_date ? Number(x.first_air_date.slice(0, 4)) || null : null,
    va: x.vote_average ?? null,
    vc: x.vote_count ?? null,
    p: x.popularity ?? null,
  };
}

// Discrete feature tokens a model can count. k/w/c (themes, networks, creators) come from show_facts.
function tokens(f) {
  const t = [];
  for (const g of f.g || []) t.push("g" + g);
  if (f.g?.includes(16) && f.l === "ja") t.push("anime");
  if (f.l) t.push("l:" + f.l);
  if (f.y) t.push("d:" + (f.y < 1990 ? "old" : f.y < 2005 ? "90s-00s" : f.y < 2015 ? "2005-14" : f.y < 2020 ? "2015-19" : "2020s"));
  if (f.vc != null) t.push("n:" + (f.vc < 100 ? "obscure" : f.vc < 500 ? "niche" : f.vc < 2000 ? "known" : "big"));
  for (const id of new Set(f.k || [])) t.push("k:" + id);
  for (const id of new Set((f.w || []).slice(0, 2))) t.push("w:" + id);
  for (const id of new Set(f.c || [])) t.push("c:" + id);
  return t;
}
const isFine = (t) => t[1] === ":" && "kwc".includes(t[0]);

// ---- facts: one TMDB call per show, kept for good (themes and networks hardly change) ----

const factStmt = {
  get: db.prepare(`SELECT facts FROM show_facts WHERE show_id = ?`),
  set: db.prepare(`INSERT INTO show_facts (show_id, facts, fetched_at) VALUES (?, ?, ?)
                   ON CONFLICT(show_id) DO UPDATE SET facts = excluded.facts, fetched_at = excluded.fetched_at`),
};
const ids = (list) => (list || []).map((x) => x.id);
const factsFrom = (d) => ({
  k: ids(d.keywords?.results), w: ids(d.networks), c: ids(d.created_by),
  names: Object.fromEntries([...(d.keywords?.results || []).map((x) => ["k:" + x.id, x.name]), ...(d.networks || []).map((x) => ["w:" + x.id, x.name])]),
});
function withFacts(f, id) {
  const row = factStmt.get.get(id);
  return row ? { ...f, ...JSON.parse(row.facts) } : f;
}
async function ensureFacts(showIds) {
  const missing = showIds.filter((id) => !factStmt.get.get(id));
  let i = 0, failures = 0;
  const worker = async () => {
    while (i < missing.length && failures < 5 && tmdb.hasKey()) {
      const id = missing[i++];
      try { factStmt.set.run(id, JSON.stringify(factsFrom(await tmdb.factsFresh(id))), Date.now()); }
      catch (e) { if (e.status === 404) factStmt.set.run(id, "{}", Date.now()); else failures++; }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker)); // half the TMDB slots: the app stays responsive
  return missing.length;
}
// Everything the model learns from: the library, and your most recent passes
const backfillFacts = () => ensureFacts([
  ...db.prepare(`SELECT id FROM shows`).all().map((r) => r.id),
  ...db.prepare(`SELECT show_id FROM dismissed_shows WHERE features IS NOT NULL AND features != '{}' ORDER BY dismissed_at DESC LIMIT 2000`).all().map((r) => r.show_id),
]);

// ---- backfill features for dismissals recorded before this existed ----------

let backfilling = false;
async function backfillDismissed() {
  if (backfilling) return;
  backfilling = true;
  try {
    const missing = db.prepare(`SELECT show_id FROM dismissed_shows WHERE features IS NULL`).all().map((r) => r.show_id);
    if (!missing.length) return;
    const want = new Set(missing);
    const set = db.prepare(`UPDATE dismissed_shows SET features = ? WHERE show_id = ?`);
    // 1) free: every list TMDB ever returned to us is in the response cache
    for (const r of db.prepare(`SELECT payload FROM tmdb_cache`).all()) {
      let p;
      try { p = JSON.parse(r.payload); } catch { continue; }
      for (const x of p.results || []) {
        if (want.has(x.id) && x.genre_ids) {
          set.run(JSON.stringify(featuresOf(x)), x.id);
          want.delete(x.id);
        }
      }
    }
    // 2) the rest: one details call each, gently, in the background
    for (const id of want) {
      if (!tmdb.hasKey()) break;
      try {
        const d = await tmdb.showDetails(id);
        set.run(JSON.stringify(featuresOf(d)), id);
      } catch (e) {
        if (e.status === 404) set.run("{}", id);
      }
    }
  } finally {
    backfilling = false;
  }
}

// ---- model --------------------------------------------------------------------

const RATED = { 1: 2, 2: 1, 3: 2.5, 4: 4 }; // how much a rating counts (1 against, the rest for)
const MIN_PASSES_FOR_BAR = 50, BAR_PERCENTILE = 0.9;

// How much one show says about you, by episodes watched. A pilot is weak evidence either way;
// dropping something after giving it a real try is the strongest "no", but leaving a show
// you watched for years isn't a verdict on everything like it.
const likeWeight = (n) => Math.min(1, 0.3 + 0.7 * (n / 6));
const dropWeight = (n) => (n === 0 ? 1 : n <= 2 ? 0.5 : n <= 20 ? 2 : 0.5);

function buildModel() {
  const pos = new Map(), neg = new Map(), names = {};
  let nPos = 0, nNeg = 0;
  const add = (m, f, w) => { for (const t of tokens(f)) m.set(t, (m.get(t) || 0) + w); };

  // positives: shows you follow, or archived after watching. Your own rating overrules both
  // status and episode count: finishing a show isn't the same as loving it.
  const rows = db.prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM watched_episodes w WHERE w.show_id = s.id AND w.season_number > 0) AS n
    FROM shows s WHERE s.list_status IN ('following', 'archived') AND s.rating IS NULL OR s.rating > 1`).all();
  for (const s of rows) {
    if (!s.rating && !s.n && s.list_status !== "following") continue;
    const w = s.rating ? RATED[s.rating] : (s.list_status === "following" ? 1 : 0.7) * likeWeight(s.n);
    const f = withFacts(featuresOf(s), s.id);
    add(pos, f, w);
    Object.assign(names, f.names);
    nPos += w;
  }
  // negatives: passed-on recommendations + dropped shows + ones you rated "not for me"
  const passes = db.prepare(`SELECT show_id, features FROM dismissed_shows WHERE features IS NOT NULL AND features != '{}'`).all()
    .map((r) => withFacts(JSON.parse(r.features), r.show_id));
  for (const f of passes) {
    add(neg, f, 1);
    nNeg += 1;
  }
  for (const s of db.prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM watched_episodes w WHERE w.show_id = s.id AND w.season_number > 0) AS n
    FROM shows s WHERE s.list_status = 'dropped' AND s.rating IS NULL OR s.rating = 1`).all()) {
    const w = s.rating ? RATED[1] : dropWeight(s.n);
    add(neg, withFacts(featuresOf(s), s.id), w);
    nNeg += w;
  }
  const model = { pos, neg, nPos, nNeg, names, bar: null };
  // With enough passes you've shown us your bar: clear what most of them scored
  if (passes.length >= MIN_PASSES_FOR_BAR) {
    const scores = passes.map((f) => tasteScore(model, f)).sort((a, b) => a - b);
    model.bar = scores[Math.floor(scores.length * BAR_PERCENTILE)];
  }
  return model;
}

// How one feature leans, compared with what you'd expect if it made no difference: the
// feature's total, split between kept and rejected shows in proportion to how many of each
// there are. So with nothing rejected yet every feature is exactly 0 (a big imported library
// says what you watch, not what you dislike), and so is a feature we've never seen.
// `a` is additive smoothing: a feature seen on one or two shows can't dominate.
function lean(model, t, a = isFine(t) ? 2 : 4) {
  const pos = model.pos.get(t) || 0, neg = model.neg.get(t) || 0;
  const n = model.nPos + model.nNeg;
  if (!n) return 0;
  const expPos = ((pos + neg) * model.nPos) / n, expNeg = ((pos + neg) * model.nNeg) / n;
  return Math.log((pos + a) / (expPos + a)) - Math.log((neg + a) / (expNeg + a));
}

// > 0: like what you keep; < 0: like what you pass on; 0 = no opinion.
// Weights checked by cross-validation on a real library: themes and
// networks predict best, the broad traits mostly echo what's popular. A show can have 1 or 30
// themes, hence the square root; under 5, a single odd theme mustn't decide it.
function tasteScore(model, f, networkWeight = 1) {
  let broad = 0, network = 0, creator = 0, theme = 0, themes = 0;
  for (const t of tokens(f)) {
    const x = lean(model, t);
    if (!isFine(t)) broad += x;
    else if (t[0] === "w") network += x;
    else if (t[0] === "c") creator += x;
    else { theme += x; themes++; }
  }
  return 0.5 * broad + networkWeight * network + 0.5 * creator + theme / Math.sqrt(Math.max(themes, 5));
}

// Networks or themes you clearly lean towards, best first: places to look for more
function favourites(model, kind, count) {
  return [...model.pos].filter(([t, n]) => t.startsWith(kind + ":") && n >= 3) // 2 is often one show and its spin-off
    .map(([t, n]) => ({ id: Number(t.slice(2)), n, lean: lean(model, t), name: model.names[t] }))
    .filter((x) => x.lean >= (kind === "k" ? 0.3 : 0))
    .sort((a, b) => (b.lean + 0.3) * Math.log1p(b.n) - (a.lean + 0.3) * Math.log1p(a.n))
    .slice(0, count);
}

// Everything we offer is well rated and mostly recent, so many passes make those traits look
// disliked and sink every candidate together. Cut-offs measure against the typical candidate
// when it's below 0.
const typicalScore = (scores) => Math.min(0, [...scores].sort((a, b) => a - b)[scores.length >> 1] ?? 0);

// Explain the strongest reasons a feature set scores well/badly — for debugging
function explain(model, f) {
  return tokens(f)
    .map((t) => [t, +lean(model, t).toFixed(2)])
    .sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]));
}

// Days that are clearly bulk imports (hundreds of episodes "watched" at once) don't
// count as recent activity — the TV Time import would otherwise look like a binge.
function importDays() {
  return new Set(
    db.prepare(`SELECT substr(watched_at, 1, 10) d FROM watched_episodes GROUP BY d HAVING COUNT(*) >= 250`).all().map((r) => r.d)
  );
}

module.exports = { withFacts, ensureFacts, backfillFacts, favourites, featuresOf, tokens, buildModel, tasteScore, typicalScore, explain, backfillDismissed, importDays, GENRE_IDS };
