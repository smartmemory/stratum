/** What the MCP tools say about a foreground Devin run that the person's switch let start without protection. */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentRunOptions } from "../../src/connectors/runner.js";
import { StratumEngine } from "../../src/engine/engine.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { createToolDispatcher, type McpDependencies } from "../../src/mcp/server.js";
import { testModels } from "../helpers/models.js";
import { protectedWorld, type ProtectedWorld } from "../helpers/protected-world.js";

vi.mock("node:os", async original => (await import("../helpers/account-home.js")).withAccountHome(original));

const FACT = { status: "off", reason: "devin-allowed-in-user-config" };
const RESULT = { text: "done", usage: {}, telemetry: { model: "m", durationMs: 1 }, writeProtection: FACT };
type CleanUp = (fn: () => void) => void;

/** A dispatcher whose Devin run is `run`, in a world where the person allowed Devin. */
function setUp(cleanUp: CleanUp, run: (options: AgentRunOptions) => Promise<unknown>, more: McpDependencies = {}) {
  const world = protectedWorld(cleanUp);
  world.userConfig("[protectedRoots]\nallowDevin = true\n");
  // The server looks at its own environment, as it does for a real call.
  vi.stubEnv("STRATUM_PROTECTED_ROOTS", world.env.STRATUM_PROTECTED_ROOTS);
  cleanUp(() => { vi.unstubAllEnvs(); });
  mkdirSync(world.registry);
  const dispatcher = createToolDispatcher({ foregroundRegistryRoot: world.registry, runAgent: run as never, ...more });
  const id = randomUUID();
  const start = (extra: object = {}) => dispatcher.call("stratum_agent_run", { agent: "devin", model: testModels.devinMedium, prompt: "work", cwd: world.copy, cancellationId: id, ...extra });
  return { world, id, dispatcher, start, cancel: () => dispatcher.call("stratum_cancel_agent_run", { runId: id }) };
}
const stopped = ({ signal }: AgentRunOptions) => new Promise((_done, refuse) => {
  const stop = (): void => refuse(Object.assign(new Error("stopped"), { writeProtection: FACT }));
  if (signal!.aborted) stop();
  signal!.addEventListener("abort", stop, { once: true });
});
const failureOf = (call: Promise<unknown>) => call.then(() => { throw new Error("it succeeded"); }, (error: unknown) => error);

it("a cancel says it while the run is on and after it is over", async ({ onTestFinished }) => {
  const on = setUp(onTestFinished, stopped);
  const call = failureOf(on.start());
  expect(await on.cancel()).toEqual({ status: "cancelled", runId: on.id, writeProtection: FACT });
  expect(await call).toMatchObject({ data: { code: "agent_run_failed", writeProtection: FACT } });
  expect(await on.cancel()).toEqual({ status: "cancelled", runId: on.id, writeProtection: FACT });

  const good = setUp(onTestFinished, async () => RESULT);
  await good.start();
  expect(await good.cancel()).toEqual({ status: "already_complete", runId: good.id, writeProtection: FACT });

  const bad = setUp(onTestFinished, async () => { throw Object.assign(new Error("broke"), { writeProtection: FACT }); });
  await failureOf(bad.start());
  expect(await bad.cancel()).toEqual({ status: "already_error", runId: bad.id, writeProtection: FACT });
});

it("a cancel that gives up waiting says it", async ({ onTestFinished }) => {
  let end = (): void => {};
  const deaf = setUp(onTestFinished, () => new Promise(done => { end = () => done(RESULT); }), { cancellationTimeoutMs: 20 });
  const call = deaf.start();
  await vi.waitFor(async () => { expect(await failureOf(deaf.cancel())).toMatchObject({ data: { code: "CANCELLATION_TEARDOWN_TIMEOUT", writeProtection: FACT } }); });
  end();
  await call;
});

it("a run whose list entry fails says it: the flow was cancelled meanwhile, or the entry could not be written", async ({ onTestFinished }) => {
  const flow = { version: 1, contracts: { Result: { value: "string" } }, flows: { entry: "main", main: { input: {}, output: { from: "${build.output}", contract: "Result" },
    steps: [{ id: "build", do: "build", out: "Result" }] } } };
  const cases: Array<[string, (world: ProtectedWorld, engine: StratumEngine, runId: string) => unknown]> = [
    ["flow_not_running", (_world, engine, runId) => engine.flowCancel(runId, "raced")],
    ["EACCES", world => { chmodSync(join(world.registry, readdirSync(world.registry)[0]!), 0o500); }],
  ];
  for (const [code, disturb] of cases) {
    const root = protectedWorld(onTestFinished).root;
    const engine = new StratumEngine({ stateRoot: join(root, "state"), evaluator: createEvaluator() });
    const { runId } = await engine.plan(flow, {}) as { runId: string };
    const subject = setUp(onTestFinished, async options => {
      await disturb(subject.world, engine, runId);
      const child = spawn("/bin/sleep", ["20"], { detached: true, stdio: "ignore" });
      onTestFinished(() => { child.kill("SIGKILL"); });
      options.onSpawn!(child.pid!);
      return stopped(options);
    }, { engine });
    const error = await failureOf(subject.start({ flow: { runId } }));
    for (const name of readdirSync(subject.world.registry)) chmodSync(join(subject.world.registry, name), 0o700);
    expect(error).toMatchObject({ data: { code, writeProtection: FACT } });
  }
});

it("a refusal before the start says nothing about protection, because no run was started", async ({ onTestFinished }) => {
  const run = vi.fn();
  const subject = setUp(onTestFinished, run);
  const error = await failureOf(subject.start({ flow: { runId: "00000000-0000-4000-8000-000000000000" } }));
  expect(error).toMatchObject({ data: { code: "flow_not_running" } });
  expect(JSON.stringify((error as { data: unknown }).data)).not.toContain("writeProtection");
  expect(run).not.toHaveBeenCalled();
});

it("a poll that breaks says it, and does not claim that the run failed", async ({ onTestFinished }) => {
  const subject = setUp(onTestFinished, async () => RESULT, { pollBackgroundRun: async () => { throw Object.assign(new Error("unreadable"), { writeProtection: FACT }); } });
  expect(await failureOf(subject.dispatcher.call("stratum_agent_poll", { runId: "abcdefabcdef" }))).toMatchObject({ message: "unreadable", data: { writeProtection: FACT } });
});
