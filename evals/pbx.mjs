// A fake MikoPBX for evals: answers REST requests from the responses recorded
// in test/fixtures (MikoPBX 2026.9.5, demo data) plus hand-written module data.
// Used by scripts/eval.mjs (questions answered by a model) and by
// test/evals.test.ts (checks that every case can be answered from this data).
import { readFileSync } from "node:fs";

const fixture = (name) => readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), "utf8");
const json = (data, status = 200) => ({ status, body: JSON.stringify({ result: true, data }) });
const NOT_FOUND = { status: 404, body: '{"success":false,"messages":{"error":["Endpoint not found"]},"data":null}' };

/** The moment the fake PBX lives in; questions say "yesterday" relative to it. */
export const PBX_NOW = "2026-12-16 12:00:00";
export const PBX_TIME_ZONE = "Europe/Moscow";

const STATIC = {
  "/system:ping": '{"result":true,"data":{"pong":true}}',
  "/employees": fixture("employees"),
  "/employees/114": fixture("employee"),
  "/extensions": fixture("extensions"),
  "/cdr": fixture("cdr"),
  "/cdr:getMetadata": '{"result":true,"data":{"hasRecords":true}}',
  "/pbx-status:getActiveCalls": fixture("active-calls"),
  "/providers:getStatuses": fixture("provider-statuses"),
  "/providers/SIP-TRUNK-34F7CAFE:getHistory": fixture("provider-history"),
  "/incoming-routes": fixture("incoming-routes"),
  "/incoming-routes/12": fixture("incoming-route-12"),
  "/call-queues": fixture("call-queues"),
  "/call-queues/QUEUE-F383": fixture("call-queue"),
  "/ivr-menu": fixture("ivr-menus"),
  "/ivr-menu/IVR-B52CDA7E4704A19C196588ECF4D5E14C": fixture("ivr-menu"),
  "/outbound-routes": fixture("outbound-routes"),
  "/off-work-times": fixture("off-work-times"),
  "/off-work-times/1": fixture("off-work-time-1"),
  "/off-work-times/2": fixture("off-work-time-2"),
  "/off-work-times/3": fixture("off-work-time-3"),
  "/off-work-times/5": fixture("off-work-time-5"),
  "/off-work-times/6": fixture("off-work-time-6"),
  "/sip:getStatuses": fixture("sip-statuses"),
  "/firewall:getBannedIps": fixture("banned-ips"),
  "/fail2ban": fixture("fail2ban"),
  "/storage:list": fixture("storage"),
  "/advice": fixture("advice"),
  "/system:checkIfNewReleaseAvailable": fixture("release"),
  "/sysinfo:getInfo": fixture("sysinfo"),
  "/sip/202:getAuthFailureStats": fixture("auth-failures-202"),
};

// ---- Module data -----------------------------------------------------------

const TRANSCRIPTS = {
  "mikopbx-1797310800.5": {
    topic: "Refund for order 4471",
    summary: "The customer asked to return the money for order 4471 because the delivery was two weeks late. The employee promised a refund within three working days.",
    turns: [
      { start_ms: 900, speaker: "employee", speaker_name: "Brown Brandon", text: "Good afternoon, this is Brandon, you called us this morning." },
      { start_ms: 5200, speaker: "client", speaker_name: null, text: "Yes. My order 4471 is two weeks late, I want my money back." },
      { start_ms: 11800, speaker: "employee", speaker_name: "Brown Brandon", text: "I am sorry about that. I will arrange a refund, it takes three working days." },
    ],
  },
};

const scoredCall = (id, linkedid, score, summary, extension, name, src) => ({
  id,
  call_id: linkedid,
  call_timestamp: 1797310800 - (20 - id) * 3600,
  duration: 120 + id,
  src_num: src,
  dst_num: extension,
  dst_display: name,
  analysis_status: "done",
  ai_result: { summary, sentiment: score < 60 ? "negative" : "positive", risk_score: 100 - score, quality_score: score },
  quality_v2: { employees: [{ extension, name, score, status: "done", quality_v2: { notes: summary } }] },
});

const SCORED = [
  scoredCall(11, "mikopbx-1797210000.4", 42, "The employee interrupted the customer and did not offer a solution.", "203", "Collins Melanie", "74997770000"),
  scoredCall(12, "mikopbx-1797300000.1", 55, "No greeting, the customer's question about delivery was left unanswered.", "202", "Brown Brandon", "79161234567"),
  scoredCall(13, "mikopbx-1797310800.5", 88, "Polite, the refund was arranged in one call.", "202", "Brown Brandon", "79161234567"),
  scoredCall(14, "mikopbx-1797314400.6", 91, "The employee solved the question quickly.", "201", "Smith James", "79035550000"),
];

const AGENT_CALLS = [
  { id: 31, linkedid: "mikopbx-1797303600.2", agent_id: 1, caller: "79161234567", started_at: 1797321600, duration: 38, outcome: "fallback", fallback_reason: "The caller asked about a refund; the agent has no refund procedure.", result_state: "complete", turn_count: 3 },
  { id: 32, linkedid: "mikopbx-1797307200.3", agent_id: 1, caller: "79035550000", started_at: 1797325200, duration: 75, outcome: "callback", result_state: "complete", turn_count: 5, callback_id: 5 },
  { id: 33, linkedid: "mikopbx-1797328800.7", agent_id: 1, caller: "74997770000", started_at: 1797328800, duration: 51, outcome: "completed", result_state: "complete", turn_count: 4 },
];
const AGENT_TURNS = {
  31: [
    { at: 1797321603, caller: "I want my money back for order 4471.", agent: "Let me check what I can do." },
    { at: 1797321615, caller: "", agent: "I cannot arrange refunds. I am connecting you with an operator.", handoff: "operator" },
  ],
};
const CALLBACKS = [
  { id: 5, created_at: 1797325260, status: "new", caller: "79035550000", name: "Anna", phone: "79035550000", callback_at_iso: "2026-12-16T15:00:00+03:00", topic: "Price of the annual plan", missed_extension: "203", missed_name: "Collins Melanie", call_log_id: 32, agent_name: "Reception" },
  { id: 4, created_at: 1797240000, status: "done", caller: "74997770000", name: "Oleg", phone: "74997770000", topic: "Invoice copy", call_log_id: 20, agent_name: "Reception" },
];

const page = (items, req) => {
  const limit = Number(req.query.limit ?? 50);
  const offset = Number(req.query.offset ?? 0);
  const slice = items.slice(offset, offset + limit);
  return { items: slice, pagination: { limit, offset, total: items.length, has_more: offset + slice.length < items.length } };
};

function moduleRoute(req) {
  const stt = "/module-local-speech-to-text/call-transcripts";
  if (req.path === stt) {
    const words = String(req.query.search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const items = Object.entries(TRANSCRIPTS)
      .filter(([, t]) => words.every((w) => t.turns.some((turn) => turn.text.toLowerCase().includes(w))))
      .map(([call_id], i) => ({ aggregate_id: i + 1, call_id, call_started_at: 1797310800 }));
    return json(page(items, req));
  }
  if (req.path.startsWith(stt + "/")) {
    const [id, method] = req.path.slice(stt.length + 1).split(":");
    const t = TRANSCRIPTS[id];
    if (!t) return { status: 404, body: '{"result":false,"data":{"error":"call_transcript_not_found"},"messages":{"error":["Transcript not found"]}}' };
    if (method === "summary") return json({ call_id: id, status: "done", topic: t.topic, summary: t.summary });
    if (method === "dialog") {
      return json({
        call_id: id,
        direction: "outgoing",
        language: "en",
        completeness_status: "complete",
        turns: t.turns,
        text: t.turns.map((turn) => `${turn.speaker_name ?? "Client"}: ${turn.text}`).join("\n"),
      });
    }
  }

  const sup = "/module-ai-supervisor";
  if (req.path === `${sup}/calls`) {
    let items = [...SCORED];
    if (req.query.employee_numbers) items = items.filter((c) => String(req.query.employee_numbers).split(/[,; ]+/).includes(c.dst_num));
    if (req.query.phone) items = items.filter((c) => c.src_num.includes(req.query.phone) || c.dst_num.includes(req.query.phone));
    if (req.query.quality === "low") items = items.filter((c) => c.ai_result.quality_score < 55);
    if (req.query.sort === "quality_asc") items.sort((a, b) => a.ai_result.quality_score - b.ai_result.quality_score);
    else items.sort((a, b) => b.call_timestamp - a.call_timestamp);
    return json({ ...page(items, req), period: { id: req.query.period ?? "custom" } });
  }
  if (req.path.startsWith(`${sup}/calls/`)) {
    const call = SCORED.find((c) => String(c.id) === req.path.split("/").pop());
    return call ? json({ ...call, stt_detail: { text: "Employee: ...\nClient: ..." }, signal_hits: [] }) : NOT_FOUND;
  }
  if (req.path === `${sup}/dashboard`) {
    const by = new Map();
    for (const c of SCORED) by.set(c.dst_num, [...(by.get(c.dst_num) ?? []), c]);
    return json({
      period: { id: req.query.period ?? "7d" },
      counts: { calls: SCORED.length, analyzed: SCORED.length },
      comparison: {
        employees: [...by.entries()].map(([number, calls]) => ({
          number,
          name: calls[0].dst_display,
          calls: calls.length,
          analyzed: calls.length,
          average_quality: Math.round(calls.reduce((s, c) => s + c.ai_result.quality_score, 0) / calls.length),
          attention: calls.filter((c) => c.ai_result.quality_score < 55).length,
        })),
      },
      calls: { by_day: [{ date: "2026-12-15", calls: SCORED.length }] },
      analysis: { result_count: SCORED.length, attention_count: 1, average_risk_score: 31 },
    });
  }

  const va = "/module-voice-agent";
  if (req.path === `${va}/calls`) {
    let items = [...AGENT_CALLS];
    const outcomes = [req.query.outcomes, req.query.outcome].filter(Boolean).join(",");
    if (outcomes) items = items.filter((c) => outcomes.split(",").includes(c.outcome));
    if (req.query.caller) items = items.filter((c) => c.caller.includes(String(req.query.caller).replace(/\D/g, "")));
    const p = page(items, req);
    return json({ items: p.items, total: p.pagination.total, limit: p.pagination.limit, offset: p.pagination.offset });
  }
  if (req.path.startsWith(`${va}/calls/`)) {
    const id = Number(req.path.split("/").pop());
    const call = AGENT_CALLS.find((c) => c.id === id);
    return call ? json({ ...call, turns: AGENT_TURNS[id] ?? [] }) : NOT_FOUND;
  }
  if (req.path === `${va}/callbacks`) {
    let items = [...CALLBACKS];
    const statuses = [req.query.statuses, req.query.status].filter(Boolean).join(",");
    if (statuses) items = items.filter((c) => statuses.split(",").includes(c.status));
    const p = page(items, req);
    return json({ items: p.items, total: p.pagination.total, limit: p.pagination.limit, offset: p.pagination.offset });
  }
  return undefined;
}

/**
 * A fetch for MikoPbxClient. `requests` collects every request, so a grader
 * can see what would have been changed. Changes are accepted and change nothing.
 */
export function fakePbx() {
  const requests = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    const req = {
      method: init.method,
      path: decodeURIComponent(u.pathname).replace("/pbxcore/api/v3", ""),
      query: Object.fromEntries(u.searchParams),
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    requests.push(req);
    let res;
    if (req.method !== "GET") res = json({ id: "NEW-1", ...(req.body ?? {}) });
    else if (req.path === "/time-settings") res = json({ PBXTimezone: PBX_TIME_ZONE, CurrentDateTime: PBX_NOW });
    else if (req.path === "/incoming-routes:getDefaultRoute") res = json({ id: "1", priority: 9999, extension: "201" });
    else if (req.path === "/conference-rooms") res = json([{ id: "CONFERENCE-787E", extension: "1111", name: "Main conference room", pinCode: "" }]);
    else if (req.path === "/sound-files") res = json([{ id: "1", name: "Off-hours message", category: "custom", duration: "00:12" }]);
    else if (req.path === "/cdr" && req.query.linkedid) {
      const all = JSON.parse(fixture("cdr"));
      const records = all.data.records.filter((c) => c.linkedid === req.query.linkedid);
      res = json({ records, pagination: { total: records.length, limit: 10, offset: 0, hasMore: false } });
    } else if (req.path.startsWith("/module-")) res = moduleRoute(req) ?? NOT_FOUND;
    else if (/^\/sip\/\d+:getAuthFailureStats$/.test(req.path) && !STATIC[req.path]) res = { status: 200, body: fixture("auth-failures-none") };
    else if (STATIC[req.path]) res = { status: 200, body: STATIC[req.path] };
    else res = NOT_FOUND;
    return { status: res.status ?? 200, text: async () => res.body };
  };
  return { fetch, requests };
}

/** Configuration of the eval server: everything on, so the model has the full tool list to choose from. */
export const EVAL_CONFIG = {
  baseUrl: "https://pbx.eval.test",
  apiKey: "eval-key",
  writeAreas: new Set(["employees", "queues", "routes", "schedule", "security", "providers"]),
  allowRecordings: false,
  allowLogs: false,
  insecureTls: false,
  timeoutMs: 5000,
  maxResponseChars: 60000,
  modules: ["stt", "supervisor", "voice-agent"],
};
