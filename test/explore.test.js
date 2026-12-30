// Explore shelves: languages you watch, enough votes, a mix of platforms, no repeats. TMDB is faked.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.TVT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tvt-explore-"));
process.env.TMDB_API_KEY = "test";
const realFetch = global.fetch;
const show = (id, more) => ({ id, name: `Show ${id}`, poster_path: "/p.jpg", genre_ids: [18], first_air_date: "2025-01-01", original_language: "en", vote_count: 500, vote_average: 8, ...more });
global.fetch = async (u, o) => {
  const url = new URL(String(u));
  if (url.hostname === "127.0.0.1") return realFetch(u, o);
  const net = url.searchParams.get("with_networks");
  const results = url.pathname.endsWith("/trending/tv/week") ? [show(1), show(2, { vote_count: 3 }), show(3, { original_language: "zh" }), show(4, { vote_average: 5 })]
    : net === "213" ? [show(1), show(10), show(11)] : net === "49" ? [show(20), show(21)] : [];
  return new Response(JSON.stringify({ results }), { status: 200 });
};
const { start, server } = require("../server");
const { db } = require("../server/db");
after(() => { server.close(); setImmediate(() => process.exit(0)); });

test("explore: your languages, voted-on shows, platforms taking turns", async () => {
  const add = db.prepare("INSERT INTO shows (id, name, original_language, list_status) VALUES (?, ?, 'en', 'following')");
  for (const id of [901, 902, 903]) add.run(id, `Mine ${id}`);
  const port = await start({ port: 0 });
  const e = await (await realFetch(`http://127.0.0.1:${port}/api/explore`)).json();
  assert.deepEqual(e.trending.map((s) => s.id), [1]);
  // Show 1 is already in the trending row, so it isn't repeated
  assert.deepEqual(e.popular.map((s) => [s.id, s.platform]), [[20, "HBO"], [10, "Netflix"], [21, "HBO"], [11, "Netflix"]]);
});
