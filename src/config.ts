import { readFileSync } from "node:fs";

/**
 * Runtime configuration, read from environment variables.
 *
 * Authentication: either MIKOPBX_API_KEY (recommended: a key created in
 * MikoPBX under System -> API keys with only the paths you need), or
 * MIKOPBX_LOGIN + MIKOPBX_PASSWORD (web admin account, JWT login).
 */

/** Areas that write tools are grouped in; each can be enabled on its own. */
export const WRITE_AREAS = ["employees", "queues", "routes", "schedule", "security"] as const;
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
export function parseWriteAreas(value: string | undefined): Set<WriteArea> {
  const raw = (value ?? "").trim().toLowerCase();
  if (FALSE_VALUES.has(raw)) return new Set();
  if (TRUE_VALUES.has(raw)) return new Set(WRITE_AREAS);
  const areas = new Set<WriteArea>();
  for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
    if (!(WRITE_AREAS as readonly string[]).includes(part)) {
      throw new ConfigError(
        `MIKOPBX_ENABLE_WRITE: unknown area "${part}". Use true, false, or a list of: ${WRITE_AREAS.join(", ")}.`,
      );
    }
    areas.add(part as WriteArea);
  }
  return areas;
}

function positiveInt(value: string | undefined, fallback: number, min = 1): number {
  const n = Number(value ?? fallback);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const rawUrl = env.MIKOPBX_URL?.trim();
  if (!rawUrl) {
    throw new ConfigError("MIKOPBX_URL is not set. Example: MIKOPBX_URL=https://pbx.example.com");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ConfigError(`MIKOPBX_URL is not a valid URL: ${rawUrl}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ConfigError("MIKOPBX_URL must start with https:// or http://");
  }

  const apiKey = env.MIKOPBX_API_KEY?.trim() || undefined;
  const login = env.MIKOPBX_LOGIN?.trim() || undefined;
  const password = env.MIKOPBX_PASSWORD || undefined;
  const owlTurnToken = env.MIKOPBX_OWL_TURN_TOKEN?.trim() || undefined;
  if (owlTurnToken && !/^owl_t_[A-Za-z0-9_-]{16,}$/.test(owlTurnToken)) {
    throw new ConfigError("MIKOPBX_OWL_TURN_TOKEN is not a turn token of the Owl module.");
  }
  if (!owlTurnToken && !apiKey && !(login && password)) {
    throw new ConfigError("Set MIKOPBX_API_KEY (recommended) or both MIKOPBX_LOGIN and MIKOPBX_PASSWORD.");
  }

  let caCert: string | undefined;
  if (env.MIKOPBX_CA_CERT?.trim()) {
    try {
      caCert = readFileSync(env.MIKOPBX_CA_CERT.trim(), "utf8");
    } catch (err) {
      throw new ConfigError(`Cannot read MIKOPBX_CA_CERT file: ${(err as Error).message}`);
    }
  }

  const tlsSpkiSha256 = env.MIKOPBX_TLS_SPKI_SHA256?.trim().toLowerCase() || undefined;
  if (tlsSpkiSha256 && !/^sha256:[0-9a-f]{64}$/.test(tlsSpkiSha256)) {
    throw new ConfigError("MIKOPBX_TLS_SPKI_SHA256 must look like sha256:<64 hex digits>.");
  }
  if (tlsSpkiSha256 && url.protocol !== "https:") {
    throw new ConfigError("MIKOPBX_TLS_SPKI_SHA256 needs an https:// MIKOPBX_URL.");
  }

  return {
    baseUrl: url.origin + url.pathname.replace(/\/+$/, ""),
    apiKey,
    login,
    password,
    // In Owl mode changes go through the station's approval flow only.
    writeAreas: owlTurnToken ? new Set() : parseWriteAreas(env.MIKOPBX_ENABLE_WRITE),
    allowRecordings: flag(env.MIKOPBX_ALLOW_RECORDINGS),
    allowLogs: flag(env.MIKOPBX_ALLOW_LOGS),
    insecureTls: flag(env.MIKOPBX_INSECURE_TLS),
    caCert,
    tlsSpkiSha256,
    owlTurnToken,
    timeoutMs: positiveInt(env.MIKOPBX_TIMEOUT_MS, 30000),
    maxResponseChars: positiveInt(env.MIKOPBX_MAX_RESPONSE_CHARS, 60000, 2000),
    auditLog: env.MIKOPBX_AUDIT_LOG?.trim() || undefined,
  };
}
