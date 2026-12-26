// Draws the year in review as a 1080×1350 picture. Loaded before app.js; the page shows this
// same canvas, so what you see is exactly what you save.
window.drawYear = async function drawYear(canvas, d, labels) {
  const W = 1080, H = 1350, M = 72;
  const C = { night: "#0e1120", panel: "#1d2238", line: "#343b5a", paper: "#ece7dc", dim: "#a3a5b6", tally: "#ffb547" };
  const display = (px, w = 640) => `${w} ${px}px Bricolage, system-ui, sans-serif`;
  const mono = (px) => `400 ${px}px "Plex Mono", ui-monospace, monospace`;
  const load = (src) => new Promise((done) => {
    if (!src) return done(null);
    const im = new Image();
    im.crossOrigin = "anonymous"; // TMDB allows it; without it the canvas couldn't be saved
    im.onload = () => done(im);
    im.onerror = () => done(null);
    // its own address: the browser may hold a copy from an ordinary <img>, which a canvas can't use
    im.src = src + "?canvas";
  });
  const top = d.top_shows.slice(0, 3);
  const [posters] = await Promise.all([
    Promise.all(top.map((s) => load(s.poster))),
    document.fonts.load(display(40)).catch(() => {}),
    document.fonts.load(mono(24)).catch(() => {}),
  ]);
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext("2d");
  const text = (s, x, y, font, color, align = "left") => { g.font = font; g.fillStyle = color; g.textAlign = align; g.fillText(s, x, y); };
  const fit = (s, max, font) => {
    g.font = font;
    if (g.measureText(s).width <= max) return s;
    while (s.length > 1 && g.measureText(s + "…").width > max) s = s.slice(0, -1);
    return s.trimEnd() + "…";
  };

  g.fillStyle = C.night;
  g.fillRect(0, 0, W, H);

  // the year, set as wide as the page
  let size = 460;
  g.font = display(size, 700);
  size *= (W - 2 * M) / g.measureText(String(d.year)).width;
  size = Math.min(size, 400);
  const base = 100 + size * 0.7;
  text("My year in TV", M, 92, display(40), C.dim);
  text("TV Tracker", W - M, 92, mono(24), C.dim, "right");
  text(String(d.year), M - size * 0.03, base + 28, display(size, 700), C.paper);

  // most watched, overlapping the numerals like posters pasted over a wall
  const gap = 24, pw = (W - 2 * M - 2 * gap) / 3, ph = pw * 1.5, py = base - 24;
  top.forEach((s, i) => {
    const x = M + i * (pw + gap);
    g.save();
    g.beginPath();
    g.roundRect(x, py, pw, ph, 14);
    g.fillStyle = C.panel;
    g.shadowColor = "rgba(0,0,0,.55)"; g.shadowBlur = 40; g.shadowOffsetY = 14;
    g.fill();
    g.shadowColor = "transparent";
    g.clip();
    if (posters[i]) g.drawImage(posters[i], x, py, pw, ph);
    else text(fit(s.name, pw - 40, display(32)), x + 20, py + ph - 28, display(32), C.paper);
    g.restore();
    text(fit(s.name, pw, display(28)), x, py + ph + 44, display(28), C.paper);
    text(labels.hours(s.minutes), x, py + ph + 78, mono(22), C.dim);
  });

  // totals
  const ty = py + ph + 186, col = pw + gap;
  [[...labels.hours(d.minutes).split(" "), C.tally], [labels.number(d.episodes), d.episodes === 1 ? "episode" : "episodes", C.paper], [labels.number(d.shows), d.shows === 1 ? "show" : "shows", C.paper]]
    .forEach(([n, l, c], i) => {
      text(n, M + i * col, ty, display(84), c);
      text(l, M + i * col, ty + 36, mono(24), C.dim);
    });

  // twelve months, one lit
  const my = H - 118, mw = (W - 2 * M - 11 * 10) / 12, max = Math.max(1, ...d.months.map((m) => m.minutes)), room = my - (ty + 66);
  d.months.forEach((m, i) => {
    const h = m.minutes ? Math.max(6, (m.minutes / max) * room) : 3, x = M + i * (mw + 10);
    g.fillStyle = i + 1 === d.best_month ? C.tally : C.line;
    g.fillRect(x, my - h, mw, h);
    text(labels.month(i + 1, "narrow"), x + mw / 2, my + 28, mono(20), i + 1 === d.best_month ? C.tally : C.dim, "center");
  });
  if (d.binge) text(fit(`Longest binge: ${d.binge.episodes} episodes of ${d.binge.name}, ${labels.day(d.binge.day)}`, W - 2 * M, mono(24)), M, H - 36, mono(24), C.dim);
};
