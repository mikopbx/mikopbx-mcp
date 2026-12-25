import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { MikoPbxClient } from "../client.js";
import { ok, run } from "../util.js";
import { limit, READ_ONLY, type Row } from "./common.js";

export function registerExtraReadTools(server: McpServer, client: MikoPbxClient): void {
  server.registerTool(
    "list_conference_rooms",
    {
      title: "Conference rooms",
      description: "Conference rooms: number, name and whether a PIN is required (the PIN itself is never shown).",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () =>
      run(async () => {
        const rooms = await client.get<Row[]>("/conference-rooms");
        return ok({
          conference_rooms: rooms.map((r) => ({
            id: r.id,
            number: r.extension,
            name: r.name,
            pin_required: String(r.pinCode ?? "") !== "",
          })),
        });
      }),
  );

  server.registerTool(
    "get_phone_history",
    {
      title: "One phone: registration history and availability",
      description:
        "For one internal number: when its phone registered, dropped or changed address, and its availability and network delay " +
        "per day. Use it for \"the phone at 203 keeps going offline\" or \"was 201 reachable on Monday\".",
      inputSchema: {
        extension: z.string().regex(/^\d{2,8}$/).describe("Internal number, e.g. 203"),
        days: z.number().int().min(1).max(30).optional().describe("Days of availability statistics (1-30, default 7)"),
        limit: limit(200, 50),
      },
      annotations: READ_ONLY,
    },
    ({ extension, days, limit: lim }) =>
      run(async () => {
        const ext = encodeURIComponent(extension);
        const [status, history, stats] = await Promise.all([
          client.get<Row>(`/sip/${ext}:getStatus`),
          client.get<Row[] | { history?: Row[] }>(`/sip/${ext}:getHistory`, { limit: lim ?? 50 }),
          client.get<{ statistics?: { daily_stats?: Record<string, Row>; summary?: Row } }>(`/sip/${ext}:getStats`, {
            days: days ?? 7,
          }),
        ]);
        const events = Array.isArray(history) ? history : (history.history ?? []);
        const daily = Object.values(stats.statistics?.daily_stats ?? {})
          .filter((d) => Number(d.total_checks) > 0)
          .map((d) => ({
            date: d.date,
            availability_percent: d.availability,
            checks: d.total_checks,
            failed_checks: d.failure_count,
            avg_delay_ms: d.avg_rtt ?? undefined,
          }));
        return ok({
          extension,
          name: status.callerid || undefined,
          status_now: status.status,
          devices_now: status.devices,
          availability: { summary: stats.statistics?.summary, by_day: daily },
          events_returned: events.length,
          events,
          note: events.length ? undefined : "The PBX has no registration events for this number in its history.",
        });
      }),
  );
}
