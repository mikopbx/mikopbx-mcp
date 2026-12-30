import { readFileSync, statSync } from "node:fs";
import { MODULE_IDS, type ModuleId } from "./modules.js";
import { TOOLSETS, type Toolset } from "./toolsets.js";

/**
 * Runtime configuration, read from environment variables.
 *
 * Authentication: either MIKOPBX_API_KEY (recommended: a key created in
 * MikoPBX under System -> API keys with only the paths you need), or
 * MIKOPBX_LOGIN + MIKOPBX_PASSWORD (web admin account, JWT login).
 *
 * Several PBXs: MIKOPBX_PROFILES names a JSON file that lists them; every
 * tool then takes a "pbx" argument. See loadProfiles below.
 */

/** Areas that write tools are grouped in; each can be enabled on its own. */
export const WRITE_AREAS = ["employees", "queues", "routes", "schedule", "security", "providers"] as const;
export type WriteArea = (typeof WRITE_AREAS)[number];

export interface Config {
  /** Base URL of the PBX web interface, e.g. https://pbx.example.com */
  baseUrl: string;
  apiKey?: string;
  login?: string;
  password?: string;
  /** Write areas whose tools are registered. Empty: read-only server. */
  writeAreas: ReadonlySet<WriteArea>;
  /** Register get_call_recording (links to call recordings are personal data). */
  allowRecordings: boolean;
  /** Register list_pbx_logs and read_pbx_log (logs hold numbers, addresses and SIP messages). */
  allowLogs: boolean;
  /** Skip TLS certificate verification (self-signed PBX certificate). */
  insecureTls: boolean;
  /** PEM bundle to trust in addition to the system CAs. */
  caCert?: string;
  /** "sha256:<hex>" of the certificate's public key: checked instead of the CA chain. */
  tlsSpkiSha256?: string;
  /** Owl mode (src/owl.ts): token of one chat turn of ModuleOwlAgent. */
  owlTurnToken?: string;
  timeoutMs: number;
  /** Largest tool response, in characters; longer lists are cut. */
  maxResponseChars: number;
  /** Append every change made by a write tool to this file (JSON lines). */
  auditLog?: string;
  /** Tool groups to register (MIKOPBX_TOOLSETS). Unset: all of them. */
  toolsets?: ReadonlySet<Toolset>;
  /**
   * Tools for MikoPBX modules (MIKOPBX_MODULES): "auto" registers those of the
   * modules found on the PBX at start-up, a list registers exactly those.
   */
  modules?: "auto" | readonly ModuleId[];
  /** Name of this PBX in MIKOPBX_PROFILES. */
  name?: string;
  /** Every PBX from MIKOPBX_PROFILES, the default one first. Unset: one PBX from MIKOPBX_URL. */
  profiles?: readonly Config[];
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on", "all"]);
const FALSE_VALUES = new Set(["", "0", "false", "no", "off", "none"]);

function flag(value: string | undefined): boolean {
  return value !== undefined && TRUE_VALUES.has(value.trim().toLowerCase());
}

export class ConfigError extends Error {}

/**
 * MIKOPBX_ENABLE_WRITE: "true"/"all" enables every area, a comma list such as
 * "queues,routes" enables only those, "false" or unset keeps the server read-only.
 */
export function parseWriteAreas(value: string | undefined, source = "MIKOPBX_ENABLE_WRITE"): Set<WriteArea> {
  const raw = (value ?? "").trim().toLowerCase();
  if (FALSE_VALUES.has(raw)) return new Set();
  if (TRUE_VALUES.has(raw)) return new Set(WRITE_AREAS);
  const areas = new Set<WriteArea>();
  for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
    if (!(WRITE_AREAS as readonly string[]).includes(part)) {
      throw new ConfigError(`${source}: unknown area "${part}". Use true, false, or a list of: ${WRITE_AREAS.join(", ")}.`);
    }
    areas.add(part as WriteArea);
  }
  return areas;
}

/** MIKOPBX_TOOLSETS: a comma list of tool groups; unset or "all" registers every group. */
export function parseToolsets(value: string | undefined): Set<Toolset> | undefined {
  const raw = (value ?? "").trim().toLowerCase();
  if (raw === "" || TRUE_VALUES.has(raw)) return undefined;
  const sets = new Set<Toolset>();
  for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
    if (!(TOOLSETS as readonly string[]).includes(part)) {
      throw new ConfigError(`MIKOPBX_TOOLSETS: unknown tool group "${part}". Use all, or a list of: ${TOOLSETS.join(", ")}.`);
    }
    sets.add(part as Toolset);
  }
  return sets;
}

/** MIKOPBX_MODULES: auto (default), none, all, or a comma list of module ids. */
export function parseModules(value: string | undefined): "auto" | ModuleId[] {
  const raw = (value ?? "").trim().toLowerCase();
  if (raw === "" || raw === "auto") return "auto";
  if (FALSE_VALUES.has(raw)) return [];
  if (TRUE_VALUES.has(raw)) return [...MODULE_IDS];
  const ids = new Set<ModuleId>();
  for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
    if (!(MODULE_IDS as readonly string[]).includes(part)) {
      throw new ConfigError(`MIKOPBX_MODULES: unknown module "${part}". Use auto, none, all, or a list of: ${MODULE_IDS.join(", ")}.`);
    }
    ids.add(part as ModuleId);
  }
  return [...ids];
}

function positiveInt(value: string | number | undefined, fallback: number, min = 1): number {
  const n = Number(value ?? fallback);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

/** Connection settings of one PBX before validation; `source` names where they came from in error messages. */
interface RawPbx {
  source: string;
  url?: string;
  apiKey?: string;
  login?: string;
  password?: string;
  caCertFile?: string;
  tlsSpkiSha256?: string;
  /** Owl mode: the turn token stands in for an API key. */
  owlTurnToken?: string;
}

function connection(raw: RawPbx): Pick<Config, "baseUrl" | "apiKey" | "login" | "password" | "caCert" | "tlsSpkiSha256"> {
  const urlName = raw.source === "env" ? "MIKOPBX_URL" : `${raw.source}: url`;
  const rawUrl = raw.url?.trim();
  if (!rawUrl) {
    throw new ConfigError(`${urlName} is not set. Example: ${raw.source === "env" ? "MIKOPBX_URL=" : ""}https://pbx.example.com`);
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ConfigError(`${urlName} is not a valid URL: ${rawUrl}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ConfigError(`${urlName} must start with https:// or http://`);
  }

  const apiKey = raw.apiKey?.trim() || undefined;
  const login = raw.login?.trim() || undefined;
  const password = raw.password || undefined;
  // Owl mode signs in with the turn token instead.
  if (!raw.owlTurnToken && !apiKey && !(login && password)) {
    throw new ConfigError(
      raw.source === "env"
        ? "Set MIKOPBX_API_KEY (recommended) or both MIKOPBX_LOGIN and MIKOPBX_PASSWORD."
        : `${raw.source}: set api_key (recommended) or both login and password.`,
    );
  }

  let caCert: string | undefined;
  if (raw.caCertFile?.trim()) {
    try {
      caCert = readFileSync(raw.caCertFile.trim(), "utf8");
    } catch (err) {
      throw new ConfigError(
        `Cannot read ${raw.source === "env" ? "MIKOPBX_CA_CERT" : `${raw.source}: ca_cert`} file: ${(err as Error).message}`,
      );
    }
  }
  const spkiName = raw.source === "env" ? "MIKOPBX_TLS_SPKI_SHA256" : `${raw.source}: tls_spki_sha256`;
  const tlsSpkiSha256 = raw.tlsSpkiSha256?.trim().toLowerCase() || undefined;
  if (tlsSpkiSha256 && !/^sha256:[0-9a-f]{64}$/.test(tlsSpkiSha256)) {
    throw new ConfigError(`${spkiName} must look like sha256:<64 hex digits>.`);
  }
  if (tlsSpkiSha256 && url.protocol !== "https:") {
    throw new ConfigError(`${spkiName} needs an https:// ${raw.source === "env" ? "MIKOPBX_URL" : "url"}.`);
  }
  return { baseUrl: url.origin + url.pathname.replace(/\/+$/, ""), apiKey, login, password, caCert, tlsSpkiSha256 };
}

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const PROFILE_KEYS = new Set([
  "url",
  "api_key",
  "login",
  "password",
  "insecure_tls",
  "ca_cert",
  "tls_spki_sha256",
  "enable_write",
  "allow_recordings",
  "allow_logs",
  "timeout_ms",
]);

function profileFlag(value: unknown, fallback: boolean, where: string): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return flag(value);
  throw new ConfigError(`${where} must be true or false.`);
}

function str(value: unknown, where: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ConfigError(`${where} must be a string.`);
  return value;
}

/**
 * MIKOPBX_PROFILES: a JSON file with several PBXs.
 *
 *   { "default": "office",
 *     "pbx": { "office":    { "url": "https://pbx.example.com", "api_key": "..." },
 *              "warehouse": { "url": "https://10.0.0.5", "api_key": "...", "insecure_tls": true,
 *                             "enable_write": "queues", "allow_recordings": false } } }
 *
 * enable_write, allow_recordings, allow_logs, insecure_tls and timeout_ms default
 * to the MIKOPBX_* variables of the same meaning. The default PBX comes first.
 */
export function loadProfiles(file: string, shared: Omit<Config, "baseUrl" | "apiKey" | "login" | "password" | "caCert" | "tlsSpkiSha256">): Config[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError(`Cannot read MIKOPBX_PROFILES file ${file}: ${(err as Error).message}`);
  }
  const root = parsed as { default?: unknown; pbx?: unknown };
  if (!root || typeof root !== "object" || !root.pbx || typeof root.pbx !== "object" || Array.isArray(root.pbx)) {
    throw new ConfigError(`MIKOPBX_PROFILES: ${file} must look like {"pbx": {"name": {"url": "...", "api_key": "..."}}}.`);
  }
  const entries = Object.entries(root.pbx as Record<string, unknown>);
  if (!entries.length) throw new ConfigError(`MIKOPBX_PROFILES: ${file} lists no PBX.`);

  const configs = entries.map(([name, value]) => {
    const where = `MIKOPBX_PROFILES pbx "${name}"`;
    if (!PROFILE_NAME.test(name)) {
      throw new ConfigError(`${where}: a name is 1-32 letters, digits, "-" or "_", starting with a letter or digit.`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConfigError(`${where} must be an object.`);
    const p = value as Record<string, unknown>;
    const unknown = Object.keys(p).filter((k) => !PROFILE_KEYS.has(k));
    if (unknown.length) {
      throw new ConfigError(`${where}: unknown setting ${unknown.join(", ")}. Known: ${[...PROFILE_KEYS].join(", ")}.`);
    }
    const write = p.enable_write;
    const writeText =
      write === undefined || write === null
        ? undefined
        : Array.isArray(write)
          ? write.join(",")
          : typeof write === "boolean" || typeof write === "string"
            ? String(write)
            : undefined;
    if (write !== undefined && write !== null && writeText === undefined) {
      throw new ConfigError(`${where}: enable_write must be true, false, or a list of areas.`);
    }
    return {
      ...shared,
      ...connection({
        source: where,
        url: str(p.url, `${where}: url`),
        apiKey: str(p.api_key, `${where}: api_key`),
        login: str(p.login, `${where}: login`),
        password: str(p.password, `${where}: password`),
        caCertFile: str(p.ca_cert, `${where}: ca_cert`),
        tlsSpkiSha256: str(p.tls_spki_sha256, `${where}: tls_spki_sha256`),
      }),
      name,
      writeAreas: writeText === undefined ? shared.writeAreas : parseWriteAreas(writeText, `${where}: enable_write`),
      allowRecordings: profileFlag(p.allow_recordings, shared.allowRecordings, `${where}: allow_recordings`),
      allowLogs: profileFlag(p.allow_logs, shared.allowLogs, `${where}: allow_logs`),
      insecureTls: profileFlag(p.insecure_tls, shared.insecureTls, `${where}: insecure_tls`),
      timeoutMs: positiveInt(p.timeout_ms as number | undefined, shared.timeoutMs),
    } satisfies Config;
  });

  const lower = new Set<string>();
  for (const c of configs) {
    const key = c.name.toLowerCase();
    if (lower.has(key)) throw new ConfigError(`MIKOPBX_PROFILES: PBX name "${c.name}" is used twice (names differ only by case).`);
    lower.add(key);
  }
  if (root.default !== undefined) {
    const index = configs.findIndex((c) => c.name === root.default);
    if (index < 0) {
      throw new ConfigError(`MIKOPBX_PROFILES: default "${String(root.default)}" is not one of: ${configs.map((c) => c.name).join(", ")}.`);
    }
    configs.unshift(...configs.splice(index, 1));
  }
  return configs;
}

/** True when other users of this machine can read the file (it holds API keys). */
export function readableByOthers(file: string): boolean {
  if (process.platform === "win32") return false;
  try {
    return (statSync(file).mode & 0o077) !== 0;
  } catch {
    return false;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const owlTurnToken = env.MIKOPBX_OWL_TURN_TOKEN?.trim() || undefined;
  if (owlTurnToken && !/^owl_t_[A-Za-z0-9_-]{16,}$/.test(owlTurnToken)) {
    throw new ConfigError("MIKOPBX_OWL_TURN_TOKEN is not a turn token of the Owl module.");
  }
  const shared = {
    // In Owl mode changes go through the station's approval flow only.
    writeAreas: owlTurnToken ? new Set<WriteArea>() : parseWriteAreas(env.MIKOPBX_ENABLE_WRITE),
    allowRecordings: flag(env.MIKOPBX_ALLOW_RECORDINGS),
    allowLogs: flag(env.MIKOPBX_ALLOW_LOGS),
    insecureTls: flag(env.MIKOPBX_INSECURE_TLS),
    timeoutMs: positiveInt(env.MIKOPBX_TIMEOUT_MS, 30000),
    maxResponseChars: positiveInt(env.MIKOPBX_MAX_RESPONSE_CHARS, 60000, 2000),
    auditLog: env.MIKOPBX_AUDIT_LOG?.trim() || undefined,
    toolsets: parseToolsets(env.MIKOPBX_TOOLSETS),
    modules: parseModules(env.MIKOPBX_MODULES),
  };

  const profilesFile = env.MIKOPBX_PROFILES?.trim();
  if (profilesFile) {
    if (env.MIKOPBX_URL?.trim()) {
      throw new ConfigError("Set either MIKOPBX_URL (one PBX) or MIKOPBX_PROFILES (several), not both.");
    }
    if (owlTurnToken) throw new ConfigError("Owl mode (MIKOPBX_OWL_TURN_TOKEN) works with one PBX: unset MIKOPBX_PROFILES.");
    const profiles = loadProfiles(profilesFile, shared);
    return { ...profiles[0]!, profiles };
  }

  return {
    ...shared,
    ...connection({
      source: "env",
      url: env.MIKOPBX_URL,
      apiKey: env.MIKOPBX_API_KEY,
      login: env.MIKOPBX_LOGIN,
      password: env.MIKOPBX_PASSWORD,
      caCertFile: env.MIKOPBX_CA_CERT,
      tlsSpkiSha256: env.MIKOPBX_TLS_SPKI_SHA256,
      owlTurnToken,
    }),
    owlTurnToken,
  };
}
