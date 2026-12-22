// The MCP server speaks JSON-RPC over stdio and lists every operation as a tool.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("MCP handshake, tool list and a tool call", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tvt-mcp-"));
  const child = spawn(process.execPath, [path.join(__dirname, "..", "cli", "tvt.js"), "mcp"], {
    env: { ...process.env, TVT_DATA_DIR: dir, TMDB_API_KEY: "" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "library", arguments: {} } });
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "no_such_tool", arguments: {} } });
  child.stdin.end();
  let out = "";
  for await (const chunk of child.stdout) out += chunk;
  // Windows keeps the open SQLite file locked until the process exits: leave it to the OS temp cleanup
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}

  const msgs = Object.fromEntries(out.trim().split("\n").map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  assert.equal(msgs[1].result.serverInfo.name, "tv-tracker");
  const names = msgs[2].result.tools.map((t) => t.name);
  for (const n of ["library", "up_next", "import_shows", "mark_watched", "export"]) assert.ok(names.includes(n), n);
  for (const t of msgs[2].result.tools) assert.equal(t.inputSchema.type, "object");
  assert.equal(msgs[3].result.isError, undefined);
  assert.deepEqual(JSON.parse(msgs[3].result.content[0].text), []);
  assert.equal(msgs[4].error.code, -32602);
});
