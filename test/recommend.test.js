// Recommendations: the taste model's calibration, plus the full pipeline against a fake TMDB.
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

process.env.TVT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tvt-rec-"));
process.env.TMDB_API_KEY = "test-key";
const { db, stmt } = require("../server/db");
const taste = require("../server/taste");
const { recommendations, diversify } = require("../server/recommend");

const COMEDY = 35, DRAMA = 18, SCIFI = 10765;
const f = (g, l = "en") => ({ g: [g], l, y: 2021, va: 7.8, vc: 900 });
const model = (kept, passed) => {
  const m = { pos: new Map(), neg: new Map(), nPos: kept.length, nNeg: passed.length };
  for (const [map, list] of [[m.pos, kept], [m.neg, passed]])
    for (const x of list) for (const t of taste.tokens(x)) map.set(t, (map.get(t) || 0) + 1);
  return m;
};
const times = (n, x) => Array(n).fill(x);
const library = [...times(200, f(DRAMA)), ...times(70, f(COMEDY)), ...times(20, f(SCIFI)), ...times(10, f(DRAMA, "ko"))];

test("a big library with no passes dislikes nothing", () => {
  const m = model(library, []);
  for (const x of [f(DRAMA), f(COMEDY), f(SCIFI), f(DRAMA, "ko"), f(DRAMA, "fr")])
    assert.ok(Math.abs(taste.tasteScore(m, x)) < 1e-9);
  assert.equal(taste.tasteScore(model([], []), f(DRAMA)), 0);
});

test("passes teach: many are decisive, one is gentle", () => {
  const many = model(library, times(20, f(COMEDY)));
  assert.ok(taste.tasteScore(many, f(COMEDY)) < -0.5);
  assert.ok(taste.tasteScore(many, f(DRAMA)) > 0);
  const one = taste.tasteScore(model(library, [f(DRAMA, "fr")]), f(DRAMA, "fr"));
  assert.ok(one < 0 && one > -1, `one pass on a French show: ${one}`);
});

test("diversify spreads sources without dropping anyone", () => {
  const ranked = [...times(6, "a"), "b", "c"].map((source, i) => ({ source, mix: source, score: 5 - i * 0.1, i }));
  const out = diversify(ranked, 8);
  assert.equal(out[0].i, 0);
  assert.deepEqual(out.slice(0, 4).map((x) => x.source).filter((s) => s !== "a").sort(), ["b", "c"]);
  assert.equal(new Set(out).size, 8);
});

test("offline is an error, not a cached empty list; reasons name the right shows", async (t) => {
  const show = (id, name) => stmt.upsertShow.run({ id, name, overview: "", poster_path: "/p", backdrop_path: null,
    first_air_date: "2020-01-01", status: "Ended", following: 1, list_status: "following" });
  show(1, "Top Boy");
  stmt.markWatchedAt.run({ show_id: 1, season_number: 1, episode_number: 1, watched_at: "2024-01-01 20:00:00" });
  show(2, "Not Started");
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });

  global.fetch = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(recommendations({ version: 1 }), /Can't reach TMDB/);

  const rec = (id) => ({ id, name: `Rec ${id}`, poster_path: "/p", genre_ids: [DRAMA], original_language: "en", first_air_date: "2021-01-01", vote_average: 8, vote_count: 900 });
  global.fetch = async (u) => {
    const seed = String(u).match(/tv\/(\d+)\/recommendations/)?.[1];
    return new Response(JSON.stringify({ results: seed && !/page=2/.test(u) ? [rec(100 + Number(seed))] : [] }), { status: 200 });
  };
  const byId = Object.fromEntries((await recommendations({ version: 1 })).map((r) => [r.id, r]));
  assert.equal(byId[101].because, "Top Boy");
  assert.equal(byId[102].because, null);
  assert.equal(byId[102].because_label, "Because you added Not Started");
});

test("how much you watched sets how much a show counts", () => {
  db.exec("DELETE FROM watched_episodes; DELETE FROM shows;");
  const add = (id, status, n) => {
    stmt.upsertShow.run({ id, name: `S${id}`, overview: "", poster_path: null, backdrop_path: null, first_air_date: "2020-01-01", status: "Ended", following: 0, list_status: status });
    for (let e = 1; e <= n; e++) stmt.markWatchedAt.run({ show_id: id, season_number: 1, episode_number: e, watched_at: "2024-01-01 20:00:00" });
  };
  const weigh = (status, n) => {
    db.exec("DELETE FROM watched_episodes; DELETE FROM shows;");
    add(1, status, n);
    const m = taste.buildModel();
    return status === "dropped" ? m.nNeg : m.nPos;
  };
  assert.ok(weigh("following", 1) < 0.5 && weigh("following", 30) === 1);
  assert.ok(weigh("dropped", 1) < weigh("dropped", 8), "a sampled pilot counts less than a real try");
  assert.ok(weigh("dropped", 60) < weigh("dropped", 8), "so does a show you watched for years");
});
