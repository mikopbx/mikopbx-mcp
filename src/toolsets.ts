/**
 * Tool groups. MIKOPBX_TOOLSETS limits the server to some of them, so a
 * client that only needs call reports does not load forty tool descriptions.
 * check_connection and list_pbx_systems are always registered.
 */
export const TOOLSETS = ["calls", "directory", "routing", "health", "modules"] as const;
export type Toolset = (typeof TOOLSETS)[number];

export const TOOLSET_INFO: Record<Toolset, string> = {
  calls: "call history, missed calls, active calls, reports, recordings",
  directory: "employees, internal numbers, conference rooms",
  routing: "inbound and outbound rules, IVR menus, queues, working hours, providers, call tracing",
  health: "trunk and phone status, SIP attacks, system health, logs",
  modules: "data of MikoPBX modules: call transcripts, quality scores, voice agent calls",
};

/** Tools that do not belong to a group and are always registered. */
export const ALWAYS_ON = new Set(["check_connection", "list_pbx_systems"]);

export const TOOL_TOOLSET: Record<string, Toolset> = {
  // calls
  get_call_history: "calls",
  get_missed_calls: "calls",
  get_active_calls: "calls",
  get_call_stats_by_provider: "calls",
  get_call_report: "calls",
  get_call_recording: "calls",
  // directory
  list_employees: "directory",
  get_employee: "directory",
  list_extensions: "directory",
  list_conference_rooms: "directory",
  create_employee: "directory",
  update_employee: "directory",
  delete_employee: "directory",
  set_employee_forwarding: "directory",
  // routing
  list_incoming_routes: "routing",
  list_outbound_routes: "routing",
  list_ivr_menus: "routing",
  list_call_queues: "routing",
  list_sound_files: "routing",
  get_work_schedule: "routing",
  trace_incoming_call: "routing",
  trace_outbound_call: "routing",
  add_queue_member: "routing",
  remove_queue_member: "routing",
  create_call_queue: "routing",
  create_ivr_menu: "routing",
  create_outbound_route: "routing",
  set_incoming_route_destination: "routing",
  add_holiday: "routing",
  delete_schedule_rule: "routing",
  create_sip_provider: "routing",
  // health
  get_provider_statuses: "health",
  get_trunk_history: "health",
  get_online_phones: "health",
  get_phone_history: "health",
  get_sip_auth_failures: "health",
  get_system_health: "health",
  list_pbx_logs: "health",
  read_pbx_log: "health",
  unban_ip: "health",
  // modules
  find_call_transcripts: "modules",
  get_call_transcript: "modules",
  list_scored_calls: "modules",
  get_call_evaluation: "modules",
  get_quality_dashboard: "modules",
  list_voice_agent_calls: "modules",
  get_voice_agent_call: "modules",
  list_voice_agent_callbacks: "modules",
};

/** Whether a tool is registered under the given MIKOPBX_TOOLSETS (unset: everything). */
export function toolEnabled(name: string, toolsets: ReadonlySet<Toolset> | undefined): boolean {
  if (!toolsets || ALWAYS_ON.has(name)) return true;
  const set = TOOL_TOOLSET[name];
  // A tool that was not put in a group stays visible rather than silently disappearing.
  return set === undefined || toolsets.has(set);
}
