// Play links: only for services you have, that carry the show here, with sane IDs. Wikidata is faked.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.TVT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tvt-streaming-"));
const asked = [];
let down = false;
const realFetch = global.fetch;
const row = (t, p, v) => ({ t: { value: String(t) }, p: { value: `http://www.wikidata.org/prop/direct/${p}` }, v: { value: v } });
global.fetch = async (u, o) => {
  const url = new URL(String(u));
  if (url.hostname === "127.0.0.1") return realFetch(u, o);
  if (url.hostname !== "query.wikidata.org") return new Response("{}", { status: 404 });
  asked.push(url.searchParams.get("query").match(/"\d+"/g).join());
  if (down) return new Response("busy", { status: 429 });
  return new Response(JSON.stringify({ results: { bindings: [
    row(1, "P1874", "111"), row(1, "P6467", "abc-1"), row(2, "P1874", '"><script>'),
    row(3, "P8055", "B0ASIN"), row(3, "P14440", "0PRIME"),
  ] } }), { status: 200 });
};
const { start, server } = require("../server");
const { db } = require("../server/db");
const streaming = require("../server/streaming");
after(() => { server.close(); setImmediate(() => process.exit(0)); });

test("streaming services: pick, look up, play", async () => {
  const add = db.prepare("INSERT INTO shows (id, name, list_status, providers, synced_at) VALUES (?, ?, ?, ?, ?)");
  const ep = db.prepare("INSERT INTO episodes (show_id, season_number, episode_number, name, air_date) VALUES (?, 1, 1, 'Pilot', '2025-01-01')");
  const on = (...names) => JSON.stringify({ link: null, list: names.map((name) => ({ name })) });
  for (const [id, status, where] of [[1, "following", on("Hulu", "Netflix")], [2, "following", on("Netflix")],
    [3, "following", on("Netflix Amazon Channel", "Amazon Prime Video")], [4, "archived", on("Netflix")]]) {
    add.run(id, `Show ${id}`, status, where, Date.now());
    ep.run(id);
  }
  const base = `http://127.0.0.1:${await start({ port: 0 })}`;
  const plays = async () => Object.fromEntries((await (await realFetch(base + "/api/up-next")).json()).map((e) => [e.show_id, e.play]));
  const pick = async (services) => {
    const r = await realFetch(base + "/api/streaming", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ services }) });
    await streaming.refresh();
    return r.json();
  };
  await streaming.refresh();
  assert.deepEqual(asked, [], "nothing is sent before you pick a service");
  assert.deepEqual(await plays(), { 1: null, 2: null, 3: null });

  const list = await pick(["netflix", "prime", "bogus"]);
  assert.deepEqual(list.filter((s) => s.on).map((s) => s.key), ["netflix", "prime"]);
  assert.deepEqual(asked, ['"1","2","3"'], "followed shows only, in one request");
  assert.deepEqual(await plays(), {
    1: { url: "https://www.netflix.com/title/111", on: "Netflix" }, // on Hulu too, but that isn't picked
    2: null, // an ID that isn't one is dropped
    3: { url: "https://www.primevideo.com/detail/0PRIME", on: "Prime Video" },
  });

  await pick(["hulu"]);
  assert.equal(asked.length, 1, "answers are kept");
  assert.deepEqual(await plays(), { 1: { url: "https://www.hulu.com/series/abc-1", on: "Hulu" }, 2: null, 3: null });

  // Wikidata busy: no error, and no hammering
  down = true;
  add.run(5, "Show 5", "following", on("Hulu"), Date.now());
  await streaming.refresh();
  await streaming.refresh();
  assert.deepEqual(asked.slice(1), ['"5"']);
  assert.equal((await realFetch(base + "/api/streaming", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 400);
});
