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
const { recommendations, diversify, isVersion, comingSoon, weeklyPicks, wellTravelled } = require("../server/recommend");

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

test("themes and networks teach more than genre alone", () => {
  const kept = [...times(30, { ...f(DRAMA), k: [1], w: [10] }), ...times(30, f(DRAMA))];
  const m = model(kept, times(60, { ...f(DRAMA), k: [2], w: [20] }));
  const liked = taste.tasteScore(m, { ...f(DRAMA), k: [1], w: [10] }), disliked = taste.tasteScore(m, { ...f(DRAMA), k: [2], w: [20] });
  assert.ok(liked > 1 && disliked < -1, `${liked} ${disliked}`);
});

test("passing on a show hides its namesakes, and what you pass on stays out", async (t) => {
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  const cand = (id, name, genre) => ({ id, name, poster_path: "/p", genre_ids: [genre], original_language: "en", first_air_date: "2021-01-01", vote_average: 8, vote_count: 900 });
  const theme = (id) => (id === 900 ? 7 : 8);
  global.fetch = async (u) => {
    u = String(u);
    const detail = u.match(/\/tv\/(\d+)\?/);
    const body = detail
      ? { keywords: { results: [{ id: theme(Number(detail[1])), name: "x" }] }, networks: [], created_by: [] }
      : { results: /discover/.test(u) ? [cand(900, "Good One", DRAMA), cand(901, "Bad One", COMEDY), cand(902, "Shameless!", DRAMA)] : [] };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const id0 = 5000;
  for (let i = 0; i < 60; i++) {
    stmt.dismissShow.run({ show_id: id0 + i, name: i ? `Passed ${i}` : "Shameless", poster: null });
    db.prepare("UPDATE dismissed_shows SET features = ? WHERE show_id = ?").run(JSON.stringify(f(COMEDY)), id0 + i);
    db.prepare("INSERT INTO show_facts VALUES (?, ?, 0)").run(id0 + i, JSON.stringify({ k: [8] }));
  }
  db.prepare("DELETE FROM tmdb_cache").run();
  require("../server/tmdb").clearMemory();
  stmt.upsertShow.run({ id: 1, name: "Top Boy", overview: "", poster_path: "/p", backdrop_path: null,
    first_air_date: "2020-01-01", status: "Ended", following: 1, list_status: "following" });
  stmt.markWatchedAt.run({ show_id: 1, season_number: 1, episode_number: 1, watched_at: "2024-01-01 20:00:00" });
  db.prepare("UPDATE shows SET genres = '[\"Drama\"]' WHERE id = 1").run();
  const names = (await recommendations({ version: 99 })).map((r) => r.name);
  assert.ok(names.includes("Good One"), names.join());
  assert.ok(!names.includes("Bad One") && !names.includes("Shameless!"), names.join());
});

test("a rating overrules status and episode count", () => {
  const weigh = (status, n, rating) => {
    db.exec("DELETE FROM watched_episodes; DELETE FROM shows; DELETE FROM dismissed_shows;");
    stmt.upsertShow.run({ id: 1, name: "S", overview: "", poster_path: null, backdrop_path: null, first_air_date: "2020-01-01", status: "Ended", following: 0, list_status: status });
    for (let e = 1; e <= n; e++) stmt.markWatchedAt.run({ show_id: 1, season_number: 1, episode_number: e, watched_at: "2024-01-01 20:00:00" });
    db.prepare("UPDATE shows SET rating = ? WHERE id = 1").run(rating);
    const m = taste.buildModel();
    return m.nPos - m.nNeg;
  };
  assert.ok(weigh("archived", 60, 1) < -1, "finished it, didn't like it");
  assert.ok(weigh("following", 60, 3) > weigh("following", 60, 2));
  assert.ok(weigh("archived", 3, 4) > weigh("following", 60, 3), "an all-time favorite counts most");
  assert.ok(weigh("dropped", 10, null) < 0 && weigh("dropped", 10, 2) > 0);
});
test("other versions of a show you loved, and low scores near a favorite", async (t) => {
  assert.ok(isVersion("Love Is Blind", "Love Is Blind: Sweden") && isVersion("Love Is Blind", "Love Is Blind, Habibi") && isVersion("The Office", "The Office"));
  assert.ok(!isVersion("Dark", "Dark Matter") && !isVersion("Dark", "Darkwing Duck"));

  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  const REALITY = 10764;
  const cand = (id, name, va, vc) => ({ id, name, poster_path: "/p", genre_ids: [REALITY], original_language: "en", first_air_date: "2021-01-01", vote_average: va, vote_count: vc });
  global.fetch = async (u) => {
    u = String(u);
    const results = /search\/tv/.test(u) ? [cand(701, "Blind Date: Sweden", 5.1, 4), cand(702, "Blind Date: Passed", 7, 90), cand(703, "Blind Dates of Doom", 9, 900)]
      : /tv\/700\/recommendations/.test(u) && !/page=2/.test(u) ? [cand(704, "Low Scorer", 6, 20), cand(705, "Awful", 4, 900)] : [];
    return new Response(JSON.stringify({ results }), { status: 200 });
  };
  const run = async (rating, version) => {
    db.exec("DELETE FROM watched_episodes; DELETE FROM shows; DELETE FROM dismissed_shows; DELETE FROM tmdb_cache;");
    require("../server/tmdb").clearMemory();
    stmt.dismissShow.run({ show_id: 702, name: "Blind Date: Passed", poster: null });
    stmt.upsertShow.run({ id: 700, name: "Blind Date", overview: "", poster_path: "/p", backdrop_path: null, first_air_date: "2020-01-01", status: "Ended", following: 1, list_status: "following" });
    stmt.markWatchedAt.run({ show_id: 700, season_number: 1, episode_number: 1, watched_at: "2024-01-01 20:00:00" });
    db.prepare("UPDATE shows SET genres = '[\"Reality\"]', rating = ? WHERE id = 700").run(rating);
    return (await recommendations({ version })).map((r) => r.name).sort();
  };
  assert.deepEqual(await run(4, 201), ["Blind Date: Sweden", "Low Scorer"]);
  assert.deepEqual(await run(3, 202), ["Blind Date: Sweden"]);
  assert.deepEqual(await run(2, 203), []);
});
test("no filler: after many passes, a show you'd dislike isn't offered to fill the list", async (t) => {
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  db.exec("DELETE FROM watched_episodes; DELETE FROM shows; DELETE FROM dismissed_shows; DELETE FROM tmdb_cache; DELETE FROM show_facts;");
  require("../server/tmdb").clearMemory();
  for (let i = 0; i < 60; i++) {
    stmt.dismissShow.run({ show_id: 6000 + i, name: `Passed ${i}`, poster: null });
    db.prepare("UPDATE dismissed_shows SET features = ? WHERE show_id = ?").run(JSON.stringify(f(COMEDY)), 6000 + i);
  }
  for (let i = 1; i <= 8; i++) {
    stmt.upsertShow.run({ id: i, name: `Kept ${i}`, overview: "", poster_path: "/p", backdrop_path: null, first_air_date: "2020-01-01", status: "Ended", following: 1, list_status: "following" });
    stmt.markWatchedAt.run({ show_id: i, season_number: 1, episode_number: 1, watched_at: "2024-01-01 20:00:00" });
    db.prepare("UPDATE shows SET genres = '[\"Drama\"]', original_language = 'en', rating = 3 WHERE id = ?").run(i);
  }
  const cand = (id, genre) => ({ id, name: `Cand ${id}`, poster_path: "/p", genre_ids: [genre], original_language: "en", first_air_date: "2021-01-01", vote_average: 8, vote_count: 900 });
  global.fetch = async (u) => new Response(JSON.stringify({ results: /recommendations/.test(String(u)) ? [cand(801, DRAMA), cand(802, COMEDY), cand(803, COMEDY)] : [] }), { status: 200 });
  assert.deepEqual((await recommendations({ version: 301 })).map((r) => r.id), [801]);

  // not out yet: new and future premieres you'd like
  const day = (n) => new Date(Date.now() + n * 86400_000).toLocaleDateString("en-CA");
  const soon = (id, genre, n, more) => ({ ...cand(id, genre), vote_average: 0, vote_count: 0, popularity: 40, first_air_date: day(n), ...more });
  const facts = { keywords: { results: [{ id: 5, name: "heist" }] }, networks: [], created_by: [] };
  for (let i = 1; i <= 8; i++) db.prepare("INSERT OR REPLACE INTO show_facts VALUES (?, ?, 0)").run(i, JSON.stringify({ k: [5], names: { "k:5": "heist" } }));
  global.fetch = async (u) => new Response(JSON.stringify(/\/tv\/8\d\d\?/.test(String(u)) ? (/\/tv\/813/.test(String(u)) ? {} : facts) : { results: [soon(811, DRAMA, 60), soon(812, DRAMA, 20), soon(813, COMEDY, 30), soon(814, DRAMA, -5), soon(815, DRAMA, -300), soon(816, DRAMA, 9, { popularity: 1 }), soon(817, DRAMA, 9, { original_language: "xx" })] }), { status: 200 });
  const list = await comingSoon({ version: 1 });
  assert.deepEqual(list.map((r) => r.id).sort(), [811, 812, 814]);
  assert.equal(list[0].because_label, "Theme · Heist");
});
test("weekly picks stay put: passing on one brings no replacement", async (t) => {
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  db.exec("DELETE FROM tmdb_cache; DELETE FROM show_facts;");
  require("../server/tmdb").clearMemory();
  const cand = (id) => ({ id, name: `Pick ${id}`, poster_path: "/p", genre_ids: [DRAMA], original_language: "en", first_air_date: "2021-01-01", vote_average: 8, vote_count: 900 });
  global.fetch = async (u) => new Response(JSON.stringify({ results: /recommendations/.test(String(u)) ? Array.from({ length: 15 }, (_, i) => cand(900 + i)) : [] }), { status: 200 });
  assert.equal(wellTravelled(), false);
  const first = await weeklyPicks({ version: 401 });
  assert.equal(first.length, 6);
  stmt.dismissShow.run({ show_id: first[0].id, name: first[0].name, poster: null });
  assert.deepEqual((await weeklyPicks({ version: 402 })).map((r) => r.id), first.slice(1).map((r) => r.id));
});
