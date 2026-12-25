import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { MikoPbxClient } from "../client.js";
import { InputError, ok, run } from "../util.js";
import { listWithDetails, READ_ONLY, type Row, text } from "./common.js";
import { describeScheduleRule } from "./routing.js";

/**
 * Call tracing: what the PBX does with one call, worked out from the routing
 * tables the same way MikoPBX builds its dialplan, so the model does not have
 * to combine four lists by itself.
 */

const WEEKDAY_NAMES = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** A moment in the PBX's local time, without a time zone. */
export interface WallClock {
  /** YYYY-MM-DD */
  date: string;
  /** Minutes since midnight */
  minutes: number;
  /** 1 (Monday) to 7 (Sunday) */
  weekday: number;
}

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2})?)?$/;

export function parseWallClock(value: string, field = "at"): WallClock {
  const m = WALL_RE.exec(value.trim());
  const bad = () =>
    new InputError(`${field}: use "YYYY-MM-DD HH:MM" in the PBX's local time, without a timezone. Got "${value}".`);
  if (!m) throw bad();
  const [, y, mo, d, hh, mm] = m;
  const day = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (day.getUTCMonth() !== Number(mo) - 1 || day.getUTCDate() !== Number(d)) throw bad();
  const hours = Number(hh ?? 0);
  const mins = Number(mm ?? 0);
  if (hours > 23 || mins > 59) throw bad();
  return { date: `${y}-${mo}-${d}`, minutes: hours * 60 + mins, weekday: day.getUTCDay() || 7 };
}

function clockText(at: WallClock): string {
  const hh = String(Math.floor(at.minutes / 60)).padStart(2, "0");
  const mm = String(at.minutes % 60).padStart(2, "0");
  return `${at.date} ${hh}:${mm} (${WEEKDAY_NAMES[at.weekday]})`;
}

/**
 * A rule's stored date as YYYY-MM-DD: "" when not set, null when unreadable.
 * MikoPBX stores either a date or Unix seconds; seconds are read in the PBX time zone.
 */
export function ruleDate(value: unknown, timeZone?: string): string | null {
  const raw = String(value ?? "").trim();
  if (raw === "") return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  if (!/^\d+$/.test(raw)) return null;
  const date = new Date(Number(raw) * 1000);
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: timeZone || "UTC" }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function minutesOf(value: unknown): number | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
}

function weekdayOf(value: unknown): number | undefined {
  const named = WEEKDAY_NAMES.indexOf(String(value ?? ""));
  if (named > 0) return named;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 7 ? n : undefined;
}

export type RuleVerdict = "match" | "no" | "calendar" | "unreadable";

/** Does an off-work-time rule cover this moment? Same checks as MikoPBX's GotoIfTime lines. */
export function ruleMatches(rule: Row, at: WallClock, timeZone?: string): RuleVerdict {
  const calType = String(rule.calType ?? "");
  if (calType !== "" && calType !== "timeframe") return "calendar";

  const from = ruleDate(rule.date_from, timeZone);
  const to = ruleDate(rule.date_to, timeZone);
  if (from === null || to === null) return "unreadable";
  if (from !== "") {
    if (to === "") {
      // Only a start date: that day and month of every year.
      if (from.slice(5) !== at.date.slice(5)) return "no";
    } else if (at.date < from || at.date > to) {
      return "no";
    }
  }

  const dayFrom = weekdayOf(rule.weekday_from);
  const dayTo = weekdayOf(rule.weekday_to);
  if (dayFrom !== undefined || dayTo !== undefined) {
    const a = dayFrom ?? 1;
    const b = dayTo ?? 7;
    const inside = a <= b ? at.weekday >= a && at.weekday <= b : at.weekday >= a || at.weekday <= b;
    if (!inside) return "no";
  }

  const timeFrom = minutesOf(rule.time_from);
  const timeTo = minutesOf(rule.time_to);
  if (timeFrom !== undefined || timeTo !== undefined) {
    const a = timeFrom ?? 0;
    const b = timeTo ?? 23 * 60 + 59;
    const inside = a <= b ? at.minutes >= a && at.minutes <= b : at.minutes >= a || at.minutes <= b;
    if (!inside) return "no";
  }
  return "match";
}

/** A DID that an incoming route is written for, as Asterisk would match it. */
export function didMatches(pattern: string, did: string): boolean {
  const p = pattern.trim();
  if (p === "") return true;
  const body = p.startsWith("_") ? p.slice(1) : p;
  const isTemplate = p.startsWith("_") || (/^[.!NXZ0-9[\]-]+$/.test(body) && /[.!NXZ[]/.test(body));
  if (!isTemplate) return body === did;
  let re = "^";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === "X") re += "[0-9]";
    else if (c === "Z") re += "[1-9]";
    else if (c === "N") re += "[2-9]";
    else if (c === ".") re += ".+";
    else if (c === "!") re += ".*";
    else if (c === "[") {
      const end = body.indexOf("]", i);
      if (end === -1) return false;
      re += `[${body.slice(i + 1, end).replace(/[\\^\]]/g, "\\$&")}]`;
      i = end;
    } else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  try {
    return new RegExp(re + "$").test(did);
  } catch {
    return false;
  }
}

/** How specific a route's DID is: an exact number beats a template, a template beats "any number". */
function didRank(pattern: string, did: string): number {
  const p = pattern.trim();
  if (p === "" || p === "X!" || p === "_X!") return 0;
  return p === did ? 2 : 1;
}

/**
 * The incoming routes of one provider that handle a DID, in the order they ring.
 * MikoPBX makes one dialplan entry per DID: routes with the same DID ring one after
 * another by priority; a more specific DID wins over "any number".
 */
export function matchIncomingRoutes(routes: Row[], did: string): Row[] {
  const matching = routes.filter((r) => didMatches(String(r.number ?? ""), did));
  if (!matching.length) return [];
  const best = Math.max(...matching.map((r) => didRank(String(r.number ?? ""), did)));
  const top = matching.filter((r) => didRank(String(r.number ?? ""), did) === best);
  const number = String(top[0]!.number ?? "").trim();
  return top
    .filter((r) => String(r.number ?? "").trim() === number)
    .sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0));
}

/** The outbound rule pattern as MikoPBX writes it: prefix, then a number of digits. */
export function outboundRuleMatches(rule: Row, number: string): boolean {
  const rest = Number(rule.restnumbers ?? 0);
  const tail = rest > 0 ? `[0-9]{${rest}}$` : rest === 0 ? "$" : "";
  const prefix = String(rule.numberbeginswith ?? "").replace(/[*+]/g, "\\$&");
  try {
    return new RegExp(`^${prefix}${tail}`).test(number);
  } catch {
    return false;
  }
}

/** The number a rule sends to the provider: digits cut from the start, prefix added. */
export function outboundNumber(rule: Row, number: string): string {
  const trim = Number(rule.trimfrombegin ?? 0);
  const sent = String(rule.prepend ?? "") + (trim > 0 ? number.slice(trim) : number);
  return sent.replace(/[^*#+0-9]/g, "");
}

interface Extension {
  number: string;
  type: string;
  callerid?: string;
}

/** Lazily read PBX objects that a trace may need, each at most once. */
class Lookup {
  private extensions?: Promise<Map<string, Extension>>;
  private readonly records = new Map<string, Promise<Row | undefined>>();
  private lists = new Map<string, Promise<Row[]>>();

  constructor(private readonly client: MikoPbxClient) {}

  extension(number: string): Promise<Extension | undefined> {
    this.extensions ??= this.client
      .get<Extension[]>("/extensions", { limit: 5000 })
      .then((all) => new Map(all.map((e) => [e.number, e])));
    return this.extensions.then((map) => map.get(number));
  }

  private list(path: string): Promise<Row[]> {
    let p = this.lists.get(path);
    if (!p) {
      p = this.client.get<Row[]>(path).catch(() => []);
      this.lists.set(path, p);
    }
    return p;
  }

  /** Full record of the queue or IVR menu with this number; undefined when it cannot be read. */
  byNumber(path: string, number: string): Promise<Row | undefined> {
    const key = `${path}/${number}`;
    let p = this.records.get(key);
    if (!p) {
      p = this.list(path).then(async (all) => {
        const found = all.find((x) => String(x.extension) === number);
        if (!found) return undefined;
        return this.client.get<Row>(`${path}/${encodeURIComponent(String(found.id))}`).catch(() => found);
      });
      this.records.set(key, p);
    }
    return p;
  }

  employee(number: string): Promise<Row | undefined> {
    const key = `employee/${number}`;
    let p = this.records.get(key);
    if (!p) {
      p = (async () => {
        try {
          const page = await this.client.get<{ data: Row[] }>("/employees", { search: number, limit: 50 });
          const found = (page.data ?? []).find((e) => String(e.number) === number);
          return found ? await this.client.get<Row>(`/employees/${encodeURIComponent(String(found.id))}`) : undefined;
        } catch {
          return undefined;
        }
      })();
      this.records.set(key, p);
    }
    return p;
  }
}

const MAX_DEPTH = 5;

/** What answers at an internal number, following "if nobody answers" links. */
async function describeDestination(lookup: Lookup, number: unknown, seen: string[] = []): Promise<Row | undefined> {
  const num = String(number ?? "").trim();
  if (num === "") return undefined;
  if (seen.includes(num)) return { number: num, note: "already shown above (the route loops back here)" };
  if (seen.length >= MAX_DEPTH) return { number: num, note: "not followed further" };
  const next = [...seen, num];
  const follow = (n: unknown) => describeDestination(lookup, n, next);

  const ext = await lookup.extension(num);
  if (!ext) return { number: num, problem: "This number does not exist on the PBX; the call fails here." };
  const base = { number: num, name: ext.callerid || undefined };

  switch (ext.type) {
    case "SIP":
    case "IAX": {
      const e = await lookup.employee(num);
      const forward = e?.fwd_forwarding ? String(e.fwd_forwarding) : "";
      return {
        ...base,
        kind: "employee phone",
        mobile: e?.mobile_number || undefined,
        if_no_answer: forward
          ? { after_sec: e?.fwd_ringlength, forward_to: forward, forward_to_name: text(e?.fwd_forwarding_represent) }
          : undefined,
        if_busy_forward_to: e?.fwd_forwardingonbusy || undefined,
        if_phone_offline_forward_to: e?.fwd_forwardingonunavailable || undefined,
      };
    }
    case "QUEUE": {
      const q = await lookup.byNumber("/call-queues", num);
      if (!q) return { ...base, kind: "call queue" };
      const members = ((q.members ?? []) as Row[]).map((m) => ({
        number: m.extension,
        name: text(m.represent),
      }));
      return {
        ...base,
        name: q.name ?? base.name,
        kind: "call queue",
        strategy: q.strategy,
        members,
        problem: members.length ? undefined : "The queue has no members: nobody will answer.",
        ring_each_member_sec: q.seconds_to_ring_each_member ?? undefined,
        if_nobody_answers:
          q.timeout_extension && q.timeout_to_redirect_to_extension
            ? { after_sec: q.timeout_to_redirect_to_extension, then: await follow(q.timeout_extension) }
            : undefined,
        if_no_members_online: await follow(q.redirect_to_extension_if_empty),
        if_unanswered: await follow(q.redirect_to_extension_if_unanswered),
        if_repeats_exceeded: await follow(q.redirect_to_extension_if_repeat_exceeded),
      };
    }
    case "IVR MENU":
    case "IVR": {
      const ivr = await lookup.byNumber("/ivr-menu", num);
      if (!ivr) return { ...base, kind: "IVR menu" };
      return {
        ...base,
        name: ivr.name ?? base.name,
        kind: "IVR menu",
        greeting: text(ivr.audio_message_id_represent),
        options: ((ivr.actions ?? []) as Row[]).map((a) => ({
          digits: a.digits,
          goes_to: a.extension,
          goes_to_name: text(a.extension_represent ?? a.represent),
        })),
        caller_may_dial_any_extension: ivr.allow_enter_any_internal_extension ?? undefined,
        if_no_input: {
          wait_sec: ivr.timeout,
          repeats: ivr.number_of_repeat,
          then: await follow(ivr.timeout_extension),
        },
      };
    }
    case "CONFERENCE":
      return { ...base, kind: "conference room" };
    case "EXTERNAL":
      return { ...base, kind: "external (mobile) number, dialled through an outbound route" };
    case "DIALPLAN APPLICATION":
      return { ...base, kind: "dialplan application" };
    case "SYSTEM":
      return { ...base, kind: `system action (${num})` };
    default:
      return { ...base, kind: ext.type.toLowerCase() };
  }
}

interface PbxClock {
  timeZone?: string;
  now?: string;
}

async function pbxClock(client: MikoPbxClient): Promise<PbxClock> {
  try {
    const t = await client.get<Row>("/time-settings");
    return {
      timeZone: t.PBXTimezone ? String(t.PBXTimezone) : undefined,
      now: t.CurrentDateTime ? String(t.CurrentDateTime) : undefined,
    };
  } catch {
    return {};
  }
}

interface ScheduleRule {
  item: Row;
  full: Row;
}

/** Rules in the order MikoPBX checks them: by priority, then by start date. */
function scheduleOrder(rules: ScheduleRule[]): ScheduleRule[] {
  return [...rules].sort(
    (a, b) =>
      Number(a.full.priority ?? a.item.priority ?? 0) - Number(b.full.priority ?? b.item.priority ?? 0) ||
      Number(a.full.date_from ?? 0) - Number(b.full.date_from ?? 0),
  );
}

/** A rule limited to certain incoming routes applies only to them. */
function ruleAppliesToRoutes(rule: Row, routeIds: string[]): boolean {
  if (!rule.allowRestriction) return true;
  const allowed = ((rule.incomingRouteIds as unknown[] | undefined) ?? []).map(String);
  return routeIds.some((id) => allowed.includes(id));
}

export function registerTraceTools(server: McpServer, client: MikoPbxClient): void {
  server.registerTool(
    "trace_incoming_call",
    {
      title: "Trace an incoming call",
      description:
        "Work out what the PBX does with a call from outside at a given moment: which off-hours rule applies, which incoming " +
        "rules ring in which order and for how long, and what is behind each destination (IVR options, queue members, " +
        "forwarding when nobody answers, the default route). Use it for \"what happens to a call to our number on Saturday " +
        "evening\" or \"why did nobody answer\". Read-only: it reads the routing tables and places no call.",
      inputSchema: {
        did: z
          .string()
          .max(40)
          .optional()
          .describe("The company number that was called (DID), as the provider sends it. Leave empty for \"any number\"."),
        provider_id: z
          .string()
          .max(64)
          .optional()
          .describe("Provider (trunk) id from get_provider_statuses. Leave empty to trace every provider that has incoming rules."),
        at: z
          .string()
          .optional()
          .describe('Moment of the call in PBX local time, "YYYY-MM-DD HH:MM". Default: now.'),
      },
      annotations: READ_ONLY,
    },
    ({ did, provider_id, at }) =>
      run(async () => {
        const number = (did ?? "").replace(/[\s()-]/g, "");
        const clock = await pbxClock(client);
        const moment = at ?? clock.now;
        if (!moment) {
          throw new InputError(
            'Pass "at" (for example "2026-12-19 20:30"): the API key cannot read /api/v3/time-settings, so the PBX time is unknown.',
          );
        }
        const when = parseWallClock(moment);

        const [allRoutes, schedule, defaultRoute] = await Promise.all([
          client.get<Row[]>("/incoming-routes"),
          listWithDetails(client, "/off-work-times").catch(() => undefined),
          client.get<Row>("/incoming-routes:getDefaultRoute").catch(() => undefined),
        ]);
        const lookup = new Lookup(client);

        const byProvider = new Map<string, Row[]>();
        for (const r of allRoutes) {
          if (Number(r.priority) === 9999 || String(r.id) === "1") continue;
          const key = String(r.providerid ?? "none") || "none";
          byProvider.set(key, [...(byProvider.get(key) ?? []), r]);
        }
        if (provider_id && !byProvider.has(provider_id)) byProvider.set(provider_id, []);
        const providers = provider_id ? [provider_id] : [...byProvider.keys()];

        const defaultStep = defaultRoute
          ? defaultRoute.extension
            ? { then: "default route", destination: await describeDestination(lookup, defaultRoute.extension) }
            : { then: "default route", action: "the call is ended (no default destination is set)" }
          : undefined;

        const traces = [];
        for (const pid of providers) {
          const routes = byProvider.get(pid) ?? [];
          const chain = matchIncomingRoutes(routes, number);
          const routeIds = chain.map((r) => String(r.id));
          const sample = routes[0];

          let offHours: Row | undefined;
          const calendars: Row[] = [];
          for (const rule of scheduleOrder(schedule ?? [])) {
            // The full record has the stored values; the list fills in what the record leaves empty.
            const stored = Object.entries(rule.full).filter(([, v]) => v !== "" && v != null);
            const merged = { ...rule.item, ...Object.fromEntries(stored) };
            if (!ruleAppliesToRoutes(rule.full, routeIds)) continue;
            const verdict = ruleMatches(merged, when, clock.timeZone);
            if (verdict === "calendar") calendars.push(describeScheduleRule(rule.item, rule.full));
            if (verdict === "match") {
              offHours = describeScheduleRule(rule.item, rule.full);
              if (String(rule.full.action ?? rule.item.action) === "extension") {
                offHours.destination_details = await describeDestination(lookup, rule.full.extension || rule.item.extension);
              }
              break;
            }
          }

          const steps = [];
          for (const r of chain) {
            steps.push({
              rule_id: r.id,
              rule_name: r.rulename || undefined,
              plays_first: text(r.audio_message_id_represent),
              rings_for_sec: Number(r.timeout) || undefined,
              destination: await describeDestination(lookup, r.extension),
            });
          }

          const ends = offHours && String(offHours.action).startsWith("play");
          const otherDids = [
            ...new Set(routes.map((r) => String(r.number ?? "")).filter((n) => n && !chain.some((c) => c.number === n))),
          ];
          traces.push({
            provider_id: pid,
            provider: pid === "none" ? "calls without a provider (direct SIP)" : text(sample?.providerid_represent),
            provider_disabled: sample?.provider_disabled || undefined,
            matched_did: chain.length ? String(chain[0]!.number ?? "") || "(any number)" : undefined,
            off_hours_rule: offHours ?? null,
            calendar_rules_not_checked: calendars.length ? calendars : undefined,
            outcome: offHours
              ? ends
                ? "Off hours: the caller hears the message and the call ends. The rules below are not used at this time."
                : "Off hours: the call goes to the off-hours destination instead of the rules below."
              : chain.length
                ? "Working time: the rules below ring in this order until someone answers, then the default route."
                : "No incoming rule matches this number for this provider: the default route takes the call.",
            rules: steps,
            default_route: defaultStep,
            other_dids_of_provider: otherDids.length ? otherDids : undefined,
          });
        }

        return ok({
          call_to: number || "(any number)",
          at: clockText(when),
          pbx_time_zone: clock.timeZone,
          schedule_checked: schedule !== undefined,
          note:
            (schedule === undefined ? "Working hours could not be read (no access to /api/v3/off-work-times). " : "") +
            "Rules based on an external calendar cannot be checked here and are listed in calendar_rules_not_checked. " +
            "Installed modules and custom dialplan may change the route; this shows the standard routing tables.",
          providers_traced: traces.length,
          traces,
        });
      }),
  );

  server.registerTool(
    "trace_outbound_call",
    {
      title: "Trace an outgoing call",
      description:
        "Work out how the PBX sends a number dialled by an employee: whether it is an internal number, which outbound rules " +
        "match in priority order, how each rewrites the number, and whether the provider is registered. Use it for " +
        "\"why can't we call 8800...\" or \"which trunk do calls to mobiles use\". Read-only: it places no call.",
      inputSchema: {
        number: z.string().min(1).max(40).describe("The number as dialled on the phone, e.g. 89161234567 or 201"),
      },
      annotations: READ_ONLY,
    },
    ({ number }) =>
      run(async () => {
        const dialled = number.replace(/[\s()-]/g, "");
        if (!/^[*#+0-9]+$/.test(dialled)) throw new InputError(`number: only digits, +, * and # can be dialled. Got "${number}".`);
        const lookup = new Lookup(client);
        const internal = await lookup.extension(dialled).catch(() => undefined);
        if (internal) {
          return ok({
            dialled,
            kind: "internal number",
            destination: await describeDestination(lookup, dialled),
          });
        }

        const [routes, statuses] = await Promise.all([
          client.get<Row[]>("/outbound-routes"),
          client.get<Record<string, Record<string, Row>>>("/providers:getStatuses").catch(() => undefined),
        ]);
        const state = (id: unknown) => {
          for (const group of Object.values(statuses ?? {})) {
            const s = group?.[String(id)];
            if (s) return String(s.stateText ?? s.state ?? "") || undefined;
          }
          return undefined;
        };
        const matching = [...routes]
          .sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0))
          .filter((r) => outboundRuleMatches(r, dialled))
          .map((r) => ({
            rule_id: r.id,
            rule_name: r.rulename || undefined,
            provider_id: r.providerid,
            provider: text(r.providerid_represent),
            provider_disabled: r.provider_disabled || undefined,
            provider_state: state(r.providerid),
            number_sent: outboundNumber(r, dialled),
          }));

        return ok({
          dialled,
          kind: "outside number",
          outcome: matching.length
            ? "The rules below are tried in this order until a provider connects the call."
            : "No outbound rule matches this number: the call is rejected. Check list_outbound_routes.",
          rules: matching,
          rules_checked: routes.length,
          provider_states_known: statuses !== undefined,
        });
      }),
  );
}
