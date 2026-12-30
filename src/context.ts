import { AsyncLocalStorage } from "node:async_hooks";
import type { Config } from "./config.js";

/**
 * The PBX a tool call is addressed to, when the server knows several
 * (MIKOPBX_PROFILES). With one PBX nothing is stored and the helpers fall
 * back to the server's only configuration.
 */
export interface PbxContext {
  name: string;
  config: Config;
}

const storage = new AsyncLocalStorage<PbxContext>();

export function runWithPbx<T>(context: PbxContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentPbx(): PbxContext | undefined {
  return storage.getStore();
}

/** Configuration of the PBX this call is for. */
export function activeConfig(fallback: Config): Config {
  return storage.getStore()?.config ?? fallback;
}
