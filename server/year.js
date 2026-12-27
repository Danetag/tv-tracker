// Year in review. Only counts episodes whose date is believable: importing a history or
// catching up on old shows stamps whole libraries with one day, and that isn't watching.
const { db } = require("./db");
const tmdb = require("./tmdb");

const BATCH = 6; // this many episodes of a show checked off in the same second: a catch-up, not a viewing
const DAY_MAX = 16 * 60; // minutes; nobody watches more than this in a day
const BINGE_MIN = 3;

const json = (s) => { try { return JSON.parse(s) || []; } catch { return []; } };

function rows() {
  return db.prepare(`
    SELECT w.show_id, w.watched_at AS at, date(w.watched_at, 'localtime') AS day,
           s.name, s.poster_path, s.genres, s.rating, COALESCE(e.runtime, s.runtime, 30) AS minutes,
           -- "seen it" and undated imports are filed under the air date, at 20:00:00
           (time(w.watched_at) = '20:00:00' AND date(w.watched_at) = e.air_date) AS guessed
    FROM watched_episodes w JOIN shows s ON s.id = w.show_id
    LEFT JOIN episodes e ON e.show_id = w.show_id AND e.season_number = w.season_number AND e.episode_number = w.episode_number
    WHERE w.season_number > 0`).all();
}

// Splits watches into real ones and ones with a made-up date
function believable(list) {
  const count = (items, key, by = () => 1) => { const m = new Map(); for (const x of items) m.set(key(x), (m.get(key(x)) || 0) + by(x)); return m; };
  const batchKey = (x) => x.show_id + "@" + x.at;
  const batches = count(list, batchKey);
  const dated = list.filter((x) => !x.guessed);
  // over the limit, it was a day of catching up: nothing on it can be trusted, small batches included
  const perDay = count(dated, (x) => x.day, (x) => x.minutes);
  // a round time (midnight, noon) is a date without a time, as Netflix gives: same-second is normal there
  return dated.filter((x) => perDay.get(x.day) <= DAY_MAX && (/:[03]0:00$/.test(x.at) || batches.get(batchKey(x)) < BATCH));
}

function yearReview(wanted) {
  const all = rows(), real = believable(all);
  const years = [...new Set(real.map((x) => Number(x.day.slice(0, 4))))].sort((a, b) => b - a);
  const now = new Date();
  // in January, last year is the one worth looking back on
  const usual = now.getMonth() === 0 && years.includes(now.getFullYear() - 1) ? now.getFullYear() - 1 : now.getFullYear();
  const year = wanted || (years.includes(usual) ? usual : years[0] || usual);
  const inYear = (x) => x.day.startsWith(year + "-");
  const list = real.filter(inYear);

  const shows = new Map(), genres = new Map(), sittings = new Map();
  const months = Array.from({ length: 12 }, () => ({ episodes: 0, minutes: 0 }));
  for (const x of list) {
    const s = shows.get(x.show_id) || { id: x.show_id, name: x.name, poster: tmdb.posterLarge(x.poster_path), rating: x.rating, episodes: 0, minutes: 0 };
    s.episodes++; s.minutes += x.minutes; shows.set(x.show_id, s);
    const m = months[Number(x.day.slice(5, 7)) - 1];
    m.episodes++; m.minutes += x.minutes;
    for (const g of json(x.genres)) genres.set(g, (genres.get(g) || 0) + x.minutes);
    const k = x.day + "/" + x.show_id;
    const b = sittings.get(k) || { day: x.day, show_id: x.show_id, name: x.name, episodes: 0, minutes: 0 };
    b.episodes++; b.minutes += x.minutes; sittings.set(k, b);
  }
  const top = [...shows.values()].sort((a, b) => b.minutes - a.minutes || b.episodes - a.episodes);
  const best = Math.max(...months.map((m) => m.minutes));
  return {
    year,
    years,
    episodes: list.length,
    minutes: list.reduce((n, x) => n + x.minutes, 0),
    shows: top.length,
    days: new Set(list.map((x) => x.day)).size,
    months,
    best_month: best ? months.findIndex((m) => m.minutes === best) + 1 : null,
    binge: [...sittings.values()].filter((b) => b.episodes >= BINGE_MIN).sort((a, b) => b.minutes - a.minutes)[0] || null,
    top_shows: top.slice(0, 5),
    top_genres: [...genres].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, minutes]) => ({ name, minutes })),
    loved: top.filter((s) => s.rating >= 3).sort((a, b) => b.rating - a.rating).map(({ id, name }) => ({ id, name })),
    not_counted: all.filter(inYear).length - list.length,
  };
}

module.exports = { yearReview };
