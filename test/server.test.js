// Smoke + contract tests. No network, no API key: the server runs against an
// empty temp database and every test only exercises local behaviour.
//   npm test
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tvt-test-"));
process.env.TVT_DATA_DIR = dir;
process.env.TMDB_API_KEY = "";

const { start, server } = require("../server");
let base;

before(async () => {
  const port = await start({ port: 0 });
  base = `http://127.0.0.1:${port}`;
});
after(() => {
  server.close();
  // Windows keeps the open SQLite file locked until the process exits: leave it to the OS temp cleanup
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  setImmediate(() => process.exit(0)); // background sync timers
});

const get = (p, opts) => fetch(base + p, opts);
const post = (p, body, headers = { "Content-Type": "application/json" }) =>
  fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) });

test("serves the app shell", async () => {
  const r = await get("/");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<title>TV Tracker<\/title>/);
});

test("empty library endpoints answer", async () => {
  for (const p of ["/api/library", "/api/up-next", "/api/history", "/api/dismissed"]) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.ok(Array.isArray(await r.json()), p);
  }
  const stats = await (await get("/api/stats")).json();
  assert.equal(typeof stats, "object");
});

test("settings report a missing key", async () => {
  const st = await (await get("/api/settings")).json();
  assert.equal(st.has_key, false);
});

test("rejects cross-site writes (no JSON content type)", async () => {
  const r = await post("/api/settings", { region: "FR" }, { "Content-Type": "text/plain" });
  assert.equal(r.status, 415);
});

test("rejects foreign Host headers (DNS rebinding)", async () => {
  const http = require("node:http");
  const status = await new Promise((resolve, reject) => {
    const req = http.get(base + "/api/library", { headers: { Host: "evil.example" } }, (res) => resolve(res.statusCode));
    req.on("error", reject);
  });
  assert.equal(status, 403);
});

test("blocks path traversal", async () => {
  for (const p of ["/..%2f..%2fpackage.json", "/%2e%2e/package.json", "/fonts/..%2f..%2fserver%2fdb.js"]) {
    const r = await get(p);
    assert.ok([403, 404].includes(r.status), `${p} → ${r.status}`);
    assert.doesNotMatch(await r.text(), /devDependencies|DatabaseSync/);
  }
});

test("malformed URLs get a 400 and never crash the server", async () => {
  for (const p of ["/%E0", "/api/shows/%E0"]) assert.equal((await get(p)).status, 400, p);
  assert.equal((await get("/api/library")).status, 200);
});

test("validates status values", async () => {
  const r = await post("/api/shows/1399/status", { status: "bogus" });
  assert.equal(r.status, 400);
});

test("restoring keeps removed shows neutral and real passes as passes", async () => {
  const { db } = require("../server/db");
  const dismissed = [
    { show_id: 990001, name: "Removed", poster: null, features: "{}" },
    { show_id: 990002, name: "Passed", poster: null, features: '{"g":[35],"l":"en"}' },
    { show_id: 990003, name: "Garbage", poster: null, features: "not json" },
  ];
  assert.equal((await post("/api/restore", { app: "tv-tracker", shows: [], dismissed })).status, 200);
  const saved = db.prepare("SELECT features FROM dismissed_shows WHERE show_id >= 990001 ORDER BY show_id").all().map((r) => r.features);
  assert.deepEqual(saved, ["{}", '{"g":[35],"l":"en"}', null]);
  const backup = await (await get("/api/backup")).json();
  assert.equal(backup.dismissed.find((d) => d.show_id === 990001).features, "{}");
  db.exec("DELETE FROM dismissed_shows WHERE show_id >= 990001");
});

test("backup round-trips", async () => {
  const backup = await (await get("/api/backup")).json();
  assert.ok(Array.isArray(backup.shows));
  const r = await post("/api/restore", backup);
  assert.equal(r.status, 200);
});

test("taste model prefers what you keep", () => {
  const taste = require("../server/taste");
  const model = { pos: new Map(), neg: new Map(), nPos: 0, nNeg: 0 };
  const kept = { g: [18], l: "en", y: 2022, va: 8.4, vc: 3000 };
  const passed = { g: [10762], l: "en", y: 1996, va: 6.1, vc: 40 };
  for (let i = 0; i < 10; i++) {
    for (const t of taste.tokens(kept)) model.pos.set(t, (model.pos.get(t) || 0) + 1);
    for (const t of taste.tokens(passed)) model.neg.set(t, (model.neg.get(t) || 0) + 1);
    model.nPos++; model.nNeg++;
  }
  assert.ok(taste.tasteScore(model, kept) > 0);
  assert.ok(taste.tasteScore(model, passed) < 0);
});

test("removing a show hides it from recommendations; ?hide=0 doesn't", async () => {
  const { db } = require("../server/db");
  const add = db.prepare(`INSERT INTO shows (id, name, following, list_status) VALUES (?, ?, 1, 'following')`);
  add.run(900001, "Removed Show");
  add.run(900002, "Undone Follow");
  assert.equal((await fetch(base + "/api/shows/900001", { method: "DELETE", headers: { "Content-Type": "application/json" } })).status, 200);
  assert.equal((await fetch(base + "/api/shows/900002?hide=0", { method: "DELETE", headers: { "Content-Type": "application/json" } })).status, 200);
  const hidden = (await (await get("/api/dismissed")).json()).map((d) => d.id);
  assert.ok(hidden.includes(900001));
  assert.ok(!hidden.includes(900002));
  const lib = (await (await get("/api/library")).json()).map((s) => s.id);
  assert.ok(!lib.includes(900001) && !lib.includes(900002));
  // hidden-by-removal must not count as a "pass" in the taste model
  const f = db.prepare(`SELECT features FROM dismissed_shows WHERE show_id = 900001`).get();
  assert.equal(f.features, "{}");
});

test("ratings: set, clear, validate, and survive a backup", async () => {
  const { db } = require("../server/db");
  const show = { id: 990100, name: "Rated", poster_path: null, backdrop_path: null, first_air_date: "2020-01-01", status: "Ended", list_status: "archived", rating: 3 };
  assert.equal((await post("/api/restore", { app: "tv-tracker", shows: [show] })).status, 200);
  const saved = async () => (await (await get("/api/backup")).json()).shows.find((s) => s.id === show.id).rating;
  assert.equal(await saved(), 3);
  const r = await (await post("/api/shows/990100/rating", { rating: 1 })).json();
  assert.equal(r.library.rating, 1);
  await post("/api/restore", { app: "tv-tracker", shows: [show] });
  assert.equal(await saved(), 1, "a restore doesn't overwrite a newer rating");
  assert.equal((await post("/api/shows/990100/rating", { rating: 7 })).status, 400);
  assert.equal((await post("/api/shows/990101/rating", { rating: 2 })).status, 404);
  assert.equal((await post("/api/shows/990100/rating", { rating: 4 })).status, 200);
  assert.equal(await saved(), 4);
  await post("/api/shows/990100/rating", { rating: null });
  await post("/api/restore", { app: "tv-tracker", shows: [{ ...show, rating: 4 }] });
  assert.equal(await saved(), 4, "a favorite survives a restore");
  await post("/api/shows/990100/rating", { rating: null });
  assert.equal(await saved(), null);
  db.exec("DELETE FROM shows WHERE id = 990100");
});

test("year in review counts viewings, not imports", async () => {
  const { db, stmt } = require("../server/db");
  const id = 990200;
  stmt.upsertShow.run({ id, name: "Yearly", overview: "", poster_path: null, backdrop_path: null, first_air_date: "2019-01-01", status: "Ended", following: 1, list_status: "following" });
  let ep = 0;
  const mark = (at, n = 1) => { for (let i = 0; i < n; i++) stmt.markWatchedAt.run({ show_id: id, season_number: 1, episode_number: ++ep, watched_at: at }); };
  mark("2019-03-10 12:00:00", 8); // a dated import without times: a real binge
  mark("2019-05-04 15:01:07"); mark("2019-05-04 15:40:11");
  mark("2019-06-15 15:22:33", 35); mark("2019-06-15 15:23:10", 5); // catching up: the small batch doesn't count either
  mark("2019-08-20 15:22:33", 7); // a season checked off at once, on an otherwise quiet day
  for (let i = 0; i < 60; i++) mark(`2019-07-15 15:${String(i).padStart(2, "0")}:09`); // 30 hours in one day
  const y = await (await get("/api/year?y=2019")).json();
  assert.deepEqual([y.episodes, y.minutes, y.shows, y.not_counted, y.best_month], [10, 300, 1, 107, 3]);
  assert.deepEqual([y.binge.day, y.binge.episodes], ["2019-03-10", 8]);
  assert.ok(y.years.includes(2019));
  assert.equal((await (await get("/api/year?y=1999")).json()).episodes, 0);
  assert.equal((await get("/api/year?y=abc")).status, 400);
  db.exec(`DELETE FROM watched_episodes WHERE show_id = ${id}; DELETE FROM shows WHERE id = ${id}`);
});
