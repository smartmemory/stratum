import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentForegroundRoot,
  cancelFlowAgents,
  createForegroundRun,
  flowAgentAlive,
  killAndReapGroup,
  reapFlowAgents,
  recordForegroundGroup,
  settleForegroundRun,
  signalFlowAgents,
  type ForegroundRunMeta,
} from "../../src/connectors/foreground_registry.js";
import { killGroup } from "../../src/connectors/process_group.js";
import { procStartTime } from "../../src/connectors/proc_identity.js";

const roots: string[] = [];
const strays: number[] = [];
afterEach(async () => {
  for (const pid of strays.splice(0)) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }).catch(() => undefined)));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "stratum-fg-registry-"));
  roots.push(root);
  return root;
}

/** A detached group leader whose child also ignores SIGTERM — the same shape as
 *  tests/connectors/cancellation.test.ts:13-23, which is the only honest way to exercise the
 *  grace/escalate/reap ladder against a real process group. */
function writerScript(path: string, stubborn = true): string {
  const handler = stubborn ? "process.on('SIGTERM',()=>{});" : "";
  const child = `const fs = require('node:fs'); ${handler} setInterval(()=>fs.appendFileSync(${JSON.stringify(path)}, 'child\\n'), 10)`;
  return `const {spawn}=require('node:child_process'); const fs=require('node:fs'); ${handler} spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'inherit'}); setInterval(()=>fs.appendFileSync(${JSON.stringify(path)},'parent\\n'),10)`;
}

async function waitForDescendant(path: string): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if ((await readFile(path, "utf8").catch(() => "")).includes("child")) return;
    await delay(10);
  }
  throw new Error("descendant writer never started");
}

/** Spawns a real group-leading writer and returns its pid plus recorded start time. */
async function startGroup(root: string, stubborn = true): Promise<{ pid: number; startTime: string; path: string }> {
  const path = join(root, `writes-${Math.random().toString(16).slice(2)}`);
  const child = spawn(process.execPath, ["-e", writerScript(path, stubborn)], { detached: true, stdio: "ignore" });
  const pid = child.pid!;
  strays.push(pid);
  child.unref();
  await waitForDescendant(path);
  const startTime = await procStartTime(pid);
  expect(startTime).toBeDefined();
  return { pid, startTime: startTime!, path };
}

function baseMeta(flowRunId: string, overrides: Partial<ForegroundRunMeta> = {}): Omit<ForegroundRunMeta, "runId"> {
  return {
    foreground: true,
    state: "starting",
    agent: "codex",
    cancellationId: "11111111-1111-4111-8111-111111111111",
    serverPid: process.pid,
    flow: { runId: flowRunId },
    cwd: process.cwd(),
    createdAt: new Date().toISOString(),
    groups: [],
    ...overrides,
  } as Omit<ForegroundRunMeta, "runId">;
}

/** A pid that is provably gone: spawned, exited, and reaped by this process. */
async function departedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const pid = child.pid!;
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await delay(20);
  return pid;
}

async function selfIdentity(): Promise<string> {
  const value = await procStartTime(process.pid);
  expect(value).toBeDefined();
  return value!;
}

async function readMeta(root: string, id: string): Promise<ForegroundRunMeta> {
  return JSON.parse(await readFile(join(root, id, "meta.json"), "utf8")) as ForegroundRunMeta;
}

async function writeMeta(root: string, id: string, meta: Omit<ForegroundRunMeta, "runId">): Promise<void> {
  await mkdir(join(root, id), { recursive: true, mode: 0o700 });
  await writeFile(join(root, id, "meta.json"), JSON.stringify({ ...meta, runId: id }, null, 2), { mode: 0o600 });
}

describe("STRAT-FLOW-CANCEL-FG foreground registry lifecycle", () => {
  it("T-S02-1: writes and stamps the meta through all three states", async () => {
    const root = await tempRoot();
    const id = await createForegroundRun(baseMeta("flow-1"), { registryRoot: root });
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(await readMeta(root, id)).toMatchObject({ runId: id, foreground: true, state: "starting", groups: [], flow: { runId: "flow-1" } });

    const group = await recordForegroundGroup(id, process.pid, { registryRoot: root });
    expect(group.childPid).toBe(process.pid);
    expect(group.procStartTime).toBeDefined();
    const running = await readMeta(root, id);
    expect(running.state).toBe("running");
    expect(running.groups).toHaveLength(1);
    expect(running.groups[0]!.procStartTime).toBe(group.procStartTime);

    await settleForegroundRun(id, { registryRoot: root });
    const settled = await readMeta(root, id);
    expect(settled.state).toBe("settled");
    expect(settled.settledAt).toEqual(expect.any(String));
  });

  it("T-S02-10: every function honours registryRoot, and STRATUM_AGENT_FG_ROOT is the fallback", async () => {
    const explicit = await tempRoot();
    const fallback = await tempRoot();
    const previous = process.env.STRATUM_AGENT_FG_ROOT;
    process.env.STRATUM_AGENT_FG_ROOT = fallback;
    try {
      expect(agentForegroundRoot()).not.toBe(fallback);
      const viaOption = await createForegroundRun(baseMeta("flow-opt"), { registryRoot: explicit });
      const viaEnv = await createForegroundRun(baseMeta("flow-env"));
      await recordForegroundGroup(viaEnv, process.pid);
      await settleForegroundRun(viaEnv);
      expect((await readMeta(fallback, viaEnv)).state).toBe("settled");
      expect((await readMeta(explicit, viaOption)).state).toBe("starting");
      // The sweep resolves the same way: an explicit root sees only its own entries.
      expect(await cancelFlowAgents("flow-env", { timeoutMs: 200, graceMs: 0, registryRoot: explicit }))
        .toMatchObject({ signalled: 0, alreadySettled: 0, unsettled: 0 });
      expect(await cancelFlowAgents("flow-env", { timeoutMs: 200, graceMs: 0 }))
        .toMatchObject({ alreadySettled: 1 });
    } finally {
      if (previous === undefined) delete process.env.STRATUM_AGENT_FG_ROOT;
      else process.env.STRATUM_AGENT_FG_ROOT = previous;
    }
  });
});

describe("STRAT-FLOW-CANCEL-FG cross-process kill", () => {
  it("T-S02-2: signals and reaps a real group recorded by another process", async () => {
    const root = await tempRoot();
    const { pid, startTime, path } = await startGroup(root, false);
    await writeMeta(root, "aaaaaaaaaaaa", baseMeta("flow-kill", { state: "running", groups: [{ childPid: pid, procStartTime: startTime }] }));

    const signalled = await signalFlowAgents("flow-kill", { registryRoot: root });
    const summary = await reapFlowAgents("flow-kill", signalled, { registryRoot: root, timeoutMs: 8000, graceMs: 50 });
    expect(summary).toMatchObject({ signalled: 1, reaped: 1, unreachable: 0, alreadySettled: 0, unresolved: 0 });

    const stopped = await readFile(path, "utf8");
    await delay(120);
    expect(await readFile(path, "utf8")).toBe(stopped);
  }, 20_000);

  it("T-S02-3: a stubborn group that outlives the deadline is not reported reaped", async () => {
    const root = await tempRoot();
    const { pid, startTime } = await startGroup(root, true);
    await writeMeta(root, "bbbbbbbbbbbb", baseMeta("flow-slow", { state: "running", groups: [{ childPid: pid, procStartTime: startTime }] }));

    const summary = await cancelFlowAgents("flow-slow", { registryRoot: root, timeoutMs: 2000, graceMs: 10_000 });
    expect(summary.signalled).toBe(1);
    expect(summary.reaped).toBeLessThan(summary.signalled);
    expect(summary.unsettled).toBe(1);
  }, 20_000);

  it("T-S02-4: an identity mismatch is unreachable, not killed", async () => {
    const root = await tempRoot();
    const { pid, path } = await startGroup(root, false);
    await writeMeta(root, "cccccccccccc", baseMeta("flow-mismatch", { state: "running", groups: [{ childPid: pid, procStartTime: "0.0" }] }));

    const summary = await cancelFlowAgents("flow-mismatch", { registryRoot: root, timeoutMs: 300, graceMs: 0 });
    expect(summary).toMatchObject({ signalled: 0, reaped: 0, unreachable: 1 });
    // The four gates are load-bearing: the live process was never touched.
    const before = await readFile(path, "utf8");
    await vi.waitFor(async () => { expect((await readFile(path, "utf8")).length).toBeGreaterThan(before.length); }, { timeout: 10_000, interval: 25 });
  }, 20_000);

  it("T-S02-4b: killAndReapGroup with no recorded identity signals nothing", async () => {
    const root = await tempRoot();
    const { pid, path } = await startGroup(root, false);
    expect(await killAndReapGroup(pid, { timeoutMs: 200, graceMs: 0 })).toBe("unreachable");
    const before = await readFile(path, "utf8");
    await vi.waitFor(async () => { expect((await readFile(path, "utf8")).length).toBeGreaterThan(before.length); }, { timeout: 10_000, interval: 25 });
  }, 20_000);

  it("T-S02-5: a stamped record is skipped", async () => {
    const root = await tempRoot();
    await writeMeta(root, "dddddddddddd", baseMeta("flow-done", { state: "settled", settledAt: new Date().toISOString(), groups: [{ childPid: 1, procStartTime: "0.0" }] }));
    expect(await cancelFlowAgents("flow-done", { registryRoot: root, timeoutMs: 200, graceMs: 0 }))
      .toEqual({ signalled: 0, reaped: 0, gone: 0, unreachable: 0, alreadySettled: 1, unresolved: 0, unsettled: 0, unreaped: 0 });
  });

  it("T-S02-6: a record for a different flow is not touched", async () => {
    const root = await tempRoot();
    const { pid, startTime, path } = await startGroup(root, false);
    await writeMeta(root, "eeeeeeeeeeee", baseMeta("flow-other", { state: "running", groups: [{ childPid: pid, procStartTime: startTime }] }));
    expect(await cancelFlowAgents("flow-target", { registryRoot: root, timeoutMs: 200, graceMs: 0 }))
      .toEqual({ signalled: 0, reaped: 0, gone: 0, unreachable: 0, alreadySettled: 0, unresolved: 0, unsettled: 0, unreaped: 0 });
    const before = await readFile(path, "utf8");
    await vi.waitFor(async () => { expect((await readFile(path, "utf8")).length).toBeGreaterThan(before.length); }, { timeout: 10_000, interval: 25 });
  }, 20_000);
});

describe("STRAT-FLOW-CANCEL-FG rescan accounting", () => {
  it("T-S02-0d: the rescan catches a starting → running transition", async () => {
    const root = await tempRoot();
    const { pid, startTime } = await startGroup(root, false);
    const departed = await departedPid();
    const id = await createForegroundRun(baseMeta("flow-late"), { registryRoot: root });
    // The sweep starts against an entry with NO pid: a registry read once, at the top, would
    // report it unresolved and move on while the agent it names is still spawning.
    const sweep = cancelFlowAgents("flow-late", { registryRoot: root, timeoutMs: 8000, graceMs: 50 });
    await delay(60);
    await writeMeta(root, id, baseMeta("flow-late", {
      state: "running",
      serverPid: departed,
      serverProcStartTime: "0.0",
      groups: [{ childPid: pid, procStartTime: startTime }],
    }));
    const summary = await sweep;
    expect(summary).toMatchObject({ signalled: 1, reaped: 1, unresolved: 0, unsettled: 0 });
  }, 20_000);

  it("T-S02-0e: a starting entry that never gets a pid is unresolved", async () => {
    const root = await tempRoot();
    await createForegroundRun(baseMeta("flow-stuck"), { registryRoot: root });
    const summary = await cancelFlowAgents("flow-stuck", { registryRoot: root, timeoutMs: 200, graceMs: 0 });
    expect(summary).toMatchObject({ unresolved: 1, unsettled: 1, signalled: 0 });
  });

  it("T-S02-0f: no double counting across at least three passes", async () => {
    const root = await tempRoot();
    const { pid, startTime } = await startGroup(root, true);
    await writeMeta(root, "ffffffffffff", baseMeta("flow-passes", { state: "running", groups: [{ childPid: pid, procStartTime: startTime }] }));
    const signalled = await signalFlowAgents("flow-passes", { registryRoot: root });
    // Force several passes: the group survives SIGTERM until the escalation fires.
    const summary = await reapFlowAgents("flow-passes", signalled, { registryRoot: root, timeoutMs: 8000, graceMs: 120 });
    expect(summary.signalled).toBe(1);
    expect(summary.reaped).toBe(1);
    expect(summary.unreachable).toBe(0);
  }, 20_000);

  it("T-S02-0g: ESRCH is reaped, a recycled pid is unreachable", async () => {
    const root = await tempRoot();
    const dying = await startGroup(root, false);
    const live = await startGroup(root, false);
    await writeMeta(root, "0000aaaa0000", baseMeta("flow-split", { state: "running", groups: [{ childPid: dying.pid, procStartTime: dying.startTime }] }));
    await writeMeta(root, "0000bbbb0000", baseMeta("flow-split", { state: "running", groups: [{ childPid: live.pid, procStartTime: "0.0" }] }));

    const summary = await cancelFlowAgents("flow-split", { registryRoot: root, timeoutMs: 8000, graceMs: 30 });
    expect(summary.reaped).toBe(1);
    expect(summary.unreachable).toBe(1);
    expect(summary.signalled).toBe(1);
  }, 20_000);

  it("T-S02-0h: a reaped-but-unsettled entry with a live owner does not settle", async () => {
    const root = await tempRoot();
    const { pid, startTime } = await startGroup(root, false);
    await writeMeta(root, "1111aaaa1111", baseMeta("flow-live-owner", {
      state: "running",
      serverPid: process.pid,
      serverProcStartTime: await selfIdentity(),
      groups: [{ childPid: pid, procStartTime: startTime }],
    }));
    const summary = await cancelFlowAgents("flow-live-owner", { registryRoot: root, timeoutMs: 3000, graceMs: 30 });
    expect(summary.reaped).toBe(1);
    expect(summary.unsettled).toBe(1);
    expect((await readMeta(root, "1111aaaa1111")).state).toBe("running");
  }, 20_000);

  it("T-S02-0i: the dead-owner exception settles when the owner is provably gone", async () => {
    const root = await tempRoot();
    const { pid, startTime } = await startGroup(root, false);
    const departed = await departedPid();
    await writeMeta(root, "2222aaaa2222", baseMeta("flow-dead-owner", {
      state: "running",
      serverPid: departed,
      serverProcStartTime: "0.0",
      groups: [{ childPid: pid, procStartTime: startTime }],
    }));
    const summary = await cancelFlowAgents("flow-dead-owner", { registryRoot: root, timeoutMs: 5000, graceMs: 30 });
    expect(summary).toMatchObject({ signalled: 1, reaped: 1, unsettled: 0, unresolved: 0 });
    expect((await readMeta(root, "2222aaaa2222")).state).toBe("settled");
  }, 20_000);

  it.each([["alive"], ["unknown"]] as const)(
    "T-S02-0i2: an owner probed %s never triggers the dead-owner exception",
    async (verdict) => {
      const root = await tempRoot();
      const { pid, startTime } = await startGroup(root, false);
      await writeMeta(root, "3333aaaa3333", baseMeta("flow-recycled", {
        state: "running",
        serverPid: 999_999,
        serverProcStartTime: "0.0",
        groups: [{ childPid: pid, procStartTime: startTime }],
      }));
      // R4-3: only a POSITIVE "dead" finding licenses reclaiming another process's record.
      // An EPERM probe reads as `unknown`, and reclaiming on it would stamp a live
      // dispatcher's entry settled the moment its owner ran as another user.
      const summary = await cancelFlowAgents("flow-recycled", {
        registryRoot: root, timeoutMs: 2000, graceMs: 30, identity: async () => verdict,
      });
      expect(summary.reaped).toBe(1);
      expect(summary.unsettled).toBe(1);
      expect((await readMeta(root, "3333aaaa3333")).state).toBe("running");
    },
    20_000,
  );

  it("T-S02-0i3: an entry without serverProcStartTime is never eligible for the exception", async () => {
    const root = await tempRoot();
    const { pid, startTime } = await startGroup(root, false);
    await writeMeta(root, "4444aaaa4444", baseMeta("flow-no-token", {
      state: "running",
      serverPid: 999_999,
      groups: [{ childPid: pid, procStartTime: startTime }],
    }));
    const summary = await cancelFlowAgents("flow-no-token", { registryRoot: root, timeoutMs: 2000, graceMs: 30 });
    expect(summary.unsettled).toBe(1);
    expect((await readMeta(root, "4444aaaa4444")).state).toBe("running");
  }, 20_000);

  it("T-S02-0j: a two-group entry settles only when both pids are resolved", async () => {
    const root = await tempRoot();
    const first = await startGroup(root, false);
    const second = await startGroup(root, true);
    const departed = await departedPid();
    await writeMeta(root, "5555aaaa5555", baseMeta("flow-two", {
      state: "running",
      serverPid: departed,
      serverProcStartTime: "0.0",
      groups: [
        { childPid: first.pid, procStartTime: first.startTime },
        { childPid: second.pid, procStartTime: second.startTime },
      ],
    }));
    // One sweep, carried across two reap phases. A deadline shorter than the stubborn child's
    // escalation: one pid resolves, one does not, so the entry must NOT be stamped settled.
    const signalled = await signalFlowAgents("flow-two", { registryRoot: root });
    const partial = await reapFlowAgents("flow-two", signalled, { registryRoot: root, timeoutMs: 250, graceMs: 10_000 });
    expect(partial.signalled).toBe(2);
    expect(partial.reaped).toBe(1);
    expect(partial.unsettled).toBe(1);
    expect((await readMeta(root, "5555aaaa5555")).state).toBe("running");

    const complete = await reapFlowAgents("flow-two", signalled, { registryRoot: root, timeoutMs: 8000, graceMs: 0 });
    expect(complete.reaped).toBe(2);
    expect(complete.unsettled).toBe(0);
    expect((await readMeta(root, "5555aaaa5555")).state).toBe("settled");
  }, 30_000);

  it("reports a write failure rather than swallowing it", async () => {
    const root = await tempRoot();
    const id = await createForegroundRun(baseMeta("flow-ro"), { registryRoot: root });
    await chmod(join(root, id), 0o500);
    try {
      await expect(recordForegroundGroup(id, process.pid, { registryRoot: root })).rejects.toThrow();
    } finally {
      await chmod(join(root, id), 0o700);
    }
  });
});

describe("STRAT-FLOW-CANCEL-FG signal gating", () => {
  it("T-S02-11: a group already gone before SIGTERM is `gone`, not unreachable, and resolves the entry", async () => {
    const root = await tempRoot();
    const departed = await departedPid();
    const owner = await departedPid();
    await writeMeta(root, "aaaa1111aaaa", baseMeta("flow-already-gone", {
      state: "running",
      serverPid: owner,
      serverProcStartTime: "0.0",
      groups: [{ childPid: departed, procStartTime: "0.0" }],
    }));
    const summary = await cancelFlowAgents("flow-already-gone", { registryRoot: root, timeoutMs: 2000, graceMs: 0 });
    // The agent exited on its own a moment before the cancel arrived. That is the outcome the
    // cancel wanted, so nothing about it may block an acknowledgement.
    expect(summary).toMatchObject({ signalled: 0, reaped: 0, gone: 1, unreachable: 0, unreaped: 0, unresolved: 0, unsettled: 0 });
    expect((await readMeta(root, "aaaa1111aaaa")).state).toBe("settled");
  }, 20_000);

  it("T-S02-12: an identity that goes stale during the grace window is never SIGKILLed", async () => {
    const root = await tempRoot();
    const { pid, startTime } = await startGroup(root);
    const signals: Array<{ pid: number; signal: string }> = [];
    let termed = false;
    await writeMeta(root, "bbbb2222bbbb", baseMeta("flow-flip", {
      state: "running",
      serverPid: process.pid,
      serverProcStartTime: await selfIdentity(),
      groups: [{ childPid: pid, procStartTime: startTime }],
    }));
    const summary = await cancelFlowAgents("flow-flip", {
      registryRoot: root, timeoutMs: 2000, graceMs: 40,
      probes: {
        // The leader's pid is reissued to a different process during the grace window: the
        // recorded start time stops matching AFTER the SIGTERM and BEFORE the SIGKILL.
        startTime: async (probed) => probed === pid && termed ? "a-different-process" : startTime,
        kill: (killed, signal) => {
          signals.push({ pid: killed, signal });
          if (signal === "SIGTERM") termed = true;
          process.kill(-killed, signal);
        },
      },
    });
    expect(signals.filter((entry) => entry.signal === "SIGTERM")).toHaveLength(1);
    // The escalation gates are re-run immediately before the SIGKILL, so it is never sent.
    expect(signals.filter((entry) => entry.signal === "SIGKILL")).toEqual([]);
    expect(summary).toMatchObject({ signalled: 1, reaped: 0, unreachable: 1 });
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }, 20_000);

  it("T-S02-13: no group is signalled once the shared deadline has passed", async () => {
    const root = await tempRoot();
    const { pid, startTime } = await startGroup(root);
    const signals: string[] = [];
    await writeMeta(root, "cccc3333cccc", baseMeta("flow-expired", {
      state: "running",
      serverPid: process.pid,
      serverProcStartTime: await selfIdentity(),
      groups: [{ childPid: pid, procStartTime: startTime }],
    }));
    const summary = await cancelFlowAgents("flow-expired", {
      registryRoot: root,
      deadlineAt: Date.now() - 1,
      graceMs: 0,
      probes: { kill: (killed, signal) => { signals.push(signal); process.kill(-killed, signal); } },
    });
    // A SIGTERM sent past the deadline has no grace window left to run in and no reap pass left
    // to confirm it: the honest report is an unresolved group, not a signal nobody waits on.
    expect(signals).toEqual([]);
    expect(summary).toMatchObject({ signalled: 0, reaped: 0, gone: 0, unreaped: 1 });
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }, 20_000);

  it("T-S02-14: each group's grace is clocked from its OWN SIGTERM, not from the sweep's start", async () => {
    const root = await tempRoot();
    const { pid, startTime } = await startGroup(root);
    const sent: Array<{ signal: string; at: number }> = [];
    await writeMeta(root, "dddd4444dddd", baseMeta("flow-grace", {
      state: "running",
      serverPid: process.pid,
      serverProcStartTime: await selfIdentity(),
      groups: [{ childPid: pid, procStartTime: startTime }],
    }));
    await cancelFlowAgents("flow-grace", {
      registryRoot: root, timeoutMs: 8000, graceMs: 300,
      probes: {
        // A slow identity probe pushes the SIGTERM well past the sweep's own start. A grace
        // clocked from the sweep's start would then escalate almost immediately.
        startTime: async (probed) => { if (probed === pid) await delay(120); return startTime; },
        kill: (killed, signal) => { sent.push({ signal, at: Date.now() }); process.kill(-killed, signal); },
      },
    });
    const term = sent.find((entry) => entry.signal === "SIGTERM");
    const kill = sent.find((entry) => entry.signal === "SIGKILL");
    expect(term).toBeDefined();
    expect(kill).toBeDefined();
    expect(kill!.at - term!.at).toBeGreaterThanOrEqual(280);
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }, 20_000);

  it("F3: a non-finite deadlineAt is refused by every entry point instead of looping forever", async () => {
    const root = await tempRoot();
    // `Date.now() >= NaN` is false forever, so a NaN deadline did not shorten the teardown —
    // it removed it, and the reap loop that trusted it never ended.
    await expect(killAndReapGroup(1234, { registryRoot: root, deadlineAt: Number.NaN, startTime: "x" }))
      .rejects.toThrow(/deadlineAt/);
    await expect(signalFlowAgents("flow-nan", { registryRoot: root, deadlineAt: Number.NaN }))
      .rejects.toThrow(/deadlineAt/);
    await expect(reapFlowAgents("flow-nan", { entries: new Map() }, { registryRoot: root, deadlineAt: Number.NaN }))
      .rejects.toThrow(/deadlineAt/);
  });

  it("F6: a group that exits during the escalation's second identity check reads as reaped, not unreachable", async () => {
    const pid = 987654;
    let termed = false;
    let gone = false;
    let probesAfterTerm = 0;
    const signals: string[] = [];
    const outcome = await killAndReapGroup(pid, {
      startTime: "start-1",
      timeoutMs: 4000,
      graceMs: 10,
      probes: {
        // The second identity probe of the escalation is where the leader finally exits: the
        // start time can no longer be read (undefined, i.e. a "mismatch") while the group probe
        // now answers `gone`. That is a completed teardown, not an unreachable stranger.
        startTime: async () => {
          if (!termed) return "start-1";
          probesAfterTerm += 1;
          if (probesAfterTerm >= 2) { gone = true; return undefined; }
          return "start-1";
        },
        groupId: async () => pid,
        groupState: () => (gone ? "gone" : "alive"),
        kill: (_target, signal) => { signals.push(signal); if (signal === "SIGTERM") termed = true; },
      },
    });
    expect(signals).toEqual(["SIGTERM"]);
    expect(outcome).toBe("reaped");
  });

  it("F7: cancelFlowAgents spends ONE budget across both phases, so a slow signal pass does not double it", async () => {
    const root = await tempRoot();
    const pid = 876543;
    await writeMeta(root, "eeee5555eeee", baseMeta("flow-budget", {
      state: "running",
      serverPid: process.pid,
      serverProcStartTime: await selfIdentity(),
      groups: [{ childPid: pid, procStartTime: "start-1" }],
    }));
    const started = Date.now();
    const summary = await cancelFlowAgents("flow-budget", {
      registryRoot: root,
      timeoutMs: 600,
      // Long enough that no escalation ever fires: the reap simply polls a group that never
      // dies until the shared deadline answers for it.
      graceMs: 60_000,
      probes: {
        // Two slow identity probes: the signal pass alone eats ~400ms of the 600ms budget.
        startTime: async () => { await delay(200); return "start-1"; },
        groupId: async () => pid,
        groupState: () => "alive",
        kill: () => { /* the group is synthetic; nothing is really signalled */ },
      },
    });
    const elapsed = Date.now() - started;
    expect(summary).toMatchObject({ signalled: 1, reaped: 0 });
    // A reap that computed its own fresh deadline ran the total to ~1000ms.
    expect(elapsed).toBeLessThan(850);
  }, 20_000);
});

describe("a group whose leader is gone while its child still ends", () => {
  /** Ends ONLY the leader and returns once its pid is gone and the group still answers through the child. */
  async function endLeaderOnly(pid: number): Promise<void> {
    process.kill(pid, "SIGKILL");
    await vi.waitFor(async () => { expect(await procStartTime(pid)).toBeUndefined(); }, { timeout: 10_000, interval: 5 });
    expect(() => killGroup(pid, 0)).not.toThrow();
  }
  /** Real processes and real probes; only the kill is taken apart, so the state between the two deaths surely lasts. */
  function stagedKill(at: NodeJS.Signals, childEndsAfterMs?: number) {
    const signals: string[] = [];
    let leaderGone: Promise<void> | undefined;
    return {
      signals,
      probes: {
        kill: (pid: number, signal: NodeJS.Signals) => {
          signals.push(signal);
          if (signal !== at || leaderGone) return;
          leaderGone = endLeaderOnly(pid);
          if (childEndsAfterMs !== undefined) void leaderGone.then(() => delay(childEndsAfterMs)).then(() => process.kill(-pid, "SIGKILL"));
        },
        startTime: async (pid: number) => { await leaderGone; return procStartTime(pid); },
      },
    };
  }
  async function running(flow: string, id: string) {
    const root = await tempRoot();
    const group = await startGroup(root, true);
    await writeMeta(root, id, baseMeta(flow, { state: "running", groups: [{ childPid: group.pid, procStartTime: group.startTime }] }));
    return { root, ...group };
  }

  it("is reaped when the child ends after the SIGKILL", async () => {
    const { root } = await running("flow-lag", "aaaa6666aaaa");
    const { probes } = stagedKill("SIGKILL", 200);
    expect(await cancelFlowAgents("flow-lag", { registryRoot: root, timeoutMs: 3000, graceMs: 30, probes }))
      .toMatchObject({ signalled: 1, reaped: 1, unreachable: 0, unreaped: 0 });
  }, 20_000);

  it("is reaped when the leader follows the SIGTERM and the child ends past the grace", async () => {
    const { root } = await running("flow-term", "bbbb6666bbbb");
    const { probes } = stagedKill("SIGTERM", 200);
    expect(await cancelFlowAgents("flow-term", { registryRoot: root, timeoutMs: 3000, graceMs: 30, probes }))
      .toMatchObject({ signalled: 1, reaped: 1, unreachable: 0, unreaped: 0 });
  }, 20_000);

  it("is unreachable when the child never ends, and nothing more is signalled", async () => {
    const { root } = await running("flow-stays", "cccc6666cccc");
    const { probes, signals } = stagedKill("SIGTERM");
    expect(await cancelFlowAgents("flow-stays", { registryRoot: root, timeoutMs: 900, graceMs: 30, probes }))
      .toMatchObject({ signalled: 1, reaped: 0, unreachable: 1, unreaped: 0 });
    // Without the leader's identity the group is never signalled again.
    expect(signals).toEqual(["SIGTERM"]);
  }, 20_000);

  it("is gone, not unreachable, when it was ending by itself before any signal", async () => {
    const { root, pid } = await running("flow-self", "dddd6666dddd");
    await endLeaderOnly(pid);
    const signals: string[] = [];
    const sweep = cancelFlowAgents("flow-self", { registryRoot: root, timeoutMs: 3000, graceMs: 30, probes: { kill: (_pid, signal) => { signals.push(signal); } } });
    await delay(200);
    process.kill(-pid, "SIGKILL");
    expect(await sweep).toMatchObject({ signalled: 0, reaped: 0, gone: 1, unreachable: 0, unreaped: 0 });
    expect(signals).toEqual([]);
  }, 20_000);

  it("stays in the count when its entry settles while a child is still there", async () => {
    const { root, pid } = await running("flow-settles", "eeee6666eeee");
    await endLeaderOnly(pid);
    const signalled = await signalFlowAgents("flow-settles", { registryRoot: root });
    await settleForegroundRun("eeee6666eeee", { registryRoot: root });
    expect(await reapFlowAgents("flow-settles", signalled, { registryRoot: root, timeoutMs: 300, graceMs: 0 }))
      .toMatchObject({ signalled: 0, reaped: 0, gone: 0, unreachable: 1, unreaped: 0 });
  }, 20_000);

  it("reads the same through killAndReapGroup", async () => {
    const root = await tempRoot();
    const ending = await startGroup(root, true);
    expect(await killAndReapGroup(ending.pid, { startTime: ending.startTime, timeoutMs: 3000, graceMs: 30, probes: stagedKill("SIGKILL", 200).probes })).toBe("reaped");
    const early = await startGroup(root, true);
    expect(await killAndReapGroup(early.pid, { startTime: early.startTime, timeoutMs: 3000, graceMs: 30, probes: stagedKill("SIGTERM", 200).probes })).toBe("reaped");
    const staying = await startGroup(root, true);
    const { probes, signals } = stagedKill("SIGTERM");
    expect(await killAndReapGroup(staying.pid, { startTime: staying.startTime, timeoutMs: 900, graceMs: 30, probes })).toBe("unreachable");
    expect(signals).toEqual(["SIGTERM"]);
  }, 30_000);

  it("still counts as an agent at work, until the whole group is gone", async () => {
    const { root, pid } = await running("flow-left", "ffff6666ffff");
    await endLeaderOnly(pid);
    expect(await flowAgentAlive("flow-left", { registryRoot: root })).toBe(true);
    killGroup(pid, "SIGKILL");
    await vi.waitFor(async () => { expect(await flowAgentAlive("flow-left", { registryRoot: root })).toBe(false); }, { timeout: 10_000, interval: 50 });
  }, 20_000);

  it("counts as an agent at work without a recorded start moment too, and never as one when its pid is another's by now", async () => {
    const { root, pid, startTime } = await running("flow-old", "abab6666abab");
    const record = (group: { childPid: number; procStartTime?: string }) =>
      writeMeta(root, "abab6666abab", baseMeta("flow-old", { state: "running", groups: [group] }));
    await record({ childPid: pid, procStartTime: `${startTime}-earlier` });
    expect(await flowAgentAlive("flow-old", { registryRoot: root })).toBe(false);
    await endLeaderOnly(pid);
    await record({ childPid: pid });
    expect(await flowAgentAlive("flow-old", { registryRoot: root })).toBe(true);
  }, 20_000);
});
