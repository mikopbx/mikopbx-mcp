import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { MikoPbxClient } from "../client.js";
import { ok, pbxDate, run } from "../util.js";
import { READ_ONLY, type Row } from "./common.js";
import { type CdrGroup, fetchCalls } from "./read.js";

/**
 * Call statistics counted here, over every call of the period, so the model
 * gets totals instead of adding up a list that may have been cut.
 */

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export type Direction = "inbound" | "outbound" | "internal";

/** PBX wall-clock text ("2026-12-14 09:00:03.000") as seconds, for differences only. */
export function wallSeconds(value: unknown): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(value ?? ""));
  if (!m) return undefined;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) / 1000;
}

export function direction(call: CdrGroup, internal: ReadonlySet<string>): Direction {
  const fromInside = internal.has(call.src_num);
  if (!fromInside) return "inbound";
  return internal.has(call.dst_num) ? "internal" : "outbound";
}

/** Seconds from the start of the call to the first answer; undefined when nobody answered. */
export function waitSeconds(call: CdrGroup): number | undefined {
  const start = wallSeconds(call.start);
  const answers = (call.records ?? [])
    .map((l) => wallSeconds(l.answer))
    .filter((t): t is number => t !== undefined);
  if (start === undefined || !answers.length) return undefined;
  return Math.max(0, Math.min(...answers) - start);
}

interface Bucket {
  calls: number;
  answered: number;
  inbound: number;
  outbound: number;
  internal: number;
  talk: number;
  waits: number[];
}

const empty = (): Bucket => ({ calls: 0, answered: 0, inbound: 0, outbound: 0, internal: 0, talk: 0, waits: [] });

function add(b: Bucket, call: CdrGroup, dir: Direction): void {
  b.calls += 1;
  b[dir] += 1;
  if (call.disposition === "ANSWERED") {
    b.answered += 1;
    b.talk += Number(call.totalBillsec ?? 0);
    const wait = waitSeconds(call);
    if (wait !== undefined && dir !== "outbound") b.waits.push(wait);
  }
}

function figures(b: Bucket): Row {
  const avg = (sum: number, n: number) => (n ? Math.round(sum / n) : undefined);
  return {
    calls: b.calls,
    answered: b.answered,
    not_answered: b.calls - b.answered,
    answered_percent: b.calls ? Math.round((b.answered / b.calls) * 1000) / 10 : undefined,
    inbound: b.inbound,
    outbound: b.outbound,
    internal: b.internal,
    talk_sec: b.talk,
    avg_talk_sec: avg(b.talk, b.answered),
    avg_wait_sec: avg(b.waits.reduce((a, x) => a + x, 0), b.waits.length),
    max_wait_sec: b.waits.length ? Math.max(...b.waits) : undefined,
  };
}

interface EmployeeRow {
  number: string;
  name?: string;
  calls_made: number;
  calls_made_answered: number;
  calls_answered: number;
  calls_not_answered: number;
  talk_sec: number;
}

/** Per-employee figures: calls they made, calls that rang them, and whether they picked up. */
export function employeeReport(calls: CdrGroup[], names: ReadonlyMap<string, string | undefined>): EmployeeRow[] {
  const rows = new Map<string, EmployeeRow>();
  const row = (number: string) => {
    let r = rows.get(number);
    if (!r) {
      r = { number, name: names.get(number), calls_made: 0, calls_made_answered: 0, calls_answered: 0, calls_not_answered: 0, talk_sec: 0 };
      rows.set(number, r);
    }
    return r;
  };
  for (const call of calls) {
    if (names.has(call.src_num)) {
      const r = row(call.src_num);
      r.calls_made += 1;
      if (call.disposition === "ANSWERED") {
        r.calls_made_answered += 1;
        r.talk_sec += Number(call.totalBillsec ?? 0);
      }
    }
    // One call may ring a phone several times (queue retries): count it once per employee.
    const rang = new Map<string, { answered: boolean; talk: number }>();
    for (const leg of call.records ?? []) {
      const to = String(leg.dst_num ?? "");
      if (!names.has(to) || to === call.src_num) continue;
      const seen = rang.get(to) ?? { answered: false, talk: 0 };
      if (leg.disposition === "ANSWERED") {
        seen.answered = true;
        seen.talk += Number(leg.billsec ?? 0);
      }
      rang.set(to, seen);
    }
    for (const [number, seen] of rang) {
      const r = row(number);
      if (seen.answered) {
        r.calls_answered += 1;
        r.talk_sec += seen.talk;
      } else {
        r.calls_not_answered += 1;
      }
    }
  }
  return [...rows.values()].sort((a, b) => b.talk_sec - a.talk_sec || b.calls_made + b.calls_answered - (a.calls_made + a.calls_answered));
}

export function registerReportTools(server: McpServer, client: MikoPbxClient): void {
  server.registerTool(
    "get_call_report",
    {
      title: "Call statistics",
      description:
        "Totals for a period, counted over all its calls: calls, answered and not answered, inbound/outbound/internal, talk time, " +
        "average and longest wait before an answer. Grouped by day, hour of day, weekday, employee, destination (the queue, IVR or " +
        "number the call was sent to) or DID (the company number that was called). Use it for workload, missed-call rate, busiest " +
        "hours and per-employee or per-queue figures instead of adding up get_call_history.",
      inputSchema: {
        date_from: z
          .string()
          .optional()
          .describe('Period start in PBX local time: "YYYY-MM-DD" or "YYYY-MM-DD HH:MM". Default: 30 days ago'),
        date_to: z.string().optional().describe('Period end, inclusive: "YYYY-MM-DD" (whole day) or "YYYY-MM-DD HH:MM"'),
        group_by: z
          .enum(["day", "hour", "weekday", "employee", "destination", "did"])
          .optional()
          .describe('How to group (default "day"). "destination" and "did" count inbound calls only.'),
        max_calls: z
          .number()
          .int()
          .min(1)
          .max(50000)
          .optional()
          .describe("How many calls of the period to read at most (default 10000)"),
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const groupBy = args.group_by ?? "day";
        const [{ calls, total, truncated }, extensions] = await Promise.all([
          fetchCalls(
            client,
            {
              dateFrom: pbxDate(args.date_from, "date_from"),
              dateTo: pbxDate(args.date_to, "date_to"),
              sort: "start",
              order: "ASC",
            },
            args.max_calls ?? 10000,
          ),
          client.get<Array<{ number: string; type: string; callerid?: string }>>("/extensions", { limit: 5000 }),
        ]);
        const phones = new Map(
          extensions.filter((e) => e.type === "SIP" || e.type === "IAX").map((e) => [e.number, e.callerid || undefined]),
        );
        const internal = new Set(phones.keys());
        const byNumber = new Map(extensions.map((e) => [e.number, e]));

        const totals = empty();
        const groups = new Map<string, Bucket>();
        for (const call of calls) {
          const dir = direction(call, internal);
          add(totals, call, dir);
          let key: string | undefined;
          if (groupBy === "day") key = call.start.slice(0, 10);
          else if (groupBy === "hour") key = `${call.start.slice(11, 13)}:00`;
          else if (groupBy === "weekday") {
            const t = wallSeconds(call.start);
            key = t === undefined ? "unknown" : WEEKDAYS[new Date(t * 1000).getUTCDay()];
          } else if (groupBy === "did") key = dir === "inbound" ? call.did || "(no DID)" : undefined;
          else if (groupBy === "destination") {
            // The call itself is addressed to the DID; the first leg to a PBX number shows where it was sent.
            const leg = (call.records ?? []).find((l) => byNumber.has(String(l.dst_num ?? "")));
            key = dir === "inbound" ? String(leg?.dst_num ?? call.dst_num ?? "") || "(none)" : undefined;
          }
          if (key === undefined) continue;
          let bucket = groups.get(key);
          if (!bucket) groups.set(key, (bucket = empty()));
          add(bucket, call, dir);
        }

        const rows =
          groupBy === "employee"
            ? employeeReport(calls, phones)
            : [...groups.entries()]
                .sort(([a], [b]) =>
                  groupBy === "weekday" ? WEEKDAYS.indexOf(a) - WEEKDAYS.indexOf(b) : groupBy === "day" || groupBy === "hour" ? a.localeCompare(b) : 0,
                )
                .map(([key, bucket]) => {
                  const ext = groupBy === "destination" ? byNumber.get(key) : undefined;
                  return {
                    [groupBy]: key,
                    name: ext?.callerid || undefined,
                    kind: ext?.type.toLowerCase(),
                    ...figures(bucket),
                  };
                });
        if (groupBy === "destination" || groupBy === "did") {
          (rows as Row[]).sort((a, b) => Number(b.calls) - Number(a.calls));
        }

        return ok({
          period: { from: calls[0]?.start, to: calls[calls.length - 1]?.start },
          calls_counted: calls.length,
          calls_in_period: total,
          truncated,
          note: truncated
            ? "Only the first calls of the period were counted; shorten the period or raise max_calls for exact figures."
            : undefined,
          totals: figures(totals),
          group_by: groupBy,
          rows,
        });
      }),
  );
}
