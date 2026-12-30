#!/usr/bin/env node
// tvt: TV Tracker from the terminal, and an MCP server for agents (`tvt mcp`).
const fs = require("fs");
const path = require("path");
const { ops } = require("./ops");

const HELP = `tvt: TV Tracker from the command line

Usage: tvt <command> [show] [--options]

Your shows
  library [--state watching|not_started|caught_up|completed|interested|archived|dropped] [--query text]
  show <show> [--season N]          details, progress, one season's episodes
  up-next                           next episode for everything you're watching
  calendar [--days 30] [--from YYYY-MM-DD]
  history [--limit 50]
  stats
  year [2026]                       your year in review

Change things
  add <show> [--status following|interested|archived|dropped]
  status <show> <status>
  rate <show> not_for_me|liked|loved|favorite|clear
  watched <show> [S01E01,S01E02] [--season N] [--through S03E04] [--at 2024-05-01]
  unwatched <show> [S01E01,...] [--season N]
  remove <show>
  sync                              refresh everything from TMDB

Discover
  search <query>
  recs [--limit 20]                 personal recommendations
  coming-soon                       new and upcoming shows that match your taste
  explore                           trending, popular, top rated
  pass <show>                       not interested (teaches recommendations)
  seen <show>                       already watched all of it
  hidden | unhide <show>

Data
  import <file.csv|file.json> [--dry-run] [--profile NAME]
                                    lists, or a Netflix viewing-history CSV as downloaded
  plex [sync]                       Plex connection status, or check for new plays now
  jellyfin [sync]                   Jellyfin connection status, or check for new plays now
  putio [sync]                      put.io connection status, or check for new plays now
  export [--path backup.json]
  settings [--region FR] [--notify true|false] [--tmdb-api-key KEY]

Agents
  mcp                               run as an MCP server over stdio
  tools                             list operations as JSON (name, description, input schema)

<show> is a name ("severance") or a TMDB id. Add --json to any command for raw JSON.
Talks to the running TV Tracker app when it's open, so its window updates live.
`;

// CLI verbs → ops (positional arguments map to the listed params, in order)
const VERBS = {
  library: ["library"], show: ["show", "show"], "up-next": ["up_next"], next: ["up_next"], calendar: ["calendar"],
  history: ["history"], stats: ["stats"], year: ["year", "year"], search: ["search", "query"], recs: ["recommendations"],
  recommendations: ["recommendations"], explore: ["explore"], "coming-soon": ["coming_soon"], hidden: ["hidden"], export: ["export"],
  add: ["add_show", "show"], status: ["set_status", "show", "status"], remove: ["remove_show", "show"], rate: ["rate", "show", "rating"],
  watched: ["mark_watched", "show", "episodes"], unwatched: ["unmark_watched", "show", "episodes"],
  pass: ["pass", "show"], seen: ["seen", "show"], unhide: ["unhide", "show"], sync: ["sync"], settings: ["settings"],
  plex: ["plex", "action"], jellyfin: ["jellyfin", "action"], putio: ["putio", "action"],
};
const ALIASES = { at: "watched_at", "dry-run": "dry_run", "tmdb-api-key": "tmdb_api_key" };

function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      const key = ALIASES[k] || k.replace(/-/g, "_");
      const next = argv[i + 1];
      flags[key] = inline !== undefined ? inline : next !== undefined && !next.startsWith("--") ? (i++, next) : true;
    } else pos.push(a);
  }
  return { pos, flags };
}

function coerce(op, args) {
  for (const [k, v] of Object.entries(args)) {
    const t = op.params?.[k]?.type;
    if (t === "number") args[k] = Number(v);
    else if (t === "boolean") args[k] = v === true || v === "true" || v === "1" || v === "yes";
    else if (t === "array" && typeof v === "string") args[k] = v.split(/[\s,]+/).filter(Boolean);
  }
  return args;
}

// ---- human output -------------------------------------------------------------
const isTTY = process.stdout.isTTY;
const c = (code) => (s) => (isTTY ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c(2), bold = c(1), amber = c(33);
const cell = (v) => (v == null ? dim("·") : Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v));
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

function table(rows) {
  if (!rows.length) return dim("(nothing)");
  const cols = Object.keys(rows[0]).filter((k) => !["overview", "genres", "id", "show_id"].includes(k) || k === "id");
  const width = process.stdout.columns || 120;
  const data = rows.map((r) => cols.map((k) => cell(r[k])));
  const w = cols.map((k, i) => Math.min(40, Math.max(k.length, ...data.map((d) => strip(d[i]).length))));
  const fit = (s, n) => (strip(s).length > n ? strip(s).slice(0, n - 1) + "…" : s + " ".repeat(n - strip(s).length));
  const line = (cells) => cells.map((s, i) => fit(s, w[i])).join("  ").slice(0, width + 40);
  return [bold(line(cols)), ...data.map(line)].join("\n");
}

function human(out) {
  if (Array.isArray(out)) return table(out);
  if (out && typeof out === "object") {
    return Object.entries(out)
      .map(([k, v]) =>
        Array.isArray(v) && v.length && typeof v[0] === "object" ? `\n${amber(k)}\n${table(v)}` : `${dim(k.padEnd(16))} ${cell(v)}`)
      .join("\n");
  }
  return String(out);
}

// ---- import files ---------------------------------------------------------------
function readImportFile(file) {
  const text = fs.readFileSync(file, "utf8");
  if (/\.json$/i.test(file) || /^\s*[[{]/.test(text)) {
    const j = JSON.parse(text);
    return Array.isArray(j) ? j : j.shows || [];
  }
  return { csv: text };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return void process.stdout.write(HELP);
  if (cmd === "mcp") return require("./mcp").serve();
  if (cmd === "tools") {
    const { toolList } = require("./mcp");
    return void console.log(JSON.stringify(toolList(), null, 2));
  }
  const { pos, flags } = parseArgs(rest);
  const json = flags.json; delete flags.json;

  let op, args;
  if (cmd === "import") {
    if (!pos[0] || !fs.existsSync(pos[0])) throw new Error("Usage: tvt import <file.csv|file.json> [--dry-run]");
    op = ops.find((o) => o.name === "import_shows");
    const data = readImportFile(pos[0]);
    args = { ...(Array.isArray(data) ? { shows: data } : data), dry_run: flags.dry_run === true || flags.dry_run === "true",
      ...(typeof flags.profile === "string" ? { profile: flags.profile } : {}) };
  } else {
    const verb = VERBS[cmd];
    op = ops.find((o) => o.name === (verb ? verb[0] : cmd.replace(/-/g, "_")));
    if (!op) throw new Error(`Unknown command “${cmd}”. Run tvt help.`);
    args = { ...flags };
    (verb || []).slice(1).forEach((p, i) => { if (pos[i] !== undefined) args[p] = pos[i]; });
    if (op.name === "search" && pos.length > 1) args.query = pos.join(" ");
    coerce(op, args);
    for (const r of op.required || []) if (args[r] === undefined) throw new Error(`Missing ${r}. Run tvt help.`);
  }
  const out = await op.run(args);
  if (op.name === "import_shows" && !json && isTTY) {
    for (const r of out.results) console.log(r.skipped ? dim(`- ${r.input}  (${r.skipped})`) : `${r.ok ? amber("✓") : "✗"} ${r.name || r.input}${r.ok ? dim(r.exists ? "  (already in library)" : r.episodes_marked ? `  ${r.episodes_marked} episodes` : "") : `  ${r.error}`}`);
    console.log(`\n${args.dry_run ? "Dry run: nothing changed." : `Added ${out.added} shows, marked ${out.episodes_marked} episodes.`}${out.failed ? ` ${out.failed} failed.` : ""}${out.skipped ? ` ${out.skipped} skipped (not TV shows).` : ""}`);
  } else console.log(json || !isTTY ? JSON.stringify(out, null, 2) : human(out));
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    if (e.code === "NO_KEY" || e.status === 412) console.error("No TMDB API key yet. Open TV Tracker once, or run: tvt settings --tmdb-api-key YOUR_KEY");
    else console.error(`tvt: ${e.message}`);
    process.exit(1);
  });
