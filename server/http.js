// Minimal HTTP layer: routing, JSON in/out, static files, and the security
// guards for a loopback-only app server. No app logic lives here.
const fs = require("fs");
const path = require("path");
const http = require("http");
const zlib = require("zlib");

const httpError = (status, message) => Object.assign(new Error(message), { status });
const num = (v, name) => {
  const n = Number(v);
  if (!Number.isInteger(n)) throw httpError(400, `Invalid ${name}`);
  return n;
};
const decode = (s) => {
  try { return decodeURIComponent(s); } catch { throw httpError(400, "Malformed URL"); }
};

// ---- routing ---------------------------------------------------------------------
const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const re = new RegExp("^" + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$");
  routes.push({ method, re, keys, handler });
}

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" }).end(body);
}

function sendJson(req, res, out) {
  const buf = Buffer.from(JSON.stringify(out));
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
  if (buf.length > 2048 && /\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    headers["Content-Encoding"] = "gzip";
    return res.writeHead(200, headers).end(zlib.gzipSync(buf, { level: 1 }));
  }
  res.writeHead(200, headers).end(buf);
}

function readBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(httpError(413, "Request too large")); req.destroy(); }
      else chunks.push(c);
    });
    req.on("end", () => {
      if (!size) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(httpError(400, "Invalid JSON")); }
    });
    req.on("error", reject);
  });
}

// ---- static files (in-memory, gzip, ETag) -------------------------------------------
const PUBLIC = path.join(__dirname, "..", "public");
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".ico": "image/x-icon",
};
const staticCache = new Map();
function serveStatic(req, res, pathname) {
  let rel = decode(pathname);
  if (rel === "/") rel = "/index.html";
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, "Forbidden", "text/plain");
  let entry = staticCache.get(file);
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error("not a file");
    if (!entry || entry.mtime !== stat.mtimeMs) {
      const body = fs.readFileSync(file);
      const ext = path.extname(file);
      entry = {
        mtime: stat.mtimeMs,
        body,
        gz: /\.(html|js|css|svg|json)$/.test(ext) ? zlib.gzipSync(body) : null,
        type: MIME[ext] || "application/octet-stream",
        etag: `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`,
        immutable: ext === ".woff2",
      };
      staticCache.set(file, entry);
    }
  } catch {
    return send(res, 404, "Not found", "text/plain");
  }
  const headers = {
    "Content-Type": entry.type,
    ETag: entry.etag,
    "Cache-Control": entry.immutable ? "public, max-age=31536000, immutable" : "no-cache",
    "X-Content-Type-Options": "nosniff",
  };
  if (req.headers["if-none-match"] === entry.etag) return res.writeHead(304, headers).end();
  if (entry.gz && /\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    headers["Content-Encoding"] = "gzip";
    return res.writeHead(200, headers).end(entry.gz);
  }
  res.writeHead(200, headers).end(entry.body);
}

// ---- server ------------------------------------------------------------------------
async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  // only answer requests addressed to loopback (blocks DNS-rebinding pages)
  const host = (req.headers.host || "").replace(/:\d+$/, "");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) return send(res, 403, '{"error":"Forbidden host"}');

  if (!url.pathname.startsWith("/api/")) {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed", "text/plain");
    return serveStatic(req, res, url.pathname);
  }
  // mutations must be JSON: a cross-site form can't send that without a CORS preflight we never answer
  if (req.method !== "GET" && !(req.headers["content-type"] || "").startsWith("application/json")) {
    return send(res, 415, '{"error":"Expected application/json"}');
  }
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.re.exec(url.pathname);
    if (!m) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decode(m[i + 1])]));
    const body = req.method === "GET" ? {} : await readBody(req);
    const out = await r.handler({ req, res, params, query: url.searchParams, body });
    if (out === undefined) return; // handler streamed its own response (SSE, downloads)
    return sendJson(req, res, out);
  }
  send(res, 404, '{"error":"Not found"}');
}

function createServer() {
  return http.createServer((req, res) => {
    // one error boundary for everything: a bad request can never take the process down
    handle(req, res).catch((e) => {
      const status = e.status >= 400 && e.status < 500 ? e.status : e.code === "NO_KEY" ? 412 : 500;
      if (status === 500) console.error(req.method, req.url, e);
      if (res.headersSent) return res.destroy();
      send(res, status, JSON.stringify({ error: e.message || String(e), code: e.code, ...(e.profiles ? { profiles: e.profiles } : {}) }));
    });
  });
}

module.exports = { route, httpError, num, send, createServer };
