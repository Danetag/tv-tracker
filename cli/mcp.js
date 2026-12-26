// MCP server over stdio (newline-delimited JSON-RPC 2.0), no dependencies.
// Exposes every operation in ops.js as a tool. stdout carries protocol messages
// only; anything else goes to stderr.
const readline = require("readline");
const { ops } = require("./ops");
const { version } = require("../package.json");

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const READ_ONLY = new Set(["library", "show", "up_next", "calendar", "history", "stats", "search", "recommendations", "explore", "hidden", "export"]);
const DESTRUCTIVE = new Set(["remove_show", "unmark_watched"]);

const INSTRUCTIONS = `TV Tracker is the user's personal TV show tracker (library, watched episodes, calendar, recommendations), backed by TMDB.
- Shows can be referred to by name or TMDB id; names match the user's library first.
- To bring in data from elsewhere (TV Time, Trakt, Letterboxd, spreadsheets, notes, web pages), extract it into rows and call import_shows; use dry_run first when matching by title, and include year or an id when a title is ambiguous.
- progress "S03E04" means watched up to and including that episode; "100%" means everything aired.
- Prefer set_status archived over remove_show when the user wants to stop tracking but keep history.`;

const toolList = () =>
  ops.map((o) => ({
    name: o.name,
    title: o.name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
    description: o.description,
    inputSchema: { type: "object", properties: o.params || {}, ...(o.required ? { required: o.required } : {}), additionalProperties: false },
    annotations: {
      readOnlyHint: READ_ONLY.has(o.name),
      destructiveHint: DESTRUCTIVE.has(o.name),
      idempotentHint: READ_ONLY.has(o.name) || ["import_shows", "set_status", "rate", "add_show", "mark_watched"].includes(o.name),
      openWorldHint: ["search", "explore", "recommendations", "import_shows", "sync"].includes(o.name),
    },
  }));

async function handle(msg) {
  const { id, method, params = {} } = msg;
  switch (method) {
    case "initialize": {
      const v = PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0];
      return { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "tv-tracker", title: "TV Tracker", version }, instructions: INSTRUCTIONS };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: toolList() };
    case "tools/call": {
      const op = ops.find((o) => o.name === params.name);
      if (!op) throw Object.assign(new Error(`Unknown tool: ${params.name}`), { rpc: -32602 });
      try {
        const out = await op.run(params.arguments || {});
        const text = JSON.stringify(out ?? { ok: true }, null, 1);
        return { content: [{ type: "text", text }], ...(out && typeof out === "object" && !Array.isArray(out) ? { structuredContent: out } : {}) };
      } catch (e) {
        const hint = e.code === "NO_KEY" || e.status === 412 ? " Ask the user for a TMDB API key (themoviedb.org → Settings → API) and save it with the settings tool." : "";
        return { content: [{ type: "text", text: `Error: ${e.message}${hint}` }], isError: true };
      }
    }
    default:
      if (id === undefined) return undefined; // notification (e.g. notifications/initialized)
      throw Object.assign(new Error(`Method not found: ${method}`), { rpc: -32601 });
  }
}

function serve() {
  // stray console output from the embedded server must not corrupt the protocol stream
  console.log = console.info = console.warn = (...a) => process.stderr.write(a.join(" ") + "\n");
  const write = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  const rl = readline.createInterface({ input: process.stdin });
  const pending = new Set();
  rl.on("line", (line) => {
    const p = onLine(line);
    pending.add(p);
    p.finally(() => pending.delete(p));
  });
  async function onLine(line) {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
    try {
      const result = await handle(msg);
      if (msg.id !== undefined && result !== undefined) write({ jsonrpc: "2.0", id: msg.id, result });
    } catch (e) {
      if (msg.id !== undefined) write({ jsonrpc: "2.0", id: msg.id, error: { code: e.rpc || -32603, message: e.message } });
    }
  }
  // stdin closed: finish in-flight calls, then exit
  return new Promise((resolve) => rl.on("close", () => Promise.allSettled([...pending]).then(resolve)));
}

module.exports = { serve, toolList };
