// put.io sync against a fake put.io: file names, folders, paging, what counts as
// played, dates, and not undoing an episode unchecked by hand. No network needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

process.env.TVT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tvt-putio-"));
const putio = require("../server/putio");
const { db } = require("../server/db");
const { sameTitle, resolveShow } = require("../server/importer");

test("file names → show, season, episodes", () => {
  const p = (name, ...folders) => {
    const r = putio.parseName(name, folders);
    return r && [r.title, r.year ?? null, r.season, r.episodes.join(",")];
  };
  const cases = [
    [["Severance.S02E05.1080p.WEB.h264-GRP.mkv"], ["Severance", null, 2, "5"]],
    [["Shogun.2024.S01E03.2160p.mkv"], ["Shogun", 2024, 1, "3"]],
    [["Doctor Who (2005) - S01E01 - Rose.mp4"], ["Doctor Who", 2005, 1, "1"]],
    [["1923.S01E02.720p.mkv"], ["1923", null, 1, "2"]],
    [["The.100.S03E07.mkv"], ["The 100", null, 3, "7"]],
    [["[Grp] Some Show - s01e04.mkv"], ["Some Show", null, 1, "4"]],
    [["www.Site.org - Slow.Horses.S04E01.mkv"], ["Slow Horses", null, 4, "1"]],
    [["The Wire 1x02 The Detail.avi"], ["The Wire", null, 1, "2"]],
    [["The Wire Season 1 Episode 12.avi"], ["The Wire", null, 1, "12"]],
    [["Lost.S06E17E18.mkv"], ["Lost", null, 6, "17,18"]],
    [["Lost.S06E17-E18.mkv"], ["Lost", null, 6, "17,18"]],
    [["Lost.S01E01-02.mkv"], ["Lost", null, 1, "1,2"]],
    [["Lost.S01E01-720p.mkv"], ["Lost", null, 1, "1"]],
    [["S01E02.mkv", "Season 1", "Andor"], ["Andor", null, 1, "2"]],
    [["S01E02 - Title.mkv", "Andor.S01.1080p.WEB"], ["Andor", null, 1, "2"]],
    [["Inception.2010.1080p.mkv"], null],
    [["Movie.1920x1080.mkv"], null],
    [["sample-severance.s02e05.mkv"], null],
    [["Doctor.Who.S00E05.mkv"], null],
    [["S01E02.mkv"], null],
  ];
  for (const [args, want] of cases) assert.deepEqual(p(...args), want, args[0]);
});

test("titles match without punctuation, not by likeness", () => {
  assert.ok(sameTitle("Greys Anatomy", "Grey's Anatomy"));
  assert.ok(sameTitle("Marvels Agents of S H I E L D", "Marvel's Agents of S.H.I.E.L.D."));
  assert.equal(sameTitle("Dark", "Dark Shadows"), false);
  assert.equal(sameTitle("", ""), false);
});

test("a season's name or another official title finds the show; a lookalike doesn't", async (t) => {
  const tmdb = require("../server/tmdb");
  t.mock.method(tmdb, "search", async () => ({ results: [{ id: 7, name: "Spin-off" }, { id: 8, name: "Harry Potter" }] }));
  t.mock.method(tmdb, "showDetails", async (id) => ({ seasons: id === 8 ? [{ name: "Harry Potter and the Philosopher's Stone" }] : [{ name: "Season 1" }] }));
  t.mock.method(tmdb, "altTitles", async (id) => ({ results: id === 8 ? [{ title: "Harry Potter (HBO)" }, { title: "HP" }] : [{ title: "HP" }] }));
  const find = (title, aliases = true) => resolveShow({ title, exact_title: true, aliases });
  assert.equal(await find("harry potter and the philosophers stone"), 8);
  assert.equal(await find("Harry Potter HBO"), 8);
  assert.equal(await find("Harry Potter Wizards"), null);
  assert.equal(await find("HP"), null, "a title two shows share is skipped");
  assert.equal(await find("harry potter and the philosophers stone", false), null, "a Netflix movie title isn't matched to a season");
});

test("connect, sync, sync again, disconnect", async (t) => {
  t.mock.method(require("../server/tmdb"), "search", async () => ({ results: [] }));
  const video = (id, name, start_from, first_accessed_at = null) => ({ id, name, file_type: "VIDEO", start_from, first_accessed_at });
  const folder = (id, name, folder_type = "REGULAR") => ({ id, name, file_type: "FOLDER", folder_type });
  const tree = {
    0: [folder(10, "Andor"), folder(-2, "Shared", "SHARED_ROOT"),
      video(1, "Severance.S01E01.mkv", 1, "2026-11-02T20:00:00"), video(2, "Severance.S01E02.mkv", 1200),
      video(3, "Severance.S01E03.mkv", 0), video(4, "Heat.1995.mkv", 1)],
    10: [folder(11, "Season 1")],
    11: [video(5, "S01E01.mkv", 1), video(6, "S01E02.mkv", 1)],
  };
  const prefs = { played_threshold_percent: 90, start_from: true };
  const calls = [];
  const fake = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    calls.push(`${req.method} ${u.pathname}${u.searchParams.has("parent_id") ? " " + u.searchParams.get("parent_id") : ""}`);
    const json = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== "Token tok-1") return json(401, { status: "ERROR" });
    if (u.pathname === "/account/info") return json(200, { info: { username: "sam" } });
    if (u.pathname === "/account/settings") return json(200, { settings: prefs });
    if (u.pathname === "/files/list") { // one file per page in folder 11, to exercise the cursor
      const id = u.searchParams.get("parent_id"), files = tree[id];
      return json(200, id === "11" ? { files: files.slice(0, 1), cursor: "c1" } : { files, cursor: null });
    }
    if (u.pathname === "/files/list/continue") {
      let body = "";
      req.on("data", (c) => (body += c));
      return req.on("end", () => { assert.equal(body, "cursor=c1"); json(200, { files: tree[11].slice(1), cursor: null }); });
    }
    json(404, {});
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  t.after(() => fake.close());

  db.prepare("INSERT INTO shows (id, name, first_air_date) VALUES (95396, 'Severance', '2022-02-17')").run();
  const arrived = [];
  const play = (s, e) => putio.playUrl(95396, s, e);
  let imported = [], answer = () => ({ ok: true });
  putio.start({ base: `http://127.0.0.1:${fake.address().port}`, onFiles: (a) => arrived.push(a), importRows: async (rows) => {
    imported.push(...rows);
    const results = rows.map(answer);
    return { added: 0, episodes_marked: rows.reduce((n, r) => n + r.episodes.length, 0), failed: results.filter((r) => !r.ok).length, results };
  } });
  const sync = async () => { imported = []; await putio.syncNow(); return imported.flatMap((r) => r.episodes.map((e) => `${r.title} ${e.season}x${e.episode}`)); };

  await assert.rejects(putio.connect({ token: " " }), /Paste your put.io/);
  await assert.rejects(putio.connect({ token: "nope" }), /didn't accept the token/);
  assert.equal(putio.status().connected, false);

  answer = (r) => (r.title === "Andor" ? { ok: true, episodes_unmatched: 1 } : { ok: true });
  const st = await putio.connect({ token: "tok-1" });
  assert.equal(st.user, "sam");
  assert.equal(JSON.stringify(st).includes("tok-1"), false, "the token never leaves the server");
  await new Promise((r) => setTimeout(r, 800)); // connecting starts the first check by itself
  assert.equal(putio.status().running, false);

  // played only; half-watched, unplayed and movies left out; a followed show by its id
  assert.deepEqual(imported.map((r) => [r.title, r.tmdb_id, r.exact_title]), [["Severance", 95396, true], ["Andor", undefined, true]]);
  assert.deepEqual(imported[0].episodes, [{ season: 1, episode: 1, watched_at: "2026-11-02T20:00:00.000Z" }]);
  assert.deepEqual(imported[1].episodes, [{ season: 1, episode: 1 }, { season: 1, episode: 2 }], "no date known: none invented");
  assert.ok(!calls.includes("GET /files/list -2"), "friends' files aren't read");

  // Andor wasn't placed, so it's tried again; Severance 1x1 is done and never sent twice
  answer = () => ({ ok: true });
  assert.deepEqual(await sync(), ["Andor 1x1", "Andor 1x2"]);
  assert.deepEqual(await sync(), []);

  // finishing an episode: dated to now
  tree[0][3].start_from = 1;
  const t0 = Date.now();
  assert.deepEqual(await sync(), ["Severance 1x2"]);
  assert.ok(Math.abs(Date.parse(imported[0].episodes[0].watched_at) - t0) < 5000);

  // "any progress counts" in put.io's settings, and put.io told not to remember
  prefs.played_threshold_percent = 0; prefs.start_from = false; tree[0][4].start_from = 300;
  assert.deepEqual(await sync(), ["Severance 1x3"]);
  assert.equal(putio.status().remembers, false);

  // unknown titles are named, not guessed
  answer = () => ({ ok: false, error: "not found on TMDB" });
  tree[0].push(video(7, "Obscure.Thing.S01E01.mkv", 1));
  await sync();
  assert.deepEqual(putio.status().last_result.skipped, ["Obscure Thing"]);

  // what's there to play: every episode, played or not; only later arrivals are announced
  assert.equal(play(1, 2), "https://app.put.io/files/2?autostart=1");
  assert.equal(play(1, 4), null);
  assert.deepEqual(arrived, [[]], "nothing is announced at the first check, or when nothing changed");
  tree[0].push({ ...video(20, "Severance.S01E04.720p.mkv", 0), size: 5 }, { ...video(21, "Severance.S01E04.1080p.mkv", 0), size: 9 });
  await sync();
  assert.deepEqual(arrived.pop(), [{ show_id: 95396, season_number: 1, episode_number: 4 }]);
  assert.equal(play(1, 4), "https://app.put.io/files/21?autostart=1", "the larger copy");
  tree[0].find((f) => f.id === 20).start_from = 600;
  await sync();
  assert.deepEqual(arrived.pop(), [], "another copy isn't a new episode");
  assert.equal(play(1, 4), "https://app.put.io/files/20?autostart=1", "the copy already started");
  tree[0] = tree[0].filter((f) => f.id !== 20 && f.id !== 21);
  await sync();
  assert.equal(play(1, 4), null, "deleted files drop out");

  assert.ok(calls.every((c) => c.startsWith("GET ") || c === "POST /files/list/continue"), "put.io is only read");
  assert.equal(putio.disconnect().connected, false);
  assert.equal(play(1, 2), null);
});
