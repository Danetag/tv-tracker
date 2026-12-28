// Jellyfin: mark episodes watched automatically from your Jellyfin server's played items.
//
// Same idea as Plex (server/plex.js): every 15 minutes (and on demand) we read the
// user's played episodes, newest first, back to the last play we saw; take each show's
// TMDB/TVDB/IMDb ids from Jellyfin's metadata; and hand the plays to the importer.
//
// Sign-in: server address + username + password, sent once to Jellyfin's own
// /Users/AuthenticateByName. We keep only the access token it returns (never the
// password), and "Disconnect" revokes it on the server.
const crypto = require("crypto");
const { settings } = require("./db");

const EVERY = 15 * 60 * 1000;
const PAGE = 500;
const S = {
  token: "jellyfin_token", url: "jellyfin_url", user: "jellyfin_user_id", userName: "jellyfin_user_name",
  name: "jellyfin_server_name", cursor: "jellyfin_cursor", last: "jellyfin_last_sync", result: "jellyfin_last_result",
  device: "jellyfin_device_id",
};

let importRows = null; // injected: importer.importRows
let onChange = () => {}; // injected: tells open pages the status changed
let state = { running: false, error: null };
let timer = null;
const version = require("../package.json").version;

const deviceId = () => {
  let id = settings.get(S.device);
  if (!id) settings.set(S.device, (id = crypto.randomUUID()));
  return id;
};
const auth = (token) => `MediaBrowser Client="TV Tracker", Device="${{ darwin: "macOS", win32: "Windows" }[process.platform] || "Linux"}", ` +
  `DeviceId="${deviceId()}", Version="${version}"${token ? `, Token="${token}"` : ""}`;
const fail = (status, message) => Object.assign(new Error(message), { status });
const clean = (url) => String(url || "").trim().replace(/\/+$/, "");

async function jfFetch(base, path, { token, method = "GET", body, timeout = 15000 } = {}) {
  let res;
  try {
    res = await fetch(base + path, {
      method,
      // Jellyfin reads Authorization; older servers (and Emby) read X-Emby-Authorization
      headers: { Accept: "application/json", Authorization: auth(token), "X-Emby-Authorization": auth(token),
        ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw fail(502, e.name === "TimeoutError" ? "Jellyfin didn't answer in time. Check that the server is on." : "Can't reach Jellyfin. Check that the server is on and the address is right.");
  }
  if (res.status === 401) throw fail(401, token ? "Jellyfin signed TV Tracker out. Disconnect, then connect again." : "Wrong username or password.");
  if (!res.ok) throw fail(502, `Jellyfin answered with an error (${res.status}). Try again in a few minutes.`);
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}
const server = (path) => {
  const base = settings.get(S.url);
  if (!base) throw fail(400, "Jellyfin isn't connected.");
  return jfFetch(base, path, { token: settings.get(S.token) });
};

// ---- sign-in ----------------------------------------------------------------------

async function connect({ url, username, password }) {
  url = clean(url);
  username = String(username || "").trim();
  if (!/^https?:\/\/[^\s/]+/i.test(url)) throw fail(400, "Enter the server address, like http://192.168.1.20:8096");
  if (!username) throw fail(400, "Enter your Jellyfin username.");
  const info = await jfFetch(url, "/System/Info/Public", { timeout: 6000 }).catch((e) => {
    throw e.status === 502 && /answered/.test(e.message) ? fail(400, "That address isn't a Jellyfin server.") : e;
  });
  const r = await jfFetch(url, "/Users/AuthenticateByName", { method: "POST", body: { Username: username, Pw: String(password ?? "") }, timeout: 10000 });
  if (!r.AccessToken || !r.User?.Id) throw fail(502, "Jellyfin didn't return a sign-in token.");
  if (connected()) await logout();
  settings.set(S.url, url);
  settings.set(S.token, r.AccessToken);
  settings.set(S.user, r.User.Id);
  settings.set(S.userName, r.User.Name || username);
  settings.set(S.name, info.ServerName || "Jellyfin");
  settings.set(S.cursor, null);
  settings.set(S.result, null);
  state.error = null;
  schedule();
  setTimeout(() => syncNow().catch(() => {}), 500);
  return status();
}

// revoke our token on the server (best effort: the server may be off or gone)
const logout = () => jfFetch(settings.get(S.url), "/Sessions/Logout", { method: "POST", token: settings.get(S.token), timeout: 5000 }).catch(() => {});

async function disconnect() {
  if (connected()) await logout();
  for (const k of [S.url, S.token, S.user, S.userName, S.name, S.cursor, S.last, S.result]) settings.set(k, null);
  state.error = null;
  if (timer) { clearInterval(timer); timer = null; }
  return status();
}

// ---- sync -------------------------------------------------------------------------

const connected = () => !!(settings.get(S.url) && settings.get(S.token) && settings.get(S.user));

// Jellyfin played episodes → importer rows, one per show. `series` maps SeriesId → { tmdb_id?, tvdb_id?, imdb_id?, title, year? }.
function playsToRows(items, series = new Map()) {
  const shows = new Map();
  for (const it of items) {
    if (it.Type !== "Episode" || !it.SeriesId) continue;
    if (!shows.has(it.SeriesId)) shows.set(it.SeriesId, { title: it.SeriesName, episodes: [] });
    const at = it.UserData?.LastPlayedDate;
    shows.get(it.SeriesId).episodes.push({
      ...(Number.isInteger(it.ParentIndexNumber) && Number.isInteger(it.IndexNumber) ? { season: it.ParentIndexNumber, episode: it.IndexNumber } : {}),
      ...(it.Name ? { title: it.Name } : {}),
      ...(at && !at.startsWith("0001") ? { watched_at: new Date(at).toISOString() } : {}),
    });
  }
  return [...shows].map(([id, s]) => {
    const ids = series.get(id) || {};
    return { ...ids, title: ids.title || s.title, source: "jellyfin", episodes: s.episodes };
  });
}

function seriesIds(item) {
  const p = item.ProviderIds || {};
  const get = (k) => p[k] ?? p[k.toUpperCase()] ?? p[k.toLowerCase()];
  return {
    title: item.Name,
    ...(item.ProductionYear ? { year: item.ProductionYear } : {}),
    ...(Number(get("Tmdb")) ? { tmdb_id: Number(get("Tmdb")) } : {}),
    ...(Number(get("Tvdb")) ? { tvdb_id: Number(get("Tvdb")) } : {}),
    ...(get("Imdb") ? { imdb_id: get("Imdb") } : {}),
  };
}

async function syncNow() {
  if (!connected()) throw fail(400, "Jellyfin isn't connected.");
  if (state.running) return status();
  state.running = true;
  state.error = null;
  try {
    const since = settings.get(S.cursor) || null; // ISO date of the newest play already synced
    const user = encodeURIComponent(settings.get(S.user));
    const items = [];
    for (let start = 0; ; start += PAGE) {
      const q = new URLSearchParams({
        IncludeItemTypes: "Episode", Recursive: "true", Filters: "IsPlayed", SortBy: "DatePlayed", SortOrder: "Descending",
        Fields: "UserData", EnableImages: "false", StartIndex: start, Limit: PAGE,
      });
      const page = (await server(`/Users/${user}/Items?${q}`)).Items || [];
      // newest first: stop once we're past the last sync (re-reading the same instant is harmless)
      const fresh = since ? page.filter((x) => (x.UserData?.LastPlayedDate || "") >= since) : page;
      items.push(...fresh);
      if (page.length < PAGE || fresh.length < page.length || items.length >= 20000) break;
    }
    const series = new Map();
    const ids = [...new Set(items.map((x) => x.SeriesId).filter(Boolean))];
    for (let i = 0; i < ids.length; i += 100) {
      const q = new URLSearchParams({ Ids: ids.slice(i, i + 100).join(","), Fields: "ProviderIds,ProductionYear", EnableImages: "false" });
      for (const s of (await server(`/Users/${user}/Items?${q}`)).Items || []) series.set(s.Id, seriesIds(s));
    }
    const rows = playsToRows(items, series);
    let r = { added: 0, episodes_marked: 0, failed: 0 };
    for (let i = 0; i < rows.length; i += 200) {
      const part = await importRows(rows.slice(i, i + 200));
      r = { added: r.added + part.added, episodes_marked: r.episodes_marked + part.episodes_marked, failed: r.failed + part.failed };
    }
    const newest = items.reduce((m, x) => { const d = x.UserData?.LastPlayedDate || ""; return d > m ? d : m; }, since || "");
    settings.set(S.cursor, newest || null);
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
    user: connected() ? settings.get(S.userName) : null,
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
    setTimeout(() => syncNow().catch(() => {}), 12_000).unref?.();
  }
}

module.exports = { start, connect, disconnect, syncNow, status, playsToRows, seriesIds };
