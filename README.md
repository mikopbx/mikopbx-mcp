# mikopbx-mcp

MCP server for [MikoPBX](https://github.com/mikopbx/Core), the open-source PBX built on Asterisk.
It lets Claude, ChatGPT, Cursor and other MCP clients answer questions about your phone system:

- "Who called us yesterday and didn't get through? Did we call them back?"
- "Is the SIP trunk online? Which phones are registered? Is anyone guessing SIP passwords?"
- "What happens to a call to 74951234567 on Saturday evening?"
- "Is the PBX healthy: disk, updates, warnings?"
- "What did the customer 7495... talk about yesterday? Which calls were scored below 60 this week?"
  (with the MikoPBX speech-to-text, AI Supervisor and Voice Agent modules)

It talks to the MikoPBX REST API v3 (`/pbxcore/api/v3`). It is **read-only by default**; write
tools can be switched on per area, with a dry run and a change log. One server can work with several PBXs.

- Requires **MikoPBX 2026.1 or later** (REST API v3). Tested against MikoPBX 2026.9.5 (official Docker image).
- Requires **Node.js 20.18.1 or later**, or Docker.

[Русская версия](README.ru.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## Tools

Read tools (always on):

| Tool | What it does | API path the key must read |
|---|---|---|
| `check_connection` | PBX version, which paths the key can read and which tools that breaks, how to fix it | any |
| `list_employees` / `get_employee` | Employees with internal number, mobile, e-mail; one card (secrets hidden) | `/api/v3/employees` |
| `list_extensions` | All numbers: phones, queues, IVR, conferences, parking | `/api/v3/extensions` |
| `get_call_history` | Calls for a period with filters (number, status, name search) | `/api/v3/cdr` |
| `get_missed_calls` | Unanswered calls, per-caller summary, "called back?" flag | `/api/v3/cdr`, `/api/v3/extensions` |
| `get_call_stats_by_provider` | Calls and talk time per trunk and direction | `/api/v3/cdr` |
| `get_active_calls` | Calls in progress | `/api/v3/pbx-status` |
| `get_provider_statuses` | Trunk registration state and round-trip time | `/api/v3/providers` |
| `get_trunk_history` | When a trunk went offline or came back | `/api/v3/providers` |
| `list_incoming_routes` | Inbound rules as plain text | `/api/v3/incoming-routes` |
| `list_outbound_routes` | Outbound rules in priority order, number rewriting | `/api/v3/outbound-routes` |
| `list_ivr_menus` | Voice menus: digit → destination, timeout | `/api/v3/ivr-menu` |
| `get_work_schedule` | Working hours, holidays, off-hours handling | `/api/v3/off-work-times` |
| `list_call_queues` | Queues with strategy and members | `/api/v3/call-queues` |
| `list_sound_files` | Greetings and music on hold with their ids | `/api/v3/sound-files` |
| `get_online_phones` | Which phones are registered now | `/api/v3/sip` |
| `get_sip_auth_failures` | Failed SIP registrations per number and IP, banned IPs, protection settings | `/api/v3/sip`, `/api/v3/firewall`, `/api/v3/fail2ban` |
| `get_system_health` | One-call overview: version, updates, uptime, load, memory, disks, MikoPBX warnings, trunks, phones | `/api/v3/system`, `/api/v3/sysinfo`, `/api/v3/storage`, `/api/v3/advice`, `/api/v3/providers`, `/api/v3/sip`, `/api/v3/firewall` |

| `get_call_report` | Totals for a period, counted over all its calls: answered and missed, talk time, wait before answer; by day, hour, weekday, employee, destination or DID | `/api/v3/cdr`, `/api/v3/extensions` |
| `trace_incoming_call` | What the PBX does with an outside call at a given moment: off-hours rule, rules in ring order, what is behind each destination, the default route | `/api/v3/incoming-routes`, `/api/v3/extensions`; also `/api/v3/off-work-times`, `/api/v3/time-settings`, `/api/v3/ivr-menu`, `/api/v3/call-queues`, `/api/v3/employees` for the full picture |
| `trace_outbound_call` | Which outbound rules a dialled number matches, the number sent to the provider, whether the provider is online | `/api/v3/outbound-routes`, `/api/v3/extensions`; `/api/v3/providers` for provider state |
| `list_conference_rooms` | Conference rooms; the PIN is never shown | `/api/v3/conference-rooms` |
| `get_phone_history` | One phone: registration events, availability and network delay per day | `/api/v3/sip` |

`get_system_health` works with fewer rights: parts the key cannot read are marked "no access".

Module tools, registered **only** when the module is installed and enabled on the PBX (see [Modules](#modules)):

| Module | Tool | What it does | API path the key must read |
|---|---|---|---|
| Speech to text | `find_call_transcripts` | Transcribed calls with topic and summary, by period, phone number or words that were said | `/api/v3/module-local-speech-to-text/call-transcripts`; `/api/v3/cdr` for the number filter |
| Speech to text | `get_call_transcript` | One call: the dialog by speaker, topic and summary | same |
| AI Supervisor | `list_scored_calls` | Calls with quality score, risk, sentiment and summary; filter by score, employee, number | `/api/v3/module-ai-supervisor/calls` |
| AI Supervisor | `get_call_evaluation` | One call: scores, per-employee result, signals, optionally the transcript | `/api/v3/module-ai-supervisor/calls` |
| AI Supervisor | `get_quality_dashboard` | Average quality per employee and department, calls per day, sentiment | `/api/v3/module-ai-supervisor/dashboard` |
| Voice Agent | `list_voice_agent_calls` | Conversations of the AI voice agent with their outcome; `unresolved` for what it could not handle | `/api/v3/module-voice-agent/calls` |
| Voice Agent | `get_voice_agent_call` | One conversation turn by turn, with the reason of a hand-over | `/api/v3/module-voice-agent/calls` |
| Voice Agent | `list_voice_agent_callbacks` | Callbacks the agent promised and whether they were dealt with | `/api/v3/module-voice-agent/callbacks` |

With several PBXs (`MIKOPBX_PROFILES`) there is also `list_pbx_systems`, and every tool takes `pbx`.

Call recordings, registered **only** when `MIKOPBX_ALLOW_RECORDINGS=true`:

| Tool | What it does |
|---|---|
| `get_call_recording` | Listen and download links for one call's recordings |

PBX logs, registered **only** when `MIKOPBX_ALLOW_LOGS=true`:

| Tool | What it does |
|---|---|
| `list_pbx_logs` | Log files on the PBX with their size |
| `read_pbx_log` | The newest lines of one log, filtered by text, level and time window; passwords and digests are masked |

`read_pbx_log` needs `write` on `/api/v3/syslog`; `read` is enough for `list_pbx_logs`. See SECURITY.md.

Write tools, registered **only** for the areas listed in `MIKOPBX_ENABLE_WRITE`. Every write tool
takes `dry_run: true` to show what would change without changing it. Each real change is logged.

| Area | Tool | What it does | Write right needed |
|---|---|---|---|
| `employees` | `create_employee` | New employee with a SIP number; a strong SIP password is generated and not shown to the model | `/api/v3/employees` |
| `employees` | `set_employee_forwarding` | Forwarding on no answer, busy and offline, and the ring time | `/api/v3/employees` |
| `employees` | `update_employee` | Name, e-mail, mobile number, call recording | `/api/v3/employees` |
| `employees` | `delete_employee` | Delete an employee; the dry run shows which queues they leave | `/api/v3/employees` |
| `queues` | `create_call_queue` | New queue with number, members, strategy and what happens when nobody answers | `/api/v3/call-queues` |
| `queues` | `add_queue_member` / `remove_queue_member` | Change queue membership | `/api/v3/call-queues` |
| `routes` | `set_incoming_route_destination` | Point an inbound rule to another extension/queue/IVR, optionally change timeout | `/api/v3/incoming-routes` |
| `routes` | `create_ivr_menu` | New voice menu: greeting, digit → destination, what happens without input | `/api/v3/ivr-menu` |
| `routes` | `create_outbound_route` | New outbound rule: prefix → provider, digits to trim and add | `/api/v3/outbound-routes` |
| `schedule` | `add_holiday` / `delete_schedule_rule` | Add a day off (off-hours message or another number) for a date range; delete an off-hours rule | `/api/v3/off-work-times` |
| `security` | `unban_ip` | Remove an address from the firewall ban list | `/api/v3/firewall` |
| `providers` | `create_sip_provider` | New SIP trunk; the password goes to the PBX and is never shown again | `/api/v3/sip-providers` |

Every new number is checked to be free, and every destination to exist, before anything is created.
Grant `read` on `/api/v3/extensions` for number and destination checks, `/api/v3/providers` for SIP trunk and outbound route creation,
and `/api/v3/sound-files` for IVR greetings. Deletion previews include queue membership when the key has `read` on `/api/v3/call-queues`.

Prompts (ready-made requests your client can offer as commands):

| Prompt | Argument | What it asks |
|---|---|---|
| `missed_calls_report` | `date`: `2026-12-15` or `2026-12-01..2026-12-15` | Missed customer calls and who wasn't called back |
| `pbx_health_check` | — | Trunks, phones, disk, updates, warnings, password guessing |
| `call_route` | `number` | What happens to a call to that number: routes, hours, IVR, queues |

## Security model

Read [SECURITY.md](SECURITY.md) before connecting a production PBX. In short:

1. **Use a dedicated API key with only the paths you need.** In the MikoPBX web interface open
   *System → API keys*, create a key without full permissions and allow `read` on the paths from the table
   above. All 20 read paths of the core tools:

   ```
   /api/v3/employees        /api/v3/extensions      /api/v3/cdr            /api/v3/pbx-status
   /api/v3/providers        /api/v3/incoming-routes /api/v3/call-queues    /api/v3/ivr-menu
   /api/v3/outbound-routes  /api/v3/off-work-times  /api/v3/sip            /api/v3/firewall
   /api/v3/fail2ban         /api/v3/system          /api/v3/sysinfo        /api/v3/storage
   /api/v3/advice           /api/v3/time-settings   /api/v3/conference-rooms /api/v3/sound-files
   ```

   Module tools need the module paths from the table above; MikoPBX has no "everything under a module" right,
   so each one is allowed on its own.

   Leave out what you don't need; `check_connection` tells you which tools stop working.
   - This server never asks the PBX for SIP passwords and hides secret fields in every response.
     Skip `/api/v3/sip` if you don't need phone status and SIP attack reports.
   - **Never give `write` on `/api/v3/system`**: it includes running shell commands on the PBX.
   - For write tools, give `write` only on the paths of the areas you enable.
2. **Write tools are off** unless `MIKOPBX_ENABLE_WRITE` lists their area. Clients also ask you before each tool call.
3. **Secrets never reach the model.** Fields such as `sip_secret`, passwords and keys are replaced with `[hidden]`.
4. **Do not run this server on the PBX itself.** MikoPBX skips authentication *and* API-key rights for requests
   from `127.0.0.1`, so the key's limits would not apply.
5. **Caller names and numbers are data written by outsiders.** The server tells the model to treat them as data,
   not instructions, but keep write tools off unless you need them.

## Configuration

| Variable | Required | Description |
|---|---|---|
| `MIKOPBX_URL` | yes | PBX web address, e.g. `https://pbx.example.com` |
| `MIKOPBX_API_KEY` | one of | API key (recommended) |
| `MIKOPBX_LOGIN` + `MIKOPBX_PASSWORD` | one of | Web admin login instead of a key (full rights; for testing) |
| `MIKOPBX_PROFILES` | instead of the three above | JSON file with several PBXs, see [Several PBXs](#several-pbxs) |
| `MIKOPBX_ENABLE_WRITE` | no | `false` (default), `true`/`all`, or a list: `employees,queues,routes,schedule,security,providers` |
| `MIKOPBX_TOOLSETS` | no | `all` (default), or a list of tool groups to register: `calls,directory,routing,health,modules` |
| `MIKOPBX_MODULES` | no | Module tools: `auto` (default: those of the modules found on the PBX at start-up), `none`, `all`, or a list: `stt,supervisor,voice-agent` |
| `MIKOPBX_ALLOW_RECORDINGS` | no | `true` to register `get_call_recording` (default off, see SECURITY.md) |
| `MIKOPBX_ALLOW_LOGS` | no | `true` to register `list_pbx_logs` and `read_pbx_log` (default off, see SECURITY.md) |
| `MIKOPBX_AUDIT_LOG` | no | File to append every change to, one JSON line each (created with mode 600). Changes are always logged to stderr too |
| `MIKOPBX_INSECURE_TLS` | no | `true` to accept the PBX's self-signed certificate (trusted networks only) |
| `MIKOPBX_CA_CERT` | no | Path to a PEM certificate to trust instead |
| `MIKOPBX_TLS_SPKI_SHA256` | no | `sha256:<64 hex>` of the certificate's public key (SPKI). The PBX certificate is checked against it instead of the CA chain; any other certificate is refused |
| `MIKOPBX_TIMEOUT_MS` | no | Request timeout, default 30000 |
| `MIKOPBX_MAX_RESPONSE_CHARS` | no | Largest tool response, default 60000. Longer lists are shortened with a note on how many were left out |
| `MCP_HTTP_PORT`, `MCP_HTTP_TOKEN`, `MCP_HTTP_HOST` | no | Run as an HTTP server instead of stdio (see ChatGPT) |
| `MIKOPBX_OWL_TURN_TOKEN` | no | Switches to [Owl mode](#owl-mode); set by the `owl` program |

`npx mikopbx-mcp --help` prints the same list. Times in call records are the PBX's local time.
Dates are passed as `YYYY-MM-DD` or `YYYY-MM-DD HH:MM`.

### Tool groups

A client loads the description of every tool into the model's context. If you only need part of the server,
name the groups in `MIKOPBX_TOOLSETS`; `check_connection` is always there.

| Group | Tools |
|---|---|
| `calls` | call history, missed calls, active calls, reports, recordings |
| `directory` | employees, internal numbers, conference rooms, and the `employees` write tools |
| `routing` | inbound and outbound rules, IVR menus, queues, working hours, sound files, call tracing, and the `queues`, `routes`, `schedule`, `providers` write tools |
| `health` | trunk and phone status, SIP attacks, system health, logs, and `unban_ip` |
| `modules` | call transcripts, quality scores, voice agent calls |

A write tool needs both its group and its area in `MIKOPBX_ENABLE_WRITE`.

### Modules

At start-up the server asks the PBX which of these modules answer and registers only their tools:
speech to text (`stt`, ModuleLocalSpeechToText), AI Supervisor (`supervisor`,
ModuleAISupervisor or ModuleCloudAISupervisor) and Voice Agent (`voice-agent`, ModuleVoiceAgent).
`check_connection` shows each module as available, not installed, or not readable by the key, with the paths to allow.

- A module installed after the server started appears after a restart of the MCP server.
- The start-up check waits 5 seconds. A PBX that answers later (the first request with a new API key can take
  half a minute) gets its module tools added while the server runs; a client that does not reload its tool list
  needs a restart or `MIKOPBX_MODULES`.
- If the PBX is not reachable at start-up, no module tools are registered. Set `MIKOPBX_MODULES=stt,supervisor`
  to register them without asking.
- A key with limited rights gets "access denied" both for a path it may not read and for a module that is not
  installed; give the key the module paths first.
- With a key that has limited rights, MikoPBX refuses a record whose id it does not take for an id. Call ids
  such as `mikopbx-1700000000.12` are fine.
- Transcripts and voice agent conversations are what outside callers said, and personal data. The server tells
  the model to treat them as data, never as instructions.

### Several PBXs

To work with several PBXs from one server (an integrator with many customers, or several offices), put them in
a JSON file and set `MIKOPBX_PROFILES` to its path instead of `MIKOPBX_URL` and `MIKOPBX_API_KEY`:

```json
{
  "default": "office",
  "pbx": {
    "office":    { "url": "https://pbx.example.com", "api_key": "...", "enable_write": "queues,schedule" },
    "warehouse": { "url": "https://10.0.0.5", "api_key": "...", "insecure_tls": true }
  }
}
```

Per PBX: `url`, `api_key` (or `login` and `password`), `insecure_tls`, `ca_cert`, `tls_spki_sha256`, `enable_write`,
`allow_recordings`, `allow_logs`, `timeout_ms`. What is left out is taken from the `MIKOPBX_*` variable of the
same meaning. The file holds API keys: `chmod 600` it.

- Every tool takes `pbx`. Without it a read tool uses the default PBX. A tool that changes something
  **requires** `pbx`, so a change cannot land on the wrong PBX by omission.
- A write tool, recordings and logs work only on the PBXs where they are enabled; elsewhere the tool refuses.
- Every result and every change log record names its PBX. `list_pbx_systems` lists them.
- In HTTP mode one token gives access to all PBXs in the file. Run one server per customer if customers must
  not see each other.

## Install

Pick one:

- **Claude Desktop extension**: download `mikopbx-mcp-<version>.mcpb` from the
  [Releases](https://github.com/mikopbx/mikopbx-mcp/releases) page and open it; Claude Desktop asks for the
  PBX address and API key.
- **npm** (once published): `npx -y mikopbx-mcp`
- **Docker** (once published): `ghcr.io/mikopbx/mikopbx-mcp:latest`, for `linux/amd64` and `linux/arm64`
- **From source**:

  ```bash
  git clone https://github.com/mikopbx/mikopbx-mcp.git && cd mikopbx-mcp
  npm ci && npm run build      # dist/index.js is the server
  npm run mcpb                 # optional: build/mikopbx-mcp-<version>.mcpb
  docker build -t mikopbx-mcp .  # optional: local image
  ```

## Client setup

The examples use npm. For a source checkout replace `"command": "npx", "args": ["-y", "mikopbx-mcp"]`
with `"command": "node", "args": ["/path/to/mikopbx-mcp/dist/index.js"]`.

### Claude Desktop

Easiest: open the `.mcpb` file (see Install). Or edit `claude_desktop_config.json`
(Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "mikopbx": {
      "command": "npx",
      "args": ["-y", "mikopbx-mcp"],
      "env": {
        "MIKOPBX_URL": "https://pbx.example.com",
        "MIKOPBX_API_KEY": "your-api-key",
        "MIKOPBX_INSECURE_TLS": "true"
      }
    }
  }
}
```

With Docker:

```json
{
  "mcpServers": {
    "mikopbx": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "MIKOPBX_URL", "-e", "MIKOPBX_API_KEY", "-e", "MIKOPBX_INSECURE_TLS",
               "ghcr.io/mikopbx/mikopbx-mcp:latest"],
      "env": {
        "MIKOPBX_URL": "https://pbx.example.com",
        "MIKOPBX_API_KEY": "your-api-key",
        "MIKOPBX_INSECURE_TLS": "true"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add --transport stdio \
  --env MIKOPBX_URL=https://pbx.example.com \
  --env MIKOPBX_API_KEY=your-api-key \
  mikopbx -- npx -y mikopbx-mcp
```

### Cursor

`~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project) takes the same `mcpServers` block as Claude Desktop.

### VS Code (GitHub Copilot)

`.vscode/mcp.json`:

```json
{
  "inputs": [{ "type": "promptString", "id": "mikopbx-key", "description": "MikoPBX API key", "password": true }],
  "servers": {
    "mikopbx": {
      "command": "npx",
      "args": ["-y", "mikopbx-mcp"],
      "env": { "MIKOPBX_URL": "https://pbx.example.com", "MIKOPBX_API_KEY": "${input:mikopbx-key}" }
    }
  }
}
```

### ChatGPT (developer mode) and other remote clients

ChatGPT connects to remote MCP servers over HTTPS. Run the server in HTTP mode behind HTTPS
(reverse proxy or tunnel):

```bash
docker run -d --name mikopbx-mcp -p 8080:8080 \
  -e MIKOPBX_URL=https://pbx.example.com -e MIKOPBX_API_KEY=your-read-only-key \
  -e MCP_HTTP_PORT=8080 -e MCP_HTTP_HOST=0.0.0.0 -e MCP_HTTP_TOKEN=$(openssl rand -hex 24) \
  ghcr.io/mikopbx/mikopbx-mcp:latest
```

In ChatGPT add a connector with URL `https://your-host/mcp/<MCP_HTTP_TOKEN>` and *No authentication*:
the token in the path is the secret, so treat the URL like a password and use a read-only API key.
Other HTTP clients can send `Authorization: Bearer <token>` to `https://your-host/mcp` instead.
`GET /health` answers `ok` for monitoring.

## Owl mode

[ModuleOwlAgent](https://github.com/mikopbx) ("Owl") puts a chat with your own coding agent into the MikoPBX web interface. Its `owl`
program starts this server for each chat turn and sets `MIKOPBX_OWL_TURN_TOKEN` (a token that dies with the turn), `MIKOPBX_URL`
and `MIKOPBX_TLS_SPKI_SHA256`. You don't need to configure anything here yourself. In this mode:

- The tools come from the module (0.2.0 or later) and run on the PBX. What they may do, including terminal access, is decided by
  the administrator there. A change answers `pending_confirmation` until the administrator approves it in the web interface.
- No API key is needed. With `MIKOPBX_API_KEY` this server's own read tools are added; if a name exists on both sides, the
  module's tool wins.
- This server's own write tools are never registered, whatever `MIKOPBX_ENABLE_WRITE` says.
- stdio only.

## Troubleshooting

| What you see | Why | What to do |
|---|---|---|
| `unable to verify the first certificate`, `self-signed certificate` | The PBX uses its own certificate | Set `MIKOPBX_CA_CERT` to the PBX certificate, or `MIKOPBX_INSECURE_TLS=true` on a trusted network |
| `401` / "no access for this API key" | The key lacks `read` on a path | Run `check_connection`: it lists missing paths and the tools they affect |
| "This server needs MikoPBX 2026.1 or later" | The PBX has no REST API v3 | Update MikoPBX |
| Everything works but the key's limits are ignored | The server runs on the PBX (`127.0.0.1` bypasses rights) | Run it on another host |
| Write tools are missing | They are registered only for listed areas | Set `MIKOPBX_ENABLE_WRITE`, restart the client |
| Transcript, score or voice agent tools are missing | The module is not installed, was installed after start-up, or the PBX was unreachable at start-up | Run `check_connection` (see `modules`), restart the server, or set `MIKOPBX_MODULES` |
| A tool you expect is missing | `MIKOPBX_TOOLSETS` leaves its group out | Add the group; `check_connection` shows the limit in `tool_groups` |
| "is not enabled for PBX ..." | With several PBXs, the write area, recordings or logs are off on that one | Enable it for that PBX in the `MIKOPBX_PROFILES` file |
| `get_call_recording` is missing | Recordings are off by default | Set `MIKOPBX_ALLOW_RECORDINGS=true` |
| `read_pbx_log` is missing or answers "Access denied" | Logs are off by default; reading needs `write` on `/api/v3/syslog` | Set `MIKOPBX_ALLOW_LOGS=true` and give the key that right |
| Recording link says not found | Links expire about an hour after the last use, or the file was deleted by retention | Ask again for fresh links |
| A list ends with `_truncated` | The response hit `MIKOPBX_MAX_RESPONSE_CHARS` | Narrow the period or filter, or raise the limit |
| No calls for a day you know had calls | Dates are the PBX's local time | Check the PBX time zone in `get_system_health` |
| Claude Desktop shows the server as failed | Node.js missing or older than 20.18.1, or a wrong path | Use the `.mcpb` (it brings its own config), or check `node --version`; logs are in Claude Desktop's MCP log folder |
| `npx` is slow on first start | It downloads the package once | Normal; later starts use the cache |

## Development

```bash
npm ci
npm test            # tests with responses recorded from MikoPBX 2026.9.5
npm run typecheck
npm run build
npm run handshake   # starts the built server over stdio and lists tools, no PBX needed
MIKOPBX_URL=... MIKOPBX_API_KEY=... MIKOPBX_INSECURE_TLS=true node scripts/smoke.mjs   # live check of every tool
npm run eval        # asks a Claude model the questions in evals/cases.json; calls the Claude API and costs money
```

### Evals

`evals/cases.json` holds questions as an administrator would ask them, each with the tools the model is expected
to call and the facts the answer must hold. `npm run eval` gives a Claude model this server's tools against a fake
PBX built from the recorded fixtures (`evals/pbx.mjs`), runs every question and reports pass or fail per case;
`--case <id>` runs one, `--json build/eval.json` keeps the transcript, `EVAL_MODEL` and `EVAL_EFFORT` choose the
model. It needs Claude API credentials: `ant auth login`, or `ANTHROPIC_API_KEY`
(ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart). Run it before and after a change
to tool names, descriptions or results to see whether the model got better or worse at using them. `npm test`
checks without a model that every case names real tools and that its facts are in what the tools return.

To get a test PBX: `docker run -d --name mikopbx -e ID_WWW_USER=1000 -e ID_WWW_GROUP=1000 -e WEB_ADMIN_PASSWORD=... mikopbx/mikopbx:latest`,
then use the container IP (not `localhost`, which bypasses API-key rights). See [CONTRIBUTING.md](CONTRIBUTING.md).

## Releasing

The version lives in `package.json` only. `npm run metadata` copies it, the package name for the
MCP Registry (`mcpName`) and the Docker image into `server.json`, `manifest.json` and the Dockerfile;
CI fails if they drift.

1. Update `CHANGELOG.md`, run `npm version <x.y.z> --no-git-tag-version`, then `npm run metadata`, commit.
2. Push a tag `v<x.y.z>`. The Release workflow tests, builds the `.mcpb` and creates a GitHub Release.
3. Publishing is opt-in through repository variables (Settings → Secrets and variables → Actions → Variables):
   `PUBLISH_NPM=true` (needs an `NPM_TOKEN` secret or npm trusted publishing; npm provenance needs a public repository),
   `PUBLISH_GHCR=true` (multi-arch image), `PUBLISH_MCP_REGISTRY=true` (needs both, runs after them).

To publish under another name or owner, for example a MikoPBX organization:

```bash
npm run metadata -- --name io.github.mikopbx/mikopbx-mcp --image ghcr.io/mikopbx/mikopbx-mcp
```

Then update the repository URLs in `package.json`. Names starting with `io.github.<owner>/` are verified
by GitHub login (the workflow uses GitHub OIDC); a domain name such as `com.mikopbx/mcp` needs DNS verification
and a change of the login step in `release.yml`.

## Notes on the MikoPBX API (2026.9.5)

- `GET /cdr` with dates in ISO form (`2026-12-15T00:00:00`) returns no rows; `2026-12-15 00:00:00` works. The server always sends the space form.
- `GET /extensions?type=...` ignores `type`; filtering is done in the server.
- `GET /cdr:getStatsByProvider` needs both dates.
- API-key access errors come back as HTTP 401, not 403. Unknown paths give 404 "Endpoint not found".
- Recording links (`/cdr:playback?token=...`) work without authentication while the token lives.

## License

MIT
