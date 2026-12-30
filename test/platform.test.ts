import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, type Config } from "../src/config.js";
import { toolRequirement, WRITE_PATHS } from "../src/permissions.js";
import { ALWAYS_ON, TOOL_TOOLSET, toolEnabled } from "../src/toolsets.js";
import { ALL_WRITE, baseConfig, connect, fixture, fixtures } from "./helpers.js";

const env = { MIKOPBX_URL: "https://pbx.example.com", MIKOPBX_API_KEY: "k" };

function profilesFile(content: unknown): string {
  const file = join(mkdtempSync(join(tmpdir(), "mikopbx-mcp-")), "pbx.json");
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), { mode: 0o600 });
  return file;
}

describe("tool groups (MIKOPBX_TOOLSETS)", () => {
  it("reads the variable", () => {
    expect(loadConfig(env).toolsets).toBeUndefined();
    expect(loadConfig({ ...env, MIKOPBX_TOOLSETS: "all" }).toolsets).toBeUndefined();
    expect([...loadConfig({ ...env, MIKOPBX_TOOLSETS: "calls, health" }).toolsets!]).toEqual(["calls", "health"]);
    expect(() => loadConfig({ ...env, MIKOPBX_TOOLSETS: "calls,everything" })).toThrow(ConfigError);
  });

  it("registers only the chosen groups, and check_connection always", async () => {
    const { client } = await connect({ toolsets: new Set(["calls"] as const), ...ALL_WRITE }, fixtures);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("check_connection");
    expect(names).toContain("get_missed_calls");
    expect(names).not.toContain("get_system_health");
    expect(names).not.toContain("list_incoming_routes");
    expect(names).not.toContain("create_employee");
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    expect(prompts).toEqual(["missed_calls_report"]);
  });

  it("check_connection asks only for the paths of registered tools", async () => {
    const { call, requests } = await connect({ toolsets: new Set(["calls"] as const) }, fixtures);
    const res = await call("check_connection");
    expect(res.json.permissions.readable).toEqual(["/api/v3/extensions", "/api/v3/cdr", "/api/v3/pbx-status"]);
    expect(res.json.tool_groups).toContain("calls");
    expect(res.json.modules).toBeUndefined();
    expect(requests.some((r) => r.path.startsWith("/module-"))).toBe(false);
  });

  it("every tool is in a group, and every tool that changes something is in a write area", async () => {
    const { client } = await connect(
      { ...ALL_WRITE, allowRecordings: true, allowLogs: true },
      fixtures,
      ["stt", "supervisor", "voice-agent"],
    );
    const tools = (await client.listTools()).tools;
    expect(tools.length).toBeGreaterThan(45);
    for (const tool of tools) {
      expect(ALWAYS_ON.has(tool.name) || TOOL_TOOLSET[tool.name] !== undefined, `${tool.name} has no tool group`).toBe(true);
      if (tool.annotations?.readOnlyHint !== true) {
        expect(toolRequirement(tool.name)?.kind, `${tool.name} is not listed in WRITE_PATHS`).toBe("write");
      }
    }
    const listed = Object.values(WRITE_PATHS).flatMap((a) => a.tools);
    for (const name of listed) expect(tools.map((t) => t.name), name).toContain(name);
    expect(toolEnabled("some_future_tool", new Set(["calls"] as const))).toBe(true);
  });
});

describe("typed results", () => {
  it("returns the same object as text and as structuredContent", async () => {
    const { call } = await connect({}, fixtures);
    const res = await call("list_call_queues");
    expect(res.structured).toEqual(res.json);
  });

  it("check_connection passes its own output schema", async () => {
    const { call, client } = await connect({}, fixtures);
    const tool = (await client.listTools()).tools.find((t) => t.name === "check_connection");
    expect(tool?.outputSchema).toBeDefined();
    const res = await call("check_connection");
    expect(res.isError).toBe(false);
    expect(res.structured).toMatchObject({ reachable: true });
  });

  it("an error has no structured result", async () => {
    const { call } = await connect({}, (req) => (req.path === "/call-queues" ? { status: 401, body: fixture("unauthorized") } : fixtures(req)));
    const res = await call("list_call_queues");
    expect(res.isError).toBe(true);
    expect(res.structured).toBeUndefined();
  });
});

describe("several PBXs (MIKOPBX_PROFILES)", () => {
  it("reads the file: default first, own settings, shared defaults", () => {
    const file = profilesFile({
      default: "shop",
      pbx: {
        office: { url: "https://office.example.com/", api_key: "office-key", enable_write: "queues,routes" },
        shop: { url: "https://10.0.0.5", login: "admin", password: "pw", insecure_tls: true, allow_recordings: true },
      },
    });
    const config = loadConfig({ MIKOPBX_PROFILES: file, MIKOPBX_ALLOW_LOGS: "true" });
    expect(config.profiles!.map((c) => c.name)).toEqual(["shop", "office"]);
    expect(config).toMatchObject({ name: "shop", baseUrl: "https://10.0.0.5", login: "admin", insecureTls: true, allowRecordings: true, allowLogs: true });
    const office = config.profiles![1]!;
    expect(office).toMatchObject({ baseUrl: "https://office.example.com", apiKey: "office-key", insecureTls: false, allowRecordings: false });
    expect([...office.writeAreas]).toEqual(["queues", "routes"]);
    expect([...config.writeAreas]).toEqual([]);
  });

  it("refuses a file it cannot trust", () => {
    const bad = (content: unknown, message: RegExp, extra: NodeJS.ProcessEnv = {}) =>
      expect(() => loadConfig({ MIKOPBX_PROFILES: profilesFile(content), ...extra })).toThrow(message);
    bad("not json", /Cannot read MIKOPBX_PROFILES/);
    bad({ pbx: {} }, /lists no PBX/);
    bad({ office: { url: "https://a" } }, /must look like/);
    bad({ pbx: { office: { url: "https://a" } } }, /api_key/);
    bad({ pbx: { office: { url: "https://a", api_key: "k", api_kye: "x" } } }, /unknown setting api_kye/);
    bad({ pbx: { "my office": { url: "https://a", api_key: "k" } } }, /a name is/);
    bad({ pbx: { a: { url: "https://a", api_key: "k" }, A: { url: "https://b", api_key: "k" } } }, /used twice/);
    bad({ default: "nope", pbx: { a: { url: "https://a", api_key: "k" } } }, /default "nope"/);
    bad({ pbx: { a: { url: "https://a", api_key: "k", enable_write: "everything" } } }, /unknown area/);
    bad({ pbx: { a: { url: "https://a", api_key: "k" } } }, /not both/, { MIKOPBX_URL: "https://pbx" });
    expect(() => loadConfig({ MIKOPBX_PROFILES: "/nonexistent/pbx.json" })).toThrow(ConfigError);
  });

  it("pins a certificate key per PBX and keeps Owl mode to one PBX", () => {
    const pin = "sha256:" + "ab".repeat(32);
    const file = profilesFile({ pbx: { a: { url: "https://a", api_key: "k", tls_spki_sha256: pin.toUpperCase() }, b: { url: "https://b", api_key: "k" } } });
    const config = loadConfig({ MIKOPBX_PROFILES: file });
    expect(config.profiles!.map((c) => c.tlsSpkiSha256)).toEqual([pin, undefined]);
    expect(() => loadConfig({ MIKOPBX_PROFILES: profilesFile({ pbx: { a: { url: "http://a", api_key: "k", tls_spki_sha256: pin } } }) })).toThrow(/https/);
    expect(() => loadConfig({ MIKOPBX_PROFILES: file, MIKOPBX_OWL_TURN_TOKEN: "owl_t_0123456789abcdef0123" })).toThrow(/one PBX/);
  });

  const office: Config = { ...baseConfig, name: "office", baseUrl: "https://office.test", apiKey: "office-key", writeAreas: new Set(["queues"] as const) };
  const shop: Config = { ...baseConfig, name: "shop", baseUrl: "https://shop.test", apiKey: "shop-key", allowRecordings: true };
  const two: Partial<Config> = { ...office, profiles: [office, shop] };

  it("one PBX gets no pbx argument", async () => {
    const { client, call } = await connect({}, fixtures);
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name)).not.toContain("list_pbx_systems");
    expect(tools.every((t) => !("pbx" in (t.inputSchema.properties ?? {})))).toBe(true);
    expect((await call("list_call_queues")).json.pbx).toBeUndefined();
  });

  it("adds pbx to every tool; required where the tool changes something", async () => {
    const { client, call } = await connect(two, fixtures);
    const tools = (await client.listTools()).tools;
    for (const tool of tools.filter((t) => t.name !== "list_pbx_systems")) {
      expect((tool.inputSchema.properties as any).pbx?.enum, tool.name).toEqual(["office", "shop"]);
    }
    const required = (name: string) => tools.find((t) => t.name === name)!.inputSchema.required ?? [];
    expect(required("add_queue_member")).toContain("pbx");
    expect(required("get_missed_calls")).not.toContain("pbx");
    const list = await call("list_pbx_systems");
    expect(list.json).toMatchObject({ default_pbx: "office", pbx_systems: [{ name: "office", write_areas: ["queues"] }, { name: "shop", recordings_enabled: true }] });
    expect(list.text).not.toContain("office-key");
  });

  it("sends each call to its PBX with that PBX's key", async () => {
    const { call, requests } = await connect(two, fixtures);
    const def = await call("list_call_queues");
    expect(def.json.pbx).toBe("office");
    const other = await call("list_call_queues", { pbx: "shop" });
    expect(other.json.pbx).toBe("shop");
    const queues = requests.filter((r) => r.path === "/call-queues");
    expect(queues.map((r) => [r.host, r.auth])).toEqual([
      ["office.test", "Bearer office-key"],
      ["shop.test", "Bearer shop-key"],
    ]);
    expect((await call("list_call_queues", { pbx: "warehouse" })).isError).toBe(true);
  });

  it("keeps simultaneous calls apart", async () => {
    const { call, requests } = await connect(two, fixtures);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => call("list_ivr_menus", { pbx: i % 2 ? "shop" : "office" })),
    );
    results.forEach((r, i) => expect(r.json.pbx).toBe(i % 2 ? "shop" : "office"));
    const hosts = requests.filter((r) => r.path.startsWith("/ivr-menu/")).map((r) => r.host);
    expect(hosts.filter((h) => h === "shop.test")).toHaveLength(hosts.length / 2);
  });

  it("does not change a PBX that was not named, or where the area is off", async () => {
    const { call, requests, changes } = await connect(two, (req) =>
      req.method === "PATCH" ? { body: JSON.stringify({ result: true, data: { members: (req.body as any).members } }) } : fixtures(req),
    );
    const unnamed = await call("add_queue_member", { queue: "2001", extension: "203" });
    expect(unnamed.isError).toBe(true);
    const off = await call("add_queue_member", { pbx: "shop", queue: "2001", extension: "203" });
    expect(off.isError).toBe(true);
    expect(off.text).toContain('not enabled for PBX "shop"');
    expect(off.text).toContain("enabled on: office");
    expect(requests.filter((r) => r.method !== "GET")).toEqual([]);

    const done = await call("add_queue_member", { pbx: "office", queue: "2001", extension: "203" });
    expect(done.json).toMatchObject({ pbx: "office", changed: true });
    expect(requests.filter((r) => r.method === "PATCH").map((r) => r.host)).toEqual(["office.test"]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toContain('"pbx":"office"');
  });

  it("recordings follow the PBX of the call", async () => {
    const { call } = await connect(two, fixtures);
    const refused = await call("get_call_recording", { linkedid: "mikopbx-1797300000.1" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('not enabled for PBX "office"');
    const res = await call("get_call_recording", { pbx: "shop", linkedid: "mikopbx-1797300000.1" });
    expect(res.isError).toBe(false);
    for (const r of res.json.recordings) expect(r.listen_url).toMatch(/^https:\/\/shop\.test\//);
  });

  it("check_connection reports the PBX it was asked about", async () => {
    const { call } = await connect(two, fixtures);
    const res = await call("check_connection", { pbx: "shop" });
    expect(res.json).toMatchObject({ pbx: "shop", pbx_url: "https://shop.test", recordings_enabled: true, write_tools_enabled: [] });
  });
});
