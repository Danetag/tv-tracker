// Play buttons for streaming services: finds a show's page on Netflix, HBO Max and so on.
//
// TMDB says which services carry a show in your country, but has no links. Wikidata has them:
// it stores each service's own ID for a show next to the show's TMDB ID. We ask only for the
// shows you follow, only once you've picked services in Settings, and keep the answers.
// Services don't publish episode links, so this opens the show's page. Whether you're
// signed in is between you and the service: nothing in your browser is looked at.
const { settings, db } = require("./db");

const DAY = 24 * 3600 * 1000;
const KEEP = 30 * DAY, KEEP_EMPTY = 7 * DAY; // look again sooner for shows without links
const BATCH = 100;

// props: Wikidata property → address, best first. on: the service's names in TMDB's
// "where to watch" list (not its channels inside Amazon or Apple).
const SERVICES = [
  { key: "netflix", name: "Netflix", on: /^netflix( standard with ads)?$/i, props: { P1874: "https://www.netflix.com/title/" } },
  { key: "hbo", name: "HBO Max", on: /^(hbo )?max$/i, props: { P8298: "https://play.hbomax.com/" } },
  { key: "apple", name: "Apple TV", on: /^apple tv( plus|\+)?$/i, props: { P9751: "https://tv.apple.com/show/" } },
  { key: "prime", name: "Prime Video", on: /^amazon prime video( with ads)?$/i,
    props: { P14462: "https://www.primevideo.com/detail/", P14440: "https://www.primevideo.com/detail/", P8055: "https://www.amazon.com/gp/video/detail/" } },
  { key: "disney", name: "Disney+", on: /^disney( plus|\+)$/i, props: { P13902: "https://www.disneyplus.com/browse/", P7596: "https://www.disneyplus.com/series/wp/" } },
  { key: "hulu", name: "Hulu", on: /^hulu$/i, props: { P6467: "https://www.hulu.com/series/" } },
];

let endpoint = "https://query.wikidata.org/sparql";
let onChange = () => {}; // injected: links were found, refresh Up next
let busy = null, retryAt = 0, timer = null, soon = null;

const json = (key, fallback) => { try { return JSON.parse(settings.get(key)) ?? fallback; } catch { return fallback; } };
let mine = null, links = null; // both read from settings once
const picked = () => (mine ??= json("streaming_services", []));
const known = () => (links ??= json("streaming_links", {})); // show id → { at, to: { service key: address } }

// The services on offer, with yours marked
const list = () => SERVICES.map(({ key, name }) => ({ key, name, on: picked().includes(key) }));

// Where to play a show: the first service in its "where to watch" list that you have
function playOn(showId, providers) {
  if (!picked().length) return null;
  const to = known()[showId]?.to;
  if (!to) return null;
  for (const p of providers || []) {
    const s = SERVICES.find((x) => x.on.test(p.name));
    if (s && to[s.key] && picked().includes(s.key)) return { url: to[s.key], on: s.name };
  }
  return null;
}

async function lookup(ids) {
  const props = SERVICES.flatMap((s) => Object.keys(s.props));
  const query = `SELECT ?t ?p ?v WHERE { VALUES ?t { ${ids.map((id) => `"${Number(id)}"`).join(" ")} } VALUES ?p { ${props.map((p) => "wdt:" + p).join(" ")} } ?s wdt:P4983 ?t . ?s ?p ?v }`;
  const res = await fetch(`${endpoint}?format=json&query=${encodeURIComponent(query)}`, {
    headers: { Accept: "application/sparql-results+json", "User-Agent": `TV-Tracker/${require("../package.json").version}` },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Wikidata answered with an error (${res.status})`);
  const found = {}; // show → property → id
  for (const r of (await res.json()).results.bindings) {
    const p = r.p.value.split("/").pop(), v = r.v.value;
    if (/^[\w.:/-]+$/.test(v) && !v.includes("..")) ((found[r.t.value] ??= {})[p] ??= []).push(v);
  }
  return Object.fromEntries(ids.map((id) => {
    const to = {};
    for (const s of SERVICES) {
      const p = Object.keys(s.props).find((x) => found[id]?.[x]);
      if (p) to[s.key] = s.props[p] + found[id][p].sort()[0];
    }
    return [id, to];
  }));
}

// Look up followed shows we have no recent answer for. Never throws: a Play button is a bonus.
function refresh() {
  if (busy || !picked().length || Date.now() < retryAt) return busy || Promise.resolve();
  const due = db.prepare("SELECT id FROM shows WHERE list_status = 'following'").all().map((r) => r.id).filter((id) => {
    const k = known()[id];
    return !k || Date.now() - k.at > (Object.keys(k.to).length ? KEEP : KEEP_EMPTY);
  });
  if (!due.length) return Promise.resolve();
  busy = (async () => {
    try {
      for (let i = 0; i < due.length; i += BATCH) {
        const part = await lookup(due.slice(i, i + BATCH));
        for (const id in part) known()[id] = { at: Date.now(), to: part[id] };
      }
    } catch {
      retryAt = Date.now() + 3600 * 1000; // Wikidata asks for patience when it's busy
    } finally {
      busy = null;
      settings.set("streaming_links", JSON.stringify(known()));
      onChange();
    }
  })();
  return busy;
}

async function choose(keys) {
  mine = SERVICES.map((s) => s.key).filter((k) => keys.includes(k));
  settings.set("streaming_services", JSON.stringify(mine));
  retryAt = 0;
  onChange();
  refresh();
  return list();
}

// A show was followed or changed: look it up shortly after
function later() {
  if (soon || !picked().length) return;
  soon = setTimeout(() => { soon = null; refresh(); }, 5000);
  soon.unref?.();
}

function start(deps) {
  if (deps.onChange) onChange = deps.onChange;
  if (deps.endpoint) endpoint = deps.endpoint; // tests
  timer ??= setInterval(refresh, 3600 * 1000);
  timer.unref?.();
  later();
}

module.exports = { start, list, choose, playOn, refresh, later };
