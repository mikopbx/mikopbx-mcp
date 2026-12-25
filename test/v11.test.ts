import { describe, expect, it } from "vitest";
import { maskLogSecrets } from "../src/tools/logs.js";
import { employeeReport, waitSeconds } from "../src/tools/reports.js";
import {
  didMatches,
  matchIncomingRoutes,
  outboundNumber,
  outboundRuleMatches,
  parseWallClock,
  ruleDate,
  ruleMatches,
} from "../src/tools/trace.js";
import { ALL_WRITE, connect, fixture, fixtures, type Route } from "./helpers.js";

const json = (data: unknown) => ({ body: JSON.stringify({ result: true, data }) });

/** Recorded fixtures plus the few paths the 1.1 tools add. */
const routes: Route = (req) => {
  if (req.method === "GET") {
    if (req.path === "/time-settings") return json({ PBXTimezone: "Europe/Moscow", CurrentDateTime: "2026-12-16 12:00:00" });
    if (req.path === "/incoming-routes:getDefaultRoute") return json({ id: "1", priority: 9999, extension: "201" });
    if (req.path === "/conference-rooms") return json([{ id: "CONFERENCE-787E", extension: "1111", name: "Main", pinCode: "4321" }]);
    if (req.path === "/syslog:getLogsList") {
      return json({ files: { "asterisk/messages": { path: "asterisk/messages", size: "3 kb", default: true } } });
    }
  }
  return fixtures(req);
};

describe("call tracing rules", () => {
  it("reads a moment in PBX local time", () => {
    expect(parseWallClock("2026-12-19 20:30")).toEqual({ date: "2026-12-19", minutes: 1230, weekday: 6 });
    expect(parseWallClock("2026-12-20").weekday).toBe(7);
    expect(() => parseWallClock("2026-13-45 10:00")).toThrow();
    expect(() => parseWallClock("tomorrow")).toThrow();
  });

  it("reads rule dates stored as a date or as Unix seconds", () => {
    expect(ruleDate("2027-01-01")).toBe("2027-01-01");
    expect(ruleDate("1552003200", "Europe/Moscow")).toBe("2019-03-08");
    expect(ruleDate("")).toBe("");
    expect(ruleDate("soon")).toBeNull();
  });

  it("matches weekdays, hours and dates like the PBX does", () => {
    const evenings = { calType: "timeframe", weekday_from: "1", weekday_to: "5", time_from: "18:00", time_to: "9:00" };
    expect(ruleMatches(evenings, parseWallClock("2026-12-16 20:00"))).toBe("match");
    expect(ruleMatches(evenings, parseWallClock("2026-12-16 08:59"))).toBe("match");
    expect(ruleMatches(evenings, parseWallClock("2026-12-16 12:00"))).toBe("no");
    expect(ruleMatches(evenings, parseWallClock("2026-12-19 20:00"))).toBe("no");

    const weekend = { weekday_from: "6", weekday_to: "1" };
    expect(ruleMatches(weekend, parseWallClock("2026-12-21 10:00"))).toBe("match");
    expect(ruleMatches(weekend, parseWallClock("2026-12-22 10:00"))).toBe("no");

    const holidays = { date_from: "2027-01-01", date_to: "2027-01-08", weekday_from: "-1", weekday_to: "-1" };
    expect(ruleMatches(holidays, parseWallClock("2027-01-08 23:59"))).toBe("match");
    expect(ruleMatches(holidays, parseWallClock("2027-01-09 00:00"))).toBe("no");
    expect(ruleMatches({ date_from: "2019-03-08", date_to: "" }, parseWallClock("2027-03-08 10:00"))).toBe("match");

    expect(ruleMatches({ calType: "caldav" }, parseWallClock("2027-01-01 10:00"))).toBe("calendar");
    expect(ruleMatches({ date_from: "soon" }, parseWallClock("2027-01-01 10:00"))).toBe("unreadable");
  });

  it("matches a DID to a route the way Asterisk does", () => {
    expect(didMatches("", "74951234567")).toBe(true);
    expect(didMatches("74951234567", "74951234567")).toBe(true);
    expect(didMatches("74951234567", "74951234568")).toBe(false);
    expect(didMatches("7495XXXXXXX", "74951234567")).toBe(true);
    expect(didMatches("_7495.", "7495")).toBe(false);
    expect(didMatches("_7[49]X!", "79")).toBe(false);
    expect(didMatches("_7[49]X!", "7900")).toBe(true);
    expect(didMatches("support", "support")).toBe(true);
  });

  it("rings routes of the most specific DID in priority order", () => {
    const all = [
      { id: "1", number: "", priority: 5 },
      { id: "2", number: "74951234567", priority: 9 },
      { id: "3", number: "74951234567", priority: 2 },
      { id: "4", number: "7495XXXXXXX", priority: 1 },
    ];
    expect(matchIncomingRoutes(all, "74951234567").map((r) => r.id)).toEqual(["3", "2"]);
    expect(matchIncomingRoutes(all, "74959999999").map((r) => r.id)).toEqual(["4"]);
    expect(matchIncomingRoutes(all, "78120000000").map((r) => r.id)).toEqual(["1"]);
    expect(matchIncomingRoutes(all.slice(1), "78120000000")).toEqual([]);
  });

  it("applies outbound patterns and number rewriting", () => {
    const rule = { numberbeginswith: "(7|8)", restnumbers: 10, trimfrombegin: 1, prepend: "+7" };
    expect(outboundRuleMatches(rule, "89161234567")).toBe(true);
    expect(outboundRuleMatches(rule, "8916123456")).toBe(false);
    expect(outboundRuleMatches(rule, "112")).toBe(false);
    expect(outboundNumber(rule, "89161234567")).toBe("+79161234567");
    expect(outboundRuleMatches({ numberbeginswith: "+7", restnumbers: -1 }, "+7916")).toBe(true);
    expect(outboundRuleMatches({ numberbeginswith: "", restnumbers: 0 }, "5")).toBe(false);
  });
});

describe("trace tools", () => {
  it("says off hours on Saturday and names the rule", async () => {
    const { call } = await connect({}, routes);
    const res = await call("trace_incoming_call", { at: "2026-12-19 20:30" });
    expect(res.isError).toBe(false);
    const trace = res.json.traces[0];
    expect(res.json.at).toContain("Saturday");
    expect(trace.off_hours_rule.id).toBe("3");
    expect(trace.outcome).toMatch(/call ends/);
  });

  it("follows a working-time call through the IVR to the default route", async () => {
    const { call } = await connect({}, routes);
    const res = await call("trace_incoming_call", { did: "74951112233", at: "2026-12-16 12:00" });
    const trace = res.json.traces[0];
    expect(trace.off_hours_rule).toBeNull();
    expect(trace.rules[0].rings_for_sec).toBe(50);
    expect(trace.rules[0].destination.kind).toBe("IVR menu");
    expect(trace.rules[0].destination.options.map((o: any) => o.goes_to)).toEqual(["2001", "2002"]);
    expect(trace.rules[0].destination.if_no_input.then.number).toBe("201");
    expect(trace.default_route.destination.kind).toBe("employee phone");
  });

  it("uses the PBX clock when no moment is given, and asks for one when it cannot read it", async () => {
    const { call } = await connect({}, routes);
    expect((await call("trace_incoming_call")).json.at).toContain("2026-12-16 12:00");
    const blind = await connect({}, (req) => (req.path === "/time-settings" ? { status: 401, body: '{"result":false}' } : routes(req)));
    const res = await blind.call("trace_incoming_call");
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Pass "at"/);
  });

  it("traces an outside number through the outbound rules", async () => {
    const { call } = await connect({}, routes);
    const res = await call("trace_outbound_call", { number: "8 (916) 123-45-67" });
    expect(res.json.dialled).toBe("89161234567");
    expect(res.json.rules[0].provider_id).toBe("SIP-TRUNK-34F7CAFE");
    expect(res.json.rules[0].provider_state).toBe("Disabled");
    expect((await call("trace_outbound_call", { number: "112" })).json.rules).toEqual([]);
    expect((await call("trace_outbound_call", { number: "2001" })).json.destination.kind).toBe("call queue");
    expect((await call("trace_outbound_call", { number: "abc" })).isError).toBe(true);
  });
});

describe("call report", () => {
  it("counts totals over the whole period", async () => {
    const { call } = await connect({}, routes);
    const res = await call("get_call_report", { date_from: "2026-12-14", date_to: "2026-12-15" });
    expect(res.json.totals).toMatchObject({ calls: 5, answered: 3, not_answered: 2, inbound: 2, outbound: 2, internal: 1, talk_sec: 588 });
    expect(res.json.rows.map((r: any) => [r.day, r.calls])).toEqual([
      ["2026-12-14", 1],
      ["2026-12-15", 4],
    ]);
  });

  it("groups by employee, destination and hour", async () => {
    const { call } = await connect({}, routes);
    const byEmployee = (await call("get_call_report", { group_by: "employee" })).json.rows;
    expect(byEmployee.find((r: any) => r.number === "202")).toMatchObject({
      calls_made: 1,
      calls_answered: 1,
      calls_not_answered: 1,
      talk_sec: 291,
    });
    const byDestination = (await call("get_call_report", { group_by: "destination" })).json.rows;
    expect(byDestination.map((r: any) => r.destination).sort()).toEqual(["201", "202"]);
    expect((await call("get_call_report", { group_by: "hour" })).json.rows[0].hour).toBe("09:00");
  });

  it("measures the wait before an answer and counts one ring per employee", () => {
    const calls = JSON.parse(fixture("cdr")).data.records;
    expect(waitSeconds(calls[1])).toBe(5);
    expect(waitSeconds(calls[2])).toBeUndefined();
    const twice = { ...calls[2], records: [calls[2].records[0], calls[2].records[0]] };
    expect(employeeReport([twice], new Map([["201", "Smith"]]))[0]!.calls_not_answered).toBe(1);
  });
});

describe("other read tools", () => {
  it("never shows a conference PIN", async () => {
    const { call } = await connect({}, routes);
    const res = await call("list_conference_rooms");
    expect(res.json.conference_rooms[0]).toEqual({ id: "CONFERENCE-787E", number: "1111", name: "Main", pin_required: true });
    expect(res.text).not.toContain("4321");
  });
});

describe("logs", () => {
  it("are off unless MIKOPBX_ALLOW_LOGS is set", async () => {
    const { client } = await connect({}, routes);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("read_pbx_log");
    expect(names).not.toContain("list_pbx_logs");
  });

  it("reads a log with a filter and hides secrets", async () => {
    const { call, requests } = await connect({ allowLogs: true }, (req) =>
      req.method === "POST" && req.path === "/syslog:getLogFromFile"
        ? json({ content: "REGISTER ok\npassword=Qwerty123 host=1.2.3.4\n", actual_range: { truncated: false } })
        : routes(req),
    );
    expect((await call("list_pbx_logs")).json.main_log).toBe("asterisk/messages");
    const res = await call("read_pbx_log", { file: "asterisk/messages", contains: "203", date_from: "2026-12-15", lines: 50 });
    expect(res.json.lines_returned).toBe(2);
    expect(res.text).not.toContain("Qwerty123");
    expect(requests.at(-1)!.body).toEqual({ filename: "asterisk/messages", lines: 50, filter: "203", dateFrom: "2026-12-15 00:00:00" });
    expect((await call("read_pbx_log", { file: "../../etc/passwd" })).isError).toBe(true);
    expect((await call("read_pbx_log", { file: "/etc/passwd" })).isError).toBe(true);
  });

  it("masks passwords, digests and bearer tokens in log text", () => {
    const masked = maskLogSecrets('secret: abc123, Authorization: Bearer eyJhbGci, response="9f8e", user=bob');
    expect(masked).not.toMatch(/abc123|eyJhbGci|9f8e/);
    expect(masked).toContain("user=bob");
  });
});

describe("new write tools", () => {
  const writable = (extra: Route): Route => (req) => extra(req) ?? routes(req);

  it("are registered per area", async () => {
    const only = await connect({ writeAreas: new Set(["schedule"] as const) }, routes);
    const names = (await only.client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["add_holiday", "delete_schedule_rule"]));
    expect(names).not.toContain("unban_ip");
    expect(names).not.toContain("set_employee_forwarding");
  });

  it("add_holiday reuses the existing off-hours message and creates a date rule", async () => {
    const { call, requests, changes } = await connect(
      ALL_WRITE,
      writable((req) => (req.method === "POST" && req.path === "/off-work-times" ? json({ id: "12" }) : undefined)),
    );
    const dry = await call("add_holiday", { name: "New Year", date_from: "2027-01-01", date_to: "2027-01-08", dry_run: true });
    expect(dry.json.would_create.sound_file_id).toBe("1");
    expect(requests.some((r) => r.method === "POST")).toBe(false);

    const res = await call("add_holiday", { name: "New Year", date_from: "2027-01-01", date_to: "2027-01-08" });
    expect(res.json).toMatchObject({ created: true, id: "12" });
    expect(requests.find((r) => r.method === "POST")!.body).toMatchObject({
      date_from: "2027-01-01",
      date_to: "2027-01-08",
      action: "playmessage",
      audio_message_id: "1",
      weekday_from: "-1",
    });
    expect(changes).toHaveLength(1);
    expect((await call("add_holiday", { name: "x", date_from: "2027-01-08", date_to: "2027-01-01" })).isError).toBe(true);
    expect((await call("add_holiday", { name: "x", date_from: "2027-01-01", forward_to: "7777" })).isError).toBe(true);
  });

  it("delete_schedule_rule shows the rule first and deletes only without dry_run", async () => {
    const { call, requests } = await connect(
      ALL_WRITE,
      writable((req) => (req.method === "DELETE" && req.path === "/off-work-times/5" ? json([]) : undefined)),
    );
    const dry = await call("delete_schedule_rule", { rule_id: "5", dry_run: true });
    expect(dry.json.would_delete.id).toBe("5");
    expect(requests.some((r) => r.method === "DELETE")).toBe(false);
    expect((await call("delete_schedule_rule", { rule_id: 5 })).json.deleted).toBe(true);
  });

  it("set_employee_forwarding changes only what was passed", async () => {
    const { call, requests } = await connect(
      ALL_WRITE,
      writable((req) => {
        if (req.method === "GET" && req.path === "/employees/111") return { body: fixture("employee") };
        if (req.method === "PATCH" && req.path === "/employees/111") return json({ id: "111" });
        return undefined;
      }),
    );
    const res = await call("set_employee_forwarding", { number: "202", ring_sec: 20, busy_to: "" });
    expect(res.json.changed).toBe(true);
    expect(requests.find((r) => r.method === "PATCH")!.body).toEqual({ fwd_ringlength: 20, fwd_forwardingonbusy: "" });
    expect((await call("set_employee_forwarding", { number: "202" })).isError).toBe(true);
    expect((await call("set_employee_forwarding", { number: "299", ring_sec: 20 })).isError).toBe(true);
  });

  it("unban_ip does nothing for an address that is not banned", async () => {
    const banned: Route = (req) => {
      if (req.method === "GET" && req.path === "/firewall:getBannedIps") return json({ items: { "203.0.113.7": [{ jail: "asterisk" }] } });
      if (req.method === "POST" && req.path === "/firewall:unbanIp") return json([]);
      return undefined;
    };
    const { call, requests } = await connect(ALL_WRITE, writable(banned));
    expect((await call("unban_ip", { ip: "198.51.100.1" })).json.changed).toBe(false);
    expect((await call("unban_ip", { ip: "not-an-ip" })).isError).toBe(true);
    expect((await call("unban_ip", { ip: "203.0.113.7", dry_run: true })).json.would_unban).toBe("203.0.113.7");
    expect(requests.some((r) => r.method === "POST")).toBe(false);
    expect((await call("unban_ip", { ip: "203.0.113.7" })).json.changed).toBe(true);
    expect(requests.at(-1)!.body).toEqual({ ip: "203.0.113.7" });
  });
});
