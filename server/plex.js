// Plex: mark episodes watched automatically from your Plex Media Server's play history.
//
// We pull rather than receive webhooks: webhooks need Plex Pass and would mean
// opening this server to the network. Every 15 minutes (and on demand) we read
// /status/sessions/history/all since the last play we saw, look up each show's
// TMDB/TVDB/IMDb ids from its Plex metadata, and hand the plays to the importer.
//
// Sign-in uses Plex's PIN flow (the same one Plex's own apps use): the user approves
// TV Tracker on plex.tv, we receive a token, then pick one of their servers.
const crypto = require("crypto");
const { settings } = require("./db");

const PLEX_TV = "https://plex.tv/api/v2";
const EVERY = 15 * 60 * 1000;
const S = {
  token: "plex_token", url: "plex_url", name: "plex_server_name", account: "plex_account_id",
  cursor: "plex_cursor", last: "plex_last_sync", result: "plex_last_result", client: "plex_client_id",
};

let importRows = null; // injected: importer.importRows
let onChange = () => {}; // injected: tells open pages the status changed
let state = { running: false, error: null };
let timer = null;
const version = require("../package.json").version;

const clientId = () => {
  let id = settings.get(S.client);
  if (!id) settings.set(S.client, (id = crypto.randomUUID()));
  return id;
};
const headers = (token) => ({
  Accept: "application/json",
  "X-Plex-Product": "TV Tracker",
  "X-Plex-Version": version,
  "X-Plex-Client-Identifier": clientId(),
  "X-Plex-Platform": process.platform === "darwin" ? "macOS" : process.platform,
  ...(token ? { "X-Plex-Token": token } : {}),
});
const fail = (status, message) => Object.assign(new Error(message), { status });

async function plexFetch(url, { token, method = "GET", timeout = 15000 } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers: headers(token), signal: AbortSignal.timeout(timeout) });
  } catch (e) {
    throw fail(502, e.name === "TimeoutError" ? "Plex didn't answer in time. Check that the server is on." : "Can't reach Plex. Check that the server is on and the address is right.");
  }
  if (res.status === 401) throw fail(401, "Plex didn't accept the sign-in. Check the token, or sign in with Plex again.");
  if (res.status === 403) throw fail(403, "This Plex account can't read the server's play history (only the server owner can).");
  if (!res.ok) throw fail(502, `Plex answered with an error (${res.status}). Try again in a few minutes.`);
  return res.status === 204 ? {} : res.json();
}
const server = (path) => {
  const base = settings.get(S.url);
  if (!base) throw fail(400, "Plex isn't connected.");
  return plexFetch(base.replace(/\/+$/, "") + path, { token: settings.get(S.token) });
};

// ---- sign-in ----------------------------------------------------------------------

async function startPin() {
  const pin = await plexFetch(`${PLEX_TV}/pins?strong=true`, { method: "POST" });
  const q = new URLSearchParams({ clientID: clientId(), code: pin.code, "context[device][product]": "TV Tracker" });
  return { id: pin.id, url: `https://app.plex.tv/auth#?${q}` };
}

// Every server the account owns, with a connection that actually answers from here.
async function discover(token) {
  const list = await plexFetch(`${PLEX_TV}/resources?includeHttps=1&includeRelay=1`, { token });
  const servers = (Array.isArray(list) ? list : []).filter((r) => (r.provides || "").includes("server"));
  const out = [];
  await Promise.all(servers.map(async (r) => {
    // local first, then direct remote, then Plex's relay
    const conns = [...(r.connections || [])].sort((a, b) => (b.local - a.local) || (a.relay - b.relay));
    for (const c of conns) {
      try {
        await plexFetch(`${c.uri}/identity`, { token: r.accessToken || token, timeout: 4000 });
        out.push({ id: r.clientIdentifier, name: r.name, uri: c.uri, owned: !!r.owned, token: r.accessToken || token, local: !!c.local });
        return;
      } catch {}
    }
  }));
  return out.sort((a, b) => b.owned - a.owned || a.name.localeCompare(b.name));
}

let pending = null; // { token, servers } between sign-in and choosing a server
async function checkPin(id) {
  const pin = await plexFetch(`${PLEX_TV}/pins/${encodeURIComponent(id)}`);
  if (!pin.authToken) return { status: pin.expiresIn > 0 ? "waiting" : "expired" };
  const user = await plexFetch(`${PLEX_TV}/user`, { token: pin.authToken });
  const servers = await discover(pin.authToken);
  pending = { servers, userId: user.id };
  if (servers.length === 1) { await choose(servers[0].id); return { status: "connected", server: servers[0].name }; }
  return { status: "choose", servers: servers.map(({ id, name, owned, local }) => ({ id, name, owned, local })) };
}

async function choose(serverId) {
  const s = pending?.servers.find((x) => x.id === serverId);
  if (!s) throw fail(400, "Sign in to Plex again.");
  // the server owner is account 1 on their own server; a home/shared user is their plex.tv id
  save({ url: s.uri, token: s.token, name: s.name, account: s.owned ? 1 : pending.userId });
  pending = null;
  return status();
}

// Manual setup: server address + X-Plex-Token
async function connectManual({ url, token }) {
  url = String(url || "").trim().replace(/\/+$/, "");
  token = String(token || "").trim();
  if (!/^https?:\/\/[^\s/]+/i.test(url)) throw fail(400, "Enter the server address, like http://192.168.1.20:32400");
  if (!token) throw fail(400, "Enter your Plex token.");
  const id = await plexFetch(`${url}/identity`, { token, timeout: 6000 });
  const root = await plexFetch(`${url}/`, { token, timeout: 6000 }).catch(() => ({}));
  save({ url, token, name: root.MediaContainer?.friendlyName || id.MediaContainer?.machineIdentifier || "Plex", account: 1 });
  return status();
}

function save({ url, token, name, account }) {
  settings.set(S.url, url);
  settings.set(S.token, token);
  settings.set(S.name, name);
  settings.set(S.account, account);
  settings.set(S.cursor, null);
  settings.set(S.result, null);
  state.error = null;
  schedule();
  setTimeout(() => syncNow().catch(() => {}), 500);
}

function disconnect() {
  for (const k of [S.url, S.token, S.name, S.account, S.cursor, S.last, S.result]) settings.set(k, null);
  state.error = null;
  if (timer) { clearInterval(timer); timer = null; }
  return status();
}

// ---- sync -------------------------------------------------------------------------

const connected = () => !!(settings.get(S.url) && settings.get(S.token));

// Plex history items → importer rows, one per show, with each play's date.
async function playsToRows(items, lookup) {
  const shows = new Map();
  for (const it of items) {
    if (it.type !== "episode" || !it.viewedAt) continue;
    const key = it.grandparentKey || it.grandparentTitle;
    if (!key) continue;
    if (!shows.has(key)) shows.set(key, { key, title: it.grandparentTitle, episodes: [] });
    shows.get(key).episodes.push({
      ...(Number.isInteger(it.parentIndex) && Number.isInteger(it.index) ? { season: it.parentIndex, episode: it.index } : {}),
      ...(it.title ? { title: it.title } : {}),
      watched_at: new Date(it.viewedAt * 1000).toISOString(),
    });
  }
  const rows = [];
  for (const s of shows.values()) {
    const ids = s.key.startsWith("/library/metadata/") ? await lookup(s.key).catch(() => ({})) : {};
    rows.push({ ...ids, title: ids.title || s.title, ...(ids.year ? { year: ids.year } : {}), source: "plex", episodes: s.episodes });
  }
  return rows;
}

async function showIds(key) {
  const d = await server(`${key}?includeGuids=1`);
  const m = d.MediaContainer?.Metadata?.[0] || {};
  const ids = { title: m.title, year: m.year };
  for (const g of m.Guid || []) {
    const [kind, v] = String(g.id).split("://");
    if (kind === "tmdb") ids.tmdb_id = Number(v);
    if (kind === "tvdb") ids.tvdb_id = Number(v);
    if (kind === "imdb") ids.imdb_id = v;
  }
  // older Plex agents put a single id in the item's guid
  const legacy = String(m.guid || "").match(/(thetvdb|themoviedb):\/\/(\d+)/);
  if (legacy && legacy[1] === "thetvdb") ids.tvdb_id ??= Number(legacy[2]);
  if (legacy && legacy[1] === "themoviedb") ids.tmdb_id ??= Number(legacy[2]);
  return ids;
}

async function syncNow() {
  if (!connected()) throw fail(400, "Plex isn't connected.");
  if (state.running) return status();
  state.running = true;
  state.error = null;
  try {
    const since = Number(settings.get(S.cursor)) || 0;
    const account = settings.get(S.account) || 1;
    const items = [];
    for (let start = 0; ; start += 500) {
      const q = new URLSearchParams({ sort: "viewedAt:asc", accountID: account, "X-Plex-Container-Start": start, "X-Plex-Container-Size": 500 });
      // re-read the last second too: plays sharing a timestamp aren't lost (marking is idempotent)
      const d = await server(`/status/sessions/history/all?${q}${since ? `&viewedAt>=${since}` : ""}`);
      const page = d.MediaContainer?.Metadata || [];
      items.push(...page.filter((x) => (x.viewedAt || 0) >= since)); // in case a server ignores the filter
      if (page.length < 500 || items.length >= 20000) break;
    }
    const memo = new Map();
    const lookup = (key) => (memo.has(key) ? memo.get(key) : memo.set(key, showIds(key)).get(key));
    const rows = await playsToRows(items, lookup);
    let r = { added: 0, episodes_marked: 0, failed: 0 };
    for (let i = 0; i < rows.length; i += 200) {
      const part = await importRows(rows.slice(i, i + 200));
      r = { added: r.added + part.added, episodes_marked: r.episodes_marked + part.episodes_marked, failed: r.failed + part.failed };
    }
    const newest = items.reduce((m, x) => Math.max(m, x.viewedAt || 0), since);
    settings.set(S.cursor, newest);
    settings.set(S.last, Date.now());
    settings.set(S.result, JSON.stringify({ plays: items.length, ...r }));
  } catch (e) {
    state.error = e.message || String(e);
    throw e;
  } finally {
    state.running = false;
    onChange();
  }
  return status();
}

function status() {
  const result = (() => { try { return JSON.parse(settings.get(S.result)); } catch { return null; } })();
  return {
    connected: connected(),
    server: settings.get(S.name),
    url: connected() ? settings.get(S.url) : null,
    last_sync: Number(settings.get(S.last)) || null,
    last_result: result,
    running: state.running,
    error: state.error,
  };
}

function schedule() {
  if (timer || !connected()) return;
  timer = setInterval(() => syncNow().catch(() => {}), EVERY);
  timer.unref?.();
}

function start(deps) {
  importRows = deps.importRows;
  if (deps.onChange) onChange = deps.onChange;
  if (connected()) {
    schedule();
    setTimeout(() => syncNow().catch(() => {}), 10_000).unref?.();
  }
}

module.exports = { start, startPin, checkPin, choose, connectManual, disconnect, syncNow, status, playsToRows };
