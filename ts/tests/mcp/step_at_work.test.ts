import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { runAgent } from "../../src/connectors/runner.js";
import { groupState } from "../../src/connectors/process_group.js";
import { procStartTime } from "../../src/connectors/proc_identity.js";
import { StratumEngine } from "../../src/engine/engine.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { createToolDispatcher, type ToolDispatcher } from "../../src/mcp/server.js";

// A step is never handed out while an agent of an earlier try is still at work on it.
const roots: string[] = [];
const groups: number[] = [];
afterEach(async () => {
  for (const pid of groups.splice(0)) endGroup(pid);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const twoSteps = {
  version: 1,
  contracts: { Result: { value: "string" } },
  flows: { entry: "main", main: {
    input: { name: "string" },
    output: { from: "${ship.output}", contract: "Result" },
    steps: [{ id: "build", do: "build ${input.name}", out: "Result" }, { id: "ship", after: ["build"], do: "ship", out: "Result" }],
  } },
};

function endGroup(pid: number): void {
  try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
}

/** A real process group; with `leaderGone` only a child of the ended leader is left in it. */
async function group(leaderGone: boolean): Promise<{ childPid: number; procStartTime: string }> {
  const idle = "setInterval(() => {}, 1000)";
  const leader = leaderGone
    ? `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}], { stdio: "ignore" }).unref(); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`
    : idle;
  const child = spawn(process.execPath, ["-e", leader], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
  const childPid = child.pid!;
  groups.push(childPid);
  const start = (await procStartTime(childPid))!;
  if (leaderGone) {
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.stdin!.end();
    await ended;
  }
  return { childPid, procStartTime: start };
}

async function harness(agent: () => Promise<unknown> = async () => ({ text: "done", usage: { tokens: 0 }, telemetry: { durationMs: 1, model: "fixture" } })) {
  const stateRoot = await mkdtemp(join(tmpdir(), "stratum-at-work-state-"));
  const registryRoot = await mkdtemp(join(tmpdir(), "stratum-at-work-reg-"));
  roots.push(stateRoot, registryRoot);
  const run = vi.fn(agent);
  const dispatcher = createToolDispatcher({
    engine: new StratumEngine({ stateRoot, evaluator: createEvaluator() }),
    foregroundRegistryRoot: registryRoot,
    runAgent: run as unknown as typeof runAgent,
  });
  const planned = await dispatcher.call("stratum_plan", { spec: twoSteps, input: { name: "Ada" } });
  const runId = planned.runId as string;
  return {
    run, runId,
    token: (planned.ready as Array<{ dispatchToken: string }>)[0]!.dispatchToken,
    call: (tool: Parameters<ToolDispatcher["call"]>[0], request: Record<string, unknown>) => dispatcher.call(tool, request),
    start: (stepId: string) => dispatcher.call("stratum_agent_run", { agent: "codex", prompt: "p", cwd: process.cwd(), cancellationId: randomUUID(), flow: { runId, stepId } }),
    events: async () => (JSON.parse(await readFile(join(stateRoot, `${runId}.json`), "utf8")) as { events: Array<{ kind?: string; type?: string }> }).events,
    record: async (meta: Record<string, unknown>) => {
      await mkdir(join(registryRoot, "abcdefabcdef"));
      await writeFile(join(registryRoot, "abcdefabcdef", "meta.json"), JSON.stringify({
        runId: "abcdefabcdef", foreground: true, state: "running", agent: "codex", cancellationId: "c", serverPid: 999999999,
        flow: { runId, stepId: "build" }, cwd: "/", createdAt: "x", ...meta,
      }));
    },
  };
}

async function refusal(call: Promise<unknown>): Promise<McpError> {
  const error = await call.then(() => undefined, (failure: unknown) => failure);
  expect(error).toBeInstanceOf(McpError);
  return error as McpError;
}

describe("a step whose earlier agent still works", () => {
  it("is not handed out by resume or started again after a crash, until that agent is gone", async () => {
    const subject = await harness();
    const left = await group(true);
    await subject.record({ groups: [left] });
    const before = await subject.events();

    const resumed = await refusal(subject.call("stratum_resume", { runId: subject.runId }));
    expect(resumed.data).toMatchObject({ code: "STEP_AT_WORK", runId: subject.runId, stepId: "build" });
    expect(resumed.message).toMatch(/still at work.*Wait a moment.*stop the build.*restart the computer/su);
    expect(await subject.events()).toEqual(before);

    expect((await refusal(subject.start("build"))).data).toMatchObject({ code: "STEP_AT_WORK", stepId: "build" });
    expect(subject.run).not.toHaveBeenCalled();

    endGroup(left.childPid);
    await vi.waitFor(() => expect(groupState(left.childPid)).toBe("gone"), { timeout: 5_000 });
    expect(await subject.call("stratum_resume", { runId: subject.runId })).toMatchObject({ status: "ready" });
    await subject.start("build");
    expect(subject.run).toHaveBeenCalledTimes(1);
  });

  it("does not hold back another step, or the agents this server itself has at work", async () => {
    const subject = await harness();
    const left = await group(false);
    await subject.record({ groups: [left], serverPid: process.pid });
    expect(await subject.call("stratum_resume", { runId: subject.runId })).toMatchObject({ status: "ready" });
    await subject.start("build");

    const other = await harness();
    await other.record({ groups: [left] });
    await other.call("stratum_step_done", { runId: other.runId, stepId: "build", result: { output: { value: "v" } }, dispatchToken: other.token });
    await other.start("ship");
    expect(other.run).toHaveBeenCalledTimes(1);
  });

  it("is not started again in the same server while an agent that could not be stopped lives on", async () => {
    const left = await group(false);
    let stuck = true;
    const subject = await harness(async (...args: unknown[]) => {
      if (!stuck) return { text: "done", usage: { tokens: 0 }, telemetry: { durationMs: 1, model: "fixture" } };
      (args[0] as { onSpawn?: (pid: number) => void }).onSpawn?.(left.childPid);
      throw Object.assign(new Error("the agent did not stop"), { code: "CANCELLATION_TEARDOWN_TIMEOUT" });
    });
    await refusal(subject.start("build"));
    stuck = false;

    expect((await refusal(subject.start("build"))).data).toMatchObject({ code: "STEP_AT_WORK", stepId: "build" });
    expect((await refusal(subject.call("stratum_resume", { runId: subject.runId }))).data).toMatchObject({ code: "STEP_AT_WORK" });
    expect(subject.run).toHaveBeenCalledTimes(1);

    endGroup(left.childPid);
    await vi.waitFor(async () => { await subject.start("build"); }, { timeout: 5_000, interval: 100 });
  });

  it("is ended by a cancel when its own call could not stop it", async () => {
    const left = await group(false);
    const subject = await harness(async (...args: unknown[]) => {
      (args[0] as { onSpawn?: (pid: number) => void }).onSpawn?.(left.childPid);
      throw Object.assign(new Error("the agent did not stop"), { code: "CANCELLATION_TEARDOWN_TIMEOUT" });
    });
    await refusal(subject.start("build"));
    expect(await subject.call("stratum_flow_cancel", { runId: subject.runId })).toMatchObject({ status: "cancelled", agents: { signalled: 1, reaped: 1, unsettled: 0 } });
    expect(groupState(left.childPid)).toBe("gone");
  });
});
