import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AuditLog, ChangeRecord } from "../audit.js";
import { MikoPbxError, type MikoPbxClient } from "../client.js";
import type { WriteArea } from "../config.js";
import { InputError, ok, run } from "../util.js";
import { mapLimited, type Row, text } from "./common.js";
import { describeScheduleRule } from "./routing.js";

/**
 * Tools that change the PBX. Each area is registered only when
 * MIKOPBX_ENABLE_WRITE names it (or is "true"), and the API key must also
 * have "write" rights for the paths it uses. Every tool takes dry_run, and
 * every real change goes to the change log.
 */

const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

const dryRun = z
  .boolean()
  .optional()
  .describe("true: only show what would change, change nothing. Use it first and show the result to the user.");

const forwardTarget = z
  .string()
  .regex(/^(\+?[0-9]{2,20})?$/)
  .optional();

interface Queue {
  id: string;
  extension: string;
  name: string;
  members: Array<{ extension: string; priority?: number }>;
}

/** Strong SIP password that satisfies MikoPBX's password policy. */
export function generateSipSecret(): string {
  return `Mcp-${randomBytes(18).toString("base64url")}9a`;
}

async function findQueue(client: MikoPbxClient, queue: string): Promise<Queue> {
  const queues = await client.get<Queue[]>("/call-queues");
  const found = queues.find((q) => q.id === queue || q.extension === queue);
  if (!found) {
    throw new InputError(
      `Queue "${queue}" not found. Known queues: ${queues.map((q) => `${q.extension} (${q.name})`).join(", ") || "none"}`,
    );
  }
  // The list holds members without priority; read the full record.
  return client.get<Queue>(`/call-queues/${encodeURIComponent(found.id)}`);
}

/** Extension types that can ring as queue members. */
const QUEUE_MEMBER_TYPES = new Set(["SIP", "IAX", "EXTERNAL"]);

interface Extension {
  number: string;
  type: string;
  callerid?: string;
}

/** The extension with exactly this number, or an error that names the problem. */
async function findExtension(client: MikoPbxClient, number: string): Promise<Extension> {
  const found = await client.get<Extension[]>("/extensions", { search: number, limit: 50 });
  const ext = found.find((e) => e.number === number);
  if (!ext) throw new InputError(`Number ${number} does not exist on the PBX. Check list_extensions.`);
  return ext;
}

/** Refuse a number that is already used by a phone, queue, IVR menu or anything else. */
async function assertNumberFree(client: MikoPbxClient, number: string): Promise<void> {
  const existing = await client.get<Extension[]>("/extensions", { search: number, limit: 50 });
  const taken = existing.find((e) => e.number === number);
  if (taken) {
    throw new InputError(`Number ${number} is already used by ${taken.type} "${taken.callerid ?? ""}". Choose another number.`);
  }
}

/** Where a queue or an IVR menu may send a call: an existing number, or hang up. */
const destination = z.string().regex(/^([0-9]{2,20}|hangup)$/);

async function describeDestination(client: MikoPbxClient, value: string): Promise<string> {
  if (value === "hangup") return "hang up";
  const ext = await findExtension(client, value);
  return `${value} (${ext.type}${ext.callerid ? ` ${ext.callerid}` : ""})`;
}

/** The employee with this internal number: list row and full card. */
async function findEmployee(client: MikoPbxClient, number: string): Promise<{ id: string; card: Row }> {
  const page = await client.get<{ data: Row[] }>("/employees", { search: number, limit: 50 });
  const found = (page.data ?? []).find((e) => String(e.number) === number);
  if (!found) throw new InputError(`No employee with internal number ${number}. Check list_employees.`);
  const id = encodeURIComponent(String(found.id));
  return { id, card: await client.get<Row>(`/employees/${id}`) };
}

interface Provider {
  id: string;
  type?: string;
  represent?: string;
  note?: string;
  host?: string;
  username?: string;
  disabled?: boolean;
}

const QUEUE_STRATEGIES = ["ringall", "leastrecent", "fewestcalls", "random", "rrmemory", "linear"] as const;

/** Run a change, log it (or its failure), and return the tool result. */
async function change(
  audit: AuditLog,
  base: Omit<ChangeRecord, "result" | "after">,
  apply: () => Promise<{ after: unknown; result: CallToolResult }>,
): Promise<CallToolResult> {
  try {
    const { after, result } = await apply();
    await audit.record({ ...base, after, result: "changed" });
    return result;
  } catch (err) {
    await audit.record({ ...base, result: "error", error: (err as Error).message });
    throw err;
  }
}

export function registerWriteTools(
  server: McpServer,
  client: MikoPbxClient,
  areas: ReadonlySet<WriteArea>,
  audit: AuditLog,
): void {
  if (areas.has("employees")) {
    server.registerTool(
      "create_employee",
      {
        title: "Create employee",
        description:
          "Create a new employee with an internal SIP number. A strong SIP password is generated and NOT returned; " +
          "the administrator sees it in the MikoPBX web interface when configuring the phone.",
        inputSchema: {
          number: z.string().regex(/^\d{2,8}$/).describe("Internal number, e.g. 205"),
          name: z.string().min(1).max(100).describe("Full name"),
          email: z.string().email().optional(),
          mobile_number: z.string().max(32).optional().describe("Mobile number for call forwarding"),
          dry_run: dryRun,
        },
        annotations: WRITE,
      },
      (args) =>
        run(async () => {
          const existing = await client.get<Array<{ number: string; type: string; callerid?: string }>>("/extensions", {
            search: args.number,
            limit: 50,
          });
          const taken = existing.find((e) => e.number === args.number);
          if (taken) {
            throw new InputError(
              `Number ${args.number} is already used by ${taken.type} "${taken.callerid ?? ""}". Choose another number.`,
            );
          }
          const plan = { number: args.number, name: args.name, email: args.email, mobile_number: args.mobile_number };
          if (args.dry_run) return ok({ dry_run: true, would_create: plan, number_is_free: true });

          return change(audit, { tool: "create_employee", target: `employee ${args.number}`, before: null }, async () => {
            const created = await client.post<Record<string, unknown>>("/employees", {
              number: args.number,
              user_username: args.name,
              user_email: args.email ?? "",
              mobile_number: args.mobile_number ?? "",
              sip_secret: generateSipSecret(),
            });
            const after = { id: created.id, number: created.number, name: created.user_username };
            return {
              after,
              result: ok({
                created: true,
                ...after,
                note: "SIP password generated; see it in MikoPBX -> Employees to configure the phone.",
              }),
            };
          });
        }),
    );
  }

  if (areas.has("queues")) {
    server.registerTool(
      "add_queue_member",
      {
        title: "Add extension to a call queue",
        description: "Add an internal number to a call queue (by queue number or id). Existing members are kept.",
        inputSchema: {
          queue: z.string().describe("Queue number (e.g. 2001) or id (e.g. QUEUE-F383)"),
          extension: z
            .string()
            .regex(/^\d{2,15}$/)
            .describe("Number to add: an employee's internal number or a mobile number from list_extensions (type EXTERNAL)"),
          dry_run: dryRun,
        },
        annotations: { ...WRITE, idempotentHint: true },
      },
      ({ queue, extension, dry_run }) =>
        run(async () => {
          const q = await findQueue(client, queue);
          const members = (q.members ?? []).map((m, i) => ({ extension: m.extension, priority: m.priority ?? i }));
          const before = members.map((m) => m.extension);
          if (!before.includes(extension)) {
            const ext = await findExtension(client, extension);
            if (!QUEUE_MEMBER_TYPES.has(ext.type)) {
              throw new InputError(
                `Number ${extension} is a ${ext.type} ("${ext.callerid ?? ""}"), not a phone. ` +
                  "Queue members must be employee numbers (SIP/IAX) or their mobile numbers (EXTERNAL).",
              );
            }
          }
          if (before.includes(extension)) return ok({ changed: false, queue: q.extension, members: before });
          const priority = members.reduce((max, m) => Math.max(max, m.priority), -1) + 1;
          const next = [...members, { extension, priority }];
          if (dry_run) {
            return ok({ dry_run: true, queue: q.extension, members_before: before, members_after: next.map((m) => m.extension) });
          }
          return change(audit, { tool: "add_queue_member", target: `queue ${q.extension}`, before }, async () => {
            const updated = await client.patch<Queue>(`/call-queues/${encodeURIComponent(q.id)}`, { members: next });
            const after = (updated.members ?? next).map((m) => m.extension);
            return { after, result: ok({ changed: true, queue: q.extension, members: after }) };
          });
        }),
    );

    server.registerTool(
      "remove_queue_member",
      {
        title: "Remove extension from a call queue",
        description: "Remove an internal number from a call queue (by queue number or id).",
        inputSchema: {
          queue: z.string().describe("Queue number or id"),
          extension: z.string().describe("Internal number to remove"),
          dry_run: dryRun,
        },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
      },
      ({ queue, extension, dry_run }) =>
        run(async () => {
          const q = await findQueue(client, queue);
          const members = (q.members ?? []).map((m, i) => ({ extension: m.extension, priority: m.priority ?? i }));
          const before = members.map((m) => m.extension);
          const rest = members.filter((m) => m.extension !== extension);
          if (rest.length === members.length) return ok({ changed: false, queue: q.extension, members: before });
          if (dry_run) {
            return ok({
              dry_run: true,
              queue: q.extension,
              members_before: before,
              members_after: rest.map((m) => m.extension),
              warning: rest.length === 0 ? "The queue would have no members left." : undefined,
            });
          }
          return change(audit, { tool: "remove_queue_member", target: `queue ${q.extension}`, before }, async () => {
            const updated = await client.patch<Queue>(`/call-queues/${encodeURIComponent(q.id)}`, { members: rest });
            const after = (updated.members ?? rest).map((m) => m.extension);
            return { after, result: ok({ changed: true, queue: q.extension, members: after }) };
          });
        }),
    );
  }

  if (areas.has("routes")) {
    server.registerTool(
      "set_incoming_route_destination",
      {
        title: "Change where an inbound rule sends calls",
        description:
          "Point an existing inbound routing rule (id from list_incoming_routes) to another extension, queue or IVR, " +
          "optionally with a new ring timeout. This changes where real customer calls go.",
        inputSchema: {
          rule_id: z.union([z.string(), z.number()]).describe("Rule id from list_incoming_routes"),
          destination: z.string().regex(/^[0-9A-Za-z_-]{2,20}$/).describe("Extension, queue or IVR number"),
          timeout_sec: z.number().int().min(3).max(7200).optional().describe("Ring timeout before the default route"),
          dry_run: dryRun,
        },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
      },
      ({ rule_id, destination, timeout_sec, dry_run }) =>
        run(async () => {
          const id = encodeURIComponent(String(rule_id));
          const current = await client.get<Record<string, unknown>>(`/incoming-routes/${id}`);
          const before = { destination: current.extension, timeout_sec: current.timeout };
          const target = await findExtension(client, destination);
          const planned = { destination, destination_name: target.callerid, timeout_sec: timeout_sec ?? current.timeout };
          if (dry_run) return ok({ dry_run: true, rule_id: String(rule_id), before, after: planned });

          return change(
            audit,
            { tool: "set_incoming_route_destination", target: `incoming route ${String(rule_id)}`, before },
            async () => {
              const body: Record<string, unknown> = { extension: destination };
              if (timeout_sec !== undefined) body.timeout = timeout_sec;
              const updated = await client.patch<Record<string, unknown>>(`/incoming-routes/${id}`, body);
              const after = {
                destination: updated.extension,
                destination_name: updated.extension_represent,
                timeout_sec: updated.timeout,
              };
              return { after, result: ok({ rule_id: String(rule_id), before, after }) };
            },
          );
        }),
    );
  }
  if (areas.has("employees")) {
    server.registerTool(
      "set_employee_forwarding",
      {
        title: "Change an employee's call forwarding",
        description:
          "Set where an employee's calls go when they do not answer, are busy, or their phone is offline, and how long the phone " +
          "rings first. Only the fields you pass are changed; pass an empty string to turn one forwarding off.",
        inputSchema: {
          number: z.string().regex(/^\d{2,8}$/).describe("The employee's internal number, e.g. 203"),
          no_answer_to: forwardTarget.describe("Forward here when the employee does not answer"),
          ring_sec: z.number().int().min(3).max(180).optional().describe("Seconds the phone rings before forwarding"),
          busy_to: forwardTarget.describe("Forward here when the employee is on another call"),
          offline_to: forwardTarget.describe("Forward here when the phone is not registered"),
          dry_run: dryRun,
        },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
      },
      (args) =>
        run(async () => {
          const page = await client.get<{ data: Row[] }>("/employees", { search: args.number, limit: 50 });
          const found = (page.data ?? []).find((e) => String(e.number) === args.number);
          if (!found) throw new InputError(`No employee with internal number ${args.number}. Check list_employees.`);
          const id = encodeURIComponent(String(found.id));
          const current = await client.get<Row>(`/employees/${id}`);
          const view = (e: Row) => ({
            no_answer_to: e.fwd_forwarding ?? "",
            ring_sec: e.fwd_ringlength,
            busy_to: e.fwd_forwardingonbusy ?? "",
            offline_to: e.fwd_forwardingonunavailable ?? "",
          });
          const body: Row = {};
          if (args.no_answer_to !== undefined) body.fwd_forwarding = args.no_answer_to;
          if (args.ring_sec !== undefined) body.fwd_ringlength = args.ring_sec;
          if (args.busy_to !== undefined) body.fwd_forwardingonbusy = args.busy_to;
          if (args.offline_to !== undefined) body.fwd_forwardingonunavailable = args.offline_to;
          if (!Object.keys(body).length) {
            throw new InputError("Nothing to change: pass at least one of no_answer_to, ring_sec, busy_to, offline_to.");
          }
          const before = view(current);
          const planned = view({ ...current, ...body });
          if (JSON.stringify(before) === JSON.stringify(planned)) return ok({ changed: false, employee: args.number, forwarding: before });
          if (args.dry_run) return ok({ dry_run: true, employee: args.number, name: current.user_username, before, after: planned });

          return change(audit, { tool: "set_employee_forwarding", target: `employee ${args.number}`, before }, async () => {
            const updated = await client.patch<Row>(`/employees/${id}`, body);
            const after = view({ ...current, ...body, ...updated });
            return { after, result: ok({ changed: true, employee: args.number, before, after }) };
          });
        }),
    );
  }

  if (areas.has("schedule")) {
    server.registerTool(
      "add_holiday",
      {
        title: "Add a holiday or day off",
        description:
          "Add an off-hours rule for a date or a range of dates (whole days): incoming calls then hear the off-hours message, " +
          "or go to another number. It applies to all incoming routes. Check get_work_schedule first so the day is not added twice.",
        inputSchema: {
          name: z.string().min(1).max(100).describe("Name of the rule, e.g. New Year holidays"),
          date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("First day off, YYYY-MM-DD"),
          date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Last day off, YYYY-MM-DD (default: the same day)"),
          forward_to: z
            .string()
            .regex(/^[0-9A-Za-z_-]{2,20}$/)
            .optional()
            .describe("Send calls to this internal number instead of playing the off-hours message"),
          sound_file_id: z
            .string()
            .max(20)
            .optional()
            .describe("Sound file to play (default: the one an existing off-hours rule already plays)"),
          dry_run: dryRun,
        },
        annotations: WRITE,
      },
      (args) =>
        run(async () => {
          const dateTo = args.date_to ?? args.date_from;
          for (const d of [args.date_from, dateTo]) {
            if (Number.isNaN(Date.parse(`${d}T00:00:00Z`))) throw new InputError(`"${d}" is not a real date.`);
          }
          if (dateTo < args.date_from) throw new InputError("date_to is before date_from.");

          const body: Row = {
            name: args.name,
            description: args.name,
            calType: "timeframe",
            date_from: args.date_from,
            date_to: dateTo,
            weekday_from: "-1",
            weekday_to: "-1",
            time_from: "",
            time_to: "",
          };
          let plan: Row;
          if (args.forward_to) {
            const target = await findExtension(client, args.forward_to);
            body.action = "extension";
            body.extension = args.forward_to;
            plan = { action: "send calls to", number: args.forward_to, number_name: target.callerid };
          } else {
            let sound = args.sound_file_id;
            let soundName: string | undefined;
            if (!sound) {
              const rules = await client.get<Row[]>("/off-work-times");
              const withSound = rules.find((r) => r.action === "playmessage" && r.audio_message_id);
              if (withSound) {
                const full = await client.get<Row>(`/off-work-times/${encodeURIComponent(String(withSound.id))}`);
                sound = String(full.audio_message_id ?? "");
                soundName = text(full.audio_message_id_represent);
              }
            }
            if (!sound) {
              throw new InputError(
                "No off-hours message is known: no existing rule plays one. Pass forward_to (an internal number) or sound_file_id.",
              );
            }
            body.action = "playmessage";
            body.audio_message_id = sound;
            plan = { action: "play a message and hang up", sound_file_id: sound, sound_file: soundName };
          }
          const planned = { name: args.name, dates: `${args.date_from} - ${dateTo}`, ...plan, applies_to: "all incoming routes" };
          if (args.dry_run) return ok({ dry_run: true, would_create: planned });

          return change(audit, { tool: "add_holiday", target: `off-work rule ${args.date_from}`, before: null }, async () => {
            const created = await client.post<Row>("/off-work-times", body);
            const after = { id: created.id, ...planned };
            return { after, result: ok({ created: true, ...after }) };
          });
        }),
    );

    server.registerTool(
      "delete_schedule_rule",
      {
        title: "Delete an off-hours rule",
        description:
          "Delete one off-hours rule (id from get_work_schedule), for example a past holiday. Calls in that time then follow the " +
          "normal routes. This cannot be undone here: the rule would have to be created again.",
        inputSchema: {
          rule_id: z.union([z.string(), z.number()]).describe("Rule id from get_work_schedule"),
          dry_run: dryRun,
        },
        annotations: { ...WRITE, destructiveHint: true },
      },
      ({ rule_id, dry_run }) =>
        run(async () => {
          const id = encodeURIComponent(String(rule_id));
          const full = await client.get<Row>(`/off-work-times/${id}`);
          const list = await client.get<Row[]>("/off-work-times");
          const item = list.find((r) => String(r.id) === String(rule_id)) ?? full;
          const before = describeScheduleRule(item, full);
          if (dry_run) return ok({ dry_run: true, would_delete: before });
          return change(audit, { tool: "delete_schedule_rule", target: `off-work rule ${String(rule_id)}`, before }, async () => {
            await client.delete(`/off-work-times/${id}`);
            return { after: null, result: ok({ deleted: true, rule: before }) };
          });
        }),
    );
  }

  if (areas.has("security")) {
    server.registerTool(
      "unban_ip",
      {
        title: "Unban an IP address",
        description:
          "Remove an IP address from the PBX firewall ban list (Fail2Ban), for example an office that was banned after wrong " +
          "SIP passwords. Check get_sip_auth_failures first: an address that keeps guessing passwords should stay banned.",
        inputSchema: {
          ip: z.string().min(3).max(45).describe("Banned IP address from get_sip_auth_failures"),
          dry_run: dryRun,
        },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
      },
      ({ ip, dry_run }) =>
        run(async () => {
          const address = ip.trim();
          if (isIP(address) === 0) throw new InputError(`"${ip}" is not an IP address.`);
          const banned = await client.get<{ items?: Record<string, unknown> | Row[] }>("/firewall:getBannedIps");
          const items = banned.items ?? {};
          const list = Array.isArray(items) ? items.map((i) => String(i.ip ?? "")) : Object.keys(items);
          if (!list.includes(address)) return ok({ changed: false, ip: address, note: "This address is not banned.", banned_now: list });
          if (dry_run) return ok({ dry_run: true, would_unban: address, banned_now: list });
          return change(audit, { tool: "unban_ip", target: `ip ${address}`, before: "banned" }, async () => {
            await client.post("/firewall:unbanIp", { ip: address });
            return { after: "not banned", result: ok({ changed: true, unbanned: address }) };
          });
        }),
    );
  }
  if (areas.has("employees")) {
    server.registerTool(
      "update_employee",
      {
        title: "Change an employee's card",
        description:
          "Change an employee's name, e-mail, mobile number or call recording. Only the fields you pass are changed; pass an " +
          "empty string to clear the e-mail or the mobile number. For forwarding use set_employee_forwarding.",
        inputSchema: {
          number: z.string().regex(/^\d{2,8}$/).describe("The employee's internal number, e.g. 203"),
          name: z.string().min(1).max(100).optional().describe("Full name"),
          email: z.union([z.string().email(), z.literal("")]).optional(),
          mobile_number: z
            .string()
            .regex(/^(\+?[1-9]\d{1,14})?$/)
            .optional()
            .describe("Mobile number in international form, digits only, e.g. 79161234567"),
          record_calls: z.boolean().optional().describe("Whether this employee's calls are recorded"),
          dry_run: dryRun,
        },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
      },
      (args) =>
        run(async () => {
          const { id, card } = await findEmployee(client, args.number);
          const view = (e: Row) => ({
            name: e.user_username,
            email: e.user_email ?? "",
            mobile_number: e.mobile_number ?? "",
            record_calls: e.sip_enableRecording === true || e.sip_enableRecording === "1" || e.sip_enableRecording === 1,
          });
          const body: Row = {};
          if (args.name !== undefined) body.user_username = args.name;
          if (args.email !== undefined) body.user_email = args.email;
          if (args.mobile_number !== undefined) body.mobile_number = args.mobile_number;
          if (args.record_calls !== undefined) body.sip_enableRecording = args.record_calls;
          if (!Object.keys(body).length) {
            throw new InputError("Nothing to change: pass at least one of name, email, mobile_number, record_calls.");
          }
          const before = view(card);
          const planned = view({ ...card, ...body });
          if (JSON.stringify(before) === JSON.stringify(planned)) return ok({ changed: false, employee: args.number, card: before });
          if (args.dry_run) return ok({ dry_run: true, employee: args.number, before, after: planned });

          return change(audit, { tool: "update_employee", target: `employee ${args.number}`, before }, async () => {
            const updated = await client.patch<Row>(`/employees/${id}`, body);
            const after = view({ ...card, ...body, ...updated });
            return { after, result: ok({ changed: true, employee: args.number, before, after }) };
          });
        }),
    );

    server.registerTool(
      "delete_employee",
      {
        title: "Delete an employee",
        description:
          "Delete an employee together with their internal number, phone account and mobile number. The employee is also " +
          "removed from every call queue. MikoPBX refuses while the number is the destination of an inbound rule, an IVR " +
          "option, an off-hours rule or someone's forwarding: change those first. This cannot be undone.",
        inputSchema: {
          number: z.string().regex(/^\d{2,8}$/).describe("The employee's internal number, e.g. 203"),
          dry_run: dryRun,
        },
        annotations: { ...WRITE, destructiveHint: true },
      },
      ({ number, dry_run }) =>
        run(async () => {
          const { id, card } = await findEmployee(client, number);
          const before = {
            id: card.id,
            number,
            name: card.user_username,
            email: card.user_email || undefined,
            mobile_number: card.mobile_number || undefined,
          };
          if (dry_run) {
            const numbers = new Set([number, String(card.mobile_number ?? "")].filter(Boolean));
            let memberOf: Queue[] | undefined;
            try {
              const queues = await client.get<Queue[]>("/call-queues");
              const full = await mapLimited(queues, 5, (q) => client.get<Queue>(`/call-queues/${encodeURIComponent(q.id)}`));
              memberOf = full.filter((q) => (q.members ?? []).some((m) => numbers.has(m.extension)));
            } catch (err) {
              if (!(err instanceof MikoPbxError) || (err.status !== 401 && err.status !== 403)) throw err;
            }
            return ok({
              dry_run: true,
              would_delete: before,
              would_leave_queues: memberOf?.map((q) => ({
                queue: q.extension,
                name: q.name,
                members_left: (q.members ?? []).filter((m) => !numbers.has(m.extension)).length,
              })),
              queues_note: memberOf === undefined ? "Queue membership could not be checked: the key needs 'read' on /api/v3/call-queues." : undefined,
              note: "MikoPBX refuses the deletion while routes, IVR menus, off-hours rules or other employees' forwarding point to this number.",
            });
          }
          return change(audit, { tool: "delete_employee", target: `employee ${number}`, before }, async () => {
            await client.delete(`/employees/${id}`);
            return { after: null, result: ok({ deleted: true, employee: before }) };
          });
        }),
    );
  }

  if (areas.has("queues")) {
    server.registerTool(
      "create_call_queue",
      {
        title: "Create a call queue",
        description:
          "Create a call queue with its own internal number and members. The queue gets no calls until an inbound rule " +
          "(set_incoming_route_destination), an IVR option or a forwarding points to its number.",
        inputSchema: {
          name: z.string().min(1).max(100).describe("Queue name, e.g. Sales"),
          number: z.string().regex(/^\d{2,8}$/).describe("Internal number of the queue, e.g. 2002; must be free"),
          members: z
            .array(z.string().regex(/^\d{2,15}$/))
            .min(1)
            .max(50)
            .describe("Numbers that take the calls, in ring order: employees' internal numbers or their mobile numbers"),
          strategy: z
            .enum(QUEUE_STRATEGIES)
            .optional()
            .describe("ringall: all phones ring at once (default); linear: in the order given; rrmemory: in turn; random; leastrecent; fewestcalls"),
          ring_sec: z.number().int().min(1).max(300).optional().describe("Seconds each member's phone rings (default 15)"),
          caller_hears: z.enum(["ringing", "moh"]).optional().describe("ringing (default) or moh: music on hold"),
          no_answer_after_sec: z
            .number()
            .int()
            .min(1)
            .max(3600)
            .optional()
            .describe("Stop waiting after this many seconds and send the call to no_answer_to"),
          no_answer_to: destination.optional().describe("Where to send the call when nobody answered in time: a number, or hangup"),
          empty_to: destination.optional().describe("Where to send the call when no member's phone is online: a number, or hangup"),
          description: z.string().max(500).optional(),
          dry_run: dryRun,
        },
        annotations: WRITE,
      },
      (args) =>
        run(async () => {
          if ((args.no_answer_after_sec === undefined) !== (args.no_answer_to === undefined)) {
            throw new InputError("Pass no_answer_after_sec and no_answer_to together.");
          }
          if (new Set(args.members).size !== args.members.length) throw new InputError("members: a number is listed twice.");
          if (args.members.includes(args.number)) throw new InputError("The queue cannot be a member of itself.");
          await assertNumberFree(client, args.number);
          const memberNames = await mapLimited(args.members, 5, async (m) => {
            const ext = await findExtension(client, m);
            if (!QUEUE_MEMBER_TYPES.has(ext.type)) {
              throw new InputError(
                `Number ${m} is a ${ext.type} ("${ext.callerid ?? ""}"), not a phone. ` +
                  "Queue members must be employee numbers (SIP/IAX) or their mobile numbers (EXTERNAL).",
              );
            }
            return { number: m, name: ext.callerid };
          });
          const plan = {
            name: args.name,
            number: args.number,
            strategy: args.strategy ?? "ringall",
            members: memberNames,
            ring_sec: args.ring_sec ?? 15,
            caller_hears: args.caller_hears ?? "ringing",
            no_answer: args.no_answer_to
              ? `after ${args.no_answer_after_sec} s: ${await describeDestination(client, args.no_answer_to)}`
              : "the caller waits until someone answers",
            when_empty: args.empty_to ? await describeDestination(client, args.empty_to) : undefined,
          };
          if (args.dry_run) return ok({ dry_run: true, would_create: plan, number_is_free: true });

          return change(audit, { tool: "create_call_queue", target: `queue ${args.number}`, before: null }, async () => {
            const body: Row = {
              name: args.name,
              extension: args.number,
              strategy: plan.strategy,
              seconds_to_ring_each_member: plan.ring_sec,
              caller_hear: plan.caller_hears,
              members: args.members.map((extension, priority) => ({ extension, priority })),
              description: args.description ?? "",
            };
            if (args.no_answer_to) {
              body.timeout_to_redirect_to_extension = args.no_answer_after_sec;
              body.timeout_extension = args.no_answer_to;
            }
            if (args.empty_to) body.redirect_to_extension_if_empty = args.empty_to;
            const created = await client.post<Row>("/call-queues", body);
            const after = { id: created.id, ...plan };
            return {
              after,
              result: ok({
                created: true,
                ...after,
                note: "No call reaches the queue until an inbound rule, an IVR option or a forwarding points to its number.",
              }),
            };
          });
        }),
    );
  }

  if (areas.has("routes")) {
    server.registerTool(
      "create_ivr_menu",
      {
        title: "Create an IVR (voice menu)",
        description:
          "Create a voice menu with its own internal number: the caller hears a greeting and presses a digit to reach a " +
          "number, a queue or another menu. Take sound_file_id from list_sound_files. The menu gets no calls until an " +
          "inbound rule (set_incoming_route_destination) points to its number.",
        inputSchema: {
          name: z.string().min(1).max(255).describe("Menu name, e.g. Main menu"),
          number: z.string().regex(/^\d{2,8}$/).describe("Internal number of the menu, e.g. 2010; must be free"),
          options: z
            .array(
              z.object({
                digits: z.string().regex(/^[0-9#*]{1,10}$/).describe("What the caller presses, e.g. 1"),
                destination: z.string().regex(/^\d{2,20}$/).describe("Number the call goes to: employee, queue or another menu"),
              }),
            )
            .min(1)
            .max(20)
            .describe("Menu options"),
          sound_file_id: z.string().regex(/^\d{1,10}$/).optional().describe("Greeting that lists the options (id from list_sound_files)"),
          wait_sec: z.number().int().min(1).max(60).optional().describe("Seconds to wait for a digit (default 7)"),
          repeats: z.number().int().min(0).max(10).optional().describe("How many times the greeting is repeated (default 3)"),
          no_input_to: destination.optional().describe("Where the call goes when the caller pressed nothing: a number, or hangup"),
          allow_dialing_extensions: z.boolean().optional().describe("true: the caller may dial any internal number"),
          description: z.string().max(500).optional(),
          dry_run: dryRun,
        },
        annotations: WRITE,
      },
      (args) =>
        run(async () => {
          const digits = args.options.map((o) => o.digits);
          if (new Set(digits).size !== digits.length) throw new InputError("options: the same digits are used twice.");
          if (args.options.some((o) => o.destination === args.number) || args.no_input_to === args.number) {
            throw new InputError("The menu cannot send calls to itself.");
          }
          await assertNumberFree(client, args.number);
          const options = await mapLimited(args.options, 5, async (o) => ({
            digits: o.digits,
            destination: await describeDestination(client, o.destination),
          }));
          let greeting: string | undefined;
          if (args.sound_file_id) {
            const files = await client.get<Row[]>("/sound-files", { category: "custom", limit: 500 });
            const file = files.find((f) => String(f.id) === args.sound_file_id);
            if (!file) throw new InputError(`No sound file with id ${args.sound_file_id}. Check list_sound_files.`);
            greeting = String(file.name ?? args.sound_file_id);
          }
          const plan = {
            name: args.name,
            number: args.number,
            greeting: greeting ?? "none: the caller hears silence, so pass sound_file_id",
            options,
            wait_sec: args.wait_sec ?? 7,
            repeats: args.repeats ?? 3,
            no_input: args.no_input_to ? await describeDestination(client, args.no_input_to) : undefined,
            allow_dialing_extensions: args.allow_dialing_extensions ?? false,
          };
          if (args.dry_run) return ok({ dry_run: true, would_create: plan, number_is_free: true });

          return change(audit, { tool: "create_ivr_menu", target: `ivr ${args.number}`, before: null }, async () => {
            const body: Row = {
              name: args.name,
              extension: args.number,
              timeout: plan.wait_sec,
              number_of_repeat: plan.repeats,
              allow_enter_any_internal_extension: plan.allow_dialing_extensions,
              actions: args.options.map((o) => ({ digits: o.digits, extension: o.destination })),
              description: args.description ?? "",
            };
            if (args.sound_file_id) body.audio_message_id = args.sound_file_id;
            if (args.no_input_to) body.timeout_extension = args.no_input_to;
            const created = await client.post<Row>("/ivr-menu", body);
            const after = { id: created.id, ...plan };
            return {
              after,
              result: ok({
                created: true,
                ...after,
                note: "No call reaches the menu until an inbound rule points to its number.",
              }),
            };
          });
        }),
    );

    server.registerTool(
      "create_outbound_route",
      {
        title: "Create an outbound rule",
        description:
          "Create an outbound rule: dialled numbers that begin with a prefix go out through a provider (id from " +
          "get_provider_statuses), optionally with digits removed or added. The rule is added after the existing ones, and " +
          "the first rule that matches a number wins: check with trace_outbound_call afterwards.",
        inputSchema: {
          name: z.string().min(1).max(100).describe("Rule name, e.g. Mobile numbers"),
          provider_id: z.string().regex(/^[A-Za-z0-9_-]{3,64}$/).describe("Provider id, e.g. SIP-TRUNK-34F7CAFE"),
          number_begins_with: z
            .string()
            .regex(/^[0-9+()|[\]-]{0,64}$/)
            .optional()
            .describe('Prefix of the dialled number, e.g. 79 or (7|8)9; empty or omitted: any number'),
          digits_after_prefix: z
            .number()
            .int()
            .min(-1)
            .max(20)
            .optional()
            .describe("How many digits must follow the prefix; -1 (default): any"),
          trim_digits: z.number().int().min(0).max(30).optional().describe("Digits to remove from the start before sending (default 0)"),
          prepend: z.string().regex(/^[0-9+*#]{0,20}$/).optional().describe("Digits to add to the start after trimming"),
          note: z.string().max(1024).optional(),
          dry_run: dryRun,
        },
        annotations: WRITE,
      },
      (args) =>
        run(async () => {
          const statuses = await client.get<Record<string, Record<string, Provider & { description?: string; state?: string }>>>(
            "/providers:getStatuses",
          );
          const providers = Object.values(statuses ?? {}).flatMap((group) => Object.values(group ?? {}));
          const provider = providers.find((p) => p.id === args.provider_id);
          if (!provider) {
            throw new InputError(
              `No provider with id "${args.provider_id}". Known: ${providers.map((p) => `${p.id} (${p.description ?? ""})`).join(", ") || "none"}.`,
            );
          }
          const plan = {
            name: args.name,
            provider: `${provider.id} (${provider.description ?? ""})`,
            number_begins_with: args.number_begins_with || "(any)",
            digits_after_prefix: args.digits_after_prefix === undefined || args.digits_after_prefix === -1 ? "any" : args.digits_after_prefix,
            trim_digits: args.trim_digits ?? 0,
            prepend: args.prepend || undefined,
            warning: provider.state === "OFF" ? "This provider is disabled: calls by this rule will fail until it is enabled." : undefined,
          };
          if (args.dry_run) return ok({ dry_run: true, would_create: plan });

          return change(audit, { tool: "create_outbound_route", target: `outbound route ${args.name}`, before: null }, async () => {
            const created = await client.post<Row>("/outbound-routes", {
              rulename: args.name,
              providerid: args.provider_id,
              numberbeginswith: args.number_begins_with ?? "",
              restnumbers: args.digits_after_prefix ?? -1,
              trimfrombegin: args.trim_digits ?? 0,
              prepend: args.prepend ?? "",
              note: args.note ?? "",
            });
            const after = { id: created.id, priority: created.priority, ...plan };
            return {
              after,
              result: ok({
                created: true,
                ...after,
                note: "The rule is last in order; an earlier rule that matches the same number still wins. Check with trace_outbound_call.",
              }),
            };
          });
        }),
    );
  }

  if (areas.has("providers")) {
    server.registerTool(
      "create_sip_provider",
      {
        title: "Create a SIP provider (trunk)",
        description:
          "Create a SIP trunk to a telephony provider. outbound: the PBX registers at the provider with a login and password " +
          "(the usual case); inbound: the provider registers at the PBX; none: by IP address without registration. " +
          "The password is sent to the PBX and never shown again. No call uses the provider until an outbound rule " +
          "(create_outbound_route) or an inbound rule is added for it.",
        inputSchema: {
          name: z.string().min(1).max(255).describe("Provider name as shown in MikoPBX, e.g. the operator's name"),
          registration: z.enum(["outbound", "inbound", "none"]).optional().describe("Default: outbound"),
          host: z
            .string()
            .regex(/^[A-Za-z0-9.:_-]{3,253}$/)
            .optional()
            .describe("Provider's server: host name or IP address (required for outbound and none)"),
          port: z.number().int().min(1).max(65535).optional().describe("Default 5060"),
          username: z
            .string()
            .regex(/^[a-zA-Z0-9_.+*-]{1,100}$/)
            .optional()
            .describe("Login given by the provider (required for outbound and inbound)"),
          password: z.string().min(1).max(100).optional().describe("Password given by the provider (required for outbound and inbound)"),
          transport: z.enum(["udp", "tcp", "tls", "udp,tcp"]).optional().describe("Default: udp,tcp"),
          note: z.string().max(500).optional(),
          dry_run: dryRun,
        },
        annotations: WRITE,
      },
      (args) =>
        run(async () => {
          const registration = args.registration ?? "outbound";
          const missing: string[] = [];
          if (registration !== "inbound" && !args.host) missing.push("host");
          if (registration !== "none" && !args.username) missing.push("username");
          if (registration !== "none" && !args.password) missing.push("password");
          if (missing.length) throw new InputError(`Registration "${registration}" needs: ${missing.join(", ")}.`);
          if (args.host && !/[.:]/.test(args.host)) throw new InputError(`host: "${args.host}" is not a host name or an IP address.`);

          const statuses = await client.get<Record<string, Record<string, Provider & { description?: string }>>>(
            "/providers:getStatuses",
          );
          const same = Object.values(statuses?.sip ?? {}).find(
            (p) =>
              Boolean(args.host) &&
              String(p.host ?? "").toLowerCase() === args.host!.toLowerCase() &&
              String(p.username ?? "") === (args.username ?? ""),
          );
          if (same) {
            throw new InputError(
              `Provider ${same.id} ("${same.description ?? ""}") already uses this server and login. A second one would fight it for the registration.`,
            );
          }
          const plan = {
            name: args.name,
            registration,
            host: args.host,
            port: args.port ?? 5060,
            username: args.username,
            password_supplied: Boolean(args.password),
            transport: args.transport ?? "udp,tcp",
          };
          if (args.dry_run) return ok({ dry_run: true, would_create: plan });

          return change(audit, { tool: "create_sip_provider", target: `sip provider ${args.name}`, before: null }, async () => {
            const body: Row = {
              description: args.name,
              registration_type: registration,
              port: plan.port,
              transport: plan.transport,
              note: args.note ?? "",
            };
            if (args.host) body.host = args.host;
            if (args.username) body.username = args.username;
            if (args.password) body.secret = args.password;
            let created: Row;
            try {
              created = await client.post<Row>("/sip-providers", body);
            } catch (err) {
              if (!args.password || !(err instanceof MikoPbxError)) throw err;
              // A PBX error may echo values sent in the request. Keep the status for diagnosis.
              const status = err.status ? ` (HTTP ${err.status})` : "";
              throw new InputError(`MikoPBX could not confirm SIP provider creation${status}. Check existing providers and the PBX configuration before retrying.`);
            }
            const after = { id: created.id, ...plan };
            return {
              after,
              result: ok({
                created: true,
                ...after,
                note:
                  "Check the registration with get_provider_statuses in a minute. No call uses the provider until an outbound " +
                  "rule (create_outbound_route) or an inbound rule is added for it.",
              }),
            };
          });
        }),
    );
  }
}
