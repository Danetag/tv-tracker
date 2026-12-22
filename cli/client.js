// Shared client for the CLI and the MCP server. Both speak to TV Tracker's local
// HTTP API, the same one the app's UI uses:
//   - if the app (or `npm run serve`) is running, talk to it: the UI updates live;
//   - otherwise start the server in this process against the same library.
const fs = require("fs");
const os = require("os");
const path = require("path");

// Where the desktop app keeps its library: Electron's userData folder on each OS.
function appDataDir() {
  const home = os.homedir();
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "TV Tracker");
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "TV Tracker");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "TV Tracker");
}

function dataDir() {
  if (process.env.TVT_DATA_DIR) return process.env.TVT_DATA_DIR;
  const app = appDataDir();
  // the app's library when the app is installed, else the repo's dev database
  return fs.existsSync(app) || process.platform === "darwin" ? app : path.join(__dirname, "..", "data");
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

let basePromise;
function base() {
  return (basePromise ||= (async () => {
    const dir = dataDir();
    try {
      const { port, pid } = JSON.parse(fs.readFileSync(path.join(dir, "server.json"), "utf8"));
      if (alive(pid)) {
        const r = await fetch(`http://127.0.0.1:${port}/api/sync`, { signal: AbortSignal.timeout(1500) });
        if (r.ok) return { url: `http://127.0.0.1:${port}`, live: true };
      }
    } catch {}
    process.env.TVT_DATA_DIR = dir;
    const envFile = path.join(__dirname, "..", ".env");
    if (fs.existsSync(envFile) && !process.env.TMDB_API_KEY) try { process.loadEnvFile(envFile); } catch {}
    const { start } = require("../server");
    const port = await start({ port: 0 });
    return { url: `http://127.0.0.1:${port}`, live: false };
  })());
}

class ApiError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

async function api(method, p, body) {
  const { url } = await base();
  const r = await fetch(url + p, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) throw new ApiError(r.status, data?.error || `HTTP ${r.status}`, data?.code);
  return data;
}
const get = (p) => api("GET", p);
const post = (p, body = {}) => api("POST", p, body);
const del = (p) => api("DELETE", p);

// "Severance", "95396" or 95396 → TMDB id. Prefers a show already in the library.
async function resolveId(ref) {
  if (typeof ref === "number" || /^\d+$/.test(String(ref).trim())) return Number(ref);
  const q = String(ref).trim().toLowerCase();
  const lib = await get("/api/library");
  const hit = lib.find((s) => s.name.toLowerCase() === q) || lib.find((s) => s.name.toLowerCase().startsWith(q));
  if (hit) return hit.id;
  const res = await get(`/api/search?q=${encodeURIComponent(ref)}`);
  if (!res.length) throw new ApiError(404, `No show matching “${ref}”`);
  return res[0].id;
}

// "S02E05" | "2x5" | [2, 5] → [2, 5]
function parseEp(x) {
  if (Array.isArray(x)) return [Number(x[0]), Number(x[1])];
  const m = String(x).trim().toUpperCase().match(/^S?(\d+)\s*[EX](\d+)$/);
  if (!m) throw new ApiError(400, `Can't read episode “${x}” (use S02E05)`);
  return [Number(m[1]), Number(m[2])];
}

module.exports = { base, api, get, post, del, resolveId, parseEp, dataDir, ApiError };
