# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed
- The MCP Registry entry (`server.json`) points to the npm package instead of a Docker image.

### Removed
- The Docker image: `Dockerfile`, its CI and release jobs, and the instructions. It was never published. Run the server
  with the `.mcpb` extension, npm or from source; HTTP mode works without Docker.

## [1.1.0] - 2026-12-30

### Added
- Tools for MikoPBX modules, registered when the module answers on the PBX (`MIKOPBX_MODULES`, default `auto`):
  - speech to text: `find_call_transcripts` (by period, phone number or words that were said) and `get_call_transcript`;
  - AI Supervisor, local or cloud edition: `list_scored_calls` (with a score filter the module lacks),
    `get_call_evaluation` and `get_quality_dashboard`;
  - Voice Agent: `list_voice_agent_calls`, `get_voice_agent_call` and `list_voice_agent_callbacks`.
- The module check at start-up waits 5 seconds at most: a PBX that answers later gets its module tools added
  while the server runs (clients are told that the tool list changed).
- `check_connection` lists these modules: installed, not installed (with what the module gives) or not readable
  by the key, and the API paths to allow.
- Several PBXs in one server: `MIKOPBX_PROFILES` names a JSON file with them, every tool takes `pbx`, and
  `list_pbx_systems` shows what is enabled on each. A tool that changes something requires `pbx`.
  Write areas, recordings and logs are set per PBX; the change log names the PBX.
- `MIKOPBX_TOOLSETS`: register only some tool groups (`calls`, `directory`, `routing`, `health`, `modules`).
- Every tool returns `structuredContent` next to the text; `check_connection`, `list_pbx_systems` and the module
  tools declare an `outputSchema`.
- Write tools: `update_employee` and `delete_employee` (area `employees`), `create_call_queue` (`queues`),
  `create_ivr_menu` and `create_outbound_route` (`routes`), `create_sip_provider` (new area `providers`).
- `list_sound_files`, for the greeting of an IVR menu or a holiday rule.
- An eval set: `evals/cases.json` holds questions with the tools and facts expected in the answer;
  `npm run eval` asks a Claude model against a fake PBX, and the test suite checks the cases without a model.
- `trace_incoming_call`: what the PBX does with an outside call at a given moment. It applies the off-hours rules
  and the incoming rules the way MikoPBX builds its dialplan and shows what is behind each destination
  (IVR options, queue members, forwarding, the default route).
- `trace_outbound_call`: which outbound rules a dialled number matches, the number sent to the provider and the
  provider's state.
- `get_call_report`: totals for a period counted over all its calls, grouped by day, hour, weekday, employee,
  destination or DID.
- `list_conference_rooms` and `get_phone_history`.
- `list_pbx_logs` and `read_pbx_log`, registered only with `MIKOPBX_ALLOW_LOGS=true`.
- Write tools: `set_employee_forwarding` (area `employees`), `add_holiday` and `delete_schedule_rule`
  (new area `schedule`), `unban_ip` (new area `security`).
- Owl mode (`MIKOPBX_OWL_TURN_TOKEN`): serves the tools of ModuleOwlAgent for one chat turn; changes are approved on the PBX.
- `MIKOPBX_TLS_SPKI_SHA256`: pin the public key of the PBX certificate instead of trusting a CA.
- `check_connection` also checks `/api/v3/time-settings` and `/api/v3/conference-rooms`.

### Changed
- The `call_route` prompt uses the trace tools instead of asking the model to combine four lists.
- `MIKOPBX_ENABLE_WRITE=true` now also enables the new `providers` area. The `routes` area also needs `write`
  on `/api/v3/ivr-menu` and `/api/v3/outbound-routes` for its new tools.
- `check_connection` also checks `/api/v3/sound-files`.

## [1.0.0] - 2026-12-17

First release meant for production use.

### Added
- Read tools: `list_ivr_menus`, `list_outbound_routes`, `get_work_schedule`, `get_online_phones`,
  `get_trunk_history`, `get_sip_auth_failures`, `get_system_health`.
- `get_call_recording` (listen and download links), registered only with `MIKOPBX_ALLOW_RECORDINGS=true`.
- Prompts: `missed_calls_report`, `pbx_health_check`, `call_route`.
- `check_connection` now shows the MikoPBX version, whether it is supported, which API paths the key can
  read, which tools are affected by missing paths, and which write paths the enabled areas need.
- Write tools: `dry_run` on every tool, a change log to stderr and optionally to `MIKOPBX_AUDIT_LOG`,
  checks before changing (number already used, destination exists, queue left empty), and tool annotations
  (`readOnlyHint`, `destructiveHint`, `idempotentHint`).
- `MIKOPBX_ENABLE_WRITE` accepts areas: `employees`, `queues`, `routes` (or `true`/`all`).
- `MIKOPBX_MAX_RESPONSE_CHARS`: long lists are shortened with a note instead of flooding the model.
- A clear message when the PBX is older than MikoPBX 2026.1 (no REST API v3).
- `--help` and `--version`.
- Claude Desktop extension (`.mcpb`), `server.json` for the MCP Registry, multi-arch Docker image (amd64, arm64).
- CI (tests on Node 22 and 24, start-up check on Node 20, `.mcpb` and Docker builds) and an opt-in release workflow.
- SECURITY.md, CONTRIBUTING.md, issue templates.

### Changed
- Minimum Node.js is now 20.18.1 (was 22.19).
- The version comes from `package.json` only; `npm run metadata` keeps the other files in sync.

### Fixed

Found on a live MikoPBX 2026.9.5:

- `get_provider_statuses` now honours `type`, and `list_incoming_routes` honours `provider_id` (MikoPBX ignores both, so they are applied here).
- `get_trunk_history` says that an unknown provider id does not exist instead of asking to update MikoPBX.
- `get_system_health` works out disk usage when MikoPBX reports 0 %, reports available memory and swap, flags low memory and heavy swapping, and no longer says "No problems found" when parts could not be read.
- `get_call_history` `search` finds calls by employee or caller ID name, not only by number.
- GET requests are repeated once after HTTP 502/503/504 or a dropped connection (never changes), and timeouts explain what to do on an overloaded PBX.
- `add_queue_member` refuses numbers that do not exist or are not phones (queues, IVR), and accepts employees' mobile numbers.

## [0.1.0] - 2026-12-15

### Added
- MVP: `check_connection`, `list_employees`, `get_employee`, `list_extensions`, `get_call_history`,
  `get_missed_calls`, `get_active_calls`, `get_provider_statuses`, `list_incoming_routes`,
  `list_call_queues`, `get_call_stats_by_provider`.
- Write tools behind `MIKOPBX_ENABLE_WRITE=true`: `create_employee`, `add_queue_member`,
  `remove_queue_member`, `set_incoming_route_destination`.
- API key or login authentication, self-signed certificate options, stdio and Streamable HTTP.

[Unreleased]: https://github.com/mikopbx/mikopbx-mcp/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/mikopbx/mikopbx-mcp/releases/tag/v1.1.0
[1.0.0]: https://github.com/mikopbx/mikopbx-mcp/releases/tag/v1.0.0
[0.1.0]: https://github.com/mikopbx/mikopbx-mcp/commits/main
