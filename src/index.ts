#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig, readableByOthers } from "./config.js";
import { createClient } from "./client.js";
import { startModuleDetection } from "./modules.js";
import { startHttp } from "./http.js";
import { createOwlServer, OwlError } from "./owl.js";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

const HELP = `${SERVER_NAME} ${SERVER_VERSION}: MCP server for MikoPBX (REST API v3)

Configuration is read from environment variables:
  MIKOPBX_URL                 PBX web address, e.g. https://pbx.example.com (required)
  MIKOPBX_API_KEY             API key from System -> API keys (recommended)
  MIKOPBX_LOGIN / _PASSWORD   web admin login instead of an API key
  MIKOPBX_PROFILES            JSON file with several PBXs, instead of the variables above:
                              {"default": "office", "pbx": {"office": {"url": "...", "api_key": "..."}}}
  MIKOPBX_ENABLE_WRITE        false (default), true, or a list:
                              employees,queues,routes,schedule,security,providers
  MIKOPBX_TOOLSETS            all (default), or a list of tool groups:
                              calls,directory,routing,health,modules
  MIKOPBX_MODULES             tools for MikoPBX modules: auto (default: those found on the PBX),
                              none, all, or a list: stt,supervisor,voice-agent
  MIKOPBX_ALLOW_RECORDINGS    true to enable get_call_recording (default false)
  MIKOPBX_ALLOW_LOGS          true to enable list_pbx_logs and read_pbx_log (default false)
  MIKOPBX_AUDIT_LOG           file to append every change to (JSON lines)
  MIKOPBX_INSECURE_TLS        true to accept a self-signed PBX certificate
  MIKOPBX_CA_CERT             PEM file with the PBX certificate or its CA
  MIKOPBX_TLS_SPKI_SHA256     sha256:<hex> of the PBX certificate's public key, checked instead of the CA
  MIKOPBX_TIMEOUT_MS          request timeout (default 30000)
  MIKOPBX_MAX_RESPONSE_CHARS  largest tool response (default 60000)
  MCP_HTTP_PORT, MCP_HTTP_TOKEN, MCP_HTTP_HOST   serve Streamable HTTP instead of stdio
  MIKOPBX_OWL_TURN_TOKEN      Owl mode: serve the tools of ModuleOwlAgent for one chat turn (set by owl)

Docs: https://github.com/mikopbx/mikopbx-mcp`;

function fatal(message: string): never {
  // stdout is the MCP channel; diagnostics go to stderr.
  console.error(`${SERVER_NAME}: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  if (process.argv.includes("--version")) {
    console.log(SERVER_VERSION);
    return;
  }
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(HELP);
    return;
  }
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) fatal(err.message);
    throw err;
  }
  const httpPort = process.env.MCP_HTTP_PORT?.trim();
  if (config.owlTurnToken) {
    if (httpPort) fatal("Owl mode works over stdio only: unset MCP_HTTP_PORT.");
    if (!/^(|0|false|no|off|none)$/i.test(process.env.MIKOPBX_ENABLE_WRITE?.trim() ?? "")) {
      console.error(`${SERVER_NAME}: MIKOPBX_ENABLE_WRITE is ignored in Owl mode: changes go through the approval on the PBX`);
    }
    const owl = await createOwlServer(config).catch((err: unknown) => {
      if (err instanceof OwlError) fatal(`Owl mode: ${err.message}`);
      throw err;
    });
    if (owl.skipped.length) console.error(`${SERVER_NAME}: replaced by station tools of the same name: ${owl.skipped.join(", ")}`);
    await owl.server.connect(new StdioServerTransport());
    console.error(`${SERVER_NAME} ${SERVER_VERSION} connected to ${config.baseUrl} (Owl mode, ${owl.stationTools} station tools, ${owl.ownTools} own read tools)`);
    return;
  }
  const profilesFile = process.env.MIKOPBX_PROFILES?.trim();
  if (profilesFile && readableByOthers(profilesFile)) {
    console.error(`${SERVER_NAME}: warning: ${profilesFile} holds API keys and is readable by other users; run chmod 600 on it.`);
  }
  const describe = (c: typeof config) => {
    const write = c.writeAreas.size ? `write: ${[...c.writeAreas].join(",")}` : "read-only";
    return `${c.apiKey ? "API key" : "login"}, ${write}${c.allowRecordings ? ", recordings ON" : ""}${c.allowLogs ? ", logs ON" : ""}`;
  };
  const target =
    config.profiles && config.profiles.length > 1
      ? `${config.profiles.length} PBXs: ${config.profiles.map((c) => `${c.name} ${c.baseUrl} (${describe(c)})`).join("; ")}`
      : `${config.baseUrl} (${describe(config)})`;

  // Asked once at start-up: which module tools to offer. An unreachable PBX only means no module tools.
  // A PBX that answers slowly does not hold up the start: its module tools are added when it answers.
  const detection = await startModuleDetection(config);
  const modules = detection.found;
  if (detection.late) console.error(`${SERVER_NAME}: the PBX has not answered the module check yet; module tools will be added when it does`);
  const extras =
    (modules.size ? `, modules: ${[...modules].join(",")}` : "") +
    (config.toolsets ? `, tool groups: ${[...config.toolsets].join(",")}` : "");

  if (httpPort) {
    const token = process.env.MCP_HTTP_TOKEN?.trim() ?? "";
    if (token.length < 24) fatal("MCP_HTTP_TOKEN must be set (at least 24 characters) when MCP_HTTP_PORT is used.");
    const port = Number(httpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) fatal(`MCP_HTTP_PORT is not a valid port: ${httpPort}`);
    const host = process.env.MCP_HTTP_HOST?.trim() || "127.0.0.1";
    startHttp(config, { port, host, token }, modules);
    // Every HTTP request builds its server from this set, so later requests get the tools.
    void detection.late?.then((found) => {
      for (const id of found) modules.add(id);
      if (found.size) console.error(`${SERVER_NAME}: module tools added: ${[...found].join(",")}`);
    });
    console.error(`${SERVER_NAME} ${SERVER_VERSION} listening on http://${host}:${port}/mcp for ${target}${extras}`);
    return;
  }

  const server = createServer(config, createClient(config), undefined, modules);
  await server.connect(new StdioServerTransport());
  void detection.late?.then((found) => {
    const added = server.registerDetectedModules(found);
    if (added.length) console.error(`${SERVER_NAME}: module tools added: ${added.join(",")}`);
  }).catch((err: unknown) => {
    console.error(`${SERVER_NAME}: could not add module tools: ${err instanceof Error ? err.message : String(err)}`);
  });
  console.error(`${SERVER_NAME} ${SERVER_VERSION} connected to ${target}${extras}`);
}

main().catch((err) => fatal((err as Error).stack ?? String(err)));
