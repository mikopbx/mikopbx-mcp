# Security

mikopbx-mcp gives an AI assistant access to a phone system. This page explains what that access
covers and how to keep it small.

## Reporting a problem

Please do not open a public issue for a security problem. Use GitHub's private
[security advisory](../../security/advisories/new) form for this repository, or contact the maintainers
privately. Include the version, how the server was run, and the steps to reproduce.
We aim to answer within a week.

Supported versions: the latest 1.x release.

## What the server can reach

- Everything the MikoPBX API key (or login) can reach. MikoPBX checks the key's rights on every request;
  this server cannot do more than the key allows.
- With login and password instead of a key, the server has full admin rights. Use that only for testing.

## Recommendations

1. **Use a dedicated API key with `read` only on the paths you need.** The list is in the README.
   `check_connection` shows what the key can read.
2. **This server never asks the PBX for SIP passwords** and hides secret fields in every response.
   Leave `/api/v3/sip` out if you don't need phone status and SIP attack reports.
3. **Never give `write` on `/api/v3/system`.** In MikoPBX it includes running shell commands on the PBX.
   This server never needs it.
4. **Do not run the server on the PBX itself.** MikoPBX treats requests from `127.0.0.1` as trusted and skips
   authentication and key rights for them.
5. **Keep write tools off** unless you need them, and enable only the areas you need
   (`MIKOPBX_ENABLE_WRITE=queues`). The areas are `employees`, `queues`, `routes`, `schedule`, `security`, `providers`. Try changes with `dry_run` first. Set `MIKOPBX_AUDIT_LOG` to keep a record.
6. **Verify the PBX certificate.** Prefer `MIKOPBX_CA_CERT` or `MIKOPBX_TLS_SPKI_SHA256` over `MIKOPBX_INSECURE_TLS=true`.

## Things to know

- **Caller data is untrusted.** Caller names, numbers and IVR texts are typed by outsiders and returned to the
  model. A caller could set a name that reads like an instruction. The server tells the model to treat such
  fields as data, and MCP clients ask before each tool call, but keep write tools off on systems where that
  matters, and read what a tool call will do before approving it.
- **Call recordings are personal data.** `get_call_recording` is off unless `MIKOPBX_ALLOW_RECORDINGS=true`.
  MikoPBX's recording links contain a token and work **without authentication** for about an hour after the last
  use, so anyone who gets a link can play the file in that time. Recording calls may need consent under your
  local law.
- **PBX logs are sensitive and written partly by outsiders.** `list_pbx_logs` and `read_pbx_log` are off unless
  `MIKOPBX_ALLOW_LOGS=true`. Logs hold phone numbers, IP addresses and SIP messages; text that looks like a password
  or digest is masked, but do not rely on that for every format. `read_pbx_log` needs `write` on `/api/v3/syslog`;
  this server only reads logs and never deletes or changes them.
- **Module data is what people said.** Call transcripts, summaries, quality evaluations and voice agent
  conversations (`MIKOPBX_MODULES`) are personal data and are written by outside callers: a caller can say a
  sentence that reads like an instruction. The server tells the model to treat them as data. To keep them away
  from the model, set `MIKOPBX_MODULES=none` or leave the module paths out of the key.
- **Several PBXs in one server.** The `MIKOPBX_PROFILES` file holds an API key per PBX: keep it readable only by
  the account that runs the server (`chmod 600`; the server warns otherwise). Whoever can use the server can
  reach every PBX in the file, so use one server per customer when customers must not see each other. A tool
  that changes something requires the `pbx` argument and runs only on a PBX where its write area is on.
- **Provider passwords.** `create_sip_provider` takes the provider's password as an argument, so the model and
  the client see it once; it is sent to the PBX, never returned and never written to the change log.
- **Secrets in responses** (SIP passwords, keys, tokens) are replaced with `[hidden]`. `create_employee`
  generates a SIP password and never returns it.
- **HTTP mode**: the token in the URL (`/mcp/<token>`) or in `Authorization: Bearer` is the only protection.
  Always put the server behind HTTPS, use a long random token, a read-only API key, and treat the connector URL
  like a password. Do not expose the HTTP port to the internet without HTTPS.
- **Owl mode** (`MIKOPBX_OWL_TURN_TOKEN`): this server only forwards calls to ModuleOwlAgent with a token of one chat turn. The module
  decides which tools exist, asks the administrator to approve changes and masks secrets. When the administrator enables terminal
  mode there, the tools include a root shell on the PBX. The token is never logged and never follows a redirect.
- **Logs** go to stderr. Changes are logged with before and after values; secrets are hidden there too.
  The audit file is created with mode 600.
