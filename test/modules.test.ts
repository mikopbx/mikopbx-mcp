import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { AuditLog } from "../src/audit.js";
import { MikoPbxClient } from "../src/client.js";
import { createServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { detectModules, startModuleDetection } from "../src/modules.js";
import { callScore, wallClockToUnix, when } from "../src/tools/modules.js";
import { baseConfig, connect, fakeFetch, fixture, fixtures, NOT_FOUND, type Route } from "./helpers.js";

const json = (data: unknown) => ({ body: JSON.stringify({ result: true, data }) });
const DENIED = { status: 401, body: fixture("unauthorized") };

const STT = "/module-local-speech-to-text/call-transcripts";
const SUP = "/module-ai-supervisor";
const CLOUD_SUP = "/module-cloud-ai-supervisor";
const VA = "/module-voice-agent";

/** Fixtures plus the given module answers; each test gets its own PBX address so nothing is remembered between tests. */
const withModules = (extra: Route): Route => (req) => {
  if (req.method === "GET" && req.path === "/time-settings") return json({ PBXTimezone: "Europe/Moscow", CurrentDateTime: "2026-12-16 12:00:00" });
  return extra(req) ?? fixtures(req);
};
let pbxNo = 0;
const pbx = () => ({ baseUrl: `https://pbx${++pbxNo}.modules.test` });

const scored = (id: number, score: number | null, extra: Record<string, unknown> = {}) => ({
  id,
  call_id: `mikopbx-17973000${id}.1`,
  call_timestamp: 1797310800,
  duration: 120,
  src_num: "79161234567",
  dst_num: "203",
  dst_display: "Collins Melanie",
  ai_result: { summary: `call ${id}`, sentiment: "negative", risk_score: 40, quality_score: score, token_usage: 900 },
  quality_v2: { employees: [{ employee_key: "ext:203", extension: "203", name: "Collins Melanie", score, quality_v2: { greeting: "missing" } }] },
  ...extra,
});

describe("module helpers", () => {
  it("turns PBX wall-clock time into Unix seconds", () => {
    expect(wallClockToUnix("2026-12-29 00:00:00", "Europe/Moscow")).toBe(1798491600);
    expect(wallClockToUnix("2026-12-29 00:00:00")).toBe(1798502400);
    // The night clocks went forward in Berlin: 01:30 is still winter time, 03:30 already summer time.
    expect(wallClockToUnix("2026-03-29 01:30:00", "Europe/Berlin")).toBe(Date.UTC(2026, 2, 29, 0, 30) / 1000);
    expect(wallClockToUnix("2026-03-29 03:30:00", "Europe/Berlin")).toBe(Date.UTC(2026, 2, 29, 1, 30) / 1000);
    expect(wallClockToUnix("2026-12-29 00:00:00", "Not/AZone")).toBe(1798502400);
    expect(() => wallClockToUnix("soon")).toThrow();
  });

  it("shows module timestamps in PBX time", () => {
    expect(when(1798491600, "Europe/Moscow")).toBe("2026-12-29 00:00:00");
    expect(when(1798491600000, "Europe/Moscow")).toBe("2026-12-29 00:00:00");
    expect(when("2026-12-29 10:00:00")).toBe("2026-12-29 10:00:00");
    expect(when(null)).toBeUndefined();
    expect(when("")).toBeUndefined();
  });

  it("reads a call's score", () => {
    expect(callScore({ ai_result: { quality_score: 0 } })).toBe(0);
    expect(callScore({ ai_result: { quality_score: "72" } })).toBe(72);
    expect(callScore({ ai_result: { quality_score: null }, quality_v2: { employees: [{ score: 40 }, { score: 61 }, { score: null }] } })).toBe(51);
    // The shape the module returns for most calls: the overall score sits in quality_v2.score.
    expect(callScore({ ai_result: { quality_score: null }, quality_v2: { score: 47, employees: [] } })).toBe(47);
    expect(callScore({ ai_result: { quality_score: 90 }, quality_v2: { score: "58", employees: [{ score: 10 }] } })).toBe(58);
    expect(callScore({ quality_v2: { score: 0 } })).toBe(0);
    expect(callScore({ quality_v2: { score: null } })).toBeUndefined();
    expect(callScore({ ai_result: {} })).toBeUndefined();
    expect(callScore({})).toBeUndefined();
  });
});

describe("module detection", () => {
  const detect = (route: Route, config = {}) => {
    const { fetch, requests } = fakeFetch(route);
    const cfg = { ...baseConfig, ...pbx(), ...config };
    return detectModules(cfg, (c) => new MikoPbxClient(c, fetch)).then((found) => ({ found: [...found].sort(), requests }));
  };

  it("reads MIKOPBX_MODULES", () => {
    const env = { MIKOPBX_URL: "https://pbx.example.com", MIKOPBX_API_KEY: "k" };
    expect(loadConfig(env).modules).toBe("auto");
    expect(loadConfig({ ...env, MIKOPBX_MODULES: "none" }).modules).toEqual([]);
    expect(loadConfig({ ...env, MIKOPBX_MODULES: "all" }).modules).toEqual(["stt", "supervisor", "voice-agent"]);
    expect(loadConfig({ ...env, MIKOPBX_MODULES: "stt, voice-agent" }).modules).toEqual(["stt", "voice-agent"]);
    expect(() => loadConfig({ ...env, MIKOPBX_MODULES: "crm" })).toThrow(/unknown module/);
  });

  it("keeps the modules that answer; a missing or denied one is left out", async () => {
    const { found } = await detect((req) => {
      if (req.path === STT) return json({ items: [], pagination: {} });
      if (req.path === `${SUP}/calls`) return NOT_FOUND;
      if (req.path === `${CLOUD_SUP}/calls`) return json({ items: [] });
      if (req.path === `${VA}/calls`) return DENIED;
      return fixtures(req);
    });
    expect(found).toEqual(["stt", "supervisor"]);
  });

  it("asks nothing when the list is given or the group is off", async () => {
    const given = await detect(fixtures, { modules: ["voice-agent"] });
    expect(given.found).toEqual(["voice-agent"]);
    expect(given.requests).toEqual([]);
    const off = await detect(fixtures, { toolsets: new Set(["calls"]) });
    expect(off.found).toEqual([]);
    expect(off.requests).toEqual([]);
  });

  it("an unreachable PBX means no module tools and one request", async () => {
    const { found, requests } = await detect(() => undefined, { timeoutMs: 20 });
    expect(found).toEqual([]);
    expect(requests.every((r) => r.path === "/system:ping")).toBe(true);
  });

  it("does not wait for a slow PBX and reports its modules later", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { fetch } = fakeFetch((req) => (req.path === `${VA}/calls` ? json({ items: [], total: 0 }) : fixtures(req)));
    const slow: typeof fetch = async (url, init) => {
      await gate;
      return fetch(url, init);
    };
    const cfg = { ...baseConfig, ...pbx() };
    const detection = await startModuleDetection(cfg, 10, (c) => new MikoPbxClient(c, slow));
    expect([...detection.found]).toEqual([]);
    expect(detection.late).toBeDefined();
    release();
    expect([...(await detection.late!)]).toEqual(["voice-agent"]);

    const fast = await startModuleDetection(cfg, 5000, (c) => new MikoPbxClient(c, fetch));
    expect([...fast.found]).toEqual(["voice-agent"]);
    expect(fast.late).toBeUndefined();
  });

  it("asks every PBX of a multi-PBX server", async () => {
    const a = { ...baseConfig, name: "a", baseUrl: "https://a.detect.test" };
    const b = { ...baseConfig, name: "b", baseUrl: "https://b.detect.test" };
    const { found } = await detect(
      (req) => (req.host === "b.detect.test" && req.path === `${VA}/calls` ? json({ items: [], total: 0 }) : fixtures(req)),
      { ...a, profiles: [a, b] },
    );
    expect(found).toEqual(["voice-agent"]);
  });
});

describe("module tools registration", () => {
  it("are absent until a module is found", async () => {
    const none = await connect(pbx(), fixtures);
    const names = (await none.client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("get_call_transcript");
    expect(names).not.toContain("list_scored_calls");

    const stt = await connect(pbx(), fixtures, ["stt"]);
    const sttNames = (await stt.client.listTools()).tools.map((t) => t.name);
    expect(sttNames).toEqual(expect.arrayContaining(["find_call_transcripts", "get_call_transcript"]));
    expect(sttNames).not.toContain("list_voice_agent_calls");
  });

  it("MIKOPBX_MODULES as a list wins over detection, and the modules group can switch them off", async () => {
    const forced = await connect({ ...pbx(), modules: ["supervisor"] }, fixtures, ["stt"]);
    const names = (await forced.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("get_quality_dashboard");
    expect(names).not.toContain("get_call_transcript");

    const off = await connect({ ...pbx(), toolsets: new Set(["calls"] as const) }, fixtures, ["stt"]);
    expect((await off.client.listTools()).tools.map((t) => t.name)).not.toContain("get_call_transcript");
  });

  it("adds the tools of a module found after start-up, once", async () => {
    const cfg = { ...baseConfig, ...pbx() };
    const { fetch } = fakeFetch(fixtures);
    const pbxClient = new MikoPbxClient(cfg, fetch);
    const server = createServer(cfg, pbxClient, new AuditLog(undefined, () => {}), new Set(["stt"]));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "late", version: "0.0.0" });
    const notified = new Promise<void>((resolve) => {
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve());
    });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    expect(server.registerDetectedModules(new Set(["stt", "supervisor"]))).toEqual(["supervisor"]);
    await notified;
    expect(server.registerDetectedModules(new Set(["supervisor"]))).toEqual([]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["get_call_transcript", "list_scored_calls"]));
    expect(names).not.toContain("list_voice_agent_calls");

    // A list in MIKOPBX_MODULES and a switched-off group are not overridden by what was found.
    const fixed = createServer({ ...cfg, modules: ["stt"] }, pbxClient);
    expect(fixed.registerDetectedModules(new Set(["supervisor"]))).toEqual([]);
    const off = { ...cfg, toolsets: new Set(["calls"] as const) };
    expect(createServer(off, pbxClient).registerDetectedModules(new Set(["supervisor"]))).toEqual([]);
  });

  it("module tools are read-only and describe their result", async () => {
    const { client } = await connect(pbx(), fixtures, ["stt", "supervisor", "voice-agent"]);
    const tools = (await client.listTools()).tools.filter((t) => /transcript|scored|evaluation|dashboard|voice_agent/.test(t.name));
    expect(tools).toHaveLength(8);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it("check_connection says what is installed and what a missing module gives", async () => {
    const { call } = await connect(
      pbx(),
      withModules((req) => {
        if (req.path === STT) return json({ items: [], pagination: {} });
        if (req.path === `${VA}/calls`) return DENIED;
        return undefined;
      }),
      ["stt"],
    );
    const res = await call("check_connection");
    expect(res.isError).toBe(false);
    const [stt, supervisor, agent] = res.json.modules;
    expect(stt).toMatchObject({ state: "available", edition: "ModuleLocalSpeechToText", api_paths: ["/api/v3/module-local-speech-to-text/call-transcripts"] });
    expect(stt.note).toBeUndefined();
    expect(supervisor.state).toBe("not_installed");
    expect(supervisor.note).toContain("quality score");
    expect(agent.state).toBe("no_access");
    expect(agent.note).toContain("/api/v3/module-voice-agent/calls");
  });

  it("check_connection asks to restart when a module appeared after start-up", async () => {
    const { call } = await connect(pbx(), withModules((req) => (req.path === STT ? json({ items: [] }) : undefined)));
    const res = await call("check_connection");
    expect(res.json.modules[0].note).toContain("Restart");
  });

  it("does not query disabled modules and recognizes module-only credentials", async () => {
    const route = withModules((req) => req.path === STT ? json({ items: [] }) : undefined);
    const off = await connect({ ...pbx(), modules: [] }, route);
    expect((await off.call("check_connection")).json.modules).toBeUndefined();
    expect(off.requests.some((req) => req.path.startsWith("/module-"))).toBe(false);

    const restricted = await connect({ ...pbx(), toolsets: new Set(["modules"]), modules: ["stt"] }, route);
    expect((await restricted.call("check_connection")).json).toMatchObject({
      authenticated: true,
      modules: [{ state: "available", edition: "ModuleLocalSpeechToText" }],
    });
    expect(restricted.requests.filter((req) => req.path.startsWith("/module-")).map((req) => req.path)).toEqual([STT]);
  });
});

describe("call transcripts", () => {
  const summary = { status: "done", topic: "Refund", summary: "The customer asked for a refund." };
  const stt = (extra: Route = () => undefined): Route =>
    withModules((req) => {
      const own = extra(req);
      if (own) return own;
      if (req.path === STT) {
        return json({
          items: [{ aggregate_id: 9, call_id: "mikopbx-1797310800.5", call_started_at: 1797310800 }],
          pagination: { total: 1, has_more: false },
        });
      }
      if (req.path === `${STT}/mikopbx-1797310800.5:summary`) return json(summary);
      if (req.path.startsWith(STT + "/")) return { status: 404, body: '{"result":false,"data":{"error":"call_transcript_not_found"},"messages":{"error":["not found"]}}' };
      return undefined;
    });

  it("finds transcripts by words and adds who talked", async () => {
    const { call, requests } = await connect(pbx(), stt(), ["stt"]);
    const res = await call("find_call_transcripts", { date_from: "2026-12-15", date_to: "2026-12-15", text: "refund" });
    expect(res.isError).toBe(false);
    const list = requests.find((r) => r.path === STT && r.query.search === "refund")!;
    expect(list.query).toMatchObject({ date_from: "2026-12-15 00:00:00", date_to: "2026-12-15 23:59:59", limit: "10" });
    expect(res.json).toMatchObject({ total: 1, has_more: false });
    expect(res.json.calls[0]).toMatchObject({ linkedid: "mikopbx-1797310800.5", has_transcript: true, topic: "Refund" });
    expect(res.structured).toEqual(res.json);
  });

  it("finds a customer's calls through the call history", async () => {
    const { call, requests } = await connect(pbx(), stt(), ["stt"]);
    const res = await call("find_call_transcripts", { number: "9161234567", date_from: "2026-12-15" });
    expect(res.isError).toBe(false);
    expect(requests.find((r) => r.path === "/cdr")!.query).toMatchObject({ search: "9161234567", dateFrom: "2026-12-15" });
    // Unanswered calls are skipped; a call without a transcript is shown as such.
    expect(res.json.calls.every((c: any) => c.talk_sec > 0)).toBe(true);
    const withText = res.json.calls.find((c: any) => c.linkedid === "mikopbx-1797310800.5");
    expect(withText).toMatchObject({ has_transcript: true, summary: "The customer asked for a refund." });
    expect(res.json.calls.some((c: any) => c.has_transcript === false)).toBe(true);
  });

  it("checks later transcript pages for a caller and search term", async () => {
    const route = stt((req) => {
      if (req.path !== STT || req.query.search !== "refund") return undefined;
      return req.query.offset === "0"
        ? json({ items: [{ call_id: "unrelated" }], pagination: { has_more: true } })
        : json({ items: [{ call_id: "mikopbx-1797310800.5" }], pagination: { has_more: false } });
    });
    const { call, requests } = await connect(pbx(), route, ["stt"]);
    const res = await call("find_call_transcripts", { number: "9161234567", text: "refund" });
    expect(res.json.calls).toMatchObject([{ linkedid: "mikopbx-1797310800.5" }]);
    expect(requests.filter((r) => r.query.search === "refund").map((r) => r.query.offset)).toEqual(["0", "1"]);
  });

  it("searches a number in the last week when no dates are given", async () => {
    const { call, requests } = await connect(pbx(), stt(), ["stt"]);
    const res = await call("find_call_transcripts", { number: "9161234567", text: "refund" });
    expect(res.isError).toBe(false);
    expect(requests.find((r) => r.path === "/cdr")!.query).toMatchObject({ dateFrom: "2026-12-09", search: "9161234567" });
    expect(requests.find((r) => r.path === STT && r.query.search === "refund")!.query.date_from).toBe("2026-12-09 00:00:00");
    expect(res.json.searched_from).toBe("2026-12-09");
    expect(res.json.note).toContain("last 7 days");

    const dated = await call("find_call_transcripts", { number: "9161234567", date_to: "2026-12-15" });
    expect(dated.json.searched_from).toBeUndefined();
  });

  it("reads one transcript", async () => {
    const dialog = {
      call_id: "mikopbx-1797310800.5",
      direction: "outgoing",
      language: "ru",
      completeness_status: "complete",
      source_instance_id: "inst-1",
      turns: [
        { start_ms: 1200, speaker: "employee", speaker_name: "Brown Brandon", text: "Hello" },
        { start_ms: 4800, speaker: "client", speaker_name: null, text: "I want a refund" },
      ],
      text: "Brown Brandon: Hello\nClient: I want a refund",
    };
    const route = stt((req) => (req.path === `${STT}/mikopbx-1797310800.5:dialog` ? json(dialog) : undefined));
    const { call } = await connect(pbx(), route, ["stt"]);
    const res = await call("get_call_transcript", { linkedid: "mikopbx-1797310800.5" });
    expect(res.json).toMatchObject({ linkedid: "mikopbx-1797310800.5", direction: "outgoing", topic: "Refund", phrases_total: 2 });
    expect(res.json.dialog).toContain("I want a refund");
    expect(res.text).not.toContain("inst-1");

    const timed = await call("get_call_transcript", { linkedid: "mikopbx-1797310800.5", with_timestamps: true });
    expect(timed.json.dialog).toBeUndefined();
    expect(timed.json.phrases).toEqual([
      { at_sec: 1, speaker: "Brown Brandon", text: "Hello" },
      { at_sec: 5, speaker: "client", text: "I want a refund" },
    ]);
  });

  it("returns a long transcript with valid structured content", async () => {
    const route = stt((req) =>
      req.path === `${STT}/mikopbx-1797310800.5:dialog` ? json({ text: 'A "line"\n'.repeat(1000) }) : undefined,
    );
    const { call } = await connect({ ...pbx(), maxResponseChars: 2000 }, route, ["stt"]);
    const res = await call("get_call_transcript", { linkedid: "mikopbx-1797310800.5" });
    expect(res.isError).toBe(false);
    expect(res.structured).toEqual(res.json);
    expect(res.json._truncated.text_fields).toEqual(["dialog"]);
    expect(res.text.length).toBeLessThanOrEqual(2000);
  });

  it("explains a call without a transcript", async () => {
    const { call } = await connect(pbx(), stt(), ["stt"]);
    const res = await call("get_call_transcript", { linkedid: "mikopbx-1797300000.1" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("No transcript for the call");
  });

  it("explains a PBX without the module, and a key without rights", async () => {
    const missing = await connect({ ...pbx(), modules: ["stt"] }, withModules(() => undefined));
    const res = await missing.call("find_call_transcripts", {});
    expect(res.isError).toBe(true);
    expect(res.text).toContain("not installed or is switched off");

    const denied = await connect({ ...pbx(), modules: ["stt"] }, withModules((req) => (req.path.startsWith("/module-local") ? DENIED : undefined)));
    const no = await denied.call("find_call_transcripts", {});
    expect(no.isError).toBe(true);
    expect(no.text).toContain("/api/v3/module-local-speech-to-text/call-transcripts");
  });
});

describe("quality scores", () => {
  const page = (items: unknown[], hasMore = false) => json({ items, pagination: { total: items.length, has_more: hasMore }, period: { id: "7d" } });

  it("lists scored calls with the module's filters", async () => {
    const { call, requests } = await connect(
      pbx(),
      withModules((req) => (req.path === `${SUP}/calls` ? page([scored(1, 82)]) : undefined)),
      ["supervisor"],
    );
    const res = await call("list_scored_calls", { employee: "203", number: "+7 (916) 123-45-67", direction: "incoming", risk: "high" });
    expect(res.isError).toBe(false);
    const sent = requests.filter((r) => r.path === `${SUP}/calls`).pop()!.query;
    expect(sent).toMatchObject({ period: "7d", employee_numbers: "203", phone: "79161234567", direction: "incoming", risk: "high", sort: "date_desc", limit: "20" });
    expect(res.json.calls[0]).toMatchObject({
      id: 1,
      linkedid: "mikopbx-179730001.1",
      time: "2026-12-15 08:00:00",
      quality_score: 82,
      employees: [{ extension: "203", name: "Collins Melanie", score: 82 }],
    });
    expect(res.text).not.toContain("token_usage\":900");
  });

  it("finds qualifying scores on later pages even after a higher score", async () => {
    const first = Array.from({ length: 200 }, (_, i) => scored(i + 1, i < 3 ? 40 + i : 59));
    const second = [scored(201, null, { quality_v2: { score: 60, employees: [] } }), scored(202, null), scored(203, 75)];
    const { call, requests } = await connect(
      pbx(),
      withModules((req) => {
        if (req.path !== `${SUP}/calls`) return undefined;
        if (req.query.limit === "1") return page([]);
        return req.query.offset === "0" ? page(first, true) : req.query.offset === "200" ? page(second, true) : page([scored(204, 58)]);
      }),
      ["supervisor"],
    );
    const res = await call("list_scored_calls", { max_score: 60, date_from: "2026-12-14", date_to: "2026-12-20", limit: 5 });
    expect(res.isError).toBe(false);
    const pages = requests.filter((r) => r.path === `${SUP}/calls` && r.query.limit === "200");
    expect(pages.map((r) => r.query.offset)).toEqual(["0", "200", "203"]);
    expect(pages[0]!.query).toMatchObject({ sort: "quality_asc", date_from: "2026-12-14", date_to: "2026-12-20" });
    expect(pages[0]!.query.period).toBeUndefined();
    expect(res.json).toMatchObject({ total: 202, has_more: true, calls_scanned: 204 });
    expect(res.json.calls.map((c: any) => c.quality_score)).toEqual([40, 41, 42, 59, 59]);
    expect(res.json.note).toBeUndefined();
  });

  it("says so when it could not compare every call", async () => {
    const { call } = await connect(
      pbx(),
      withModules((req) => (req.path === `${SUP}/calls` ? page([scored(1, 10)], true) : undefined)),
      ["supervisor"],
    );
    const res = await call("list_scored_calls", { min_score: 5, sort: "date_desc" });
    expect(res.json.calls_scanned).toBe(5);
    expect(res.json.note).toContain("Only the first 5 calls");
    expect((await call("list_scored_calls", { min_score: 80, max_score: 60 })).isError).toBe(true);
  });

  it("uses the cloud edition when the local one is absent", async () => {
    const { call, requests } = await connect(
      pbx(),
      withModules((req) => (req.path === `${CLOUD_SUP}/calls` ? page([scored(1, 50)]) : undefined)),
      ["supervisor"],
    );
    expect((await call("list_scored_calls", {})).json.total).toBe(1);
    await call("list_scored_calls", {});
    // Found once, then remembered: the local edition is not asked again.
    expect(requests.filter((r) => r.path === `${SUP}/calls`)).toHaveLength(1);
  });

  it("finds editions independently for profiles at the same URL", async () => {
    const url = pbx();
    const local = { ...baseConfig, ...url, name: "local", apiKey: "local-key" };
    const cloud = { ...baseConfig, ...url, name: "cloud", apiKey: "cloud-key" };
    const { call } = await connect({ ...local, profiles: [local, cloud] }, withModules((req) => {
      if (req.path === `${SUP}/calls`) return req.auth === "Bearer local-key" ? page([scored(1, 50)]) : DENIED;
      if (req.path === `${CLOUD_SUP}/calls`) return req.auth === "Bearer cloud-key" ? page([scored(2, 60)]) : DENIED;
    }), ["supervisor"]);
    expect((await call("list_scored_calls", { pbx: "local" })).json.calls[0].id).toBe(1);
    expect((await call("list_scored_calls", { pbx: "cloud" })).json.calls[0].id).toBe(2);
    expect((await call("list_scored_calls", { pbx: "local" })).json.calls[0].id).toBe(1);
  });

  it("opens one evaluation", async () => {
    const detail = scored(7, 44, {
      stt_detail: { text: "Employee: yes?\nClient: hello" },
      signal_hits: [{ label: "No greeting" }],
      workflow_history: [{ note: "internal" }],
    });
    const { call } = await connect(
      pbx(),
      withModules((req) => {
        if (req.path === `${SUP}/calls`) return page([]);
        if (req.path === `${SUP}/calls/7`) return json(detail);
        if (req.path === `${SUP}/calls/8`) return NOT_FOUND;
        return undefined;
      }),
      ["supervisor"],
    );
    const res = await call("get_call_evaluation", { id: 7 });
    expect(res.json).toMatchObject({ id: 7, quality_score: 44, signals: [{ label: "No greeting" }] });
    expect(res.json.employees[0].details).toEqual({ greeting: "missing" });
    expect(res.json.transcript).toBeUndefined();
    expect(res.text).not.toContain("internal");
    expect((await call("get_call_evaluation", { id: "7", include_transcript: true })).json.transcript).toContain("Client: hello");
    const missing = await call("get_call_evaluation", { id: 8 });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("No scored call with id");
  });

  it("shows the dashboard per employee", async () => {
    const { call, requests } = await connect(
      pbx(),
      withModules((req) => {
        if (req.path === `${SUP}/calls`) return page([]);
        if (req.path === `${SUP}/dashboard`) {
          return json({
            period: { id: "30d" },
            health: { stt_source_instance_id: "inst" },
            comparison: { employees: [{ employee_key: "ext:203", number: "203", name: "Collins Melanie", calls: 12, analyzed: 10, average_quality: 58, attention: 4, attention_pct: 40 }] },
            calls: { by_day: [{ date: "2026-12-15", calls: 5 }] },
            analysis: { result_count: 10, attention_count: 4, average_risk_score: 31 },
          });
        }
        return undefined;
      }),
      ["supervisor"],
    );
    const res = await call("get_quality_dashboard", { period: "30d", employees: ["203", "204"] });
    expect(requests.find((r) => r.path === `${SUP}/dashboard`)!.query).toMatchObject({ period: "30d", employee_numbers: "203,204" });
    expect(res.json.employees).toEqual([
      { number: "203", name: "Collins Melanie", calls: 12, analysed: 10, average_quality: 58, need_attention: 4, need_attention_percent: 40 },
    ]);
    expect(res.json.analysis).toMatchObject({ analysed: 10, need_attention: 4, average_risk_score: 31 });
    expect(res.text).not.toContain("stt_source_instance_id");
  });
});

describe("voice agent", () => {
  const agentCalls = [
    { id: 31, call_id: "1797310800.9", linkedid: "mikopbx-1797310800.9", agent_id: 1, caller: "79161234567", started_at: 1797310800, duration: 42, outcome: "fallback", fallback_reason: "llm_timeout", result_state: "complete", turn_count: 4 },
    { id: 30, linkedid: "mikopbx-1797307200.8", agent_id: 1, caller: "79035550000", started_at: 1797307200, duration: 80, outcome: "runtime_unavailable", result_state: "missing", turn_count: 0 },
  ];
  const va = (extra: Route = () => undefined): Route =>
    withModules((req) => {
      const own = extra(req);
      if (own) return own;
      if (req.path === `${VA}/calls`) return json({ items: agentCalls, total: 7, limit: 20, offset: 0 });
      return undefined;
    });

  it("lists what the agent could not handle, with PBX dates sent as Unix time", async () => {
    const { call, requests } = await connect(pbx(), va(), ["voice-agent"]);
    const res = await call("list_voice_agent_calls", { unresolved: true, date_from: "2026-12-15", date_to: "2026-12-15", caller: "+7 916 123-45-67" });
    expect(res.isError).toBe(false);
    const sent = requests.filter((r) => r.path === `${VA}/calls`).pop()!.query;
    expect(sent).toMatchObject({
      outcomes: "fallback,runtime_unavailable",
      date_from: String(wallClockToUnix("2026-12-15 00:00:00", "Europe/Moscow")),
      date_to: String(wallClockToUnix("2026-12-15 23:59:59", "Europe/Moscow")),
      caller: "+79161234567",
    });
    expect(res.json).toMatchObject({ total: 7, has_more: true, outcomes_in_this_page: { fallback: 1, runtime_unavailable: 1 } });
    expect(res.json.calls[0]).toMatchObject({ id: 31, linkedid: "mikopbx-1797310800.9", start: "2026-12-15 08:00:00", outcome: "fallback", fallback_reason: "llm_timeout" });
    expect(res.json.calls[1].result_state).toBe("missing");
  });

  it("says when it had to take dates as UTC", async () => {
    const { call } = await connect(
      pbx(),
      (req) => (req.path === "/time-settings" ? DENIED : req.path === `${VA}/calls` ? json({ items: agentCalls, total: 2 }) : fixtures(req)),
      ["voice-agent"],
    );
    const res = await call("list_voice_agent_calls", { date_from: "2026-12-15" });
    expect(res.json.note).toContain("UTC");
  });

  it("reads one conversation", async () => {
    const detail = {
      ...agentCalls[0],
      transfer_target: "2001",
      callback_id: 5,
      turns: [
        { at: 1797310803, caller: "I need an invoice", agent: "One moment", tool: "lookup_invoice", latency_ms: 800 },
        { at: 1797310820, caller: "", agent: "I will transfer you", handoff: "sales" },
      ],
    };
    const route = va((req) => (req.path === `${VA}/calls/31` ? json(detail) : req.path === `${VA}/calls/99` ? NOT_FOUND : undefined));
    const { call } = await connect(pbx(), route, ["voice-agent"]);
    const res = await call("get_voice_agent_call", { id: 31 });
    expect(res.json).toMatchObject({ id: 31, outcome: "fallback", transferred_to: "2001", callback_id: 5 });
    expect(res.json.conversation).toEqual([
      { at: "2026-12-15 08:00:03", caller: "I need an invoice", agent: "One moment", action: "lookup_invoice" },
      { at: "2026-12-15 08:00:20", agent: "I will transfer you", handoff: "sales" },
    ]);
    const missing = await call("get_voice_agent_call", { id: 99 });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("No voice agent call with id");
  });

  it("lists callbacks people are waiting for", async () => {
    const route = va((req) =>
      req.path === `${VA}/callbacks`
        ? json({
            items: [
              { id: 5, created_at: 1797310900, status: "new", caller: "79161234567", name: "Anna", phone: "79161234567", callback_at_iso: "2026-12-16T10:00:00+03:00", topic: "Invoice", missed_extension: "203", notify_webhook: "https://crm.example.com/hook", notify_error: "timeout", call_log_id: 31 },
            ],
            total: 1,
          })
        : undefined,
    );
    const { call, requests } = await connect(pbx(), route, ["voice-agent"]);
    const res = await call("list_voice_agent_callbacks", { statuses: ["new", "in_progress"] });
    expect(requests.find((r) => r.path === `${VA}/callbacks`)!.query).toMatchObject({ statuses: "new,in_progress", limit: "20" });
    expect(res.json.callbacks).toEqual([
      { id: 5, created: "2026-12-15 08:01:40", status: "new", caller: "79161234567", name: "Anna", phone: "79161234567", call_back_at: "2026-12-16T10:00:00+03:00", topic: "Invoice", wanted_employee: "203", voice_agent_call_id: 31 },
    ]);
    expect(res.text).not.toContain("crm.example.com");
  });
});
