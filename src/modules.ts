import { MikoPbxClient, MikoPbxError } from "./client.js";
import type { Config } from "./config.js";

/**
 * MikoPBX modules whose data this server can read. A module adds its own
 * REST resources under /pbxcore/api/v3/module-<name>/ while it is installed
 * and enabled; without it the PBX answers 404 for those paths.
 */
export const MODULE_IDS = ["stt", "supervisor", "voice-agent"] as const;
export type ModuleId = (typeof MODULE_IDS)[number];

export interface ModuleVariant {
  /** Name of the module in the MikoPBX marketplace. */
  module: string;
  /** Path prefix under /pbxcore/api/v3. */
  prefix: string;
}

export interface ModuleInfo {
  id: ModuleId;
  title: string;
  /** What the module lets the assistant answer; shown when it is not installed. */
  gives: string;
  /** Module editions with the same API, the preferred one first. */
  variants: ModuleVariant[];
  /** Resources the API key must read, relative to the prefix; the first one is used as the probe. */
  resources: string[];
  /** Cheap query for the probe. */
  probeQuery: Record<string, string | number>;
  tools: string[];
}

export const MODULES: Record<ModuleId, ModuleInfo> = {
  stt: {
    id: "stt",
    title: "Speech to text (call transcripts)",
    gives: "Transcripts and summaries of recorded calls: what a customer and an employee talked about, search in what was said.",
    variants: [{ module: "ModuleLocalSpeechToText", prefix: "/module-local-speech-to-text" }],
    resources: ["/call-transcripts"],
    probeQuery: { limit: 1 },
    tools: ["find_call_transcripts", "get_call_transcript"],
  },
  supervisor: {
    id: "supervisor",
    title: "AI Supervisor (call quality scoring)",
    gives: "A quality score, risk and summary for every call, per employee and per day: which calls went badly and why.",
    variants: [
      { module: "ModuleAISupervisor", prefix: "/module-ai-supervisor" },
      { module: "ModuleCloudAISupervisor", prefix: "/module-cloud-ai-supervisor" },
    ],
    resources: ["/calls", "/dashboard"],
    probeQuery: { limit: 1, period: "1d" },
    tools: ["list_scored_calls", "get_call_evaluation", "get_quality_dashboard"],
  },
  "voice-agent": {
    id: "voice-agent",
    title: "Voice Agent (AI receptionist)",
    gives: "Conversations of the AI voice agent with callers: what it could not resolve, transfers and the callbacks it promised.",
    variants: [{ module: "ModuleVoiceAgent", prefix: "/module-voice-agent" }],
    resources: ["/calls", "/callbacks"],
    probeQuery: { limit: 1 },
    tools: ["list_voice_agent_calls", "get_voice_agent_call", "list_voice_agent_callbacks"],
  },
};

/** API path of a module resource as it is named in MikoPBX -> System -> API keys. */
export function modulePermissionPath(variant: ModuleVariant, resource: string): string {
  return `/api/v3${variant.prefix}${resource}`;
}

export type ModuleState =
  /** The module answered. */
  | "available"
  /** The PBX has no such path: the module is not installed or is switched off. */
  | "not_installed"
  /** The key may not read the path; a restricted key gets this for a missing module too. */
  | "no_access"
  | "error";

export interface ModuleProbe {
  id: ModuleId;
  state: ModuleState;
  /** The edition that answered, when available. */
  variant?: ModuleVariant;
  error?: string;
}

/** Profiles at the same address may grant access to different module editions. */
const variantsByProfile = new WeakMap<Config, Map<ModuleId, ModuleVariant>>();

export function knownVariant(config: Config, id: ModuleId): ModuleVariant | undefined {
  return variantsByProfile.get(config)?.get(id);
}

/** Ask one PBX whether a module answers. Never throws. */
export async function probeModule(client: MikoPbxClient, config: Config, id: ModuleId): Promise<ModuleProbe> {
  const info = MODULES[id];
  let denied = false;
  let failure: string | undefined;
  for (const variant of info.variants) {
    try {
      await client.get(variant.prefix + info.resources[0]!, info.probeQuery);
      let cache = variantsByProfile.get(config);
      if (!cache) {
        cache = new Map();
        variantsByProfile.set(config, cache);
      }
      cache.set(id, variant);
      return { id, state: "available", variant };
    } catch (err) {
      const status = err instanceof MikoPbxError ? err.status : 0;
      if (status === 401 || status === 403) denied = true;
      else if (status !== 404) failure = (err as Error).message;
    }
  }
  variantsByProfile.get(config)?.delete(id);
  if (denied) return { id, state: "no_access" };
  if (failure) return { id, state: "error", error: failure };
  return { id, state: "not_installed" };
}

export function probeModules(client: MikoPbxClient, config: Config, ids: readonly ModuleId[] = MODULE_IDS): Promise<ModuleProbe[]> {
  return Promise.all(ids.map((id) => probeModule(client, config, id)));
}

/**
 * Per-request timeout of the discovery. The first request with an API key can
 * take half a minute on a PBX with many keys, so it is longer than the wait
 * below: the discovery goes on while the server already answers.
 */
const DETECT_TIMEOUT_MS = 60_000;
/** How long start-up waits for the discovery before serving without module tools. */
const DETECT_WAIT_MS = 5000;

/**
 * Modules to register tools for. MIKOPBX_MODULES as a list is taken as is;
 * "auto" asks every configured PBX and keeps the modules that answered on at
 * least one. A PBX that cannot be reached contributes nothing.
 */
export async function detectModules(
  config: Config,
  makeClient: (cfg: Config) => MikoPbxClient = (cfg) => new MikoPbxClient(cfg),
): Promise<Set<ModuleId>> {
  if (config.toolsets && !config.toolsets.has("modules")) return new Set();
  if (config.modules !== undefined && config.modules !== "auto") return new Set(config.modules);
  const found = new Set<ModuleId>();
  await Promise.all(
    (config.profiles && config.profiles.length > 1 ? config.profiles : [config]).map(async (cfg) => {
      const client = makeClient({ ...cfg, timeoutMs: Math.max(cfg.timeoutMs, DETECT_TIMEOUT_MS) });
      try {
        await client.get("/system:ping");
      } catch (err) {
        // Not reachable: do not spend a timeout on every module as well.
        if (!(err instanceof MikoPbxError) || err.status === 0) return;
      }
      for (const probe of await probeModules(client, cfg)) {
        if (probe.state === "available") found.add(probe.id);
      }
    }),
  );
  return found;
}

export interface ModuleDetection {
  /** Modules found before the wait ran out; the set to start the server with. */
  found: Set<ModuleId>;
  /** Set when the PBX had not answered in time: resolves with everything found once it does. */
  late?: Promise<Set<ModuleId>>;
}

/**
 * Start the discovery and wait for it a few seconds only, so a slow PBX does
 * not hold up the MCP handshake. When it is slower, the server starts without
 * module tools and the caller registers them when `late` resolves.
 */
export async function startModuleDetection(
  config: Config,
  waitMs = DETECT_WAIT_MS,
  makeClient?: (cfg: Config) => MikoPbxClient,
): Promise<ModuleDetection> {
  const detection = detectModules(config, makeClient).catch(() => new Set<ModuleId>());
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
  });
  const found = await Promise.race([detection, waited]);
  clearTimeout(timer);
  return found ? { found } : { found: new Set(), late: detection };
}
