import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSmartMemoryClient,
  createTimeoutFetch,
  SMARTMEMORY_REQUEST_TIMEOUT_MS,
} from "../../src/smartmemory/sdk.js";

const FULL = {
  SMARTMEMORY_API_URL: "http://127.0.0.1:1/",
  SMARTMEMORY_API_KEY: "test-key-value",
  SMARTMEMORY_WORKSPACE_ID: "ws-test",
};

describe("createSmartMemoryClient", () => {
  it("note 1: all three settings set returns a real SDK client with the workspace set", async () => {
    const client = await createSmartMemoryClient({ env: FULL });
    expect(client).toBeDefined();
    expect(typeof client!.memories.search).toBe("function");
    expect(typeof client!.policy.recordEnforcementEvent).toBe("function");
    expect((client as any).auth.tokenManager.getWorkspaceId()).toBe("ws-test");
  });

  for (const missing of Object.keys(FULL)) {
    it(`note 2: ${missing} unset returns nothing and never loads the SDK module`, async () => {
      const importSdk = vi.fn();
      const env: Record<string, string | undefined> = { ...FULL, [missing]: undefined };
      expect(await createSmartMemoryClient({ env, importSdk })).toBeUndefined();
      expect(importSdk).not.toHaveBeenCalled();
    });
  }

  it("note 2: a blank setting counts as unset", async () => {
    const importSdk = vi.fn();
    expect(await createSmartMemoryClient({ env: { ...FULL, SMARTMEMORY_API_KEY: "  " }, importSdk })).toBeUndefined();
    expect(importSdk).not.toHaveBeenCalled();
  });

  it("note 2: with the settings unset, the SDK module is not in the module graph at all", async () => {
    vi.resetModules();
    const loaded = vi.fn();
    vi.doMock("@smartmemory/sdk-js/core", () => {
      loaded();
      return { SmartMemoryClient: class {} };
    });
    const mod = await import("../../src/smartmemory/sdk.js");
    expect(await mod.createSmartMemoryClient({ env: {} })).toBeUndefined();
    expect(loaded).not.toHaveBeenCalled();
    vi.doUnmock("@smartmemory/sdk-js/core");
  });
});

describe("factory fetchFn timeout", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => { server ? (server.closeAllConnections(), server.close(() => resolve())) : resolve(); server = undefined; }));

  it("is 5 s like the hand-written callers", () => {
    expect(SMARTMEMORY_REQUEST_TIMEOUT_MS).toBe(5_000);
  });

  it("note 3: a request that outlives 5 s aborts (stub server that never answers)", async () => {
    server = createServer(() => { /* never respond */ });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const started = Date.now();
    await expect(createTimeoutFetch()(`http://127.0.0.1:${port}/x`)).rejects.toThrow();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(4_900);
    expect(elapsed).toBeLessThan(8_000);
  }, 15_000);

  it("a caller's own signal still aborts at once", async () => {
    const ac = new AbortController();
    const baseFetch = (_u: string, init: { signal: AbortSignal }) =>
      new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    const p = createTimeoutFetch(5_000, baseFetch as any)("http://x", { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toThrow("aborted");
  });
});
