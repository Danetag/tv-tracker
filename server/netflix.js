// Netflix viewing history → import rows.
//
// Two files exist:
//  - "Download all" on netflix.com/viewingactivity (one profile): columns Title, Date
//  - the full account data download, CONTENT_INTERACTION/ViewingActivity.csv:
//    Profile Name, Start Time (UTC), Duration, Attributes, Title, Supplemental Video Type, ...
// Titles look like "Show: Season 2: Episode Name", "Show: Limited Series: Episode",
// "Show: Part 3: Episode". Plain titles are movies, and are skipped.

const SEASON_RE = /^(season|series|part|volume|vol\.?|chapter|book|collection|limited series|miniseries|temporada|saison|staffel|stagione)\b(.*)$/i;
const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };

const detect = (records) => {
  const k = Object.keys(records[0] || {});
  return k.includes("title") && (k.includes("date") || (k.includes("start time") && k.includes("profile name"))) &&
    !k.some((x) => ["tmdb_id", "tvdb_id", "imdb_id", "progress", "episodes"].includes(x));
};

// "Show: Season 2: Episode" → { show, season, episode, strong }
function parseTitle(title) {
  const segs = String(title || "").split(": ").map((s) => s.trim()).filter(Boolean);
  // "Season 2", "Part 3", "Limited Series", or the show's own name plus a number ("Stranger Things 4")
  const own = (j) => { const m = segs[j].match(/^(.+?)\s+(\d+)$/); return m && m[1].toLowerCase() === segs.slice(0, j).join(": ").toLowerCase() ? Number(m[2]) : null; };
  const i = segs.findIndex((s, j) => j > 0 && j < segs.length - 1 && (SEASON_RE.test(s) || own(j)));
  if (i > 0 && own(i)) return { show: segs.slice(0, i).join(": "), season: own(i), exact: true, episode: segs.slice(i + 1).join(": "), strong: true };
  if (i > 0) {
    const [, kind, rest] = segs[i].match(SEASON_RE);
    const num = (rest.match(/\d+/) || [])[0] ?? WORDS[rest.trim().toLowerCase()];
    const season = /limited|mini/i.test(kind) ? 1 : num ? Number(num) : null;
    // "Season 2" is a real season number; "Part 3" / "Volume 2" are only a hint
    const exact = /^(season|series|temporada|saison|staffel|stagione|limited series|miniseries)$/i.test(kind.replace(/\.$/, ""));
    return { show: segs.slice(0, i).join(": "), season, exact, episode: segs.slice(i + 1).join(": ") || null, strong: true };
  }
  // "Show: Episode name" could also be a movie with a subtitle: checked against TMDB later
  if (segs.length >= 2) return { show: segs[0], season: null, episode: segs.slice(1).join(": "), strong: false };
  return null; // a movie
}

// Netflix's short dates follow the account's locale: 12/21/26 (US) or 21/12/2026
function dateParser(values) {
  const parts = values.map((v) => String(v).match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/)).filter(Boolean);
  const dayFirst = parts.some((m) => Number(m[1]) > 12);
  return (v) => {
    const s = String(v || "").trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return new Date(s.replace(" ", "T") + (s.length > 10 && !/[zZ+]/.test(s.slice(10)) ? "Z" : ""));
    const m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
    if (!m) return null;
    const [a, b, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const year = y < 100 ? 2000 + y : y;
    return new Date(Date.UTC(year, (dayFirst ? b : a) - 1, dayFirst ? a : b, 20));
  };
}

const seconds = (d) => String(d || "").split(":").reduce((t, x) => t * 60 + Number(x || 0), 0);

function toRows(records, { profile } = {}) {
  let list = records;
  if (records[0] && "profile name" in records[0]) {
    const profiles = [...new Set(records.map((r) => r["profile name"]).filter(Boolean))];
    if (profile) {
      list = records.filter((r) => r["profile name"].toLowerCase() === String(profile).toLowerCase());
      if (!list.length) throw Object.assign(new Error(`No profile named "${profile}" in this file. Profiles: ${profiles.join(", ")}`), { status: 400 });
    } else if (profiles.length > 1) {
      throw Object.assign(new Error(`This Netflix file has ${profiles.length} profiles. Choose one: ${profiles.join(", ")}`), { status: 400, code: "NETFLIX_PROFILE", profiles });
    }
    // trailers and previews, and plays under two minutes
    list = list.filter((r) => !r["supplemental video type"] && (!r.duration || seconds(r.duration) >= 120));
  }
  const parse = dateParser(list.map((r) => r.date || r["start time"]));
  const shows = new Map();
  for (const r of list) {
    const t = parseTitle(r.title);
    if (!t || !t.episode) continue;
    const key = t.show.toLowerCase();
    if (!shows.has(key)) shows.set(key, { title: t.show, strong: false, episodes: new Map() });
    const s = shows.get(key);
    s.strong ||= t.strong;
    const at = parse(r.date || r["start time"]);
    const ek = `${t.season}|${t.episode.toLowerCase()}`;
    const prev = s.episodes.get(ek);
    if (!prev || (at && (!prev.at || at < prev.at))) s.episodes.set(ek, { at, season: t.season, exact: !!t.exact, title: t.episode });
  }
  return [...shows.values()].map((s) => ({
    title: s.title,
    source: "netflix",
    // without a "Season N" anywhere, the show might be a movie: only accept an exact TMDB TV match
    ...(s.strong ? {} : { maybe_movie: true, exact_title: true }),
    episodes: [...s.episodes.values()].map((e) => ({ title: e.title, ...(e.season ? { [e.exact ? "season" : "season_hint"]: e.season } : {}), ...(e.at && !isNaN(e.at) ? { watched_at: e.at.toISOString() } : {}) })),
  }));
}

module.exports = { detect, toRows, parseTitle, dateParser };
