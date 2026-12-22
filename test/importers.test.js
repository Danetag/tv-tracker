// Netflix + Plex conversion: pure functions, no network or TMDB key needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.TVT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tvt-imp-"));
const netflix = require("../server/netflix");
const { csvRows, matchByTitle, onlyTried } = require("../server/importer");
const plex = require("../server/plex");

test("netflix titles: seasons, parts, limited series, the show's own numbering, movies", () => {
  const p = netflix.parseTitle;
  assert.deepEqual(p("The Crown: Season 2: Misadventure"), { show: "The Crown", season: 2, exact: true, episode: "Misadventure", strong: true });
  assert.equal(p("Star Wars: The Clone Wars: Season 7: Old Friends Not Forgotten").show, "Star Wars: The Clone Wars");
  assert.deepEqual(p("Stranger Things: Stranger Things 4: Chapter One: The Hellfire Club"),
    { show: "Stranger Things", season: 4, exact: true, episode: "Chapter One: The Hellfire Club", strong: true });
  assert.equal(p("Money Heist: Part 3: Episode 1").exact, false);
  assert.equal(p("The Queen's Gambit: Limited Series: Openings").season, 1);
  assert.equal(p("Glass Onion: A Knives Out Mystery").strong, false);
  assert.equal(p("The Irishman"), null);
});

test("netflix CSV: grouped by show, first watch kept, US and day-first dates", () => {
  const rows = csvRows(`Title,Date
"Dark: Season 1: Secrets","12/1/17"
"Dark: Season 1: Secrets","3/4/20"
"Dark: Season 1: Lies","12/2/17"
"Okja","6/30/17"`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "Dark");
  assert.deepEqual(rows[0].episodes.map((e) => [e.title, e.season, e.watched_at.slice(0, 10)]), [["Secrets", 1, "2017-12-01"], ["Lies", 1, "2017-12-02"]]);
  const eu = csvRows(`Title,Date\n"Dark: Season 1: Lies","25/12/2017"\n"Dark: Season 1: Secrets","01/02/2018"`);
  assert.deepEqual(eu[0].episodes.map((e) => e.watched_at.slice(0, 10)), ["2017-12-25", "2018-02-01"]);
});

test("netflix full export: needs a profile when there are several; skips trailers", () => {
  const csv = `Profile Name,Start Time,Duration,Attributes,Title,Supplemental Video Type
Ann,2021-10-02 20:00:00,00:55:00,,"Squid Game: Season 1: Red Light, Green Light",
Ann,2021-10-01 19:00:00,00:01:30,,"Squid Game: Season 1: Trailer",TRAILER
Bo,2022-01-01 20:00:00,00:40:00,,"Bluey: Season 1: Magic Xylophone",`;
  assert.throws(() => csvRows(csv), (e) => e.code === "NETFLIX_PROFILE" && e.profiles.join() === "Ann,Bo");
  const rows = csvRows(csv, { profile: "ann" });
  assert.deepEqual(rows.map((r) => [r.title, r.episodes.length]), [["Squid Game", 1]]);
  assert.equal(rows[0].episodes[0].watched_at, "2021-10-02T20:00:00.000Z");
});

test("episode title matching: exact, prefix, numbered titles only with a real season", () => {
  const aired = [
    { season_number: 1, episode_number: 1, name: "Episode 1" },
    { season_number: 2, episode_number: 1, name: "Episode 1" },
    { season_number: 2, episode_number: 2, name: "The Ambush (Part 1)" },
  ];
  assert.equal(matchByTitle(aired, "Episode 1", null, 2), null); // "Part 2: Episode 1" is ambiguous
  assert.equal(matchByTitle(aired, "Episode 1", 2).season_number, 2);
  assert.equal(matchByTitle(aired, "The Ambush", null).episode_number, 2);
  assert.equal(matchByTitle(aired, "Nope", 1), null);
});

test("plex history → one row per show, ids from Plex metadata, movies ignored", async () => {
  const at = (d) => Date.parse(d) / 1000;
  const rows = await plex.playsToRows([
    { type: "episode", grandparentKey: "/library/metadata/10", grandparentTitle: "Severance", parentIndex: 1, index: 2, title: "Half Loop", viewedAt: at("2022-02-21T21:00:00Z") },
    { type: "episode", grandparentKey: "/library/metadata/10", grandparentTitle: "Severance", parentIndex: 1, index: 1, title: "Good News About Hell", viewedAt: at("2022-02-20T21:00:00Z") },
    { type: "movie", title: "Inception", viewedAt: at("2020-01-01T00:00:00Z") },
  ], async () => ({ tmdb_id: 95396, title: "Severance", year: 2022 }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tmdb_id, 95396);
  assert.deepEqual(rows[0].episodes.map((e) => [e.season, e.episode, e.watched_at]),
    [[1, 2, "2022-02-21T21:00:00.000Z"], [1, 1, "2022-02-20T21:00:00.000Z"]]);
});

test("only tried: 1–2 episodes, long ago, of a show with more aired", () => {
  const now = Date.parse("2026-12-21T00:00:00Z"), old = new Date("2026-06-01T00:00:00Z"), recent = new Date("2026-12-10T00:00:00Z");
  const marks = (...ats) => new Map(ats.map((at, i) => [i, { at }]));
  assert.equal(onlyTried(marks(old), 10, now), true);
  assert.equal(onlyTried(marks(old, old), 10, now), true);
  assert.equal(onlyTried(marks(old, old, old), 10, now), false); // watched 3: kept
  assert.equal(onlyTried(marks(recent), 10, now), false); // might still be watching
  assert.equal(onlyTried(marks(old, old), 2, now), false); // finished a 2-episode show
});
