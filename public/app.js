"use strict";
// TV Tracker frontend — no framework, no build. Views render from a
// stale-while-revalidate cache, so navigation paints instantly and refreshes
// in place; episode toggles are optimistic.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const view = $("#view");
const main = $("#main");
const searchInput = $("#search");
const isMacElectron = !!window.native && window.native.platform === "darwin";
if (isMacElectron) document.body.classList.add("mac-electron");

// ---- feedback: GitHub forms, prefilled with the version and OS (nothing else)
const REPO = "https://github.com/Danetag/tv-tracker";
const OS_NAMES = { darwin: "macOS", win32: "Windows", linux: "Linux" };
const osName = () => OS_NAMES[window.native?.platform] || "Browser (npm run serve)";
const feedbackLinks = (version) => ({
  bug: `${REPO}/issues/new?template=bug_report.yml&version=${encodeURIComponent(version || "")}&os=${encodeURIComponent(osName())}`,
  idea: `${REPO}/issues/new?template=feature_request.yml`,
  waitlist: `${REPO}/discussions/7`,
});

// ------------------------------------------------------------------ utils

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const pad = (n) => String(n).padStart(2, "0");
const todayStr = () => new Date().toLocaleDateString("en-CA");
const parseDay = (d) => new Date(d + "T12:00:00");
const parseUtc = (s) => new Date(s.replace(" ", "T") + "Z");
const fmt = {
  day: (d) => parseDay(d).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }),
  // "tomorrow · Jan 4, 2027", or just the date once it's more than a week away
  when: (d) => (fmt.rel(d) === fmt.day(d) ? fmt.day(d) : `${fmt.rel(d)} · ${fmt.day(d)}`),
  rel(d) {
    const diff = Math.round((parseDay(d) - parseDay(todayStr())) / 86400000);
    if (diff === 0) return "today";
    if (diff === 1) return "tomorrow";
    if (diff === -1) return "yesterday";
    if (diff > 1 && diff < 7) return parseDay(d).toLocaleDateString(undefined, { weekday: "long" });
    if (diff < 0 && diff > -7) return `${-diff} days ago`;
    return fmt.day(d);
  },
  runtime: (m) => (!m ? "" : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${pad(m % 60)}m`),
  ago(ts) {
    const s = (Date.now() - ts) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
  },
  n: (x) => Number(x || 0).toLocaleString(),
};
// collapse binge drops (same show, same day, same season) into one entry
function groupDrops(list) {
  const out = [];
  for (const e of list) {
    const last = out[out.length - 1];
    if (last && last.show_id === e.show_id && last.air_date === e.air_date && last.season_number === e.season_number) {
      last.last_episode = e.episode_number;
      last.count++;
      last.finale = last.finale || e.finale;
      last.watched = last.watched && e.watched;
      last.runtime = (last.runtime || 0) + (e.runtime || 0) || null;
    } else out.push({ ...e, last_episode: e.episode_number, count: 1 });
  }
  return out;
}
const codeRange = (e) => e.count > 1
  ? `<span class="code">S${pad(e.season_number)}<i>·</i>E${pad(e.episode_number)}–${pad(e.last_episode)}</span>`
  : code(e.season_number, e.episode_number);
const code = (s, e) => `<span class="code">S${pad(s)}<i>·</i>E${pad(e)}</span>`;
const plural = (n, w) => `${fmt.n(n)} ${w}${n === 1 ? "" : "s"}`;

const ICON = {
  check: `<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`,
  plus: `<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>`,
  x: `<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>`,
  ext: `<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>`,
  play: `<svg class="play" viewBox="0 0 24 24"><path d="M8 5.5v13l10.5-6.5z"/></svg>`,
  star: `<svg class="star" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.7l5.9-.8z"/></svg>`,
  back: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M15 5l-7 7 7 7"/></svg>`,
};

function img(src, alt = "", { name = "", cls = "", w, h } = {}) {
  const inner = src
    ? `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy" decoding="async"${w ? ` width="${w}" height="${h}"` : ""}>`
    : name ? `<div class="ph-name">${esc(name)}</div>` : "";
  return `<div class="ph ${cls}">${inner}</div>`;
}
// fade images in once decoded (delegated: one listener for the whole app)
document.addEventListener("load", (e) => e.target.tagName === "IMG" && e.target.classList.add("ld"), true);
document.addEventListener("error", (e) => e.target.tagName === "IMG" && e.target.remove(), true);

// ------------------------------------------------------------------ api + cache

async function api(path, { method = "GET", body, signal } = {}) {
  const opts = { method, signal };
  if (method !== "GET") {
    opts.headers = { "Content-Type": "application/json" };
    opts.body = JSON.stringify(body ?? {});
  }
  let r;
  try { r = await fetch(path, opts); } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new Error("TV Tracker stopped responding. Quit the app and open it again.");
  }
  let data = null;
  try { data = await r.json(); } catch {}
  if (!r.ok) throw Object.assign(new Error(data?.error || `TV Tracker hit an internal error (${r.status}). Quit the app and open it again.`), { status: r.status, code: data?.code, data });
  return data;
}
const post = (path, body) => api(path, { method: "POST", body });

const cache = new Map(); // url -> { data, s }
const inflight = new Map();
function fetchFresh(url) {
  if (inflight.has(url)) return inflight.get(url);
  const p = api(url)
    .then((data) => {
      const s = JSON.stringify(data);
      const prev = cache.get(url);
      cache.set(url, { data, s });
      onData(url, data);
      return { data, changed: !prev || prev.s !== s };
    })
    .finally(() => inflight.delete(url));
  inflight.set(url, p);
  return p;
}
const cached = (url) => cache.get(url)?.data;
const prefetch = (url) => { if (!cache.has(url)) fetchFresh(url).catch(() => {}); };
function patchCache(url, fn) {
  const c = cache.get(url);
  if (c) { fn(c.data); c.s = JSON.stringify(c.data); }
}

// side effects of fresh data, wherever it was fetched from
function onData(url, data) {
  if (url === "/api/up-next") {
    const n = data.filter(isUp).length;
    $("#count-up-next").textContent = n || "";
    window.native?.setBadge(n);
  }
  if (url === "/api/library") $("#count-shows").textContent = data.filter((s) => s.list_status === "following").length || "";
}

// ------------------------------------------------------------------ routing

let token = 0;
let current = { route: "", arg: "" };
const scrollMemo = new Map();

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const i = raw.indexOf("/");
  const route = (i < 0 ? raw : raw.slice(0, i)) || "up-next";
  const arg = i < 0 ? "" : decodeURIComponent(raw.slice(i + 1));
  return { route, arg };
}
const go = (hash) => { location.hash = hash; };

const ROUTES = {
  "up-next": renderUpNext,
  calendar: renderCalendar,
  shows: renderShows,
  explore: renderExplore,
  stats: renderStats,
  year: renderYear,
  rate: renderRate,
  settings: renderSettings,
  welcome: renderWelcome,
  show: renderShow,
  search: renderSearch,
};

function route() {
  const prevKey = current.route + "/" + current.arg;
  scrollMemo.set(prevKey, main.scrollTop);
  current = parseHash();
  document.body.classList.toggle("onboarding", current.route === "welcome");
  const navKey = { show: "", search: "", year: "stats", rate: "shows" }[current.route] ?? current.route;
  $$("[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === navKey));
  if (current.route !== "search" && document.activeElement !== searchInput) searchInput.value = "";
  const fn = ROUTES[current.route] || renderUpNext;
  const myToken = ++token;
  fn(current.arg, myToken);
}

// Paint from cache immediately (if present), then revalidate and repaint if
// anything changed. `paint` must be idempotent.
async function swr(urls, myToken, paint, skeleton) {
  const have = urls.map(cached);
  const instant = have.every((x) => x !== undefined);
  const key = current.route + "/" + current.arg;
  if (instant) {
    paint(...have);
    main.scrollTop = scrollMemo.get(key) || 0;
  } else {
    view.innerHTML = skeleton || skelCards(12);
    main.scrollTop = 0;
  }
  try {
    const res = await Promise.all(urls.map(fetchFresh));
    if (myToken !== token) return;
    if (!instant || res.some((r) => r.changed)) {
      const top = main.scrollTop;
      paint(...res.map((r) => r.data));
      main.scrollTop = instant ? top : scrollMemo.get(key) || 0;
    }
  } catch (e) {
    if (myToken === token && !instant) view.innerHTML = errorView(e);
  }
}

// Loading placeholders have the shape of what replaces them, so nothing jumps
const skelCard = `<div><div class="skel" style="aspect-ratio:2/3"></div><div class="skel skel-line"></div><div class="skel skel-line short"></div></div>`;
const skelHead = (title) => `<header class="page-head"><div class="grow"><h1>${title}</h1></div></header>`;
const skelCards = (n, cls = "grid") => `<div class="${cls}">${skelCard.repeat(n)}</div>`;
const skelBlocks = (n, height) => `<div class="skel skel-block" style="height:${height}px"></div>`.repeat(n);

const upLink = (route, label) => `<a class="up-link" href="#${route}">${ICON.back}${label}</a>`;

const keyProblem = (e) => e.code === "NO_KEY" || e.code === "BAD_KEY";
function errorView(e) {
  if (e.code === "NO_KEY" || e.status === 412) {
    return `<div class="empty"><h3>Add your TMDB key to get started</h3>
      <p>TV Tracker gets show and episode data from TMDB. It needs a free API key.</p>
      <a class="btn primary" href="#settings">Open Settings</a></div>`;
  }
  if (e.code === "BAD_KEY") {
    return `<div class="error-box"><h3>TMDB rejected your key</h3><p>It may have been deleted or replaced on themoviedb.org.</p>
      <a class="btn primary" href="#settings">Change key</a></div>`;
  }
  return `<div class="error-box"><h3>Couldn't load this page</h3><p>${esc(e.message)}</p>
    <button class="btn" data-action="retry">Try again</button></div>`;
}

// ------------------------------------------------------------------ toasts + dialog

function toast(msg, { action, kind, timeout = 5000 } = {}) {
  const el = document.createElement("div");
  el.className = "toast" + (kind === "error" ? " err" : "");
  el.setAttribute("role", kind === "error" ? "alert" : "status");
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button>${esc(action.label)}</button>` : ""}`;
  const close = () => { el.classList.add("out"); setTimeout(() => el.remove(), 200); };
  if (action) el.querySelector("button").onclick = () => { close(); action.fn(); };
  $("#toasts").append(el);
  const all = $$("#toasts .toast");
  if (all.length > 3) all[0].remove();
  setTimeout(close, timeout);
}
const fail = (e) => toast(e.message || String(e), { kind: "error",
  action: keyProblem(e) && !["settings", "welcome"].includes(current.route) ? { label: "Change key", fn: () => go("#settings") } : undefined });
// a toast that stays up and updates, for long jobs (imports)
function progressToast(msg) {
  const el = document.createElement("div");
  el.className = "toast progress";
  el.setAttribute("role", "status");
  el.innerHTML = `<span class="spin"></span><span class="msg"></span><i class="bar"><b></b></i>`;
  $("#toasts").append(el);
  const api = {
    set(text, frac) {
      el.querySelector(".msg").textContent = text;
      el.querySelector(".bar b").style.width = frac == null ? "0" : `${Math.round(frac * 100)}%`;
      el.classList.toggle("has-bar", frac != null);
    },
    close() { el.classList.add("out"); setTimeout(() => el.remove(), 200); },
  };
  api.set(msg);
  return api;
}

const dialog = $("#dialog");
function ask({ title, body, actions }) {
  return new Promise((resolve) => {
    dialog.innerHTML = `<h3>${esc(title)}</h3><p>${esc(body)}</p><div class="actions">${actions
      .map((a, i) => `<button class="btn ${a.kind || ""}" value="${i}">${esc(a.label)}</button>`)
      .join("")}</div>`;
    const done = (v) => { dialog.close(); resolve(v); };
    dialog.querySelectorAll("button").forEach((b) => (b.onclick = () => done(actions[Number(b.value)].value)));
    dialog.onclose = () => resolve(null);
    dialog.showModal();
    dialog.querySelector(".btn.primary")?.focus();
  });
}

// ------------------------------------------------------------------ actions (delegated)

const actions = {};
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-action]");
  if (a) {
    e.preventDefault();
    e.stopPropagation();
    actions[a.dataset.action]?.(a, e);
    return;
  }
  const link = e.target.closest("[data-go]");
  if (link && !e.target.closest("a[href]")) go(link.dataset.go);
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const link = e.target.closest?.("[data-go]");
  if (link && e.target === link) { e.preventDefault(); go(link.dataset.go); }
});

// hover-prefetch show pages so they open instantly
let hoverTimer;
document.addEventListener("pointerover", (e) => {
  const el = e.target.closest?.("[data-show]");
  clearTimeout(hoverTimer);
  if (el) hoverTimer = setTimeout(() => prefetch(`/api/shows/${el.dataset.show}`), 70);
});

actions.retry = () => route();

// ------------------------------------------------------------------ UP NEXT

// Up next is what you're in the middle of, plus shows you follow that have only just premiered.
// Older ones you never began wait under "Not started".
const NEW_DAYS = 30;
const justPremiered = (e) => !e.started && e.air_date >= addDays(todayStr(), -NEW_DAYS);
const isUp = (e) => e.started || justPremiered(e);
function renderUpNext(_, t) {
  swr(["/api/up-next", "/api/calendar?days=14"], t, paintUpNext, skelHead("Up next") + skelCards(5, "ep-grid"));
}

// Opens the episode on put.io, or the show's page on a streaming service
const playButton = (e) => e?.play
  ? `<a class="btn sm" href="${esc(e.play.url)}" target="_blank" rel="noopener" title="Open on ${esc(e.play.on)}" aria-label="Play ${esc(e.show_name)} on ${esc(e.play.on)}">${ICON.play}Play</a>` : "";

function epCard(e) {
  const sub = [
    e.play ? `On ${e.play.on}` : "",
    e.remaining > 1 ? `${e.remaining} left` : "last one",
    fmt.runtime(e.runtime),
    e.air_date && !e.play ? fmt.rel(e.air_date) : "",
  ].filter(Boolean).join(" · ");
  return `
    <article class="ep-card" data-go="#show/${e.show_id}" data-show="${e.show_id}" data-key="${e.show_id}" tabindex="0">
      <div class="ph">${e.poster_large ? `<img src="${esc(e.poster_large)}" alt="" loading="lazy" decoding="async">` : `<div class="ph-name">${esc(e.show_name)}</div>`}
        ${justPremiered(e) ? `<span class="badge hot">New</span>` : ""}
        ${playButton(e)}
        <button class="check" data-action="upnext-watch" data-show-id="${e.show_id}" data-s="${e.season_number}" data-e="${e.episode_number}"
          title="Mark S${pad(e.season_number)}E${pad(e.episode_number)} watched" aria-label="Mark ${esc(e.show_name)} S${e.season_number} E${e.episode_number} watched">${ICON.check}</button>
      </div>
      <div class="show">${esc(e.show_name)}</div>
      <div class="title">${code(e.season_number, e.episode_number)}<span>${esc(e.name || "TBA")}</span></div>
      <div class="sub" title="Aired ${esc(fmt.rel(e.air_date))}">${esc(sub)}</div>
    </article>`;
}

function paintUpNext(list, soon) {
  const started = list.filter(isUp);
  const fresh = list.filter((e) => !isUp(e));
  const today = todayStr();
  const upcoming = groupDrops(soon.filter((e) => e.air_date > today || !e.watched)).slice(0, 6);
  const head = `<header class="page-head"><div class="grow"><h1>Up next</h1></div></header>`;

  let body = "";
  if (started.length) {
    body += `<div class="ep-grid" id="upnext-grid">${started.map(epCard).join("")}</div>`;
  } else {
    body += `<div class="empty"><h3>You're all caught up</h3><p>New episodes appear here the day they air.</p>
      <a class="btn" href="#explore">Find something new</a></div>`;
  }
  if (upcoming.length) {
    body += `<h2 class="section">Coming up <small>next 14 days</small><a class="link push" href="#calendar">Full calendar</a></h2>
      <div class="strip">${upcoming.map((e) => `
        <div class="strip-item" data-go="#show/${e.show_id}" data-show="${e.show_id}" tabindex="0">
          ${img(e.poster, "", { w: 44, h: 66 })}
          <div class="grow"><div class="t">${esc(e.show_name)}</div>
            <div class="s">${codeRange(e)} ${esc(fmt.rel(e.air_date))}</div></div>
        </div>`).join("")}</div>`;
  }
  if (fresh.length) {
    body += `<h2 class="section">Not started <small>${fresh.length} on your list</small></h2>
      <div class="strip">${fresh.map((e) => `
        <div class="strip-item" data-go="#show/${e.show_id}" data-show="${e.show_id}" tabindex="0">
          ${img(e.poster, "", { w: 44, h: 66 })}
          <div class="grow"><div class="t">${esc(e.show_name)}</div><div class="s">${plural(e.remaining, "episode")}${e.play ? ` · On ${esc(e.play.on)}` : ""}</div></div>
          ${playButton(e) || `<button class="btn sm" data-action="upnext-watch" data-show-id="${e.show_id}" data-s="${e.season_number}" data-e="${e.episode_number}">Watched E1</button>`}
        </div>`).join("")}</div>`;
  }
  view.innerHTML = head + body;
}

actions["upnext-watch"] = async (btn) => {
  const id = Number(btn.dataset.showId), s = Number(btn.dataset.s), e = Number(btn.dataset.e);
  const card = btn.closest(".ep-card, .strip-item");
  btn.disabled = true;
  btn.classList.add("on");
  try {
    const r = await post(`/api/shows/${id}/episodes`, { episodes: [[s, e]], watched: true });
    afterWatchChange(id, { ...r, watchedFlag: true });
    patchCache("/api/up-next", (list) => {
      const i = list.findIndex((x) => x.show_id === id);
      if (i >= 0) r.up_next ? (list[i] = r.up_next) : list.splice(i, 1);
    });
    onData("/api/up-next", cached("/api/up-next"));
    const name = card?.querySelector(".show, .t")?.textContent || "";
    if (card?.classList.contains("ep-card")) {
      card.classList.add("leaving");
      setTimeout(() => {
        if (r.up_next) {
          const tmp = document.createElement("div");
          tmp.innerHTML = epCard(r.up_next).trim();
          const next = tmp.firstChild;
          next.classList.add("arriving");
          card.replaceWith(next);
        } else card.remove();
        if (!$("#upnext-grid")?.children.length) paintUpNext(cached("/api/up-next") || [], cached("/api/calendar?days=14") || []);
      }, 260);
    } else {
      paintUpNext(cached("/api/up-next") || [], cached("/api/calendar?days=14") || []);
    }
    toast(`Watched ${name} S${pad(s)}E${pad(e)}`, { action: { label: "Undo", fn: () => undoWatch(id, r.changed) } });
  } catch (err) {
    btn.disabled = false;
    btn.classList.remove("on");
    fail(err);
  }
};

async function undoWatch(id, changed) {
  if (!changed?.length) return;
  try {
    const r = await post(`/api/shows/${id}/episodes`, { episodes: changed, watched: false });
    afterWatchChange(id, { ...r, watchedFlag: false });
    route();
  } catch (e) { fail(e); }
}

// keep caches coherent after any watched-state change
function afterWatchChange(id, r) {
  patchCache(`/api/shows/${id}`, (show) => {
    applyChangedToShow(show, r.changed, r.watchedFlag ?? null);
    show.library = r.library;
    show.up_next = r.up_next;
  });
  patchCache("/api/library", (lib) => {
    const i = lib.findIndex((s) => s.id === id);
    if (r.library) i >= 0 ? (lib[i] = r.library) : lib.push(r.library);
  });
  prefetchSoon();
}
function applyChangedToShow(show, changed, watched) {
  if (watched == null || !changed) return;
  const set = new Set(changed.map(([s, e]) => s * 100000 + e));
  const stamp = new Date().toISOString().slice(0, 19).replace("T", " ");
  for (const season of show.seasons) for (const ep of season.episodes)
    if (set.has(season.season_number * 100000 + ep.episode_number)) ep.watched_at = watched ? stamp : null;
}
// background refresh of aggregate views after a mutation, debounced
let soonTimer;
function prefetchSoon() {
  clearTimeout(soonTimer);
  soonTimer = setTimeout(() => ["/api/up-next", "/api/library", "/api/stats"].forEach((u) => fetchFresh(u).catch(() => {})), 600);
}

// ------------------------------------------------------------------ CALENDAR

let calDays = Number(localStorage.getItem("calDays")) || 90;
function renderCalendar(_, t) {
  swr([`/api/calendar?days=${calDays}`], t, paintCalendar, skelHead("Calendar") + `<section class="cal-month"><h2><div class="skel" style="width:140px;height:22px"></div></h2>${`<section class="listing-day"><div class="skel" style="height:40px"></div><div class="listing">${skelBlocks(1, 76)}</div></section>`.repeat(6)}</section>`);
}
function paintCalendar(entries) {
  const head = `<header class="page-head"><div class="grow"><h1>Calendar</h1></div>
    <div class="segmented" role="group" aria-label="Range">${[30, 90, 180].map((d) => `<button class="${d === calDays ? "on" : ""}" data-action="cal-range" data-days="${d}">${d} days</button>`).join("")}</div></header>`;
  $("#count-calendar").textContent = entries.filter((e) => e.air_date === todayStr()).length || "";
  if (!entries.length) {
    view.innerHTML = head + `<div class="empty"><h3>Nothing scheduled yet</h3><p>No air dates in the next ${calDays} days for shows you follow. Networks often announce dates a few weeks out.</p><a class="btn" href="#explore">Explore shows</a></div>`;
    return;
  }
  const byDay = new Map();
  for (const e of groupDrops(entries)) (byDay.get(e.air_date) || byDay.set(e.air_date, []).get(e.air_date)).push(e);
  const today = todayStr();
  const months = new Map(); // "2027-01" -> its days
  for (const [d, list] of byDay) {
    const dt = parseDay(d);
    const rel = fmt.rel(d);
    const dow = rel === "today" || rel === "tomorrow" ? rel : dt.toLocaleDateString(undefined, { weekday: "short" });
    const html = `<section class="listing-day">
      <div class="day-mark ${d === today ? "today" : ""}"><div class="dow">${esc(dow)}</div><div class="num">${dt.getDate()}</div></div>
      <div class="listing">${list.map((e) => `
        <div class="listing-row ${e.watched ? "watched" : ""}" data-go="#show/${e.show_id}" data-show="${e.show_id}" tabindex="0">
          ${img(e.poster, "", { w: 40, h: 60 })}
          <div class="show">${esc(e.show_name)}</div>
          <div class="leader"></div>
          <div class="right">${e.premiere ? `<span class="tag hot">${e.season_number === 1 ? "Series premiere" : "Premiere"}</span>` : ""}${e.finale ? `<span class="tag">Finale</span>` : ""}${codeRange(e)}</div>
          <div class="sub"><span>${esc(e.count > 1 ? `${e.count} episodes drop` : e.name || "TBA")}</span>${e.networks[0] ? `<span class="net">${esc(e.networks[0])}</span>` : ""}${e.runtime ? `<span class="net">${fmt.runtime(e.runtime)}</span>` : ""}</div>
        </div>`).join("")}</div>
    </section>`;
    const m = d.slice(0, 7);
    months.set(m, (months.get(m) || "") + html);
  }
  view.innerHTML = head + [...months].map(([m, html]) =>
    `<section class="cal-month"><h2>${esc(parseDay(`${m}-01`).toLocaleDateString(undefined, { month: "long", year: "numeric" }))}</h2>${html}</section>`).join("");
}
actions["cal-range"] = (b) => {
  calDays = Number(b.dataset.days);
  localStorage.setItem("calDays", calDays);
  route();
};

// ------------------------------------------------------------------ MY SHOWS

const FILTERS = [
  { key: "watching", label: "Watching", test: (s) => s.state === "watching" },
  { key: "not_started", label: "Not started", test: (s) => s.state === "not_started" },
  { key: "caught_up", label: "Caught up", test: (s) => s.state === "caught_up" },
  { key: "completed", label: "Completed", test: (s) => s.state === "completed" },
  { key: "interested", label: "Interested", test: (s) => s.state === "interested" },
  { key: "archived", label: "Archived", test: (s) => s.state === "archived" },
  { key: "dropped", label: "Dropped", test: (s) => s.state === "dropped" },
  { key: "favorites", label: "Favorites", test: (s) => s.rating === 4 },
  { key: "all", label: "All", test: () => true },
];
const SORTS = {
  recent: { label: "Recently watched", fn: (a, b) => (b.last_watched_at || b.added_at || "").localeCompare(a.last_watched_at || a.added_at || "") },
  name: { label: "Name", fn: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) },
  left: { label: "Most left", fn: (a, b) => b.left - a.left },
  next: { label: "Next airing", fn: (a, b) => (a.next_air_date || "9999").localeCompare(b.next_air_date || "9999") },
  rating: { label: "Your rating", fn: (a, b) => (b.rating || 0) - (a.rating || 0) || a.name.localeCompare(b.name) },
  added: { label: "Recently added", fn: (a, b) => (b.added_at || "").localeCompare(a.added_at || "") },
};
let showSort = localStorage.getItem("showSort") || "recent";

function renderShows(arg, t) {
  swr(["/api/library"], t, (lib) => (arg === "tidy" ? paintTidy(lib) : paintShows(lib, arg)));
}

// ---- tidy up: shows you only tried (streaming histories list everything you started)
const TRIED_DAYS = 60;
const onlyTried = (s) => s.list_status === "following" && s.watched > 0 && s.watched <= 2 && s.aired > s.watched &&
  s.last_watched_at && Date.now() - new Date(s.last_watched_at.replace(" ", "T") + "Z").getTime() > TRIED_DAYS * 864e5;
const kidsShow = (s) => s.list_status === "following" && s.genres.some((g) => g === "Kids" || g === "Family");
const tidyPicked = new Set();
let tidyFresh = true;
function tidyCard(s) {
  const on = tidyPicked.has(s.id);
  return `<button class="ob-pick ${on ? "on" : ""}" data-action="tidy-pick" data-id="${s.id}" aria-pressed="${on}">
    ${img(s.poster, s.name, { name: s.name })}<span class="ob-check">${ICON.check}</span>
    <span class="name">${esc(s.name)}</span><span class="sub">${plural(s.watched, "episode")} of ${s.aired}</span></button>`;
}
function paintTidy(lib) {
  const tried = lib.filter(onlyTried).sort((a, b) => (a.last_watched_at < b.last_watched_at ? -1 : 1));
  const kids = lib.filter((s) => kidsShow(s) && !onlyTried(s)).sort((a, b) => a.name.localeCompare(b.name));
  if (tidyFresh) { tried.forEach((s) => tidyPicked.add(s.id)); tidyFresh = false; } // "only tried" starts selected
  const live = new Set(lib.map((s) => s.id));
  for (const id of tidyPicked) if (!live.has(id)) tidyPicked.delete(id);
  view.innerHTML = `
    <header class="page-head"><div class="grow">${upLink("shows", "My shows")}<h1>Tidy up</h1>
      <p class="lead">Pick the shows you don't want to follow.</p></div></header>
    ${tried.length ? `<h2 class="section">Only tried <small>1 or 2 episodes, more than two months ago</small>
        <button class="link" data-action="tidy-all" data-group="tried">Select all</button><button class="link" data-action="tidy-none" data-group="tried">Select none</button></h2>
      <div class="ob-grid tidy-grid" data-group="tried">${tried.map(tidyCard).join("")}</div>` : ""}
    ${kids.length ? `<h2 class="section">Kids and family
        <button class="link" data-action="tidy-all" data-group="kids">Select all</button><button class="link" data-action="tidy-none" data-group="kids">Select none</button></h2>
      <div class="ob-grid tidy-grid" data-group="kids">${kids.map(tidyCard).join("")}</div>` : ""}
    ${tried.length || kids.length ? `<div class="ob-bottom">
        <p class="faint" style="max-width:520px;margin:0"><b>Drop</b> moves them to Dropped: off Up next and your lists, history kept.
          <b>Remove</b> deletes them and their history.</p>
        <div class="ob-go"><span id="tidy-count" class="faint"></span>
          <button class="btn" data-action="tidy-apply" data-do="remove">Remove shows</button>
          <button class="btn primary" data-action="tidy-apply" data-do="dropped">Drop shows</button></div>
      </div>` : `<div class="empty"><p>Nothing to tidy. Every show you follow is one you've really watched.</p><a class="btn" href="#shows">Back to My shows</a></div>`}`;
  tidyCount();
}
function tidyCount() {
  const n = tidyPicked.size, el = $("#tidy-count");
  if (el) el.textContent = n ? `${plural(n, "show")} selected` : "Nothing selected";
  $$("[data-action=tidy-apply]").forEach((b) => (b.disabled = !n));
}
actions["tidy-pick"] = (b) => {
  const id = Number(b.dataset.id), on = !tidyPicked.has(id);
  on ? tidyPicked.add(id) : tidyPicked.delete(id);
  b.classList.toggle("on", on);
  b.setAttribute("aria-pressed", on);
  tidyCount();
};
const tidyGroup = (b, on) => {
  $$(`.tidy-grid[data-group=${b.dataset.group}] .ob-pick`).forEach((el) => {
    const id = Number(el.dataset.id);
    on ? tidyPicked.add(id) : tidyPicked.delete(id);
    el.classList.toggle("on", on);
    el.setAttribute("aria-pressed", on);
  });
  tidyCount();
};
actions["tidy-all"] = (b) => tidyGroup(b, true);
actions["tidy-none"] = (b) => tidyGroup(b, false);
actions["tidy-apply"] = async (b) => {
  const ids = [...tidyPicked], what = b.dataset.do;
  if (!ids.length) return;
  if (what === "remove") {
    const ok = await ask({ title: `Remove ${plural(ids.length, "show")}?`, body: "Their watch history is deleted too, and they won't be recommended again (restore them from Settings → Hidden recommendations).",
      actions: [{ label: "Cancel", value: false, kind: "ghost" }, { label: "Remove", value: true, kind: "primary" }] });
    if (!ok) return;
  }
  $$("[data-action=tidy-apply]").forEach((x) => (x.disabled = true));
  try {
    const r = await post("/api/shows/bulk", { ids, action: what });
    tidyPicked.clear();
    tidyFresh = true;
    cache.clear();
    toast(what === "remove" ? `Removed ${plural(r.changed, "show")}` : `Moved ${plural(r.changed, "show")} to Dropped`, {
      action: what === "dropped" ? { label: "Undo", fn: () => post("/api/shows/bulk", { ids, action: "following" }).then(() => { cache.clear(); route(); }).catch(fail) } : undefined,
    });
    route();
  } catch (e) { fail(e); tidyCount(); }
};
function paintShows(lib, arg) {
  const counts = Object.fromEntries(FILTERS.map((f) => [f.key, lib.filter(f.test).length]));
  const filter = FILTERS.find((f) => f.key === arg) || FILTERS.find((f) => counts[f.key]) || FILTERS[0];
  const shows = lib.filter(filter.test).sort(SORTS[showSort].fn);
  const loved = lib.filter((s) => s.rating === 3).sort(SORTS[showSort].fn);
  const chips = FILTERS.filter((f) => counts[f.key] || f.key === filter.key || (f.key === "favorites" && loved.length)).map((f) =>
    `<a class="chip ${f.key === filter.key ? "on" : ""}" href="#shows/${f.key}">${f.label} <b>${counts[f.key]}</b></a>`).join("");
  const sort = dropdown("sort", Object.entries(SORTS).map(([k, v]) => [k, v.label]), showSort, { label: "Sort by", prefix: "Sort" });
  const empty = {
    watching: "Nothing in progress. Shows with unwatched aired episodes appear here.",
    not_started: "Every show you follow has been started.",
    caught_up: "No shows waiting on new episodes.",
    completed: "No finished shows yet.",
    interested: "Use “Interested” on any show to save it for later without following it.",
    archived: "Archive a show to stop tracking it. Your history is kept and still shapes recommendations.",
    dropped: "Shows you gave up on. History is kept, and recommendations steer away from shows like them.",
    favorites: "No favorites yet. Rate a show “All-time favorite” and it lands here.",
    all: "Your library is empty. Find shows in Explore.",
  }[filter.key];
  view.innerHTML = `
    <header class="page-head"><div class="grow"><h1>My shows</h1></div>${unrated(lib).length ? `<a class="btn" href="#rate">Rate your shows</a>` : ""}${sort}</header>
    <div class="toolbar"><div class="chips">${chips}</div></div>
    ${(() => { const n = lib.filter(onlyTried).length; return n >= 3 ? `<div class="tidy-note">${ICON.check}<span><b>${plural(n, "show")}</b> you only tried an episode or two of, a while ago.</span><a class="btn sm" href="#shows/tidy">Tidy up</a></div>` : ""; })()}
    ${shows.length ? `<div class="grid">${shows.map(libraryCard).join("")}</div>` : `<div class="empty"><p>${esc(empty)}</p>${filter.key === "favorites" ? "" : `<a class="btn" href="#explore">Explore</a>`}</div>`}
    ${filter.key === "favorites" && loved.length ? `<h2 class="section fav-more">Shows you loved <small>click one to make it an all-time favorite</small></h2>
      <div class="ob-grid">${loved.map((s) => `<button class="ob-pick" data-action="fav-pick" data-id="${s.id}">${img(s.poster, "", { name: s.name })}<span class="name">${esc(s.name)}</span></button>`).join("")}</div>` : ""}`;
}
actions["fav-pick"] = async (b) => {
  const id = Number(b.dataset.id), name = $(".name", b).textContent;
  const repaint = () => { if (current.route === "shows") paintShows(cached("/api/library"), current.arg); };
  b.disabled = true;
  try {
    await saveRating(id, 4);
    repaint();
    toast(`${name} is an all-time favorite`, { action: { label: "Undo", fn: () => saveRating(id, 3).then(repaint).catch(fail) } });
  } catch (e) { b.disabled = false; fail(e); }
};
function libraryCard(s) {
  let sub = "", badge = "";
  if (s.state === "watching") { sub = `${s.left} left · ${Math.round(s.progress * 100)}%`; }
  else if (s.state === "not_started") sub = s.aired ? `${plural(s.aired, "episode")}` : "Not aired yet";
  else if (s.state === "caught_up") { sub = s.next_air_date ? `Next ${fmt.rel(s.next_air_date)}` : "Waiting on new season"; }
  else if (s.state === "completed") sub = `Completed · ${s.aired} eps`;
  else if (s.state === "archived") sub = s.watched ? `Archived · ${s.watched} of ${s.aired}` : "Archived";
  else if (s.state === "dropped") sub = s.last_episode ? `Dropped at S${pad(s.last_episode.season)}E${pad(s.last_episode.episode)}` : "Dropped";
  else if (s.state === "interested") sub = s.first_air_date ? s.first_air_date.slice(0, 4) : "Interested";
  if (s.next_air_date && s.next_air_date <= addDays(todayStr(), 7) && s.list_status === "following") badge = `<span class="badge hot">${esc(fmt.rel(s.next_air_date))}</span>`;
  const quick = s.list_status === "following"
    ? `<button class="btn sm" data-action="set-status" data-status="archived" data-id="${s.id}">Archive</button>`
    : `<button class="btn sm primary" data-action="set-status" data-status="following" data-id="${s.id}">${ICON.plus}Follow</button>`;
  return `<div class="poster" data-go="#show/${s.id}" data-show="${s.id}" tabindex="0">
    ${img(s.poster, s.name, { name: s.name }).replace(/<\/div>$/, `${s.list_status !== "interested" && s.aired ? `<div class="progress"><i style="width:${(s.progress * 100).toFixed(1)}%"></i></div>` : ""}${badge}<div class="hover-actions">${quick}</div></div>`)}
    <div class="name">${s.rating === 4 ? `<span class="fav" role="img" aria-label="All-time favorite" title="All-time favorite">${ICON.star}</span> ` : ""}${esc(s.name)}</div><div class="sub">${esc(sub)}</div></div>`;
}
// ---- custom dropdown (replaces native <select>) ---------------------------------
// Fires a bubbling "change" on the root with .value set, so [data-change] handlers work as before.
function dropdown(name, options, value, { label = "", prefix = "" } = {}) {
  const cur = options.find(([v]) => v === value) || options[0];
  return `<div class="dd" data-change="${name}" data-value="${esc(cur[0])}">
    <button type="button" class="dd-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="${esc(label)}">
      ${prefix ? `<span class="dd-prefix">${esc(prefix)}</span>` : ""}<span class="dd-val">${esc(cur[1])}</span>
      <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5l3-3"/></svg></button>
    <ul class="dd-menu" role="listbox" tabindex="-1">${options.map(([v, l]) =>
      `<li role="option" data-v="${esc(v)}" aria-selected="${v === cur[0]}">${esc(l)}</li>`).join("")}</ul></div>`;
}
let openDd = null;
function closeDd(focus) {
  if (!openDd) return;
  openDd.classList.remove("open");
  const b = openDd.querySelector(".dd-btn");
  b.setAttribute("aria-expanded", "false");
  if (focus) b.focus();
  openDd = null;
}
function openDropdown(dd) {
  closeDd();
  openDd = dd;
  dd.classList.add("open");
  dd.querySelector(".dd-btn").setAttribute("aria-expanded", "true");
  const menu = dd.querySelector(".dd-menu");
  // open upward if there's no room below
  dd.classList.toggle("up", dd.getBoundingClientRect().bottom + Math.min(menu.scrollHeight, 300) > innerHeight - 12);
  const sel = menu.querySelector('[aria-selected="true"]') || menu.firstElementChild;
  setActive(sel);
  menu.focus();
}
function setActive(li) {
  if (!li) return;
  li.parentElement.querySelectorAll(".active").forEach((x) => x.classList.remove("active"));
  li.classList.add("active");
  li.scrollIntoView({ block: "nearest" });
}
function pickDd(dd, li) {
  dd.querySelectorAll("[aria-selected]").forEach((x) => x.setAttribute("aria-selected", x === li));
  dd.dataset.value = dd.value = li.dataset.v;
  dd.querySelector(".dd-val").textContent = li.textContent;
  closeDd(true);
  dd.dispatchEvent(new Event("change", { bubbles: true }));
}
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".dd-btn");
  if (btn) { const dd = btn.parentElement; dd === openDd ? closeDd() : openDropdown(dd); return; }
  const li = e.target.closest(".dd-menu li");
  if (li) return pickDd(li.closest(".dd"), li);
  closeDd();
});
document.addEventListener("keydown", (e) => {
  const btn = e.target.closest?.(".dd-btn");
  if (btn && ["ArrowDown", "ArrowUp"].includes(e.key)) { e.preventDefault(); openDropdown(btn.parentElement); return; }
  if (!openDd || !openDd.contains(e.target)) return;
  const items = [...openDd.querySelectorAll("li")];
  const i = items.indexOf(openDd.querySelector("li.active"));
  if (e.key === "ArrowDown") { e.preventDefault(); setActive(items[Math.min(items.length - 1, i + 1)]); }
  else if (e.key === "ArrowUp") { e.preventDefault(); setActive(items[Math.max(0, i - 1)]); }
  else if (e.key === "Home" || e.key === "End") { e.preventDefault(); setActive(items[e.key === "Home" ? 0 : items.length - 1]); }
  else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (items[i]) pickDd(openDd, items[i]); }
  else if (e.key === "Escape" || e.key === "Tab") { e.stopPropagation(); closeDd(e.key === "Escape"); }
  else if (e.key.length === 1) { const m = items.find((x) => x.textContent.toLowerCase().startsWith(e.key.toLowerCase())); if (m) setActive(m); }
}, true);
document.addEventListener("mouseover", (e) => { const li = e.target.closest(".dd.open li"); if (li) setActive(li); });
addEventListener("hashchange", () => closeDd());

const addDays = (d, n) => { const x = parseDay(d); x.setDate(x.getDate() + n); return x.toLocaleDateString("en-CA"); };

document.addEventListener("change", (e) => {
  const el = e.target.closest("[data-change]");
  if (!el) return;
  if (el.dataset.change === "sort") {
    showSort = el.value;
    localStorage.setItem("showSort", showSort);
    paintShows(cached("/api/library") || [], current.arg);
  }
  changeHandlers[el.dataset.change]?.(el);
});
const changeHandlers = {};

actions["set-status"] = async (btn) => {
  const id = Number(btn.dataset.id);
  const status = btn.dataset.status;
  const card = btn.closest(".poster");
  btn.disabled = true;
  try {
    const r = await post(`/api/shows/${id}/status`, { status });
    patchCache("/api/library", (lib) => {
      const i = lib.findIndex((s) => s.id === id);
      if (r.library) i >= 0 ? (lib[i] = r.library) : lib.push(r.library);
    });
    patchCache(`/api/shows/${id}`, (s) => { s.list_status = status; s.library = r.library; });
    const label = { following: "Following", archived: "Archived", interested: "Saved as interested", dropped: "Dropped" }[status];
    const name = card?.querySelector(".name")?.textContent || "";
    if (card) { card.classList.add("leaving"); setTimeout(() => card.remove(), 250); }
    else route();
    toast(`${label}${name ? `: ${name}` : ""}`);
    prefetchSoon();
  } catch (e) { btn.disabled = false; fail(e); }
};

// ------------------------------------------------------------------ EXPLORE

let recBuffer = [];
function renderExplore(_, t) {
  const skel = skelCards(6);
  swr(["/api/explore"], t, (data) => {
    view.innerHTML = `
      <header class="page-head"><div class="grow"><h1>Explore</h1></div></header>
      ${data.weekly
        ? `<h2 class="section">Recommended for you</h2><div id="soon-recs" class="lead">${skel}</div>
           <div id="older" hidden><h2 class="section">Older shows you may have missed</h2><div id="recs">${skel}</div></div>`
        : `<h2 class="section">Recommended for you</h2><div id="recs">${skel}</div><div id="soon-recs"></div>`}
      ${shelf("Trending this week", data.trending)}
      ${shelf("Popular on streaming", data.popular)}
      ${shelf("Highest rated", data.top_rated)}`;
    loadRecs(t);
    loadSoon(t);
  });
}
// Cached Explore data can predate what you did since (follow, pass, remove), so every
// list is filtered against the library and this session's passes before painting.
// By title too: TMDB lists remakes and national versions separately, and the server hides them all.
const passedIds = new Map(); // id → title
const sameTitle = (name) => String(name || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const isPassed = (id, name, titles = new Set(passedIds.values())) => passedIds.has(id) || (!!sameTitle(name) && titles.has(sameTitle(name)));
function fresh(list) {
  const lib = new Set((cached("/api/library") || []).map((x) => x.id)), titles = new Set(passedIds.values());
  return (list || []).filter((s) => !lib.has(s.id) && !isPassed(s.id, s.name, titles));
}
// A show can be on the page twice (recommended and trending): one answer clears every copy
function clearCopies(card) {
  const id = Number(card.dataset.show);
  $$("#recs .poster, #soon-recs .poster, .shelf .poster").forEach((c) => {
    if (c !== card && !c.classList.contains("leaving") && (c.dataset.show === String(id) || isPassed(Number(c.dataset.show), c.querySelector(".name")?.textContent))) replaceRecCard(c);
  });
}
function shelf(title, list) {
  list = fresh(list);
  if (!list.length) return "";
  return `<h2 class="section">${esc(title)}</h2><div class="shelf">${list.map((s) => discoverCard(s, { dismiss: true })).join("")}</div>`;
}
const isUnaired = (s) => s.first_air_date > todayStr();
// "Out Jan 21", with the year once the day alone could be misread
const outDate = (d) => `Out ${fmt.day(d)}`;
function discoverCard(s, { dismiss = false } = {}) {
  const year = s.first_air_date ? s.first_air_date.slice(0, 4) : "";
  const rating = s.vote_average ? `${ICON.star}${s.vote_average.toFixed(1)}` : "";
  const statusBadge = s.list_status ? `<span class="badge">${esc({ following: "Following", archived: "Archived", interested: "Interested", dropped: "Dropped" }[s.list_status])}</span>` : isUnaired(s) ? `<span class="badge hot">${esc(outDate(s.first_air_date))}</span>` : "";
  const unaired = isUnaired(s);
  const acts = s.list_status ? "" : `<div class="hover-actions">
      <button class="btn sm primary" data-action="discover" data-status="following" data-id="${s.id}">${ICON.plus}Follow</button>
      <button class="btn sm" data-action="discover" data-status="interested" data-id="${s.id}">Later</button>
      ${unaired ? "" : `<button class="btn sm" data-action="seen" data-id="${s.id}" title="Already watched it: counts as a show you like">Seen it</button>`}</div>`;
  const x = dismiss ? `<button class="x" data-action="dismiss" data-id="${s.id}" data-name="${esc(s.name)}" data-poster="${esc(s.poster || "")}" title="Not interested" aria-label="Hide ${esc(s.name)} from recommendations">${ICON.x}</button>` : "";
  return `<div class="poster" data-go="#show/${s.id}" data-show="${s.id}" tabindex="0">
    ${img(s.poster, s.name, { name: s.name }).replace(/<\/div>$/, `${statusBadge}${x}${acts}</div>`)}
    <div class="name">${esc(s.name)}</div>
    ${unaired ? "" : s.is_new ? `<div class="sub">Premiered ${esc(fmt.rel(s.first_air_date))}</div>` : ""}
    ${s.because ? `<div class="because">Because you watched ${esc(s.because)}</div>` : s.because_label ? `<div class="because">${esc(s.because_label)}</div>` : unaired || s.is_new ? "" : `<div class="sub">${[esc(s.platform || year), rating].filter(Boolean).join(" · ")}</div>`}
  </div>`;
}
// Not out yet, but looks like your taste. Following one puts it in the Calendar, then in Up next when it premieres
async function loadSoon(t) {
  const paint = (list) => {
    const box = $("#soon-recs");
    if (!box) return;
    if (!box.classList.contains("lead")) return void (box.innerHTML = shelf("New and coming soon", list));
    list = fresh(list);
    const coming = list.filter(isUnaired).sort((a, b) => a.first_air_date.localeCompare(b.first_air_date));
    const group = (title, shows) => (shows.length ? `<h3 class="group">${title}</h3><div class="grid">${shows.map((s) => discoverCard(s, { dismiss: true })).join("")}</div>` : "");
    box.innerHTML = list.length ? group("Out now", list.filter((s) => !isUnaired(s))) + group("Coming up", coming)
      : `<div class="empty"><h3>Nothing new for you right now</h3><p>Shows that fit your taste appear here when they're announced.</p></div>`;
  };
  const have = cached("/api/coming-soon");
  if (have) paint(have);
  try {
    const r = await fetchFresh("/api/coming-soon");
    if (t === token && (!have || r.changed)) paint(r.data);
  } catch (e) {
    const box = $("#soon-recs.lead"); // elsewhere it's an extra: the page is fine without it
    if (t === token && !have && box) box.innerHTML = `<div class="error-box"><p>${esc(e.message)}</p></div>`;
  }
}
async function loadRecs(t) {
  const paint = (recs) => {
    const box = $("#recs");
    if (!box) return;
    recs = fresh(recs);
    const older = $("#older"); // only a bonus below the new ones: nothing to say, nothing to show
    if (older) older.hidden = !recs.length;
    recBuffer = recs.slice(18);
    box.innerHTML = recs.length
      ? `<div class="grid" id="rec-grid">${recs.slice(0, 18).map((s) => discoverCard(s, { dismiss: true })).join("")}</div>`
      : `<div class="empty"><h3>No strong matches right now</h3><p>You've been through the good ones. More appear here as you watch and rate shows.</p></div>`;
  };
  const have = cached("/api/recommendations");
  if (have) paint(have);
  try {
    const r = await fetchFresh("/api/recommendations");
    if (t === token && (!have || r.changed)) paint(r.data);
  } catch (e) {
    if (t === token && !have && $("#recs")) $("#recs").innerHTML = `<div class="error-box"><p>${esc(e.message)}</p></div>`;
  }
}
async function undoAdd(id) {
  try {
    await api(`/api/shows/${id}?hide=0`, { method: "DELETE" });
    // out of the cached library too, or the lists keep hiding it as "already yours"
    patchCache("/api/library", (lib) => { const i = lib.findIndex((x) => x.id === id); if (i >= 0) lib.splice(i, 1); });
    onData("/api/library", cached("/api/library") || []);
    cache.delete("/api/recommendations");
    cache.delete("/api/coming-soon");
    route();
  } catch (e) { fail(e); }
}
actions.discover = async (btn) => {
  const id = Number(btn.dataset.id);
  const card = btn.closest(".poster");
  btn.disabled = true;
  try {
    const r = await post(`/api/shows/${id}/status`, { status: btn.dataset.status });
    patchCache("/api/library", (lib) => r.library && lib.push(r.library));
    const name = card.querySelector(".name").textContent;
    replaceRecCard(card);
    clearCopies(card);
    toast(btn.dataset.status === "following" ? `Following ${name}` : `Saved ${name} for later`, {
      action: { label: "Undo", fn: () => undoAdd(id) },
    });
    prefetchSoon();
  } catch (e) { btn.disabled = false; fail(e); }
};
actions.seen = async (btn) => {
  const id = Number(btn.dataset.id);
  const card = btn.closest(".poster, .mini-row");
  btn.disabled = true;
  try {
    const r = await post(`/api/shows/${id}/seen`);
    patchCache("/api/library", (lib) => r.library && lib.push(r.library));
    const name = card?.querySelector(".name, span")?.textContent || "show";
    if (card?.classList.contains("poster")) { replaceRecCard(card); clearCopies(card); }
    else card?.remove();
    toast(`Seen ${name}: counts toward your taste`, {
      action: { label: "Undo", fn: () => undoAdd(id) },
    });
    prefetchSoon();
  } catch (e) { btn.disabled = false; fail(e); }
};
actions.dismiss = async (btn) => {
  const id = Number(btn.dataset.id);
  const card = btn.closest(".poster");
  btn.disabled = true;
  passedIds.set(id, sameTitle(btn.dataset.name)); // before the request, so a refresh meanwhile can't bring it back
  try {
    await post(`/api/shows/${id}/dismiss`, { name: btn.dataset.name, poster: btn.dataset.poster });
    replaceRecCard(card);
    clearCopies(card);
    toast(`Hid ${btn.dataset.name}`, { action: { label: "Undo", fn: () => post(`/api/shows/${id}/undismiss`).then(() => { passedIds.delete(id); cache.delete("/api/recommendations"); route(); }).catch(fail) } });
  } catch (e) { passedIds.delete(id); btn.disabled = false; fail(e); }
};
function replaceRecCard(card) {
  card.classList.add("leaving");
  const inRecs = card.closest("#rec-grid");
  setTimeout(() => {
    recBuffer = fresh(recBuffer);
    const next = inRecs && recBuffer.shift();
    if (next) {
      const tmp = document.createElement("div");
      tmp.innerHTML = discoverCard(next, { dismiss: true }).trim();
      card.replaceWith(tmp.firstChild);
    } else card.remove();
    if (inRecs && !inRecs.children.length) {
      inRecs.outerHTML = `<div class="empty"><h3>That's all for now</h3><p>More appear here as you watch and rate shows.</p></div>`;
    }
  }, 240);
}

// ------------------------------------------------------------------ SEARCH

let searchAbort;
let searchTimer;
searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  searchTimer = setTimeout(() => {
    if (q) {
      const hash = `#search/${encodeURIComponent(q)}`;
      if (current.route === "search") history.replaceState(null, "", hash), route();
      else go(hash);
    } else if (current.route === "search") history.back();
  }, 220);
});
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { searchInput.value = ""; searchInput.blur(); if (current.route === "search") history.back(); }
  if (e.key === "Enter") { const first = $("#view .poster"); if (first) go(first.dataset.go); }
});
async function renderSearch(q, t) {
  if (searchInput.value.trim() !== q) searchInput.value = q;
  const url = `/api/search?q=${encodeURIComponent(q)}`;
  const head = `<header class="page-head"><div class="grow"><h1>“${esc(q)}”</h1></div></header>`;
  const local = (cached("/api/library") || []).filter((s) => s.name.toLowerCase().includes(q.toLowerCase())).slice(0, 12);
  const paint = (results) => {
    const libIds = new Set(local.map((s) => s.id));
    const rest = (results || []).filter((r) => !libIds.has(r.id));
    view.innerHTML = head +
      (local.length ? `<h2 class="section">In your library</h2><div class="grid">${local.map(libraryCard).join("")}</div>` : "") +
      (results ? (rest.length ? `<h2 class="section">On TMDB</h2><div class="grid">${rest.map((s) => discoverCard(s)).join("")}</div>`
        : !local.length ? `<div class="empty"><h3>No shows match “${esc(q)}”</h3><p>Check the spelling or try the original title.</p></div>` : "")
        : `<h2 class="section">On TMDB</h2>${skelCards(6)}`);
  };
  const have = cached(url);
  paint(have || null);
  if (have) return;
  try {
    const r = await fetchFresh(url);
    if (t === token) paint(r.data);
  } catch (e) { if (t === token) view.innerHTML = head + errorView(e); }
}

// ------------------------------------------------------------------ SHOW

const S = { show: null, season: null };
function renderShow(id, t) {
  S.season = null;
  swr([`/api/shows/${id}`], t, (show) => { S.show = show; paintShow(); }, `<div class="hero"><div class="hero-inner"><div class="skel" style="aspect-ratio:2/3"></div><div><div class="skel" style="height:52px;width:60%;margin-bottom:14px"></div><div class="skel" style="height:16px;width:40%"></div></div></div></div>`);
}
const today = () => todayStr();
const isAired = (ep) => ep.air_date && ep.air_date <= today();

const RATINGS = [[1, "Not for me"], [2, "Liked it"], [3, "Loved it"], [4, "All-time favorite"]];
function paintShow() {
  const s = S.show;
  const regular = s.seasons.filter((x) => x.season_number > 0);
  if (S.season == null) {
    const firstUnwatched = regular.find((x) => x.episodes.some((e) => isAired(e) && !e.watched_at));
    S.season = (firstUnwatched || regular[regular.length - 1] || s.seasons[0])?.season_number ?? 1;
  }
  const facts = [
    s.first_air_date ? s.first_air_date.slice(0, 4) : "",
    s.status,
    (s.networks || [])[0],
    s.runtime ? fmt.runtime(s.runtime) : "",
    regular.length ? plural(regular.length, "season") : "",
  ].filter(Boolean);

  const st = s.list_status;
  const statusCtl = st
    ? `<div class="segmented" role="group" aria-label="List">${[["following", "Following"], ["interested", "Interested"], ["archived", "Archived"], ["dropped", "Dropped"]]
        .map(([k, l]) => `<button class="${st === k ? "on" : ""}" data-action="show-status" data-status="${k}">${l}</button>`).join("")}</div>
       <button class="btn ghost sm" data-action="show-remove">Remove</button>`
    : `<button class="btn primary" data-action="show-status" data-status="following">${ICON.plus}Follow</button>
       <button class="btn" data-action="show-status" data-status="interested">Interested</button>
       <button class="btn ghost" data-action="show-status" data-status="dropped" title="You started it and gave up">Dropped</button>`;

  const rateCtl = st && st !== "interested"
    ? `<div class="rate"><span id="rate-label">Your rating</span><div class="segmented" role="group" aria-labelledby="rate-label">${RATINGS.map(([v, l]) =>
        `<button class="${s.rating === v ? "on" : ""}" aria-pressed="${s.rating === v}" data-action="rate" data-rating="${v}" ${s.rating === v ? `title="Click again to clear"` : ""}>${l}</button>`).join("")}</div></div>`
    : "";

  view.innerHTML = `
    <div class="hero">
      <div class="hero-bg">${s.backdrop ? `<img src="${esc(s.backdrop)}" alt="" decoding="async">` : ""}</div>
      <button class="up-link no-drag" data-action="back">${ICON.back}Back</button>
      <div class="hero-inner">
        ${img(s.poster, s.name, { name: s.name, cls: "poster-lg" })}
        <div>
          <h1>${esc(s.name)}</h1>
          <div class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join("")}${s.vote_average ? `<span>${ICON.star}${Number(s.vote_average).toFixed(1)}</span>` : ""}</div>
          <div class="actions">${statusCtl}</div>
          ${rateCtl}
        </div>
      </div>
    </div>
    <div class="show-body">
      <div>
        ${s.overview ? `<p class="overview">${esc(s.overview)}</p>` : ""}
        ${(s.genres || []).length ? `<p class="genres">${esc(s.genres.join(", "))}</p>` : ""}
        <div class="season-bar" id="season-bar" role="tablist"></div>
        <div class="season-head" id="season-head"></div>
        <div id="episodes"></div>
      </div>
      <aside id="show-side"></aside>
    </div>`;
  paintSide();
  paintSeasons();
}

function showProgress() {
  let aired = 0, watched = 0, leftMin = 0;
  for (const season of S.show.seasons) {
    if (season.season_number === 0) continue;
    for (const e of season.episodes) if (isAired(e)) {
      aired++;
      if (e.watched_at) watched++;
      else leftMin += e.runtime || S.show.runtime || 0;
    }
  }
  return { aired, watched, left: aired - watched, leftMin };
}
function nextUnwatched() {
  for (const season of S.show.seasons) {
    if (season.season_number === 0) continue;
    for (const e of season.episodes) if (isAired(e) && !e.watched_at) return { s: season.season_number, e };
  }
  return null;
}
function upcoming() {
  for (const season of S.show.seasons) {
    if (season.season_number === 0) continue;
    for (const e of season.episodes) if (e.air_date && e.air_date > today()) return { s: season.season_number, e };
  }
  return null;
}

function paintSide() {
  const s = S.show;
  const p = showProgress();
  const pct = p.aired ? Math.round((p.watched / p.aired) * 100) : 0;
  const nu = s.up_next && s.list_status ? { s: s.up_next.season_number, e: { episode_number: s.up_next.episode_number, name: s.up_next.name } } : nextUnwatched();
  const soon = upcoming();
  const hours = Math.floor(p.leftMin / 60), mins = p.leftMin % 60;
  const providers = s.providers?.list?.length
    ? `<div class="side-card"><h3>Where to watch</h3><div class="providers">${s.providers.list.map((pr) =>
        `<a href="${esc(s.providers.link || "#")}" target="_blank" rel="noopener" title="${esc(pr.name)}">${pr.logo ? `<img src="${esc(pr.logo)}" alt="${esc(pr.name)}" width="38" height="38">` : esc(pr.name)}</a>`).join("")}</div></div>`
    : "";
  $("#show-side").innerHTML = `
    <div class="side-card big-progress">
      <h3>Progress</h3>
      <div class="nums"><b>${pct}%</b><span class="dim">${p.watched} of ${p.aired} aired</span></div>
      <div class="bar"><i style="width:${pct}%"></i></div>
      <div class="faint" style="font-size:11px">${p.left ? `${plural(p.left, "episode")} left${p.leftMin ? ` · ~${hours ? `${hours}h ` : ""}${mins}m` : ""}` : p.aired ? "All caught up" : "Nothing has aired yet"}</div>
    </div>
    ${nu ? `<div class="side-card"><h3>Up next</h3><div class="next-up"><div class="grow">${code(nu.s, nu.e.episode_number)}<div class="t">${esc(nu.e.name || "TBA")}</div></div>
      ${s.up_next && nu.s === s.up_next.season_number && nu.e.episode_number === s.up_next.episode_number ? playButton(s.up_next) : ""}
      <button class="check" data-action="ep-toggle" data-s="${nu.s}" data-e="${nu.e.episode_number}" title="Mark watched" aria-label="Mark next episode watched">${ICON.check}</button></div></div>` : ""}
    ${soon ? `<div class="side-card"><h3>Next airing</h3><div class="next-up"><div class="grow">${code(soon.s, soon.e.episode_number)}<div class="t">${esc(soon.e.name || "TBA")}</div>
      <div class="faint" style="font-size:11px;margin-top:4px">${esc(fmt.when(soon.e.air_date))}</div></div></div></div>` : ""}
    ${providers}`;
}

function paintSeasons() {
  const s = S.show;
  $("#season-bar").innerHTML = s.seasons.map((x) => {
    const aired = x.episodes.filter(isAired);
    const w = aired.filter((e) => e.watched_at).length;
    const done = aired.length && w === aired.length && x.season_number > 0;
    return `<button class="season-tab ${x.season_number === S.season ? "on" : ""} ${done ? "done" : ""}" role="tab" aria-selected="${x.season_number === S.season}"
      data-action="season" data-s="${x.season_number}">${esc(x.name)}${aired.length && !done && w ? `<span class="p" style="width:${(w / aired.length) * 100}%"></span>` : ""}</button>`;
  }).join("");
  paintEpisodes();
}

function paintEpisodes() {
  const season = S.show.seasons.find((x) => x.season_number === S.season);
  if (!season) { $("#episodes").innerHTML = ""; $("#season-head").innerHTML = ""; return; }
  const aired = season.episodes.filter(isAired);
  const w = aired.filter((e) => e.watched_at).length;
  const all = aired.length > 0 && w === aired.length;
  $("#season-head").innerHTML = `<div class="grow"><span class="faint" style="font-size:11px">${aired.length ? `${w} of ${aired.length} watched` : "Not aired yet"}${season.episodes.length > aired.length ? ` · ${season.episodes.length - aired.length} upcoming` : ""}</span></div>
    ${aired.length ? `<button class="btn sm ${all || !S.show.list_status ? "" : "primary"}" data-action="season-toggle" data-all="${all}">${all ? "Unmark season" : `${ICON.check}Mark season watched`}</button>` : ""}`;
  $("#episodes").innerHTML = season.episodes.length ? season.episodes.map((e) => epRow(season.season_number, e)).join("") : `<div class="empty"><p>No episodes listed yet.</p></div>`;
}

function epRow(sn, e) {
  const aired = isAired(e);
  const w = !!e.watched_at;
  const date = e.air_date
    ? aired ? fmt.day(e.air_date) : `Airs ${esc(fmt.when(e.air_date))}`
    : "No air date yet";
  return `<div class="ep-row ${aired ? "" : "unaired"} ${w ? "is-watched" : ""}" id="ep-${sn}-${e.episode_number}">
    <button class="check sm ${w ? "on" : ""}" data-action="ep-toggle" data-s="${sn}" data-e="${e.episode_number}" ${aired ? "" : "disabled"}
      aria-pressed="${w}" aria-label="${w ? "Unmark" : "Mark"} episode ${e.episode_number} watched" title="${aired ? (w ? "Watched — click to unmark" : "Mark watched") : "Hasn't aired yet"}">${ICON.check}</button>
    <div class="num">E${pad(e.episode_number)}</div>
    <div style="min-width:0">
      <div class="t">${esc(e.name || `Episode ${e.episode_number}`)}</div>
      <div class="d">${date}${e.runtime ? ` · ${fmt.runtime(e.runtime)}` : ""}${w && e.watched_at ? ` · watched ${esc(fmt.day(parseUtc(e.watched_at).toLocaleDateString("en-CA")))}` : ""}</div>
      ${e.overview ? `<div class="o" data-action="expand">${esc(e.overview)}</div>` : ""}
    </div>
    ${img(e.still, "")}
  </div>`;
}

actions.expand = (el) => el.classList.toggle("open");
actions.back = () => (history.length > 1 ? history.back() : go("#up-next"));
actions.season = (b) => {
  S.season = Number(b.dataset.s);
  $$(".season-tab").forEach((x) => { const on = x === b; x.classList.toggle("on", on); x.setAttribute("aria-selected", on); });
  paintEpisodes();
};

function findEp(sn, en) {
  return S.show.seasons.find((x) => x.season_number === sn)?.episodes.find((e) => e.episode_number === en);
}
function setLocalWatched(list, watched) {
  const stamp = new Date().toISOString().slice(0, 19).replace("T", " ");
  for (const [sn, en] of list) { const e = findEp(sn, en); if (e) e.watched_at = watched ? stamp : null; }
}
function repaintShowParts() {
  if (current.route !== "show" || Number(current.arg) !== S.show.id) return;
  paintSide();
  paintSeasons();
}
function commitShowCache(r) {
  patchCache(`/api/shows/${S.show.id}`, (c) => {
    if (c !== S.show) Object.assign(c, S.show);
    c.library = r.library; c.up_next = r.up_next;
    if (r.library && !c.list_status) c.list_status = r.library.list_status;
  });
  S.show.library = r.library;
  S.show.up_next = r.up_next;
  if (r.library && !S.show.list_status) { S.show.list_status = r.library.list_status; paintShow(); }
  patchCache("/api/library", (lib) => {
    const i = lib.findIndex((x) => x.id === S.show.id);
    if (r.library) i >= 0 ? (lib[i] = r.library) : lib.push(r.library);
  });
  prefetchSoon();
}

// earlier aired-but-unwatched regular episodes before (sn, en)
function gapBefore(sn, en) {
  const k = sn * 100000 + en;
  const out = [];
  for (const season of S.show.seasons) {
    if (season.season_number === 0) continue;
    for (const e of season.episodes)
      if (season.season_number * 100000 + e.episode_number < k && isAired(e) && !e.watched_at) out.push([season.season_number, e.episode_number]);
  }
  return out;
}

async function markEpisodes(targets, watched, label) {
  const show = S.show;
  let list = targets;
  if (watched && targets.length && targets[0][0] > 0) {
    const [sn, en] = targets.reduce((a, b) => (a[0] * 100000 + a[1] > b[0] * 100000 + b[1] ? a : b));
    const gap = gapBefore(sn, en).filter(([s, e]) => !targets.some(([a, b]) => a === s && b === e));
    if (gap.length) {
      const choice = await ask({
        title: `Watched the ${plural(gap.length, "earlier episode")} too?`,
        body: `${show.name} has ${plural(gap.length, "aired episode")} before this one that ${gap.length === 1 ? "isn't" : "aren't"} marked watched.`,
        actions: [{ label: "Cancel", value: null, kind: "ghost" }, { label: "Just this", value: "one" }, { label: `Mark all ${gap.length + targets.length}`, value: "all", kind: "primary" }],
      });
      if (!choice) return;
      if (choice === "all") list = [...gap, ...targets];
    }
  }
  setLocalWatched(list, watched);
  repaintShowParts();
  try {
    const r = await post(`/api/shows/${show.id}/episodes`, { episodes: list, watched });
    commitShowCache(r);
    if (S.show === show) repaintShowParts();
    const msg = list.length > targets.length || !label ? `${watched ? "Watched" : "Unmarked"} ${plural(r.changed.length, "episode")}` : label;
    // one episode: its checkbox says it all, and clicking it again undoes it
    if (r.changed.length > 1) toast(msg, { action: { label: "Undo", fn: () => markEpisodesRaw(show, r.changed, !watched) } });
  } catch (e) {
    setLocalWatched(list, !watched);
    repaintShowParts();
    fail(e);
  }
}
async function markEpisodesRaw(show, list, watched) {
  try {
    const r = await post(`/api/shows/${show.id}/episodes`, { episodes: list, watched });
    if (S.show === show) { setLocalWatched(list, watched); commitShowCache(r); repaintShowParts(); }
  } catch (e) { fail(e); }
}

actions["ep-toggle"] = (b) => {
  const sn = Number(b.dataset.s), en = Number(b.dataset.e);
  const ep = findEp(sn, en);
  if (!ep) return;
  const watched = !ep.watched_at;
  markEpisodes([[sn, en]], watched, `${watched ? "Watched" : "Unmarked"} S${pad(sn)}E${pad(en)}`);
};
actions["season-toggle"] = (b) => {
  const season = S.show.seasons.find((x) => x.season_number === S.season);
  const all = b.dataset.all === "true";
  const list = season.episodes.filter((e) => isAired(e) && (all ? e.watched_at : !e.watched_at)).map((e) => [season.season_number, e.episode_number]);
  if (list.length) markEpisodes(list, !all, `${all ? "Unmarked" : "Watched"} ${season.name}`);
};
async function saveRating(id, rating) {
  const { library } = await post(`/api/shows/${id}/rating`, { rating });
  patchCache(`/api/shows/${id}`, (c) => { c.rating = rating; c.library = library; });
  patchCache("/api/library", (lib) => {
    const i = lib.findIndex((x) => x.id === id);
    if (i >= 0 && library) lib[i] = library;
  });
  cache.delete("/api/recommendations");
  return library;
}
actions.rate = async (b) => {
  const s = S.show, v = Number(b.dataset.rating), rating = s.rating === v ? null : v;
  b.disabled = true;
  try {
    s.library = await saveRating(s.id, rating);
    s.rating = rating;
    if (S.show !== s || current.route !== "show") return;
    paintShow();
    $(`[data-action=rate][data-rating="${v}"]`)?.focus();
  } catch (e) { b.disabled = false; fail(e); }
};
actions["show-status"] = async (b) => {
  const status = b.dataset.status;
  const s = S.show;
  if (s.list_status === status) return;
  b.disabled = true;
  try {
    const r = await post(`/api/shows/${s.id}/status`, { status });
    s.list_status = status;
    s.library = r.library;
    patchCache(`/api/shows/${s.id}`, (c) => { c.list_status = status; c.library = r.library; });
    patchCache("/api/library", (lib) => {
      const i = lib.findIndex((x) => x.id === s.id);
      if (r.library) i >= 0 ? (lib[i] = r.library) : lib.push(r.library);
    });
    cache.delete("/api/recommendations");
    paintShow();
    prefetchSoon();
    if (status === "dropped") {
      const hide = await ask({
        title: `Dropped ${s.name}`,
        body: (showProgress().watched ? "" : "Tip: mark the episodes you did watch below so your history and stats stay accurate. ") +
          "Recommendations will steer away from shows like it. Also hide similar shows?",
        actions: [{ label: "Keep them", value: false, kind: "ghost" }, { label: "Hide them", value: true, kind: "primary" }],
      });
      if (hide) {
        const r2 = await post(`/api/shows/${s.id}/dismiss-related`);
        cache.delete("/api/recommendations");
        toast(`Hid ${plural(r2.hidden, "similar show")}`);
      }
    }
  } catch (e) { b.disabled = false; fail(e); }
};
actions["show-remove"] = async () => {
  const s = S.show;
  const w = showProgress().watched;
  const ok = await ask({
    title: `Remove ${s.name}?`,
    body: (w ? `This deletes the show and your ${plural(w, "watched episode")} from your library. To keep the history, archive it instead.` : "This removes the show from your library.")
      + " It won't be recommended again (restore it from Settings → Hidden recommendations).",
    actions: [{ label: "Cancel", value: false, kind: "ghost" }, ...(w ? [{ label: "Archive instead", value: "archive" }] : []), { label: "Remove", value: true, kind: "danger" }],
  });
  if (ok === "archive") return actions["show-status"]({ dataset: { status: "archived" }, disabled: false });
  if (!ok) return;
  try {
    await api(`/api/shows/${s.id}`, { method: "DELETE" });
    cache.delete(`/api/shows/${s.id}`);
    patchCache("/api/library", (lib) => { const i = lib.findIndex((x) => x.id === s.id); if (i >= 0) lib.splice(i, 1); });
    toast(`Removed ${s.name}`);
    prefetchSoon();
    actions.back();
  } catch (e) { fail(e); }
};

// ------------------------------------------------------------------ STATS

function renderStats(_, t) {
  swr(["/api/stats", "/api/library", "/api/history?limit=60"], t, paintStats);
}
function paintStats(st, lib, history) {
  const days = Math.floor(st.minutes / 1440), hours = Math.floor((st.minutes % 1440) / 60);
  const count = (k) => lib.filter((s) => s.state === k).length;
  const maxM = Math.max(1, ...st.months.map((m) => m.n));
  const maxW = Math.max(1, ...st.weekday);
  const dows = [...Array(7)].map((_, i) => new Date(2024, 0, 7 + i).toLocaleDateString(undefined, { weekday: "short" }));
  const maxTop = Math.max(1, ...st.top_shows.map((s) => s.episodes));
  const groups = new Map();
  for (const h of history) {
    const d = parseUtc(h.watched_at).toLocaleDateString("en-CA");
    (groups.get(d) || groups.set(d, []).get(d)).push(h);
  }
  view.innerHTML = `
    <header class="page-head"><div class="grow"><h1>Stats</h1></div><a class="btn" href="#year">Your year in review</a></header>
    <div class="stat-row">
      <div class="stat"><b>${fmt.n(st.episodes)}</b><span>Episodes watched</span></div>
      <div class="stat"><b>${days}<small>d</small> ${hours}<small>h</small></b><span>Time watching</span></div>
      <div class="stat"><b>${count("completed")}</b><span>Shows completed</span></div>
      <div class="stat"><b>${count("watching") + count("caught_up")}</b><span>Shows in progress</span></div>
    </div>
    <div class="cols">
      <div class="side-card"><h3>Episodes per month</h3>
        <div class="chart">${st.months.map((m) => `<div class="col ${m.n === maxM && m.n ? "max" : ""}" title="${m.n} episodes"><em>${m.n || ""}</em><i style="height:${(m.n / maxM) * 100}%"></i><span>${parseDay(m.month + "-15").toLocaleDateString(undefined, { month: "narrow" })}</span></div>`).join("")}</div>
      </div>
      <div class="side-card"><h3>Episodes by weekday, last 12 months</h3>
        <div class="chart">${st.weekday.map((n, i) => `<div class="col ${n === maxW && n ? "max" : ""}" title="${n} episodes"><em>${n || ""}</em><i style="height:${(n / maxW) * 100}%"></i><span>${dows[i].slice(0, 2)}</span></div>`).join("")}</div>
      </div>
    </div>
    <div class="cols">
      <div class="side-card"><h3>Most watched</h3><div class="rank">${st.top_shows.map((s) => `
        <div class="rank-row" data-go="#show/${s.id}" data-show="${s.id}" tabindex="0">${img(s.poster, "", { w: 30, h: 45 })}
          <div><div class="t">${esc(s.name)}</div><div class="bar"><i style="width:${(s.episodes / maxTop) * 100}%"></i></div></div>
          <span class="n">${plural(s.episodes, "ep")}</span><span class="n">${fmt.n(Math.round(s.minutes / 60))}h</span></div>`).join("")}</div></div>
      <div class="side-card"><h3>Top genres</h3><dl class="facts-list counts">${st.top_genres.map((g) => `<div><dt>${esc(g.name)}</dt><dd>${fmt.n(g.n)}</dd></div>`).join("")}</dl></div>
    </div>
    <h2 class="section">History</h2>
    <div class="history">${[...groups.entries()].map(([d, list]) => `<div class="history-day">${esc(fmt.when(d))}</div>${list.map((h) => `
      <div class="history-row" data-go="#show/${h.show_id}" data-show="${h.show_id}" tabindex="0">
        ${img(h.poster, "", { w: 30, h: 45 })}
        <div style="min-width:0"><div class="t">${esc(h.show_name)}</div><div class="s">${code(h.season_number, h.episode_number)} ${esc(h.name || "")}</div></div>
        <time>${esc(parseUtc(h.watched_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }))}</time>
        <button class="btn ghost sm" data-action="history-unwatch" data-id="${h.show_id}" data-s="${h.season_number}" data-e="${h.episode_number}" title="Unmark watched">${ICON.x}</button>
      </div>`).join("")}`).join("") || `<div class="empty"><p>Nothing watched yet.</p></div>`}</div>`;
}
actions["history-unwatch"] = async (b) => {
  const id = Number(b.dataset.id), s = Number(b.dataset.s), e = Number(b.dataset.e);
  const row = b.closest(".history-row");
  try {
    const r = await post(`/api/shows/${id}/episodes`, { episodes: [[s, e]], watched: false });
    afterWatchChange(id, { ...r, watchedFlag: false });
    row.style.opacity = "0.35";
    b.remove();
    toast(`Unmarked S${pad(s)}E${pad(e)}`, { action: { label: "Undo", fn: () => post(`/api/shows/${id}/episodes`, { episodes: [[s, e]], watched: true }).then((r2) => { afterWatchChange(id, { ...r2, watchedFlag: true }); route(); }).catch(fail) } });
  } catch (err) { fail(err); }
};

// ------------------------------------------------------------------ YEAR IN REVIEW

const yearLabels = {
  number: (n) => fmt.n(n),
  hours: (m) => (m < 60 ? plural(m, "minute") : plural(Math.round(m / 60), "hour")),
  month: (m, style = "long") => new Date(2024, m - 1, 15).toLocaleDateString(undefined, { month: style }),
};
function renderYear(arg, t) {
  swr([/^\d{4}$/.test(arg) ? `/api/year?y=${arg}` : "/api/year"], t, paintYear, `<div class="year"><div class="skel" style="aspect-ratio:4/5"></div><div>${skelBlocks(5, 45)}</div></div>`);
}
async function paintYear(d) {
  const L = yearLabels;
  const years = [...new Set([d.year, ...d.years])].sort((a, b) => b - a);
  const pick = years.length > 1 ? dropdown("year", years.map((y) => [String(y), String(y)]), String(d.year), { label: "Year" }) : "";
  const head = `<header class="page-head"><div class="grow">${upLink("stats", "Stats")}<h1>Your ${d.year} in TV</h1></div>${pick}${d.episodes ? `<button class="btn primary" data-action="year-save" disabled>Save as image</button>` : ""}</header>`;
  const note = d.not_counted ? `<p class="year-note">${plural(d.not_counted, "episode")} from ${d.year} ${d.not_counted === 1 ? "isn't" : "aren't"} counted. ${d.not_counted === 1 ? "It was" : "They were"} imported or checked off in bulk, so the app can't tell when you watched them.</p>` : "";
  if (!d.episodes) {
    view.innerHTML = head + `<div class="empty"><h3>Nothing to look back on yet</h3><p>Check off episodes as you watch them and your ${d.year} builds up here.</p></div>${note}`;
    return;
  }
  const facts = [
    ["Busiest month", `${esc(L.month(d.best_month))}, ${L.hours(d.months[d.best_month - 1].minutes)}`],
    d.binge && ["Longest binge", `${plural(d.binge.episodes, "episode")} of <a href="#show/${d.binge.show_id}">${esc(d.binge.name)}</a> on ${esc(fmt.day(d.binge.day))}`],
    ["Days with TV", fmt.n(d.days)],
    d.top_genres.length && ["Top genres", esc(d.top_genres.map((g) => g.name).join(", "))],
    d.loved.length && ["Loved", d.loved.map((s) => `<a href="#show/${s.id}">${esc(s.name)}</a>`).join(", ")],
  ].filter(Boolean);
  const alt = `My year in TV, ${d.year}: ${L.hours(d.minutes)}, ${plural(d.episodes, "episode")}, ${plural(d.shows, "show")}. Most watched: ${d.top_shows.slice(0, 3).map((s) => s.name).join(", ")}.`;
  view.innerHTML = `${head}
    <div class="year">
      <canvas class="year-card" width="1080" height="1350" role="img" aria-label="${esc(alt)}"></canvas>
      <div>
        <h2 class="section">Most watched</h2>
        <div class="rank">${d.top_shows.map((s) => `
          <div class="rank-row" data-go="#show/${s.id}" data-show="${s.id}" tabindex="0">${img(s.poster, "", { w: 30, h: 45 })}
            <div><div class="t">${esc(s.name)}</div><div class="bar"><i style="width:${(s.minutes / d.top_shows[0].minutes) * 100}%"></i></div></div>
            <span class="n">${plural(s.episodes, "ep")}</span><span class="n">${fmt.n(Math.round(s.minutes / 60))}h</span></div>`).join("")}</div>
        <dl class="facts-list">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>
        ${note}
      </div>
    </div>`;
  const canvas = $(".year-card");
  canvas.dataset.year = d.year;
  await drawYear(canvas, d, L);
  const save = $("[data-action=year-save]");
  if (save && canvas.isConnected) save.disabled = false;
}
actions["year-save"] = () => {
  const canvas = $(".year-card");
  try {
    canvas.toBlob((blob) => {
      if (!blob) return toast("Couldn't make the image. Try again.");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `my-${canvas.dataset.year}-in-tv.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    }, "image/png");
  } catch (e) { fail(e); }
};

// ------------------------------------------------------------------ RATE YOUR SHOWS
// One poster at a time, most watched first.

const rateSkipped = new Set(); // for this session: skipping isn't an answer
let rateDone = []; // [{ id, rated }], for Back
const unrated = (lib) => (lib || []).filter((s) => !s.rating && s.watched > 0 && s.list_status !== "interested");
const rateQueue = () => unrated(cached("/api/library")).filter((s) => !rateSkipped.has(s.id)).sort((a, b) => b.watched - a.watched || a.id - b.id);
function renderRate(_, t) {
  rateDone = [];
  swr(["/api/library"], t, paintRate);
}
function paintRate() {
  const queue = rateQueue(), s = queue[0];
  const head = `<header class="page-head"><div class="grow">${upLink("shows", "My shows")}<h1>Rate your shows</h1></div></header>`;
  const back = rateDone.length ? `<button class="btn ghost" data-action="rate-back">Back</button>` : "";
  if (!s) {
    const skipped = unrated(cached("/api/library")).length;
    view.innerHTML = head + `<div class="empty"><h3>${skipped ? "That's the end of the list" : "Every show you've watched is rated"}</h3><p>${skipped ? `You skipped ${plural(skipped, "show")}. They'll be here next time.` : "You can change a rating on the show's page."}</p>${back} <a class="btn primary" href="#explore">See your recommendations</a></div>`;
    return;
  }
  const next = queue[1]?.poster;
  if (next) new Image().src = next;
  view.innerHTML = `${head}
    <div class="rate-one" data-id="${s.id}">
      ${img(s.poster, "", { name: s.name, cls: "poster-lg" })}
      <div>
        <h2 aria-live="polite">${esc(s.name)}</h2>
        <p class="rate-sub">${esc([(s.first_air_date || "").slice(0, 4), `${s.watched} of ${plural(s.aired, "episode")} watched`, s.list_status === "dropped" ? "Dropped" : ""].filter(Boolean).join(" · "))}</p>
        <div class="rate-choices">${RATINGS.map(([v, l]) => `<button class="btn lg" data-action="rate-one" data-rating="${v}">${l}<kbd>${v}</kbd></button>`).join("")}</div>
        <div class="rate-more"><button class="btn ghost" data-action="rate-skip">Skip</button>${back}<span class="faint">${plural(queue.length, "show")} to go</span></div>
      </div>
    </div>`;
}
let rateBusy = false;
async function rateMove(fn) {
  if (rateBusy) return;
  rateBusy = true;
  try { await fn(); if (current.route === "rate") paintRate(); } catch (e) { fail(e); } finally { rateBusy = false; }
}
actions["rate-one"] = (b) => rateMove(async () => {
  const id = Number($(".rate-one").dataset.id);
  await saveRating(id, Number(b.dataset.rating));
  rateDone.push({ id, rated: true });
});
actions["rate-skip"] = () => rateMove(async () => {
  const id = Number($(".rate-one").dataset.id);
  rateSkipped.add(id);
  rateDone.push({ id });
});
actions["rate-back"] = () => rateMove(async () => {
  const last = rateDone[rateDone.length - 1];
  if (!last) return;
  if (last.rated) await saveRating(last.id, null);
  rateSkipped.delete(last.id);
  rateDone.pop();
});
document.addEventListener("keydown", (e) => {
  if (current.route !== "rate" || e.repeat || e.metaKey || e.ctrlKey || e.altKey || dialog.open || /INPUT|TEXTAREA/.test(document.activeElement?.tagName)) return;
  const b = { 1: "[data-rating='1']", 2: "[data-rating='2']", 3: "[data-rating='3']", 4: "[data-rating='4']", s: "[data-action=rate-skip]", Backspace: "[data-action=rate-back]" }[e.key];
  if (b) $(`#view ${b}`)?.click();
});

// ------------------------------------------------------------------ SETTINGS

function renderSettings(_, t) {
  swr(["/api/settings", "/api/dismissed"], t, paintSettings, skelHead("Settings") + `<div class="settings">${skelBlocks(6, 120)}</div>`);
}
const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
const regionName = (r) => { try { return regionNames.of(r); } catch { return r; } };
const REGIONS = ["US", "CA", "GB", "IE", "FR", "DE", "ES", "IT", "NL", "BE", "CH", "SE", "NO", "DK", "AU", "NZ", "BR", "MX", "JP", "KR", "IN"];
// Every setting is the same row: what it is on the left, its control on the right
const settingRow = (title, text, control) => `<div><h3>${title}</h3><p>${text}</p></div><div class="control">${control}</div>`;
const setting = (...args) => `<section class="setting">${settingRow(...args)}</section>`;
function paintSettings(st, dismissed) {
  const sync = st.sync;
  view.innerHTML = `
    <header class="page-head"><div class="grow"><h1>Settings</h1></div></header>
    <div class="settings">
      ${setting(st.has_key ? "TMDB key" : "Connect TMDB",
        st.has_key ? `Using key ending in <span class="mono">${esc(st.key_hint.slice(-4))}</span>. Paste a new one to replace it.`
          : `Show, episode and air-date data comes from TMDB. Create a free key at themoviedb.org → Settings → API, then paste the “API Key” here.`,
        `<form class="row" data-form="key">
          <input class="input" name="key" type="password" placeholder="Paste your TMDB key" autocomplete="off" spellcheck="false" required>
          <button class="btn ${st.has_key ? "" : "primary"}" type="submit">Save key</button>
          ${st.has_key ? "" : `<a class="btn ghost" href="#welcome/tmdb">Step-by-step guide</a>`}
        </form>`)}
      ${setting("Show updates", "New episodes and air dates are checked every hour.",
        `<div class="row"><button class="btn" data-action="sync-now" ${sync.running ? "disabled" : ""}>Update shows</button>
          <span class="faint" id="settings-sync">${esc(syncLabel(sync))}</span></div>`)}
      ${setting("Region", "Sets the streaming services in “Where to watch”.",
        dropdown("region", REGIONS.map((r) => [r, regionName(r)]).sort((a, b) => a[1].localeCompare(b[1])), st.region, { label: "Region" }))}
      ${setting("Your streaming services", "Adds a Play button in Up next that opens the show there. Links come from Wikidata.",
        `<div class="chips">${st.streaming.map((s) => `<button class="chip ${s.on ? "on" : ""}" data-action="streaming" data-key="${s.key}" aria-pressed="${s.on}">${esc(s.name)}</button>`).join("")}</div>`)}
      ${setting("Airing-today notification", "Once a day, lists the episodes airing for shows you follow.",
        `<label class="toggle"><input type="checkbox" data-change="notify" ${st.notify ? "checked" : ""} aria-label="Airing-today notification"><i></i></label>`)}
      ${st.putio?.connected ? setting("Ready on put.io notification", "When the next episode of a show you're watching arrives there.",
        `<label class="toggle"><input type="checkbox" data-change="notify-putio" ${st.notify_putio ? "checked" : ""} aria-label="Ready on put.io notification"><i></i></label>`) : ""}
      <section class="setting" id="plex-setting">${plexSetting(st.plex)}</section>
      <section class="setting" id="jellyfin-setting">${jellyfinSetting(st.jellyfin)}</section>
      <section class="setting" id="putio-setting">${putioSetting(st.putio)}</section>
      ${setting("Import from another app", `A list from TV Time, Trakt or a spreadsheet (CSV or JSON), or your Netflix viewing history: on netflix.com, go to
          Account → Profiles → Viewing activity, then <b>Download all</b>. Shows you already track keep their status.`,
        `<label class="btn">Import a file…<input type="file" accept=".csv,.json,text/csv,application/json" data-change="import-file" hidden></label>`)}
      ${setting("Backup", "Importing a backup adds to your library. It replaces nothing.",
        `<div class="row"><a class="btn" href="/api/backup" download>Export backup</a>
          <label class="btn ghost">Import backup…<input type="file" accept="application/json,.json" data-change="restore" hidden></label></div>`)}
      ${setting("Hidden recommendations",
        dismissed.length ? `${plural(dismissed.length, "show")} hidden. Already watched one? “Seen it” counts it as a show you like.` : "Shows you hide from recommendations appear here.",
        dismissed.length ? `<div class="mini-list">${dismissed.map((d) => `<div class="mini-row">${img(d.poster, "", { w: 30, h: 45 })}<span>${esc(d.name || "Unknown show")}</span>
          <button class="btn sm ghost" data-action="seen" data-id="${d.id}" title="Already watched it: counts as a show you like">Seen it</button>
          <button class="btn sm" data-action="undismiss" data-id="${d.id}">Restore</button></div>`).join("")}</div>` : "")}
      ${setting("Feedback", "Opens GitHub (free account needed). Bug reports include your version and OS, nothing else.",
        `<div class="row"><a class="btn" href="${feedbackLinks(st.version).bug}" target="_blank" rel="noopener">Report a bug${ICON.ext}</a>
          <a class="btn" href="${feedbackLinks(st.version).idea}" target="_blank" rel="noopener">Suggest a feature${ICON.ext}</a>
          <a class="btn ghost" href="${feedbackLinks(st.version).waitlist}" target="_blank" rel="noopener">Vote for a phone app${ICON.ext}</a></div>`)}
      ${setting("About", "This product uses the TMDB API but is not endorsed or certified by TMDB.",
        `<dl class="kv"><dt>Version</dt><dd>${esc(st.version)} · ${esc(osName())}</dd><dt>Your data</dt><dd class="mono">${esc(st.db_path)}</dd>
          <dt>Source</dt><dd><a href="https://github.com/Danetag/tv-tracker" target="_blank" rel="noopener">github.com/Danetag/tv-tracker</a> · MIT license</dd></dl>`)}
    </div>`;
}
// ---- Plex
let plexFlow = null; // { state: "waiting" | "choose", servers? } while signing in
// The panel every media server shares: what it does, whether it's in trouble, and its controls once connected
function serverPanel(key, name, p, setup, note = "") {
  const row = (control) => settingRow(name, `Episodes you finish in ${name} get checked off here automatically, every 15 minutes.`, control);
  if (!p?.connected) return row(setup());
  const r = p.last_result;
  const line = p.running ? "Checking what you watched…" : p.error ? p.error
    : p.last_sync ? `Checked ${fmt.ago(p.last_sync)}${r ? ` · ${plural(r.episodes_marked, "episode")} marked${r.added ? `, ${plural(r.added, "show")} added` : ""}` : ""}`
    : "Reading your watch history…";
  return row(`
    <p><b>${esc(p.server || name)}</b>${p.user ? ` as ${esc(p.user)}` : ""} · ${esc(line)}</p>
    <div class="row"><button class="btn" data-action="${key}-sync" ${p.running ? "disabled" : ""}>Check ${name} now</button>
      <button class="btn ghost" data-action="${key}-disconnect">Disconnect</button>${p.error ? `<span class="pill">Needs attention</span>` : ""}</div>
    ${p.connected && note ? `<p class="faint" style="font-size:11px;margin-top:8px">${esc(note)}</p>` : ""}`);
}
const plexSetting = (p) => serverPanel("plex", "Plex", p, plexSetup);
function plexSetup() {
  if (plexFlow?.state === "waiting") return `
    <div class="row"><span class="spin"></span><span style="flex:1">Approve TV Tracker in the Plex page that just opened in your browser.</span>
      <button class="btn ghost" data-action="plex-cancel">Cancel</button></div>`;
  if (plexFlow?.state === "choose") return `
    <p>Which server should TV Tracker read your plays from?</p>
    <div class="row" style="flex-wrap:wrap">${plexFlow.servers.map((x) => `<button class="btn" data-action="plex-choose" data-id="${esc(x.id)}">${esc(x.name)}${x.owned ? "" : " (shared)"}</button>`).join("") || `<span class="faint">No Plex servers answered from this computer.</span>`}
      <button class="btn ghost" data-action="plex-cancel">Cancel</button></div>`;
  return `
    <div class="row"><button class="btn" data-action="plex-signin">Sign in with Plex</button></div>
    <details class="ob-details" style="margin-top:12px"><summary>Use a server address and token instead</summary>
      <form class="row" data-form="plex" style="margin-top:10px;flex-wrap:wrap">
        <input class="input" name="url" placeholder="http://192.168.1.20:32400" autocomplete="off" spellcheck="false" required style="flex:1;min-width:220px">
        <input class="input" name="token" type="password" placeholder="X-Plex-Token" autocomplete="off" spellcheck="false" required style="flex:1;min-width:180px">
        <button class="btn" type="submit">Connect Plex</button>
      </form>
      <p class="faint" style="font-size:11px;margin-top:8px">Find the token in Plex Web: open any episode → ⋯ → Get Info → View XML; it's the <span class="mono">X-Plex-Token</span> at the end of the address.</p>
    </details>`;
}
function repaintPlex(p) {
  const el = $("#plex-setting");
  if (el) el.innerHTML = plexSetting(p);
}
const refreshPlex = () => api("/api/plex").then(repaintPlex).catch(() => {});
let plexPoll = 0;
actions["plex-signin"] = async (b) => {
  b.disabled = true;
  try {
    const pin = await post("/api/plex/pin");
    window.open(pin.url, "_blank", "noopener");
    plexFlow = { state: "waiting" };
    repaintPlex({});
    const run = ++plexPoll, until = Date.now() + 10 * 60 * 1000;
    while (plexPoll === run && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 2000));
      if (plexPoll !== run) return;
      const r = await api(`/api/plex/pin/${pin.id}`);
      if (r.status === "waiting") continue;
      if (r.status === "choose") { plexFlow = { state: "choose", servers: r.servers }; return repaintPlex({}); }
      plexFlow = null;
      if (r.status === "connected") return refreshPlex();
      break; // expired
    }
    if (plexPoll === run) { plexFlow = null; repaintPlex({}); toast("The Plex sign-in timed out. Try again.", { kind: "error" }); }
  } catch (e) { plexFlow = null; repaintPlex({}); fail(e); }
};
actions["plex-cancel"] = () => { plexPoll++; plexFlow = null; repaintPlex({}); };
actions["plex-choose"] = async (b) => {
  try { const p = await post("/api/plex/server", { id: b.dataset.id }); plexFlow = null; repaintPlex(p); }
  catch (e) { fail(e); }
};
actions["plex-sync"] = async (b) => {
  b.disabled = true;
  try { repaintPlex(await post("/api/plex/sync")); }
  catch (e) { fail(e); refreshPlex(); }
};
actions["plex-disconnect"] = async () => {
  const ok = await ask({ title: "Disconnect Plex?", body: "TV Tracker stops reading your Plex plays. Episodes already marked stay marked.",
    actions: [{ label: "Cancel", value: false, kind: "ghost" }, { label: "Disconnect", value: true, kind: "primary" }] });
  if (!ok) return;
  try { repaintPlex(await api("/api/plex", { method: "DELETE" })); } catch (e) { fail(e); }
};
document.addEventListener("submit", async (e) => {
  const form = e.target.closest("[data-form=plex]");
  if (!form) return;
  e.preventDefault();
  const btn = form.querySelector("button");
  btn.disabled = true;
  try { const p = await post("/api/plex/connect", { url: form.url.value, token: form.token.value }); repaintPlex(p); }
  catch (err) { fail(err); btn.disabled = false; }
});

// ---- Jellyfin
const jellyfinSetting = (p) => serverPanel("jellyfin", "Jellyfin", p, () => `
    <form class="row" data-form="jellyfin">
      <input class="input" name="url" placeholder="http://192.168.1.20:8096" autocomplete="off" spellcheck="false" required style="flex:2;min-width:220px">
      <input class="input" name="username" placeholder="Username" autocomplete="off" spellcheck="false" required style="flex:1;min-width:120px">
      <input class="input" name="password" type="password" placeholder="Password" autocomplete="off" style="flex:1;min-width:120px">
      <button class="btn" type="submit">Connect Jellyfin</button>
    </form>
    <p class="faint" style="font-size:11px;margin-top:8px">Your password goes only to your Jellyfin server and isn't saved. Disconnect signs TV Tracker out.</p>`);
function repaintJellyfin(p) {
  const el = $("#jellyfin-setting");
  if (el) el.innerHTML = jellyfinSetting(p);
}
const refreshJellyfin = () => api("/api/jellyfin").then(repaintJellyfin).catch(() => {});
actions["jellyfin-sync"] = async (b) => {
  b.disabled = true;
  try { repaintJellyfin(await post("/api/jellyfin/sync")); }
  catch (e) { fail(e); refreshJellyfin(); }
};
actions["jellyfin-disconnect"] = async () => {
  const ok = await ask({ title: "Disconnect Jellyfin?", body: "TV Tracker stops reading your Jellyfin plays. Episodes already marked stay marked.",
    actions: [{ label: "Cancel", value: false, kind: "ghost" }, { label: "Disconnect", value: true, kind: "primary" }] });
  if (!ok) return;
  try { repaintJellyfin(await api("/api/jellyfin", { method: "DELETE" })); } catch (e) { fail(e); }
};
document.addEventListener("submit", async (e) => {
  const form = e.target.closest("[data-form=jellyfin]");
  if (!form) return;
  e.preventDefault();
  const btn = form.querySelector("button");
  btn.disabled = true;
  try {
    const p = await post("/api/jellyfin/connect", { url: form.url.value, username: form.username.value, password: form.password.value });
    repaintJellyfin(p);
  } catch (err) { fail(err); btn.disabled = false; }
});

// ---- put.io
const putioNote = (p) => p?.remembers === false ? "put.io isn't remembering what you watch. Turn on resuming videos in put.io's settings."
  : p?.last_result?.skipped?.length ? `No matching show found for: ${p.last_result.skipped.join(", ")}` : "";
const putioSetting = (p) => serverPanel("putio", "put.io", p, () => `
    <form class="row" data-form="putio">
      <input class="input" name="token" type="password" placeholder="put.io OAuth token" autocomplete="off" spellcheck="false" required style="flex:1;min-width:220px">
      <button class="btn" type="submit">Connect put.io</button>
      <a class="btn ghost" href="https://app.put.io/oauth" target="_blank" rel="noopener">Get a token${ICON.ext}</a>
    </form>
    <p class="faint" style="font-size:11px;margin-top:8px">On put.io's API page, create an app, then click its key icon to see the token. TV Tracker only reads your files and never changes them.</p>`, putioNote(p));
function repaintPutio(p) {
  const el = $("#putio-setting");
  if (el) el.innerHTML = putioSetting(p);
}
const refreshPutio = () => api("/api/putio").then(repaintPutio).catch(() => {});
actions["putio-sync"] = async (b) => {
  b.disabled = true;
  try { repaintPutio(await post("/api/putio/sync")); }
  catch (e) { fail(e); refreshPutio(); }
};
actions["putio-disconnect"] = async () => {
  const ok = await ask({ title: "Disconnect put.io?", body: "TV Tracker forgets your token and stops reading what you watch. Episodes already marked stay marked.",
    actions: [{ label: "Cancel", value: false, kind: "ghost" }, { label: "Disconnect", value: true, kind: "primary" }] });
  if (!ok) return;
  try { repaintPutio(await api("/api/putio", { method: "DELETE" })); } catch (e) { fail(e); }
};
document.addEventListener("submit", async (e) => {
  const form = e.target.closest("[data-form=putio]");
  if (!form) return;
  e.preventDefault();
  const btn = form.querySelector("button");
  btn.disabled = true;
  try { repaintPutio(await post("/api/putio/connect", { token: form.token.value })); }
  catch (err) { fail(err); btn.disabled = false; }
});

// ---- importing files (settings + onboarding): CSV/JSON lists and Netflix history
async function importFile(file) {
  const text = await file.text();
  let body;
  try { body = /^\s*[[{]/.test(text) ? (() => { const j = JSON.parse(text); return { shows: Array.isArray(j) ? j : j.shows }; })() : { csv: text }; }
  catch { throw new Error("That .json file can't be read: it's damaged or incomplete. Export it again, or use a CSV."); }
  const run = async (payload, label) => {
    const pt = progressToast(`Reading ${label}…`);
    // the server reports progress over the live-updates stream
    const onProgress = (e) => { const p = JSON.parse(e.data); if (p.total) pt.set(`Importing ${label}: ${p.done} of ${plural(p.total, "show")}`, p.done / p.total); };
    const src = liveEvents;
    src?.addEventListener("import", onProgress);
    try { return await post("/api/import", payload); }
    finally { src?.removeEventListener("import", onProgress); pt.close(); }
  };
  try {
    return await run(body, file.name);
  } catch (e) {
    if (e.code !== "NETFLIX_PROFILE") throw e;
    // the full Netflix data download covers every profile on the account
    const profile = await ask({ title: "Whose viewing history?", body: "This Netflix file has several profiles. Import one of them.",
      actions: [...e.data.profiles.map((p) => ({ label: p, value: p })), { label: "Cancel", value: null, kind: "ghost" }] });
    if (!profile) return null;
    return run({ ...body, profile }, `${profile}'s history`);
  }
}
const importSummary = (r) => `Imported ${plural(r.added, "new show")} and ${plural(r.episodes_marked, "watched episode")}` +
  `${r.only_tried ? ` · ${r.only_tried} you only tried went to Dropped` : ""}` +
  `${r.failed ? ` · ${r.failed} not found` : ""}${r.skipped ? ` · ${plural(r.skipped, "movie")} skipped` : ""}`;
changeHandlers["import-file"] = async (el) => {
  const file = el.files[0];
  el.value = "";
  if (!file) return;
  try { const r = await importFile(file); if (r) { toast(importSummary(r)); cache.clear(); } } catch (e) { fail(e); }
};

function syncLabel(s) {
  if (s.running) return `Updating ${s.done} of ${plural(s.total, "show")}…`;
  if (s.lastRun) return `Updated ${fmt.ago(s.lastRun)}${s.error ? `. Some shows failed: ${s.error}` : ""}`;
  return "Not updated yet";
}
document.addEventListener("submit", async (e) => {
  const form = e.target.closest("[data-form=key]");
  if (!form) return;
  e.preventDefault();
  const btn = form.querySelector("button");
  btn.disabled = true;
  try {
    await post("/api/settings", { tmdb_api_key: form.key.value });
    toast("TMDB key saved");
    cache.clear();
    route();
  } catch (err) { fail(err); btn.disabled = false; }
});
// the control already moved: put it back
const settingFailed = (e) => { fail(e); route(); };
changeHandlers.region = (el) => post("/api/settings", { region: el.value }).catch(settingFailed);
changeHandlers.year = (el) => go(`#year/${el.value}`);
actions.streaming = (btn) => {
  btn.classList.toggle("on");
  btn.setAttribute("aria-pressed", btn.classList.contains("on"));
  const services = [...btn.parentElement.querySelectorAll(".on")].map((b) => b.dataset.key);
  return post("/api/streaming", { services }).catch(settingFailed);
};
changeHandlers["notify-putio"] = (el) => post("/api/settings", { notify_putio: el.checked }).catch(settingFailed);
changeHandlers.notify = (el) => post("/api/settings", { notify: el.checked }).catch(settingFailed);
changeHandlers.restore = async (el) => {
  const file = el.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const r = await post("/api/restore", data);
    toast(`Imported ${plural(r.shows, "new show")} and ${plural(r.watched, "watched episode")}`);
    cache.clear();
    route();
  } catch (err) { fail(err instanceof SyntaxError ? new Error("That isn't a TV Tracker backup. Choose the .json file you got from Export backup.") : err); }
  el.value = "";
};
actions["sync-now"] = async (b) => {
  b.disabled = true;
  try { await post("/api/sync", { force: true }); } catch (e) { fail(e); b.disabled = false; }
};
actions.undismiss = async (b) => {
  try {
    await post(`/api/shows/${b.dataset.id}/undismiss`);
    passedIds.delete(Number(b.dataset.id));
    b.closest(".mini-row").remove();
    cache.delete("/api/recommendations");
  } catch (e) { fail(e); }
};

// ------------------------------------------------------------------ live updates (SSE)

let lastSync = null;
function paintSync(s) {
  const el = $("#sync-status");
  if (s.running) {
    el.innerHTML = `Updating ${s.done} of ${s.total}<div class="bar"><i style="width:${s.total ? (s.done / s.total) * 100 : 0}%"></i></div>`;
  } else {
    el.textContent = s.lastRun ? `Updated ${fmt.ago(s.lastRun)}` : "";
  }
  const st = $("#settings-sync");
  if (st) st.textContent = syncLabel(s);
  lastSync = s;
}
setInterval(() => lastSync && !lastSync.running && paintSync(lastSync), 60_000);

let libTimer;
function softRefresh() {
  clearTimeout(libTimer);
  libTimer = setTimeout(() => {
    if (dialog.open) return;
    if (["up-next", "calendar", "shows", "stats"].includes(current.route)) route();
    else prefetchSoon();
  }, 400);
}
let liveEvents = null; // the current live-updates stream (imports listen to it for progress)
function connectEvents() {
  const es = (liveEvents = new EventSource("/api/events"));
  es.addEventListener("sync", (e) => {
    const s = JSON.parse(e.data);
    const finished = lastSync?.running && !s.running;
    paintSync(s);
    if (finished) softRefresh();
  });
  es.addEventListener("library", softRefresh);
es.addEventListener("plex", (e) => { if (!plexFlow) repaintPlex(JSON.parse(e.data)); });
es.addEventListener("jellyfin", (e) => repaintJellyfin(JSON.parse(e.data)));
es.addEventListener("putio", (e) => repaintPutio(JSON.parse(e.data)));
  es.addEventListener("show", (e) => {
    const { id } = JSON.parse(e.data);
    if (current.route === "show" && Number(current.arg) === id && !dialog.open) {
      fetchFresh(`/api/shows/${id}`).then((r) => {
        if (r.changed && current.route === "show" && Number(current.arg) === id) { S.show = r.data; paintShow(); }
      }).catch(() => {});
    } else cache.delete(`/api/shows/${id}`);
  });
  es.onerror = () => { es.close(); setTimeout(connectEvents, 3000); };
}

// ------------------------------------------------------------------ ONBOARDING
// First launch: welcome → connect TMDB (the one real hurdle) → add a few shows → done.

const OB_STEPS = [["", "Welcome"], ["tmdb", "Connect TMDB"], ["shows", "Add shows"]];
const TMDB_FORM = [
  ["Type of use", "Personal"],
  ["Application name", "TV Tracker"],
  ["Application URL", "https://github.com/Danetag/tv-tracker"],
  ["Application summary", "A personal TV show tracker that runs on my own computer."],
];
function obRail(step) {
  const i = OB_STEPS.findIndex(([k]) => k === step);
  return `<ol class="ob-rail" aria-label="Setup steps">${OB_STEPS.map(([k, label], j) =>
    `<li class="${j < i || step === "done" ? "done" : j === i ? "on" : ""}" ${j === i ? 'aria-current="step"' : ""}><b>${j + 1}</b>${label}</li>`).join("")}</ol>`;
}
const testCard = `<div class="ob-tv" aria-hidden="true">
  <svg viewBox="0 0 400 420" role="presentation">
    <defs>
      <pattern id="tv-scan" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="4" height="1.4" fill="#7a3d0a" opacity=".07"/></pattern>
      <clipPath id="tv-glass"><rect x="90" y="128" width="220" height="190" rx="32"/></clipPath>
    </defs>
    <ellipse cx="200" cy="408" rx="120" ry="7" fill="#05060c" opacity=".55"/>
    <g fill="none" stroke="#ece7dc" stroke-linecap="round">
      <path d="M200 90 156 22M200 90 244 22" stroke-width="5"/>
      <path d="M126 360 110 402M274 360 290 402" stroke-width="13"/>
    </g>
    <circle cx="156" cy="22" r="7" fill="#ece7dc"/><circle cx="244" cy="22" r="7" fill="#ece7dc"/>
    <rect x="178" y="84" width="44" height="14" rx="7" fill="#d8d0bf"/>
    <rect x="56" y="100" width="288" height="270" rx="60" fill="#c9c0ad"/>
    <rect x="56" y="92" width="288" height="270" rx="60" fill="#ece7dc"/>
    <rect x="72" y="100" width="256" height="34" rx="17" fill="#fff" opacity=".18"/>
    <rect x="80" y="118" width="240" height="210" rx="40" fill="#3b2716"/>
    <g clip-path="url(#tv-glass)">
      <rect x="90" y="128" width="220" height="190" fill="#ffb547"/>
      <rect x="90" y="128" width="220" height="190" fill="url(#tv-scan)"/>
      <path d="M90 128h140c-58 20-104 66-140 130z" fill="#fff" opacity=".16"/>
    </g>
    <g>
      <circle cx="200" cy="223" r="38" fill="#0e1120"/>
      <path d="M184 224l11 11 22-24" fill="none" stroke="#ffb547" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
  </svg></div>`;

function renderWelcome(step) {
  main.scrollTop = 0;
  if (step === "tmdb") return paintObTmdb();
  if (step === "shows") return paintObShows();
  if (step === "done") return paintObDone();
  view.innerHTML = `<div class="ob">${obRail("")}
    <section class="ob-hero">
      <div class="ob-copy">
        <h1>Track the shows you watch</h1>
        <p class="ob-lead">Check off episodes, see what airs next, and get recommendations. No account: your library stays on this computer.</p>
        <div class="ob-actions">
          <a class="btn primary lg" href="#welcome/tmdb">Get started</a>
          <label class="btn ghost lg">Restore a backup…<input type="file" accept=".json,application/json" data-change="restore" hidden></label>
        </div>
      </div>
      ${testCard}
    </section></div>`;
}

function paintObTmdb() {
  const st = cached("/api/settings");
  view.innerHTML = `<div class="ob">${obRail("tmdb")}
    <section class="ob-split">
      <div class="ob-copy">
        <h1>Connect to TMDB</h1>
        <p class="ob-lead">Show details, episodes, air dates and posters come from TMDB, a free community database. TV Tracker needs your own free API key to use it.</p>
        <ol class="ob-steps">
          <li><b>1</b><div><h3>Create a free TMDB account</h3>
            <p>Already have one? Just log in.</p>
            <a class="btn sm" href="https://www.themoviedb.org/signup" target="_blank" rel="noopener">Open sign-up ${ICON.ext}</a></div></li>
          <li><b>2</b><div><h3>Request an API key</h3>
            <p>In your account settings, open <b>API</b>, choose <b>Developer</b> and accept the terms.</p>
            <div class="row-btns"><a class="btn sm" href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener">Open API settings ${ICON.ext}</a></div>
            <details class="ob-details"><summary>What to put in the form</summary>
              <dl class="ob-form">${TMDB_FORM.map(([k, v]) => `<dt>${k}</dt><dd><span>${esc(v)}</span><button class="copy" data-action="ob-copy" data-text="${esc(v)}" aria-label="Copy ${k}">Copy</button></dd>`).join("")}</dl>
            </details></div></li>
          <li><b>3</b><div><h3>Paste your key here</h3>
            <p>Either the <b>API Key</b> or the longer <b>API Read Access Token</b> works.</p>
            <form class="ob-key">
              <input class="input mono" id="ob-key" placeholder="Paste your key" autocomplete="off" spellcheck="false" aria-label="TMDB API key" ${st?.has_key ? `value="${esc(st.key_hint)}"` : ""}>
              <button class="btn primary" type="submit">Save key</button>
            </form>
            <p class="ob-status" id="ob-status" role="status">${st?.has_key ? `<span class="ok">${ICON.check} Connected.</span> <a href="#welcome/shows">Continue</a>` : ""}</p></div></li>
        </ol>
      </div>
      <figure class="ob-mock" aria-label="Where to find the key on TMDB's API page">
        <div class="ob-mock-bar"><i></i><i></i><i></i><span>themoviedb.org/settings/api</span></div>
        <div class="ob-mock-body">
          <div class="ob-mock-h">API</div>
          <div class="ob-mock-row"><div class="lbl">API Read Access Token</div><div class="val long">eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOi••••••••••••••••••••••••</div></div>
          <div class="ob-mock-row hi"><div class="lbl">API Key</div><div class="val">3f2a8c••••••••••••••••••••91d0</div><em>copy this one</em></div>
          <div class="ob-mock-row dim"><div class="lbl">Request an API Key</div><div class="val">Developer · Professional</div></div>
        </div>
        <figcaption>Your keys appear on TMDB's API page once the request is approved, usually instantly.</figcaption>
      </figure>
    </section>
    <div class="ob-nav"><a class="btn ghost" href="#welcome">Back</a><a class="link-faint" href="#settings">I'll do this later</a></div></div>`;
  const input = $("#ob-key");
  if (!st?.has_key) setTimeout(() => input.focus({ preventScroll: true }), 250);
  input.addEventListener("paste", () => setTimeout(() => obSubmitKey(), 0));
  $(".ob-key").addEventListener("submit", (e) => { e.preventDefault(); obSubmitKey(); });
}
let obChecking = false;
async function obSubmitKey() {
  const input = $("#ob-key"), out = $("#ob-status");
  const key = input.value.trim().replace(/^bearer\s+/i, "");
  if (!key || key.startsWith("••••") || obChecking) return;
  obChecking = true;
  input.disabled = true;
  out.innerHTML = `<span class="spin" aria-hidden="true"></span> Checking with TMDB…`;
  try {
    await post("/api/settings", { tmdb_api_key: key });
    cache.delete("/api/settings");
    await fetchFresh("/api/settings");
    out.innerHTML = `<span class="ok">${ICON.check} Connected.</span> Loading shows…`;
    $(".ob-key").classList.add("ok");
    prefetch("/api/explore");
    setTimeout(() => current.route === "welcome" && go("#welcome/shows"), 900);
  } catch (e) {
    out.innerHTML = `<span class="err">${esc(e.message)}</span> Check you copied the whole key, with no spaces.`;
    input.disabled = false;
    input.select();
  } finally { obChecking = false; }
}
actions["ob-copy"] = async (b) => {
  try { await navigator.clipboard.writeText(b.dataset.text); b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1400); } catch { toast("Couldn't copy. Select the text and copy it yourself.", { kind: "error" }); }
};

const obPicked = new Map(); // id -> name, shows added during onboarding
function obPoster(s) {
  const on = obPicked.has(s.id) || s.list_status;
  return `<button class="ob-pick ${on ? "on" : ""}" data-action="ob-pick" data-id="${s.id}" data-name="${esc(s.name)}" aria-pressed="${!!on}">
    ${img(s.poster, s.name, { name: s.name })}<span class="ob-check">${ICON.check}</span>
    <span class="name">${esc(s.name)}</span><span class="sub">${esc((s.first_air_date || "").slice(0, 4))}</span></button>`;
}
function paintObShows() {
  view.innerHTML = `<div class="ob ob-wide">${obRail("shows")}
    <header class="ob-shows-head">
      <div><h1>What are you watching?</h1>
        <p class="ob-lead">Pick a few shows to follow.</p></div>
      <label class="search ob-search"><input type="search" id="ob-q" placeholder="Search for a show" autocomplete="off" spellcheck="false" aria-label="Search for a show"></label>
    </header>
    <div id="ob-grid" class="ob-grid">${skelCard.repeat(12)}</div>
    <div class="ob-bottom">
      <div class="ob-imports">
        <label class="btn sm ghost">Import a list or Netflix history…<input type="file" accept=".csv,.json,text/csv,application/json" data-change="ob-import" hidden></label>
        <label class="btn sm ghost">Restore a backup…<input type="file" accept=".json,application/json" data-change="restore" hidden></label>
      </div>
      <div class="ob-go"><span id="ob-count" class="faint"></span><a class="btn primary lg" href="#welcome/done" id="ob-next">Continue</a></div>
    </div></div>`;
  const fill = (list) => { const g = $("#ob-grid"); if (g) g.innerHTML = list.length ? list.slice(0, 36).map(obPoster).join("") : `<p class="faint">No shows found.</p>`; };
  // shows already in the library (picked earlier, imported, restored) stay visible and selected, up front
  const popular = () => Promise.all([fetchFresh("/api/library"), fetchFresh("/api/explore")]).then(([{ data: lib }, { data }]) => {
    for (const x of lib) obPicked.set(x.id, x.name);
    obCount();
    const seen = new Set();
    fill([...lib.map((x) => ({ ...x, list_status: x.list_status || "following" })), ...data.trending, ...data.popular, ...data.top_rated]
      .filter((x) => x.poster && !seen.has(x.id) && seen.add(x.id)));
  }).catch((e) => { const g = $("#ob-grid"); if (g) g.innerHTML = errorView(e); });
  popular();
  let t;
  $("#ob-q").addEventListener("input", (e) => {
    clearTimeout(t);
    const q = e.target.value.trim();
    t = setTimeout(() => (q ? api(`/api/search?q=${encodeURIComponent(q)}`).then((r) => fill(r.filter((x) => x.poster))).catch(fail) : popular()), 220);
  });
}
function obCount() {
  const n = obPicked.size, el = $("#ob-count");
  if (el) el.textContent = n ? `${plural(n, "show")} added` : "";
  const next = $("#ob-next");
  if (next) next.textContent = n ? "Continue" : "Skip for now";
}
actions["ob-pick"] = async (b) => {
  const id = Number(b.dataset.id);
  const on = !b.classList.contains("on");
  b.classList.toggle("on", on);
  b.setAttribute("aria-pressed", on);
  try {
    if (on) {
      const r = await post(`/api/shows/${id}/status`, { status: "following" });
      obPicked.set(id, b.dataset.name);
      patchCache("/api/library", (lib) => r.library && !lib.some((x) => x.id === id) && lib.push(r.library));
    } else {
      await api(`/api/shows/${id}?hide=0`, { method: "DELETE" });
      obPicked.delete(id);
      patchCache("/api/library", (lib) => { const i = lib.findIndex((x) => x.id === id); if (i >= 0) lib.splice(i, 1); });
    }
    obCount();
  } catch (e) { b.classList.toggle("on", !on); fail(e); }
};
changeHandlers["ob-import"] = async (el) => {
  const file = el.files[0];
  el.value = "";
  if (!file) return;
  try {
    const r = await importFile(file);
    if (!r) return;
    for (const x of r.results) if (x.ok && x.id) obPicked.set(x.id, x.name);
    cache.delete("/api/library");
    obCount();
    toast(importSummary(r));
  } catch (e) { fail(e); }
};
function paintObDone() {
  localStorage.setItem("onboarded", "1");
  const names = [...obPicked.values()];
  view.innerHTML = `<div class="ob">${obRail("done")}
    <section class="ob-hero ob-done">
      <div class="ob-copy">
        <h1>Setup complete</h1>
        <p class="ob-lead">${names.length ? `Following ${esc(names.slice(0, 3).join(", "))}${names.length > 3 ? ` and ${names.length - 3} more` : ""}. Episodes and air dates are syncing in the background.` : "Find shows any time with search or Explore."}</p>
        <ul class="ob-tips">
          <li><kbd>⌘K</kbd><span>Search any show</span></li>
          <li><span class="ob-tip-ico">${ICON.check}</span><span>Check off episodes from Up next</span></li>
          <li><span class="ob-tip-ico">${ICON.x}</span><span>Pass on recommendations to teach them your taste</span></li>
        </ul>
        <div class="ob-actions"><a class="btn primary lg" href="#up-next">Open TV Tracker</a></div>
      </div>
      ${testCard}
    </section></div>`;
}

// ------------------------------------------------------------------ keyboard + boot

window.tvt = {
  focusSearch: () => { searchInput.focus(); searchInput.select(); },
  syncNow: () => post("/api/sync", { force: true }).then(() => toast("Updating every show…")).catch(fail),
};
document.addEventListener("keydown", (e) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); window.tvt.focusSearch(); }
  else if (!typing && e.key === "/") { e.preventDefault(); window.tvt.focusSearch(); }
  else if (!window.native && (e.metaKey || e.ctrlKey) && /^[1-5]$/.test(e.key)) {
    e.preventDefault();
    go(["#up-next", "#calendar", "#shows", "#explore", "#stats"][Number(e.key) - 1]);
  }
});

async function notifyAiringToday() {
  if (!window.native) return;
  const key = "notified-" + todayStr();
  if (localStorage.getItem(key)) return;
  try {
    const st = cached("/api/settings") || (await fetchFresh("/api/settings")).data;
    if (!st.notify) return;
    const cal = (await fetchFresh("/api/calendar?days=1")).data.filter((e) => e.air_date === todayStr());
    if (!cal.length) return;
    localStorage.setItem(key, "1");
    const names = [...new Set(cal.map((e) => e.show_name))];
    window.native.notify(`Airing today: ${plural(cal.length, "episode")}`, names.slice(0, 4).join(", ") + (names.length > 4 ? ` +${names.length - 4} more` : ""), "#calendar");
  } catch {}
}

window.addEventListener("hashchange", route);
// first launch: no TMDB key yet → onboarding
fetchFresh("/api/settings")
  .then(({ data }) => { if (!data.has_key && parseHash().route !== "welcome") history.replaceState(null, "", "#welcome"); })
  .catch(() => {})
  .finally(route);
connectEvents();
// warm the other main views while idle, so first visits are instant too
(window.requestIdleCallback || setTimeout)(() => {
  ["/api/up-next", "/api/library", "/api/calendar?days=14", `/api/calendar?days=${calDays}`, "/api/settings"].forEach(prefetch);
  setTimeout(() => { prefetch("/api/explore"); prefetch("/api/stats"); prefetch("/api/history?limit=60"); notifyAiringToday(); }, 1200);
});
