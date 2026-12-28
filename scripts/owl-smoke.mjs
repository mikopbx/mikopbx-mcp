// Offline check of Owl mode: a tiny fake station (HTTP, and HTTPS with a pinned self-signed certificate)
// and the built server over stdio. No PBX needed. Usage: npm run build && node scripts/owl-smoke.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const TOKEN = "owl_t_" + "s".repeat(43);
const BASE = "/pbxcore/api/v3/module-owl-agent/agent-tools";
const schema = {
  type: "object",
  properties: { name: { type: "string", pattern: "^[a-z/]+$", maxLength: 40 }, limit: { type: "integer", minimum: 1, maximum: 500 } },
  required: ["name"],
  additionalProperties: false,
};
const empty = { type: "object", properties: {}, additionalProperties: false };
const catalog = [
  { name: "read_log", description: "Read a log", input_schema: schema, read_only: true },
  { name: "bad_tool", description: "Fails", input_schema: empty, read_only: true },
  { name: "slow_tool", description: "Takes a while", input_schema: empty, read_only: true },
  { name: "flaky_tool", description: "Its first answer is lost", input_schema: empty, read_only: true },
  { name: "late_tool", description: "Called after the turn", input_schema: empty, read_only: true },
  { name: "terminal_exec", description: "Shell", input_schema: empty, read_only: false, requires_approval: true, area: "terminal" },
  { name: "await_confirmation", description: "Outcome", input_schema: { type: "object", properties: { call_id: { type: "string" } }, required: ["call_id"] }, read_only: true, wait_hint_ms: 5000 },
  { name: "list_employees", description: "Station version", input_schema: empty, read_only: true },
];

const station = { requests: [], polls: {}, missing: false };
function handle(req, res) {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const path = decodeURIComponent(req.url ?? "");
    const json = body ? JSON.parse(body) : undefined;
    station.requests.push({ method: req.method, path: path.replace(BASE, ""), headers: req.headers, body: json });
    const send = (status, data, error) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: status < 400, data, messages: error ? { error: [error] } : [] }));
    };
    if (station.missing) return send(404, null, "Endpoint not found");
    if (req.headers["x-module-owl-turn"] !== TOKEN) return send(401, { error_code: "invalid_turn_token" }, "Authentication failed");
    if (req.method === "GET" && path === BASE) return send(200, { tools: catalog, mode: "terminal", mode_until: null, limits: { tool_timeout_ms: 20000 } });
    const poll = path.match(/\/([^/]+):result$/);
    if (req.method === "GET" && poll) {
      const id = poll[1];
      station.polls[id] = (station.polls[id] ?? 0) + 1;
      if (station.polls[id] < 2) return send(200, { call_id: id, status: "pending", retry_after_ms: 500 });
      return send(200, { call_id: id, status: "ok", result: { finished: true } });
    }
    if (req.method !== "POST" || path !== `${BASE}:call`) return send(404, null, "Endpoint not found");
    const { call_id, name, args } = json;
    if (name === "read_log" || name === "list_employees") return send(200, { call_id, name, status: "ok", result: { args, from: "station" }, truncated: false });
    if (name === "bad_tool") return send(200, { call_id, name, status: "error", error: { code: "log_not_found", message: "Log not found" } });
    if (name === "slow_tool") return send(200, { call_id, name, status: "pending", retry_after_ms: 500 });
    if (name === "flaky_tool") {
      const tries = station.requests.filter((r) => r.body?.name === name).length;
      return tries === 1 ? send(502, null, "Bad gateway") : send(200, { call_id, name, status: "ok", result: { tries } });
    }
    if (name === "late_tool") return send(409, { error_code: "turn_not_running", turn_status: "completed" }, "Turn is not running");
    if (name === "terminal_exec") {
      const message = `Awaiting the administrator's confirmation. Call await_confirmation with {"call_id": "${call_id}"}.`;
      return send(200, { call_id, name, status: "pending", retry_after_ms: 2000, message, approval: { tool_call_id: 1, state: "pending", summary: "Run on the PBX: x", changes: [], warnings: ["root"], expires_at: 5 } });
    }
    if (name === "await_confirmation") return send(200, { call_id, name, status: "ok", result: { call_id: args.call_id, state: "approved" } });
    return send(200, { call_id, name, status: "error", error: { code: "unknown_tool", message: "Unknown tool" } });
  });
}
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

/** Starts the built server; `error` is set when it did not come up. */
async function start(env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../dist/index.js", import.meta.url).pathname],
    env: { PATH: process.env.PATH ?? "", MIKOPBX_OWL_TURN_TOKEN: TOKEN, ...env },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr.on("data", (chunk) => (stderr += chunk));
  const client = new Client({ name: "owl-smoke", version: "0.0.0" });
  const error = await client.connect(transport).then(() => undefined, (err) => err);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const call = async (name, args = {}, _meta = undefined) => {
    const res = await client.callTool({ name, arguments: args, _meta });
    return { text: res.content[0].text, isError: Boolean(res.isError) };
  };
  return { client, call, error, stderr: () => stderr };
}
const calls = (name) => station.requests.filter((r) => r.body?.name === name);
let passed = 0;
const step = async (label, fn) => {
  await fn();
  passed++;
  console.log(`ok  ${label}`);
};

const http = createServer(handle);
const tmp = mkdtempSync(join(tmpdir(), "owl-smoke-"));
const servers = [http];
try {
  const url = `http://127.0.0.1:${await listen(http)}`;
  const s = await start({ MIKOPBX_URL: url });
  assert.equal(s.error, undefined, s.stderr());

  await step("without credentials: exactly the station's tools, schemas untouched", async () => {
    const { tools } = await s.client.listTools();
    assert.deepEqual(tools.map((t) => t.name), catalog.map((t) => t.name));
    assert.deepEqual(tools[0].inputSchema, schema);
    assert.deepEqual(tools.map((t) => t.annotations.readOnlyHint), catalog.map((t) => t.read_only));
    assert.equal(s.client.getServerCapabilities().prompts, undefined);
  });
  await step("ok tool: JSON of the result, a fresh valid call_id every time", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await s.call("read_log", { name: "asterisk/messages", limit: 5 });
      assert.deepEqual([JSON.parse(res.text), res.isError], [{ args: { name: "asterisk/messages", limit: 5 }, from: "station" }, false]);
    }
    const ids = calls("read_log").map((r) => r.body.call_id);
    assert.equal(new Set(ids).size, 2);
    for (const id of ids) assert.match(id, /^[A-Za-z0-9_.-]{1,64}$/);
  });
  await step("the tool_use id of Claude Code becomes the call_id; a malformed one does not", async () => {
    await s.call("read_log", { name: "a" }, { "claudecode/toolUseId": "toolu_01ABC" });
    await s.call("read_log", { name: "a" }, { "claudecode/toolUseId": "../x" });
    const [good, bad] = calls("read_log").slice(-2).map((r) => r.body.call_id);
    assert.equal(good, "toolu_01ABC");
    assert.match(bad, /^m-/);
  });
  await step("error tool: MCP error with code and message", async () => {
    assert.deepEqual(await s.call("bad_tool"), { text: "[log_not_found] Log not found", isError: true });
  });
  await step("running tool: polled until it is finished", async () => {
    const res = await s.call("slow_tool");
    assert.deepEqual([JSON.parse(res.text), res.isError], [{ finished: true }, false]);
    assert.equal(station.polls[calls("slow_tool")[0].body.call_id], 2);
  });
  await step("lost answer: repeated with the same call_id", async () => {
    assert.deepEqual(JSON.parse((await s.call("flaky_tool")).text), { tries: 2 });
    const [a, b] = calls("flaky_tool").map((r) => r.body.call_id);
    assert.equal(a, b);
  });
  let pendingId;
  await step("change waiting for approval: returned at once, not an error, not polled", async () => {
    const res = await s.call("terminal_exec");
    pendingId = calls("terminal_exec")[0].body.call_id;
    const out = JSON.parse(res.text);
    assert.deepEqual([res.isError, out.status, out.call_id, out.summary], [false, "pending_confirmation", pendingId, "Run on the PBX: x"]);
    assert.match(out.message, /await_confirmation/);
    assert.equal(station.polls[pendingId], undefined);
  });
  await step("await_confirmation: waits for the decision, then is forwarded once", async () => {
    const res = await s.call("await_confirmation", { call_id: pendingId });
    assert.deepEqual(JSON.parse(res.text), { call_id: pendingId, state: "approved" });
    assert.equal(station.polls[pendingId], 2);
    assert.equal(calls("await_confirmation").length, 1);
  });
  await step("the turn is over: a clear error", async () => {
    const res = await s.call("late_tool");
    assert.ok(res.isError);
    assert.match(res.text, /turn is over \(turn_not_running\)/);
  });
  await step("unknown tool is refused here", async () => {
    await assert.rejects(s.call("create_employee"), /Unknown tool/);
  });
  await s.client.close();
  await step("only the turn token was sent, and it was not logged", async () => {
    for (const r of station.requests) {
      assert.equal(r.headers["x-module-owl-turn"], TOKEN);
      assert.equal(r.headers.authorization, undefined);
      assert.equal(r.headers["x-module-owl-token"], undefined);
    }
    assert.ok(!s.stderr().includes(TOKEN));
  });

  await step("with an API key: own read tools too, station tools win, no write tools", async () => {
    const own = await start({ MIKOPBX_URL: url, MIKOPBX_API_KEY: "k", MIKOPBX_ENABLE_WRITE: "true" });
    assert.equal(own.error, undefined, own.stderr());
    const { tools } = await own.client.listTools();
    const names = tools.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
    assert.equal(names.length, catalog.length + 23 - 1);
    for (const name of ["check_connection", "get_call_history"]) assert.ok(names.includes(name), name);
    for (const name of ["create_employee", "add_queue_member", "unban_ip"]) assert.ok(!names.includes(name), name);
    assert.equal(JSON.parse((await own.call("list_employees")).text).from, "station");
    assert.match((await own.call("get_system_health")).text, /./); // answered by the server's own tool
    assert.equal((await own.client.listPrompts()).prompts.length, 3);
    assert.match(own.stderr(), /MIKOPBX_ENABLE_WRITE is ignored/);
    assert.match(own.stderr(), /same name: list_employees/);
    await own.client.close();
  });

  const refused = async (label, env, pattern) =>
    step(label, async () => {
      const r = await start(env);
      assert.ok(r.error, "the server must not start");
      assert.match(r.stderr(), pattern);
      assert.ok(!r.stderr().includes(TOKEN));
    });
  await refused("wrong token: does not start", { MIKOPBX_URL: url, MIKOPBX_OWL_TURN_TOKEN: "owl_t_" + "x".repeat(43) }, /401 invalid_turn_token/);
  await refused("malformed token", { MIKOPBX_URL: url, MIKOPBX_OWL_TURN_TOKEN: "nope" }, /not a turn token/);
  await refused("HTTP transport is refused", { MIKOPBX_URL: url, MCP_HTTP_PORT: "1" }, /stdio only/);
  await refused("a pin without https", { MIKOPBX_URL: url, MIKOPBX_TLS_SPKI_SHA256: "sha256:" + "0".repeat(64) }, /needs an https/);
  station.missing = true;
  await refused("a module without the endpoint", { MIKOPBX_URL: url }, /ModuleOwlAgent 0\.2\.0 or later/);
  station.missing = false;

  // TLS pin
  const [key, cert] = [join(tmp, "key.pem"), join(tmp, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=mikopbx"], { stdio: "ignore" });
  const https = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, handle);
  servers.push(https);
  const tlsUrl = `https://127.0.0.1:${await listen(https)}`;
  const pin = "sha256:" + createHash("sha256").update(new X509Certificate(readFileSync(cert)).publicKey.export({ type: "spki", format: "der" })).digest("hex");
  await step("pinned self-signed certificate", async () => {
    const t = await start({ MIKOPBX_URL: tlsUrl, MIKOPBX_TLS_SPKI_SHA256: pin });
    assert.equal(t.error, undefined, t.stderr());
    assert.equal((await t.call("read_log", { name: "a" })).isError, false);
    await t.client.close();
  });
  await step("the pin also covers the ordinary mode", async () => {
    const env = { MIKOPBX_URL: tlsUrl, MIKOPBX_OWL_TURN_TOKEN: "", MIKOPBX_API_KEY: "k" };
    const count = station.requests.length;
    const wrong = await start({ ...env, MIKOPBX_TLS_SPKI_SHA256: "sha256:" + "0".repeat(64) });
    assert.match((await wrong.call("check_connection")).text, /does not match MIKOPBX_TLS_SPKI_SHA256/);
    assert.equal(station.requests.length, count);
    await wrong.client.close();
    const right = await start({ ...env, MIKOPBX_TLS_SPKI_SHA256: pin });
    await right.call("check_connection");
    assert.equal(station.requests[count]?.headers.authorization, "Bearer k");
    await right.client.close();
  });
  const before = station.requests.length;
  await refused("another certificate than the pinned one", { MIKOPBX_URL: tlsUrl, MIKOPBX_TLS_SPKI_SHA256: "sha256:" + "0".repeat(64) }, /does not match MIKOPBX_TLS_SPKI_SHA256/);
  await refused("the pin wins over MIKOPBX_INSECURE_TLS", { MIKOPBX_URL: tlsUrl, MIKOPBX_TLS_SPKI_SHA256: "sha256:" + "0".repeat(64), MIKOPBX_INSECURE_TLS: "true" }, /does not match/);
  await refused("no pin: the CA chain is verified as before", { MIKOPBX_URL: tlsUrl }, /self-signed|unable to verify/i);
  assert.equal(station.requests.length, before, "nothing is sent to an unverified server");
  console.log(`Owl mode: ${passed} checks passed`);
} finally {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(tmp, { recursive: true, force: true });
}
