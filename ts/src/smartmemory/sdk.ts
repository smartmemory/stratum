// STRAT-SM-SDK-DEP-1: the one lazy SmartMemory client factory (slice 1 of 3).
// No caller uses it yet; slices 2 and 3 move smartmemory_client.ts and
// smartmemory_egress.ts onto it.

import type { SmartMemoryClient } from "@smartmemory/sdk-js/core";

// ---------------------------------------------------------------- 1. types

export type SmartMemorySdkEnv = Readonly<Record<string, string | undefined>>;
type FetchFn = (input: any, init?: any) => Promise<any>;
type SdkModule = Pick<typeof import("@smartmemory/sdk-js/core"), "SmartMemoryClient">;

export interface SmartMemorySdkOptions {
  env?: SmartMemorySdkEnv;
  /** Test seam: the SDK loader. Called only when all three settings are set. */
  importSdk?: () => Promise<SdkModule>;
  /** Test seam: the underlying fetch. */
  baseFetch?: FetchFn;
  timeoutMs?: number;
}

// ---------------------------------------------------------------- 2. constants

/** Same 5 s as the hand-written callers (smartmemory_client.ts, smartmemory_egress.ts). */
export const SMARTMEMORY_REQUEST_TIMEOUT_MS = 5_000;
export const SMARTMEMORY_URL_VAR = "SMARTMEMORY_API_URL";
export const SMARTMEMORY_KEY_VAR = "SMARTMEMORY_API_KEY";
export const SMARTMEMORY_WORKSPACE_VAR = "SMARTMEMORY_WORKSPACE_ID";

// ---------------------------------------------------------------- 3. helpers

/** A fetch that aborts after `timeoutMs`; a caller's own signal still aborts it too. */
export function createTimeoutFetch(
  timeoutMs: number = SMARTMEMORY_REQUEST_TIMEOUT_MS,
  baseFetch: FetchFn = (input, init) => fetch(input, init),
): FetchFn {
  return (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return baseFetch(input, { ...init, signal });
  };
}

function setting(env: SmartMemorySdkEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

// ---------------------------------------------------------------- 4. public API

/**
 * Returns an SDK client when URL, key and workspace are all set, else undefined
 * (SmartMemory absent, Stratum runs normally). The SDK module is imported only
 * on the set path.
 */
export async function createSmartMemoryClient(
  options: SmartMemorySdkOptions = {},
): Promise<SmartMemoryClient | undefined> {
  const env = options.env ?? process.env;
  const url = setting(env, SMARTMEMORY_URL_VAR)?.replace(/\/+$/, "");
  const apiKey = setting(env, SMARTMEMORY_KEY_VAR);
  const workspaceId = setting(env, SMARTMEMORY_WORKSPACE_VAR);
  if (!url || !apiKey || !workspaceId) return undefined;

  const sdk = await (options.importSdk ?? (() => import("@smartmemory/sdk-js/core")))();
  const client = new sdk.SmartMemoryClient({
    apiKey,
    apiBaseUrl: url,
    storage: "memory",
    fetchFn: createTimeoutFetch(options.timeoutMs, options.baseFetch),
  });
  client.setWorkspaceId(workspaceId);
  return client;
}
