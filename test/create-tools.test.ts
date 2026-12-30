import { describe, expect, it } from "vitest";
import { ALL_WRITE, connect, fixture, fixtures, type Route } from "./helpers.js";

const json = (data: unknown, status = 200) => ({ status, body: JSON.stringify({ result: true, data }) });
const writes = (requests: Array<{ method: string }>) => requests.filter((r) => r.method !== "GET");

/** Fixtures, the second queue, and whatever the test adds. */
const pbx = (extra: Route = () => undefined): Route => (req) => {
  const own = extra(req);
  if (own) return own;
  if (req.method === "GET" && req.path === "/call-queues/QUEUE-D676") {
    return json({ id: "QUEUE-D676", extension: "2002", name: "Technical Support Department", members: [{ extension: "205", priority: 0 }, { extension: "202", priority: 1 }] });
  }
  return fixtures(req);
};

describe("new write tools are registered per area", () => {
  it("providers is its own area", async () => {
    const only = await connect({ writeAreas: new Set(["providers"] as const) }, fixtures);
    const names = (await only.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("create_sip_provider");
    expect(names).not.toContain("create_outbound_route");
    const routes = await connect({ writeAreas: new Set(["routes"] as const) }, fixtures);
    const routeNames = (await routes.client.listTools()).tools.map((t) => t.name);
    expect(routeNames).toEqual(expect.arrayContaining(["create_ivr_menu", "create_outbound_route", "set_incoming_route_destination"]));
    expect(routeNames).not.toContain("create_call_queue");
    expect(routeNames).toContain("list_sound_files");
  });

  it("check_connection names the write paths of the new tools", async () => {
    const { call } = await connect({ writeAreas: new Set(["routes", "providers"] as const) }, fixtures);
    const res = await call("check_connection");
    expect(res.json.write_tools_enabled).toEqual(["set_incoming_route_destination", "create_ivr_menu", "create_outbound_route", "create_sip_provider"]);
    expect(res.json.write_paths_needed).toContain("/api/v3/ivr-menu, /api/v3/outbound-routes, /api/v3/sip-providers");
  });
});

describe("list_sound_files", () => {
  it("lists greetings with their ids", async () => {
    const { call, requests } = await connect({}, fixtures);
    const res = await call("list_sound_files", {});
    expect(requests.find((r) => r.path === "/sound-files")!.query).toMatchObject({ category: "custom" });
    expect(res.json.sound_files).toEqual([
      { id: "1", name: "Off-hours message", duration: "00:12" },
      { id: "7", name: "Main menu greeting", duration: "00:20" },
    ]);
  });
});

describe("create_call_queue", () => {
  const args = { name: "Night shift", number: "2005", members: ["203", "89161111111"], no_answer_after_sec: 40, no_answer_to: "201" };

  it("dry run shows the plan and changes nothing", async () => {
    const { call, requests, changes } = await connect(ALL_WRITE, pbx());
    const res = await call("create_call_queue", { ...args, dry_run: true });
    expect(res.isError).toBe(false);
    expect(res.json).toMatchObject({
      dry_run: true,
      number_is_free: true,
      would_create: {
        number: "2005",
        strategy: "ringall",
        ring_sec: 15,
        members: [{ number: "203", name: "Collins Melanie" }, { number: "89161111111", name: "Brown Brandon" }],
        no_answer: "after 40 s: 201 (SIP Smith James)",
      },
    });
    expect(writes(requests)).toEqual([]);
    expect(changes).toEqual([]);
  });

  it("creates the queue with members in the given order", async () => {
    const { call, requests, changes } = await connect(
      ALL_WRITE,
      pbx((req) => (req.method === "POST" && req.path === "/call-queues" ? json({ id: "QUEUE-NEW1" }, 201) : undefined)),
    );
    const res = await call("create_call_queue", { ...args, strategy: "linear", empty_to: "hangup" });
    expect(res.json).toMatchObject({ created: true, id: "QUEUE-NEW1", number: "2005" });
    expect(writes(requests)).toHaveLength(1);
    expect(writes(requests)[0]).toMatchObject({
      path: "/call-queues",
      body: {
        name: "Night shift",
        extension: "2005",
        strategy: "linear",
        seconds_to_ring_each_member: 15,
        members: [{ extension: "203", priority: 0 }, { extension: "89161111111", priority: 1 }],
        timeout_to_redirect_to_extension: 40,
        timeout_extension: "201",
        redirect_to_extension_if_empty: "hangup",
      },
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toContain('"tool":"create_call_queue"');
  });

  it("refuses a used number, a member that is not a phone, an unknown number and half a timeout", async () => {
    const { call, requests } = await connect(ALL_WRITE, pbx());
    const used = await call("create_call_queue", { ...args, number: "2001" });
    expect(used.text).toContain("already used by QUEUE");
    const ivr = await call("create_call_queue", { ...args, members: ["203", "2003"] });
    expect(ivr.text).toContain("not a phone");
    const ghost = await call("create_call_queue", { ...args, members: ["299"] });
    expect(ghost.text).toContain("does not exist");
    const badTarget = await call("create_call_queue", { ...args, no_answer_to: "299" });
    expect(badTarget.text).toContain("does not exist");
    const half = await call("create_call_queue", { name: "x", number: "2005", members: ["203"], no_answer_to: "201" });
    expect(half.text).toContain("together");
    const twice = await call("create_call_queue", { ...args, members: ["203", "203"] });
    expect(twice.text).toContain("listed twice");
    for (const r of [used, ivr, ghost, badTarget, half, twice]) expect(r.isError).toBe(true);
    expect(writes(requests)).toEqual([]);
  });

  it("logs a refusal of the PBX", async () => {
    const { call, changes } = await connect(
      ALL_WRITE,
      pbx((req) =>
        req.method === "POST" ? { status: 409, body: '{"result":false,"data":null,"messages":{"error":["Extension number already exists"]}}' } : undefined,
      ),
    );
    const res = await call("create_call_queue", args);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Extension number already exists");
    expect(changes[0]).toContain('"result":"error"');
  });
});

describe("create_ivr_menu", () => {
  const args = {
    name: "Main menu",
    number: "2010",
    options: [{ digits: "1", destination: "2001" }, { digits: "2", destination: "203" }],
    sound_file_id: "7",
    no_input_to: "2001",
  };

  it("creates the menu with its options and greeting", async () => {
    const { call, requests } = await connect(
      ALL_WRITE,
      pbx((req) => (req.method === "POST" && req.path === "/ivr-menu" ? json({ id: "IVR-MENU-NEW" }, 201) : undefined)),
    );
    const plan = await call("create_ivr_menu", { ...args, dry_run: true });
    expect(plan.json.would_create).toMatchObject({
      greeting: "Main menu greeting",
      options: [{ digits: "1", destination: "2001 (QUEUE Sales office)" }, { digits: "2", destination: "203 (SIP Collins Melanie)" }],
      wait_sec: 7,
      repeats: 3,
    });
    expect(writes(requests)).toEqual([]);

    const res = await call("create_ivr_menu", args);
    expect(res.json).toMatchObject({ created: true, id: "IVR-MENU-NEW" });
    expect(writes(requests)[0]!.body).toMatchObject({
      name: "Main menu",
      extension: "2010",
      timeout: 7,
      number_of_repeat: 3,
      audio_message_id: "7",
      timeout_extension: "2001",
      allow_enter_any_internal_extension: false,
      actions: [{ digits: "1", extension: "2001" }, { digits: "2", extension: "203" }],
    });
  });

  it("refuses an unknown sound file, repeated digits, an unknown destination and a loop", async () => {
    const { call, requests } = await connect(ALL_WRITE, pbx());
    const sound = await call("create_ivr_menu", { ...args, sound_file_id: "99" });
    expect(sound.text).toContain("No sound file with id 99");
    const twice = await call("create_ivr_menu", { ...args, options: [{ digits: "1", destination: "201" }, { digits: "1", destination: "202" }] });
    expect(twice.text).toContain("used twice");
    const ghost = await call("create_ivr_menu", { ...args, options: [{ digits: "1", destination: "299" }] });
    expect(ghost.text).toContain("does not exist");
    const loop = await call("create_ivr_menu", { ...args, options: [{ digits: "1", destination: "2010" }] });
    expect(loop.text).toContain("to itself");
    const used = await call("create_ivr_menu", { ...args, number: "2003" });
    expect(used.text).toContain("already used");
    for (const r of [sound, twice, ghost, loop, used]) expect(r.isError).toBe(true);
    expect(writes(requests)).toEqual([]);
  });

  it("warns when the menu has no greeting", async () => {
    const { call } = await connect(ALL_WRITE, pbx());
    const res = await call("create_ivr_menu", { name: "Silent", number: "2011", options: [{ digits: "1", destination: "201" }], dry_run: true });
    expect(res.json.would_create.greeting).toContain("silence");
  });
});

describe("create_outbound_route", () => {
  it("creates a rule for an existing provider and warns when it is disabled", async () => {
    const { call, requests } = await connect(
      ALL_WRITE,
      pbx((req) => (req.method === "POST" && req.path === "/outbound-routes" ? json({ id: "9", priority: 4 }, 201) : undefined)),
    );
    const args = { name: "Mobile", provider_id: "SIP-TRUNK-34F7CAFE", number_begins_with: "(7|8)9", digits_after_prefix: 9, trim_digits: 1, prepend: "7" };
    const plan = await call("create_outbound_route", { ...args, dry_run: true });
    expect(plan.json.would_create).toMatchObject({ provider: "SIP-TRUNK-34F7CAFE (Demo provider)", number_begins_with: "(7|8)9", digits_after_prefix: 9 });
    expect(plan.json.would_create.warning).toContain("disabled");
    expect(writes(requests)).toEqual([]);

    const res = await call("create_outbound_route", args);
    expect(res.json).toMatchObject({ created: true, id: "9", priority: 4 });
    expect(writes(requests)[0]).toMatchObject({
      path: "/outbound-routes",
      body: { rulename: "Mobile", providerid: "SIP-TRUNK-34F7CAFE", numberbeginswith: "(7|8)9", restnumbers: 9, trimfrombegin: 1, prepend: "7" },
    });
  });

  it("sends 'any number' defaults and refuses an unknown provider", async () => {
    const { call, requests } = await connect(
      ALL_WRITE,
      pbx((req) => (req.method === "POST" ? json({ id: "10" }, 201) : undefined)),
    );
    const ghost = await call("create_outbound_route", { name: "x", provider_id: "SIP-TRUNK-NOPE" });
    expect(ghost.isError).toBe(true);
    expect(ghost.text).toContain("SIP-TRUNK-34F7CAFE (Demo provider)");
    expect(writes(requests)).toEqual([]);
    await call("create_outbound_route", { name: "All", provider_id: "SIP-TRUNK-34F7CAFE" });
    expect(writes(requests)[0]!.body).toMatchObject({ numberbeginswith: "", restnumbers: -1, trimfrombegin: 0, prepend: "" });
  });
});

describe("create_sip_provider", () => {
  const args = { name: "Operator", host: "sip.operator.example", username: "74951112233", password: "S3cret-pass" };

  it("sends the password to the PBX and nowhere else", async () => {
    const { call, requests, changes } = await connect(
      { writeAreas: new Set(["providers"] as const) },
      pbx((req) =>
        req.method === "POST" && req.path === "/sip-providers" ? json({ id: "SIP-TRUNK-NEW", secret: "S3cret-pass" }, 201) : undefined,
      ),
    );
    const plan = await call("create_sip_provider", { ...args, dry_run: true });
    expect(plan.json.would_create).toMatchObject({ registration: "outbound", host: "sip.operator.example", port: 5060, transport: "udp,tcp" });
    expect(plan.text).not.toContain("S3cret-pass");
    expect(writes(requests)).toEqual([]);

    const res = await call("create_sip_provider", args);
    expect(res.json).toMatchObject({ created: true, id: "SIP-TRUNK-NEW" });
    expect(res.text).not.toContain("S3cret-pass");
    expect(writes(requests)[0]).toMatchObject({
      path: "/sip-providers",
      body: { description: "Operator", registration_type: "outbound", host: "sip.operator.example", username: "74951112233", secret: "S3cret-pass", port: 5060 },
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]).not.toContain("S3cret-pass");
  });

  it("asks for what each registration type needs", async () => {
    const { call, requests } = await connect(ALL_WRITE, pbx());
    const noLogin = await call("create_sip_provider", { name: "x", host: "sip.operator.example" });
    expect(noLogin.text).toContain("needs: username, password");
    const noHost = await call("create_sip_provider", { name: "x", registration: "none" });
    expect(noHost.text).toContain("needs: host");
    const badHost = await call("create_sip_provider", { ...args, host: "operator" });
    expect(badHost.text).toContain("not a host name");
    for (const r of [noLogin, noHost, badHost]) expect(r.isError).toBe(true);
    const inbound = await call("create_sip_provider", { name: "x", registration: "inbound", username: "trunk1", password: "pw", dry_run: true });
    expect(inbound.isError).toBe(false);
    expect(writes(requests)).toEqual([]);
  });

  it("keeps PBX error messages with SIP credentials out of responses and audit", async () => {
    const refusal = { status: 422, body: JSON.stringify({ result: false, messages: { error: [`Invalid secret: ${args.password}`] } }) };
    const { call, changes } = await connect(ALL_WRITE, pbx((req) => req.method === "POST" ? refusal : undefined));
    const res = await call("create_sip_provider", args);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("HTTP 422");
    expect(res.text).not.toContain(args.password);
    expect(changes).toHaveLength(1);
    expect(changes[0]).not.toContain(args.password);
  });

  it("refuses a second provider with the same server and login", async () => {
    const { call, requests } = await connect(ALL_WRITE, pbx());
    const res = await call("create_sip_provider", { ...args, host: "DEMO.askozia.ru", username: "SIP-PROVIDER-122642725b9265fd7151c" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("SIP-TRUNK-34F7CAFE");
    expect(writes(requests)).toEqual([]);
  });
});

describe("update_employee", () => {
  it("changes only what was passed", async () => {
    const { call, requests, changes } = await connect(
      ALL_WRITE,
      pbx((req) => (req.method === "PATCH" && req.path === "/employees/114" ? json({ id: 114, ...(req.body as object) }) : undefined)),
    );
    const plan = await call("update_employee", { number: "205", email: "", record_calls: false, dry_run: true });
    expect(plan.json).toMatchObject({
      dry_run: true,
      before: { name: "Ivan Petrov", email: "ivan@example.com", record_calls: true },
      after: { name: "Ivan Petrov", email: "", record_calls: false },
    });
    expect(writes(requests)).toEqual([]);

    const res = await call("update_employee", { number: "205", email: "", record_calls: false });
    expect(res.json).toMatchObject({ changed: true, after: { email: "", record_calls: false, mobile_number: "79990001122" } });
    expect(writes(requests)[0]!.body).toEqual({ user_email: "", sip_enableRecording: false });
    expect(changes).toHaveLength(1);
  });

  it("does nothing when nothing changes, and needs a field", async () => {
    const { call, requests } = await connect(ALL_WRITE, pbx());
    const same = await call("update_employee", { number: "205", name: "Ivan Petrov" });
    expect(same.json).toMatchObject({ changed: false });
    const empty = await call("update_employee", { number: "205" });
    expect(empty.isError).toBe(true);
    const ghost = await call("update_employee", { number: "299", name: "Nobody" });
    expect(ghost.text).toContain("No employee with internal number 299");
    expect(writes(requests)).toEqual([]);
  });
});

describe("delete_employee", () => {
  it("dry run shows the employee and the queues they would leave", async () => {
    const { call, requests } = await connect(ALL_WRITE, pbx());
    const res = await call("delete_employee", { number: "205", dry_run: true });
    expect(res.json).toMatchObject({
      dry_run: true,
      would_delete: { id: "114", number: "205", name: "Ivan Petrov" },
      would_leave_queues: [{ queue: "2002", name: "Technical Support Department", members_left: 1 }],
    });
    expect(writes(requests)).toEqual([]);
  });

  it("deletes and logs", async () => {
    const { call, requests, changes } = await connect(
      ALL_WRITE,
      pbx((req) => (req.method === "DELETE" && req.path === "/employees/114" ? json({ deleted_id: "114" }) : undefined)),
    );
    const res = await call("delete_employee", { number: "205" });
    expect(res.json).toMatchObject({ deleted: true, employee: { number: "205" } });
    expect(writes(requests).map((r) => `${r.method} ${(r as any).path}`)).toEqual(["DELETE /employees/114"]);
    expect(changes[0]).toContain('"tool":"delete_employee"');
    expect(changes[0]).toContain('"result":"changed"');
  });

  it("shows the employee in dry run with a key limited to employees", async () => {
    const denied = { status: 403, body: fixture("unauthorized") };
    const { call, requests } = await connect(
      { writeAreas: new Set(["employees"]) },
      pbx((req) => req.path === "/call-queues" ? denied : undefined),
    );
    const res = await call("delete_employee", { number: "205", dry_run: true });
    expect(res.json).toMatchObject({ dry_run: true, would_delete: { number: "205" } });
    expect(res.json.would_leave_queues).toBeUndefined();
    expect(res.json.queues_note).toContain("/api/v3/call-queues");
    expect(writes(requests)).toEqual([]);
  });

  it("passes on why the PBX refused", async () => {
    const refusal = '{"result":false,"data":null,"messages":{"error":["Extension 205 is used in incoming route #12"]}}';
    const { call, changes } = await connect(ALL_WRITE, pbx((req) => (req.method === "DELETE" ? { status: 409, body: refusal } : undefined)));
    const res = await call("delete_employee", { number: "205" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("used in incoming route #12");
    expect(changes[0]).toContain('"result":"error"');
  });

  it("does not exist", async () => {
    const { call, requests } = await connect(ALL_WRITE, pbx());
    const res = await call("delete_employee", { number: "299" });
    expect(res.isError).toBe(true);
    expect(writes(requests)).toEqual([]);
    expect(fixture("employees")).toContain("205");
  });
});
