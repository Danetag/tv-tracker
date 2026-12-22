// Taste model for recommendations: naive-Bayes log-odds over simple TMDB
// features, learned from shows you kept (positives) vs shows you passed on
// or dropped (negatives). Every "not interested" makes it sharper.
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

// Discrete feature tokens a model can count.
function tokens(f) {
  const t = [];
  for (const g of f.g || []) t.push("g" + g);
  if (f.g?.includes(16) && f.l === "ja") t.push("anime");
  if (f.l) t.push("l:" + f.l);
  if (f.y) t.push("d:" + (f.y < 1990 ? "old" : f.y < 2005 ? "90s-00s" : f.y < 2015 ? "2005-14" : f.y < 2020 ? "2015-19" : "2020s"));
  if (f.va != null && f.vc) t.push("r:" + (f.va < 6.5 ? "low" : f.va < 7.5 ? "mid" : f.va < 8.2 ? "good" : "great"));
  if (f.vc != null) t.push("n:" + (f.vc < 100 ? "obscure" : f.vc < 500 ? "niche" : f.vc < 2000 ? "known" : "big"));
  return t;
}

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

// How much one show says about you, by episodes watched. A pilot is weak evidence either way;
// dropping something after giving it a real try is the strongest "no", but leaving a show
// you watched for years isn't a verdict on everything like it.
const likeWeight = (n) => Math.min(1, 0.3 + 0.7 * (n / 6));
const dropWeight = (n) => (n === 0 ? 1 : n <= 2 ? 0.5 : n <= 20 ? 2 : 0.5);

function buildModel() {
  const pos = new Map(), neg = new Map();
  let nPos = 0, nNeg = 0;
  const add = (m, f, w) => { for (const t of tokens(f)) m.set(t, (m.get(t) || 0) + w); };

  // positives: shows you follow, or archived after watching
  const rows = db.prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM watched_episodes w WHERE w.show_id = s.id AND w.season_number > 0) AS n
    FROM shows s WHERE s.list_status IN ('following', 'archived')`).all();
  for (const s of rows) {
    if (!s.n && s.list_status !== "following") continue;
    const w = (s.list_status === "following" ? 1 : 0.7) * likeWeight(s.n);
    add(pos, featuresOf(s), w);
    nPos += w;
  }
  // negatives: passed-on recommendations + dropped shows
  for (const r of db.prepare(`SELECT features FROM dismissed_shows WHERE features IS NOT NULL AND features != '{}'`).all()) {
    add(neg, JSON.parse(r.features), 1);
    nNeg += 1;
  }
  for (const s of db.prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM watched_episodes w WHERE w.show_id = s.id AND w.season_number > 0) AS n
    FROM shows s WHERE s.list_status = 'dropped'`).all()) {
    const w = dropWeight(s.n);
    add(neg, featuresOf(s), w);
    nNeg += w;
  }
  return { pos, neg, nPos, nNeg };
}

// How one feature leans, compared with what you'd expect if it made no difference: the
// feature's total, split between kept and rejected shows in proportion to how many of each
// there are. So with nothing rejected yet every feature is exactly 0 (a big imported library
// says what you watch, not what you dislike), and so is a feature we've never seen.
// `a` is additive smoothing: a feature seen on one or two shows can't dominate.
function lean(model, t, a = 4) {
  const pos = model.pos.get(t) || 0, neg = model.neg.get(t) || 0;
  const n = model.nPos + model.nNeg;
  if (!n) return 0;
  const expPos = ((pos + neg) * model.nPos) / n, expNeg = ((pos + neg) * model.nNeg) / n;
  return Math.log((pos + a) / (expPos + a)) - Math.log((neg + a) / (expNeg + a));
}

// > 0: like what you keep; < 0: like what you pass on; 0 = no opinion
const tasteScore = (model, f) => tokens(f).reduce((s, t) => s + lean(model, t), 0);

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

module.exports = { featuresOf, tokens, buildModel, tasteScore, typicalScore, explain, backfillDismissed, importDays, GENRE_IDS };
