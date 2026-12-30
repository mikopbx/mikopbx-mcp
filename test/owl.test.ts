import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { connectOwl, fixtures, OWL_TOKEN, owlModule, type Route } from "./helpers.js";

const schema = { type: "object", properties: { name: { type: "string", pattern: "^[a-z]+$" } }, required: ["name"], additionalProperties: false };
const empty = { type: "object", properties: {}, additionalProperties: false };
const readLog = { name: "read_log", description: "Read a log", input_schema: schema, read_only: true };
const shell = { name: "terminal_exec", description: "Shell", input_schema: empty, read_only: false, requires_approval: true, area: "terminal" };
const awaitTool = { name: "await_confirmation", description: "Outcome", input_schema: empty, read_only: true, wait_hint_ms: 5000 };

describe("Owl mode configuration", () => {
  const base = { MIKOPBX_URL: "https://pbx.example.com", MIKOPBX_OWL_TURN_TOKEN: OWL_TOKEN };

  it("needs no credentials and never enables write tools", () => {
    const cfg = loadConfig({ ...base, MIKOPBX_ENABLE_WRITE: "true" });
    expect(cfg).toMatchObject({ owlTurnToken: OWL_TOKEN, apiKey: undefined });
    expect([...cfg.writeAreas]).toEqual([]);
  });

  it("refuses a malformed token without repeating it", () => {
    let message = "";
    try {
      loadConfig({ ...base, MIKOPBX_OWL_TURN_TOKEN: "owl_d_device-token-by-mistake" });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      message = (err as Error).message;
    }
    expect(message).toMatch(/not a turn token/);
    expect(message).not.toContain("by-mistake");
  });

  it("checks the TLS pin", () => {
    const pin = "sha256:" + "ab".repeat(32);
    expect(loadConfig({ ...base, MIKOPBX_TLS_SPKI_SHA256: pin.toUpperCase() }).tlsSpkiSha256).toBe(pin);
    for (const bad of ["ab".repeat(32), "sha256:abc", "sha1:" + "a".repeat(40)]) {
      expect(() => loadConfig({ ...base, MIKOPBX_TLS_SPKI_SHA256: bad })).toThrow(/sha256:<64 hex/);
    }
    expect(() => loadConfig({ ...base, MIKOPBX_URL: "http://10.0.0.1", MIKOPBX_TLS_SPKI_SHA256: pin })).toThrow(/https/);
  });
});

describe("Owl mode", () => {
  it("serves the station catalog as it is, with the turn token only", async () => {
    const { client, requests, call } = await connectOwl(
      {},
      owlModule([readLog, shell], ({ call_id, args }) => ({ call_id, status: "ok", result: { args } })),
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => [t.name, t.annotations?.readOnlyHint])).toEqual([["read_log", true], ["terminal_exec", false]]);
    expect(tools[0]!.inputSchema).toEqual(schema);
    expect(await call("read_log", { name: "a" })).toEqual({ isError: false, text: '{"args":{"name":"a"}}' });
    expect(requests.map((r) => [r.turn, r.auth])).toEqual([[OWL_TOKEN, undefined], [OWL_TOKEN, undefined]]);
  });

  it("uses the tool_use id of Claude Code as call_id, else a fresh one", async () => {
    const ids: string[] = [];
    const { call } = await connectOwl({}, owlModule([readLog], ({ call_id }) => (ids.push(call_id), { call_id, status: "ok", result: {} })));
    await call("read_log", {}, { "claudecode/toolUseId": "toolu_01" });
    await call("read_log");
    await call("read_log");
    expect(ids[0]).toBe("toolu_01");
    expect(ids[1]).toMatch(/^[A-Za-z0-9_.-]{1,64}$/);
    expect(ids[2]).not.toBe(ids[1]);
  });

  it("turns station errors into tool errors", async () => {
    const { call } = await connectOwl({}, owlModule([readLog], ({ call_id }) => ({ call_id, status: "error", error: { code: "invalid_args", message: "no" } })));
    expect(await call("read_log")).toEqual({ isError: true, text: "[invalid_args] no" });
  });

  it("polls a running tool, but gives a change waiting for approval back at once", async () => {
    let polls = 0;
    const { call, requests } = await connectOwl(
      {},
      owlModule(
        [readLog, shell],
        ({ call_id, name }) =>
          name === "terminal_exec"
            ? { call_id, status: "pending", message: "call await_confirmation", approval: { summary: "Run" } }
            : { call_id, status: "pending", retry_after_ms: 1000 },
        (call_id) => (++polls < 3 ? { call_id, status: "pending" } : { call_id, status: "ok", result: 1 }),
      ),
    );
    expect(await call("read_log")).toEqual({ isError: false, text: "1" });
    expect(polls).toBe(3);
    const before = requests.length;
    const pending = await call("terminal_exec");
    expect(pending.isError).toBe(false);
    expect(JSON.parse(pending.text)).toMatchObject({ status: "pending_confirmation", message: "call await_confirmation", summary: "Run" });
    expect(requests.length).toBe(before + 1);
  });

  it("waits for the decision before it forwards await_confirmation once", async () => {
    let polls = 0;
    const { call, requests, slept } = await connectOwl(
      {},
      owlModule(
        [awaitTool],
        ({ call_id }) => ({ call_id, status: "ok", result: { state: "approved" } }),
        (call_id) => (++polls < 3 ? { call_id, status: "pending", retry_after_ms: 2000, approval: {} } : { call_id, status: "ok" }),
      ),
    );
    expect((await call("await_confirmation", { call_id: "c1" })).text).toBe('{"state":"approved"}');
    expect(slept).toEqual([2000, 2000]);
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it("says that the turn is over, and hides the token in errors", async () => {
    const error = (status: number, code: string, message = "x") => ({ status, body: JSON.stringify({ result: false, data: { error_code: code }, messages: { error: [message] } }) });
    let answer = error(409, "turn_not_running");
    const route: Route = (req) => (req.path.endsWith(":call") ? answer : owlModule([readLog], () => undefined)(req));
    const { call } = await connectOwl({}, route);
    expect(await call("read_log")).toMatchObject({ isError: true, text: expect.stringMatching(/turn is over \(turn_not_running\)/) });
    answer = error(401, "invalid_turn_token");
    expect((await call("read_log")).text).toMatch(/turn is over/);
    answer = error(409, "call_id_conflict");
    expect((await call("read_log")).text).not.toMatch(/turn is over/);
    answer = error(400, "invalid_request", `bad ${OWL_TOKEN}`);
    expect((await call("read_log")).text).toBe("Station error: HTTP 400 invalid_request: bad [hidden]");
  });

  it("adds the own read tools when there is a key; the station wins on equal names", async () => {
    const station = owlModule([{ ...readLog, name: "list_employees" }], ({ call_id }) => ({ call_id, status: "ok", result: "station" }));
    const { client, call, owl, requests } = await connectOwl({ apiKey: "k" }, (req) => station(req) ?? fixtures(req));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(owl.skipped).toEqual(["list_employees"]);
    expect(names.filter((n) => n === "list_employees")).toHaveLength(1);
    expect(names).toContain("list_extensions");
    expect(names).not.toContain("create_employee");
    expect((await call("list_employees")).text).toBe('"station"');
    expect((await call("list_extensions")).isError).toBe(false);
    expect(requests.at(-1)).toMatchObject({ path: "/extensions", turn: undefined });
    expect((await client.listPrompts()).prompts).toHaveLength(3);

    const diagnostic = (await client.listTools()).tools.find((tool) => tool.name === "check_connection");
    expect(diagnostic?.outputSchema?.properties).toHaveProperty("reachable");
    const result = await client.callTool({ name: "check_connection" });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ reachable: true });
  });

  it("advertises prompts only when its read tools provide them", async () => {
    const station = owlModule([readLog], () => undefined);
    const { client } = await connectOwl(
      { apiKey: "k", toolsets: new Set(["directory"]) },
      (req) => station(req) ?? fixtures(req),
    );
    expect(client.getServerCapabilities()?.prompts).toBeUndefined();
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("list_extensions");
  });

  it("explains a module without the catalog endpoint", async () => {
    await expect(connectOwl({}, () => ({ status: 404, body: '{"result":false,"messages":{"error":["Endpoint not found"]}}' }))).rejects.toThrow(/ModuleOwlAgent 0\.2\.0/);
  });
});
