// put.io: mark episodes watched automatically from the videos you've finished on put.io.
//
// put.io keeps a `start_from` on every video: 1 means played, a larger number is the
// second to resume from. All of its own apps share this. It has no play history or
// watch dates, so every 15 minutes (and on demand) we list the account's folders, pick
// out newly played videos, read show/season/episode from their names, and hand them to
// the importer. The same listing tells Up next which episodes are there to play.
// Only GETs and list calls: nothing on put.io is ever changed.
//
// Sign-in: an OAuth token the user creates on put.io and pastes in Settings.
const { settings, db } = require("./db");
const { sameTitle, resolveShow } = require("./importer");

const EVERY = 15 * 60 * 1000;
const RETRY_FOR = 3 * 24 * 3600 * 1000; // keep trying an episode TMDB doesn't list yet
const MAX_FOLDERS = 3000;
const NEW_TITLES = 80; // names looked up on TMDB per check; the rest wait for the next one
const LOOKUP_AGAIN = 7 * 24 * 3600 * 1000; // for names that matched no show
const S = {
  token: "putio_token", user: "putio_user", remembers: "putio_remembers",
  handled: "putio_handled", since: "putio_since", last: "putio_last_sync", result: "putio_last_result",
  files: "putio_files", titles: "putio_titles",
};

let importRows = null; // injected: importer.importRows
let onChange = () => {}; // injected: tells open pages the status changed
let onFiles = () => {}; // injected: called with the episodes that just arrived
let state = { running: false, error: null };
let timer = null;
let base = "https://api.put.io/v2";

const fail = (status, message) => Object.assign(new Error(message), { status });
const json = (key, fallback) => { try { return JSON.parse(settings.get(key)) ?? fallback; } catch { return fallback; } };

async function pFetch(path, { token = settings.get(S.token), form } = {}) {
  let res;
  try {
    res = await fetch(base + path, {
      method: form ? "POST" : "GET",
      headers: { Accept: "application/json", Authorization: `Token ${token}` },
      body: form ? new URLSearchParams(form) : undefined,
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw fail(502, e.name === "TimeoutError" ? "put.io didn't answer in time. Try again in a few minutes." : "Can't reach put.io. Check your internet connection.");
  }
  if (res.status === 401 || res.status === 403) throw fail(401, "put.io didn't accept the token. Copy it again from put.io's API page.");
  if (res.status === 429) throw fail(502, "put.io asked TV Tracker to slow down. It tries again at the next check.");
  if (!res.ok) throw fail(502, `put.io answered with an error (${res.status}). Try again in a few minutes.`);
  return res.json();
}

// ---- file names → show, season, episodes --------------------------------------------

const MARKERS = [
  /(?<![a-z0-9])s(\d{1,2})[ ._-]*e(\d{1,3})((?:[ ._]?-?[ ._]?e\d{1,3}|-\d{1,3}(?!\d|p))*)(?![a-z0-9])/i, // S01E02, S01E02E03, S01E02-03
  /(?<![a-z0-9])(\d{1,2})x(\d{2,3})(?![a-z0-9])/i, // 1x02
  /(?<![a-z0-9])season[ ._-]*(\d{1,2})[ ._,-]*episode[ ._-]*(\d{1,3})(?!\d)/i, // Season 1 Episode 2
];
const SEASON_FOLDER = /(?<![a-z0-9])(?:s\d{1,2}(?:[ ._]?-[ ._]?s?\d{1,2})?|seasons?[ ._-]*\d{1,2}|complete)(?![a-z0-9]).*$/i;

// "Severance.2022." → { title: "Severance", year: 2022 }
function cleanTitle(raw) {
  let t = String(raw || "")
    .replace(/^\s*(?:www\.\S+?\.[a-z]{2,4}\s+-\s+|\[[^\]]*\]\s*)/i, "") // site and group tags
    .replace(/[._]+/g, " ").replace(/\s+/g, " ").replace(/^[\s\-–]+|[\s\-–([]+$/g, "").trim();
  const m = t.match(/^(.+?)[\s\-–]*[([]?\b((?:19|20)\d{2})\b[)\]]?$/);
  return m ? { title: m[1].trim(), year: Number(m[2]) } : { title: t };
}

// `folders`: names of the folders around the file, nearest first
function parseName(name, folders = []) {
  if (/(?<![a-z0-9])sample(?![a-z0-9])/i.test(name)) return null;
  for (const re of MARKERS) {
    const m = name.match(re);
    if (!m) continue;
    const season = Number(m[1]), first = Number(m[2]);
    if (!season) return null; // specials aren't tracked
    const more = (m[3] || "").match(/\d+/g)?.map(Number) || [];
    const last = more.length ? more[more.length - 1] : first;
    // a range covers everything in between; anything odd falls back to the first episode
    const episodes = last > first && last - first < 10 ? Array.from({ length: last - first + 1 }, (_, i) => first + i) : [first];
    let t = cleanTitle(name.slice(0, m.index));
    for (const f of folders) {
      if (t.title) break;
      const marked = MARKERS.map((x) => f.match(x)).find(Boolean);
      t = cleanTitle(marked ? f.slice(0, marked.index) : f.replace(SEASON_FOLDER, ""));
    }
    return t.title ? { ...t, season, episodes } : null;
  }
  return null;
}

// ---- connection -----------------------------------------------------------------------

const connected = () => !!settings.get(S.token);

async function readAccount(token) {
  const [info, prefs] = await Promise.all([pFetch("/account/info", { token }), pFetch("/account/settings", { token })]);
  return { user: info.info?.username || null, prefs: prefs.settings || {} };
}

async function connect({ token }) {
  token = String(token || "").trim();
  if (!token || /\s/.test(token)) throw fail(400, "Paste your put.io OAuth token.");
  const { user, prefs } = await readAccount(token);
  disconnect();
  settings.set(S.token, token);
  settings.set(S.user, user);
  settings.set(S.remembers, prefs.start_from === false ? "0" : "1");
  schedule();
  setTimeout(() => syncNow().catch(() => {}), 500);
  return status();
}

function disconnect() {
  for (const k of Object.values(S)) settings.set(k, null);
  files = null;
  state.error = null;
  if (timer) { clearInterval(timer); timer = null; }
  return status();
}

// ---- sync -----------------------------------------------------------------------------

async function listFolder(id) {
  const files = [];
  let page = await pFetch(`/files/list?parent_id=${id}&per_page=1000`);
  for (;;) {
    files.push(...(page.files || []));
    if (!page.cursor) return files;
    page = await pFetch("/files/list/continue?per_page=1000", { form: { cursor: page.cursor } });
  }
}

// Every video in the account, with the names of the folders around it (nearest first).
// Three folders at a time, to go easy on put.io.
async function allVideos() {
  const videos = [], queue = [{ id: 0, names: [] }];
  let read = 0;
  while (queue.length) {
    const batch = queue.splice(0, 3);
    read += batch.length;
    if (read > MAX_FOLDERS) throw fail(502, `This put.io account has more than ${MAX_FOLDERS} folders, too many to check.`);
    const lists = await Promise.all(batch.map((f) => listFolder(f.id)));
    lists.forEach((files, i) => {
      for (const f of files) {
        // negative ids and SHARED_* are friends' files: someone else's plays
        if (f.file_type === "FOLDER") { if (f.id > 0 && !/^SHARED/.test(f.folder_type || "")) queue.push({ id: f.id, names: [f.name, ...batch[i].names] }); }
        else if (f.file_type === "VIDEO") videos.push({ ...f, folders: batch[i].names });
      }
    });
  }
  return videos;
}

const played = (f, threshold) => f.start_from === 1 || (threshold === 0 && f.start_from >= 1);
// put.io writes UTC times without a zone
const utc = (s) => { const t = s ? Date.parse(/(z|[+-]\d\d:?\d\d)$/i.test(s) ? s : s + "Z") : NaN; return Number.isFinite(t) ? t : null; };

// The show already in the library with this name, so a followed remake wins over its namesake
function trackedId({ title, year }) {
  const same = db.prepare("SELECT id, name, first_air_date FROM shows").all().filter((s) => sameTitle(s.name, title));
  const hits = year && same.length > 1 ? same.filter((s) => (s.first_air_date || "").startsWith(String(year))) : same;
  return hits.length === 1 ? hits[0].id : null;
}

// ---- what's there to play ---------------------------------------------------------------

const epKey = (season, episode) => season * 100000 + episode;
let files = null; // { show id: { episode key: put.io file id } }, null until read from settings
const filesNow = () => (files ??= json(S.files, {}));

// Where to play an episode, if its video is on put.io. put.io's own web app uses this address.
function playUrl(showId, season, episode) {
  const id = filesNow()[showId]?.[epKey(season, episode)];
  return id ? `https://app.put.io/files/${id}?autostart=1` : null;
}

// Match every video to a show and remember where it is. Returns the episodes that weren't
// there at the last check (none the first time: everything would look new).
async function indexFiles(videos, token) {
  const titles = json(S.titles, {}), seen = {}, found = new Map();
  for (const f of videos) {
    const ep = parseName(f.name, f.folders);
    if (!ep) continue;
    const key = `${ep.title.toLowerCase()}|${ep.year || ""}`;
    if (!found.has(key)) found.set(key, { ep, files: [] });
    found.get(key).files.push({ f, ep });
  }
  // a show already in the library needs no lookup; other names are looked up once
  const lookups = [];
  for (const [key, x] of found) {
    x.id = trackedId(x.ep);
    if (x.id) continue;
    const known = titles[key];
    if (known && (known.id || Date.now() - known.at < LOOKUP_AGAIN)) { seen[key] = known; x.id = known.id; }
    else if (lookups.length < NEW_TITLES) lookups.push([key, x]);
  }
  while (lookups.length) {
    await Promise.all(lookups.splice(0, 4).map(async ([key, x]) => {
      try {
        x.id = await resolveShow({ title: x.ep.title, year: x.ep.year, exact_title: true, aliases: true });
        seen[key] = { id: x.id, at: Date.now() };
      } catch {} // TMDB unreachable: try again at the next check
    }));
  }
  if (settings.get(S.token) !== token) return []; // disconnected meanwhile

  const next = {}, best = {};
  for (const { id, files: list } of found.values()) {
    if (!id) continue;
    for (const { f, ep } of list) for (const n of ep.episodes) {
      const k = epKey(ep.season, n), b = best[`${id}|${k}`];
      // several copies: the one already started, else the largest
      const better = !b || (f.start_from > 1) - (b.start_from > 1) || (f.size || 0) - (b.size || 0);
      if (better === true || better > 0) { best[`${id}|${k}`] = f; (next[id] ??= {})[k] = f.id; }
    }
  }
  const first = settings.get(S.files) == null, before = filesNow();
  const changed = JSON.stringify(before) !== JSON.stringify(next);
  settings.set(S.titles, JSON.stringify(seen));
  settings.set(S.files, JSON.stringify(next));
  files = next;
  const arrived = [];
  if (!first) for (const id in next) for (const k in next[id]) if (!before[id]?.[k]) arrived.push({ show_id: Number(id), season_number: Math.floor(k / 100000), episode_number: k % 100000 });
  if (changed) onFiles(arrived);
  return arrived;
}

async function syncNow() {
  if (!connected()) throw fail(400, "put.io isn't connected.");
  if (state.running) return status();
  state.running = true;
  state.error = null;
  const token = settings.get(S.token);
  try {
    const { prefs } = await readAccount(token);
    const all = await allVideos();
    const videos = all.filter((f) => played(f, prefs.played_threshold_percent));
    if (settings.get(S.token) !== token) return status(); // disconnected meanwhile

    // file id → 1 once dealt with, or { at, since } while we can't place it yet. Remembering
    // handled files means unchecking an episode here isn't undone by the next check.
    const before = json(S.handled, {}), handled = {};
    const now = Date.now(), since = Number(settings.get(S.since)) || 0;
    const shows = new Map();
    for (const f of videos) {
      const prev = before[f.id];
      const ep = prev === 1 ? null : parseName(f.name, f.folders);
      if (!ep) { handled[f.id] = 1; continue; }
      // first check: the day the file was first opened is the best clue. Later: opened and
      // finished since the last check, or else finished just now.
      const opened = utc(f.first_accessed_at);
      const at = prev ? prev.at : since ? (opened && opened >= since && opened <= now ? opened : now) : opened;
      const key = `${ep.title.toLowerCase()}|${ep.year || ""}`;
      if (!shows.has(key)) shows.set(key, { ep, files: [], episodes: [] });
      const s = shows.get(key);
      s.files.push({ id: f.id, at, since: prev?.since || now });
      for (const n of ep.episodes) s.episodes.push({ season: ep.season, episode: n, ...(at ? { watched_at: new Date(at).toISOString() } : {}) });
    }

    const list = [...shows.values()];
    const rows = list.map(({ ep, episodes }) => {
      const id = trackedId(ep);
      return { title: ep.title, ...(ep.year ? { year: ep.year } : {}), ...(id ? { tmdb_id: id } : {}), exact_title: true, aliases: true, source: "putio", episodes };
    });
    const r = { added: 0, episodes_marked: 0, failed: 0, skipped: [] };
    for (let i = 0; i < rows.length; i += 200) {
      const part = await importRows(rows.slice(i, i + 200));
      r.added += part.added; r.episodes_marked += part.episodes_marked; r.failed += part.failed;
      part.results.forEach((x, j) => {
        const { ep, files } = list[i + j];
        if (!x.ok && r.skipped.length < 5) r.skipped.push(ep.title);
        for (const f of files) handled[f.id] = (x.ok && !x.episodes_unmatched) || now - f.since > RETRY_FOR ? 1 : { at: f.at, since: f.since };
      });
    }
    if (settings.get(S.token) !== token) return status();
    await indexFiles(all, token); // after the check-offs, so "next episode" is up to date
    if (settings.get(S.token) !== token) return status();
    settings.set(S.handled, JSON.stringify(handled)); // files gone or unplayed drop out here
    settings.set(S.since, now);
    settings.set(S.last, Date.now());
    settings.set(S.remembers, prefs.start_from === false ? "0" : "1");
    settings.set(S.result, JSON.stringify({ plays: list.reduce((n, s) => n + s.files.length, 0), ...r }));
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
  return {
    connected: connected(),
    server: "put.io",
    user: settings.get(S.user) || null,
    remembers: settings.get(S.remembers) !== "0",
    last_sync: Number(settings.get(S.last)) || null,
    last_result: json(S.result, null),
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
  if (deps.onFiles) onFiles = deps.onFiles;
  if (deps.base) base = deps.base; // tests
  if (connected()) {
    schedule();
    setTimeout(() => syncNow().catch(() => {}), 14_000).unref?.();
  }
}

module.exports = { start, connect, disconnect, syncNow, status, parseName, playUrl };
