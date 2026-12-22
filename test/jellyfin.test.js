// Jellyfin sync against a fake Jellyfin server: sign-in, paging, the incremental
// cursor, provider ids, and sign-out. No real Jellyfin or TMDB needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

process.env.TVT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tvt-jf-"));
const jellyfin = require("../server/jellyfin");

test("played episodes → one row per show, ids from the series, unknown dates left out", () => {
  const series = new Map([["s1", jellyfin.seriesIds({ Name: "Severance", ProductionYear: 2022, ProviderIds: { Tmdb: "95396", Tvdb: "371980", Imdb: "tt11280740" } })]]);
  const rows = jellyfin.playsToRows([
    { Type: "Episode", SeriesId: "s1", SeriesName: "Severance", ParentIndexNumber: 1, IndexNumber: 2, Name: "Half Loop", UserData: { LastPlayedDate: "2022-02-21T21:00:00.0000000Z" } },
    { Type: "Episode", SeriesId: "s1", SeriesName: "Severance", ParentIndexNumber: 1, IndexNumber: 1, UserData: { LastPlayedDate: "0001-01-01T00:00:00.0000000Z" } },
    { Type: "Episode", SeriesId: "s2", SeriesName: "Unknown Show", ParentIndexNumber: 3, IndexNumber: 4 },
    { Type: "Movie", Name: "Inception" },
  ], series);
  assert.equal(rows.length, 2);
  assert.deepEqual({ ...rows[0], episodes: undefined }, { title: "Severance", year: 2022, tmdb_id: 95396, tvdb_id: 371980, imdb_id: "tt11280740", source: "jellyfin", episodes: undefined });
  assert.deepEqual(rows[0].episodes, [
    { season: 1, episode: 2, title: "Half Loop", watched_at: "2022-02-21T21:00:00.000Z" },
    { season: 1, episode: 1 },
  ]);
  assert.deepEqual(rows[1], { title: "Unknown Show", source: "jellyfin", episodes: [{ season: 3, episode: 4 }] });
});

test("connect, sync, sync again (only new plays), disconnect", async (t) => {
  const plays = [ // newest first, as Jellyfin returns them for SortBy=DatePlayed&SortOrder=Descending
    { Id: "e3", Type: "Episode", SeriesId: "s1", SeriesName: "Severance", ParentIndexNumber: 1, IndexNumber: 3, UserData: { LastPlayedDate: "2026-12-20T21:00:00.0000000Z" } },
    { Id: "e2", Type: "Episode", SeriesId: "s1", SeriesName: "Severance", ParentIndexNumber: 1, IndexNumber: 2, UserData: { LastPlayedDate: "2026-12-19T21:00:00.0000000Z" } },
    { Id: "e1", Type: "Episode", SeriesId: "s2", SeriesName: "Slow Horses", ParentIndexNumber: 1, IndexNumber: 1, UserData: { LastPlayedDate: "2026-12-18T21:00:00.0000000Z" } },
  ];
  const calls = [];
  const fake = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const authz = req.headers.authorization || "";
    calls.push(`${req.method} ${u.pathname}`);
    const json = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(body ? JSON.stringify(body) : ""); };
    if (u.pathname === "/System/Info/Public") return json(200, { ServerName: "Den", Version: "10.10.0" });
    if (u.pathname === "/Users/AuthenticateByName") {
      let body = "";
      req.on("data", (c) => (body += c));
      return req.on("end", () => {
        const { Username, Pw } = JSON.parse(body);
        assert.match(authz, /^MediaBrowser Client="TV Tracker", .*DeviceId="/);
        if (Username !== "sam" || Pw !== "pw") return json(401);
        json(200, { AccessToken: "tok-1", User: { Id: "u1", Name: "sam" } });
      });
    }
    if (!authz.includes('Token="tok-1"')) return json(401);
    if (u.pathname === "/Sessions/Logout") return json(204);
    if (u.pathname === "/Users/u1/Items" && u.searchParams.get("Ids")) {
      const ids = u.searchParams.get("Ids").split(",");
      return json(200, { Items: [
        { Id: "s1", Name: "Severance", ProductionYear: 2022, ProviderIds: { Tmdb: "95396" } },
        { Id: "s2", Name: "Slow Horses", ProductionYear: 2022, ProviderIds: { Tvdb: "393378" } },
      ].filter((s) => ids.includes(s.Id)) });
    }
    if (u.pathname === "/Users/u1/Items") {
      assert.equal(u.searchParams.get("Filters"), "IsPlayed");
      assert.equal(u.searchParams.get("SortBy"), "DatePlayed");
      const start = Number(u.searchParams.get("StartIndex")), limit = Number(u.searchParams.get("Limit"));
      return json(200, { Items: plays.slice(start, start + limit), TotalRecordCount: plays.length });
    }
    json(404);
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  t.after(() => fake.close());
  const url = `http://127.0.0.1:${fake.address().port}/`;

  const imported = [];
  jellyfin.start({ importRows: async (rows) => { imported.push(...rows); return { added: 0, episodes_marked: rows.reduce((n, r) => n + r.episodes.length, 0), failed: 0 }; } });

  await assert.rejects(jellyfin.connect({ url, username: "sam", password: "nope" }), /Wrong username or password/);
  await assert.rejects(jellyfin.connect({ url: "192.168.1.20", username: "sam" }), /server address/);

  const st = await jellyfin.connect({ url, username: "sam", password: "pw" });
  assert.equal(st.connected, true);
  assert.equal(st.server, "Den");
  assert.equal(st.user, "sam");
  assert.equal(JSON.stringify(st).includes("tok-1"), false, "the token never leaves the server");

  await new Promise((r) => setTimeout(r, 700)); // connecting starts the first sync by itself
  assert.equal(jellyfin.status().running, false);
  assert.deepEqual(imported.map((r) => [r.title, r.tmdb_id, r.tvdb_id, r.episodes.length]), [["Severance", 95396, undefined, 2], ["Slow Horses", undefined, 393378, 1]]);
  assert.equal(jellyfin.status().last_result.episodes_marked, 3);

  // a new play arrives: the next sync only re-reads back to the last one seen
  imported.length = 0;
  plays.unshift({ Id: "e4", Type: "Episode", SeriesId: "s1", SeriesName: "Severance", ParentIndexNumber: 1, IndexNumber: 4, UserData: { LastPlayedDate: "2026-12-21T21:00:00.0000000Z" } });
  await jellyfin.syncNow();
  assert.deepEqual(imported.flatMap((r) => r.episodes.map((e) => e.episode)), [4, 3]);

  const off = await jellyfin.disconnect();
  assert.equal(off.connected, false);
  assert.ok(calls.includes("POST /Sessions/Logout"));
});
