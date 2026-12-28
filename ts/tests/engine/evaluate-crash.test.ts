import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processGroupId, procStartTime } from "../../src/connectors/proc_identity.js";
import { killGroup } from "../../src/connectors/process_group.js";
import { StratumEngine } from "../../src/engine/engine.js";
import { createEvaluateRunner } from "../../src/engine/evaluate.js";
import { cancelFlow } from "../../src/engine/flow_cancel.js";
import type { PersistedRun } from "../../src/engine/state.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { createToolDispatcher } from "../../src/mcp/server.js";

/**
 * A command step at work when Stratum is killed. A real second process runs the plan and is
 * SIGKILLed mid-command; the engine under test then resumes the run from the same state folder.
 */
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what: string, check: () => unknown | Promise<unknown>, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await check()) return;
  throw new Error(`timed out waiting for ${what}`);
};

let base: string;
let project: string;
let state: string;
let host: ChildProcess | undefined;
/** Every command seen at work: the pid of its whole group and the start time of that group's first shell. */
const groups = new Map<number, string>();
const noted = new Set<number>();
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "stratum-crash-")));
  project = join(base, "project");
  state = join(base, "state");
  await mkdir(project);
});
afterEach(async () => {
  host?.kill("SIGKILL");
  // The shells around a command write their last files after it: the whole group is ended, and seen to end, before its folder goes.
  for (const [group, start] of groups) {
    if (await procStartTime(group) === start) try { killGroup(group, "SIGKILL"); } catch (error) { if (!isGone(error)) throw error; }
    await until(`command group ${group} to end`, async () => {
      try { killGroup(group, 0); } catch (error) { if (isGone(error)) return true; throw error; }
      return ![undefined, start].includes(await procStartTime(group)); // the pid is another process's by now
    });
  }
  groups.clear();
  noted.clear();
  await rm(base, { recursive: true, force: true });
});

const verdict = '{"status":"closed","children":[],"reason":"counted"}';
/** Every start leaves one line with its pid; the command then waits for the file `go`. */
const command = `echo $$ >> starts; while [ ! -f go ]; do sleep 0.05; done; printf '${verdict}'`;
const spec = (timeout_ms = 60_000, steps: unknown[] = []) => ({
  version: 1, contracts: { Check: { status: "string", children: "string[]", reason: "string" } },
  flows: { entry: "main", main: {
    input: {}, output: { from: "${check.output}", contract: "Check" },
    steps: [...steps, { id: "check", evaluate: { command, timeout_ms }, out: "Check" }],
  } },
});
const engine = (extra: Record<string, unknown> = {}) => new StratumEngine({
  stateRoot: state, evaluator: createEvaluator(), evaluateRunner: createEvaluateRunner(),
  connector: async () => { throw new Error("no agent here"); }, ...extra,
});
const starts = async () => existsSync(join(project, "starts"))
  ? (await readFile(join(project, "starts"), "utf8")).trim().split("\n").map(Number) : [];
const isGone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH";
/** Call it while the newest command is at work. `starts` holds the pid of the inner shell; its group is the whole command.
 *  Each pid is looked at once: later the same number may be another process. */
async function noteCommands(): Promise<void> {
  for (const pid of await starts()) {
    if (noted.has(pid)) continue;
    noted.add(pid);
    const group = await processGroupId(pid);
    const start = group === undefined ? undefined : await procStartTime(group);
    if (group !== undefined && start !== undefined) groups.set(group, start);
  }
}
const stored = async (runId: string) => JSON.parse(await readFile(join(state, `${runId}.json`), "utf8")) as PersistedRun;

/** Plan in a process of its own, kill it while the command is at work. */
async function killedMidCommand(flow = spec()): Promise<{ runId: string; pid: number }> {
  const file = join(base, "spec.json");
  await writeFile(file, JSON.stringify(flow));
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const script = join(base, "host.mjs");
  await writeFile(script, `
    import { readFile } from "node:fs/promises";
    import { register } from "node:module";
    register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(
    "export async function resolve(s,c,n){ if(s.startsWith('.')&&s.endsWith('.js')){ try { return await n(s.slice(0,-3)+'.ts',c); } catch {} } return n(s,c); }",
  )}`)});
    const { StratumEngine } = await import(${JSON.stringify(`${src}engine/engine.ts`)});
    const { createEvaluateRunner } = await import(${JSON.stringify(`${src}engine/evaluate.ts`)});
    const { createEvaluator } = await import(${JSON.stringify(`${src}eval/expr.ts`)});
    const engine = new StratumEngine({ stateRoot: ${JSON.stringify(state)}, evaluator: createEvaluator(), evaluateRunner: createEvaluateRunner() });
    await engine.plan(JSON.parse(await readFile(${JSON.stringify(file)}, "utf8")), {}, { workspaceRoot: ${JSON.stringify(project)} });
  `);
  let stderr = "";
  host = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", script], { stdio: ["ignore", "ignore", "pipe"] });
  host.stderr!.on("data", (chunk) => { stderr += String(chunk); });
  const gone = new Promise((resolve) => host!.once("exit", resolve));
  try { await until("the command to start", () => existsSync(join(project, "starts"))); } catch (error) { throw new Error(`${String(error)}\n${stderr}`); }
  await until("the pid line", () => existsSync(join(project, "starts")));
  await wait(100);
  host.kill("SIGKILL");
  await gone;
  const [pid] = await starts();
  await noteCommands();
  const runId = (await readdir(state)).find((name) => name.endsWith(".json"))!.slice(0, -5);
  return { runId, pid: pid! };
}

describe("a command step at work when Stratum was killed", () => {
  it("still at work: no second one beside it, its own result is taken", async () => {
    const { runId } = await killedMidCommand();
    const resumed = engine().resume(runId);
    await wait(700);
    expect(await starts()).toHaveLength(1);
    await writeFile(join(project, "go"), "");
    expect(await resumed).toMatchObject({ status: "completed", output: JSON.parse(verdict) });
    expect(await starts()).toHaveLength(1);
    const run = await stored(runId);
    expect(run.steps.check!.attempts).toMatchObject([{ attempt: 1, result: JSON.parse(verdict) }]);
    expect(run.commands).toBeUndefined();
    expect(run.events.some((event) => event.type === "command_interrupted")).toBe(false);
  }, 60_000);

  it("ended while nobody watched: its result is taken, it does not run again", async () => {
    const { runId, pid } = await killedMidCommand();
    await writeFile(join(project, "go"), "");
    await until("the command to end", () => { try { process.kill(pid, 0); return false; } catch { return true; } });
    expect(await engine().resume(runId)).toMatchObject({ status: "completed", output: JSON.parse(verdict) });
    expect(await starts()).toHaveLength(1);
  }, 60_000);

  it("gone without a result: the first attempt is stored as interrupted, with an event, before a second begins", async () => {
    const { runId } = await killedMidCommand();
    const record = Object.values((await stored(runId)).commands ?? {})[0];
    process.kill(-(record?.pid ?? (await starts())[0]!), "SIGKILL");
    const resumed = engine().resume(runId);
    await until("the second start", async () => (await starts()).length === 2);
    await noteCommands();
    await until("both lines", () => true);
    await wait(100);
    expect(await starts()).toHaveLength(2);
    const during = await stored(runId);
    expect(during.steps.check!.attempts).toMatchObject([{ attempt: 1, failure: { attempt: 1, reason: expect.stringContaining("interrupted") } }]);
    expect(during.events.at(-1)).toMatchObject({ type: "command_interrupted", stepId: "check", detail: { attempt: 1 } });
    await writeFile(join(project, "go"), "");
    expect(await resumed).toMatchObject({ status: "completed" });
    expect((await stored(runId)).steps.check!.attempts).toMatchObject([{ attempt: 1 }, { attempt: 2, result: JSON.parse(verdict) }]);
  }, 60_000);

  it("cannot be told: nothing is started and the message says what to do", async () => {
    const { runId } = await killedMidCommand();
    const blind = engine({ lockOptions: { identity: async (pid: number) => { try { process.kill(pid, 0); return "unknown"; } catch { return "dead"; } } } });
    await expect(blind.resume(runId)).rejects.toThrow(/may still be at work .*process \d+.*Nothing was started.*resume the run/su);
    expect(await starts()).toHaveLength(1);
    expect((await stored(runId)).status).toBe("running");
  }, 60_000);

  it("past its time limit: it is ended and the step says so", async () => {
    const { runId, pid } = await killedMidCommand(spec(1500));
    await wait(1500);
    expect(await engine().resume(runId)).toMatchObject({ status: "failed", failure: { reason: expect.stringContaining("timed out") } });
    await until("the command to end", () => { try { process.kill(pid, 0); return false; } catch { return true; } });
    expect(await starts()).toHaveLength(1);
  }, 60_000);

  it("a cancelled run does not leave the earlier command at work", async () => {
    const { runId, pid } = await killedMidCommand();
    expect(await engine().flowCancel(runId)).toMatchObject({ status: "cancelled" });
    await until("the command to end", () => { try { process.kill(pid, 0); return false; } catch { return true; } });
    expect(await starts()).toHaveLength(1);
  }, 60_000);

  it("a cancel is confirmed only once everything the command started has ended, and asks again each time", async () => {
    const { runId, pid } = await killedMidCommand();
    const group = Object.values((await stored(runId)).commands!)[0]!.pid;
    const cancel = () => cancelFlow(engine(), runId, { registryRoot: join(base, "agents") });
    try {
      process.kill(group, "SIGKILL"); // the first shell only; what it started works on
      await until("the first shell to end", () => { try { process.kill(group, 0); return false; } catch { return true; } });
      const left = {
        code: "CANCELLATION_UNCONFIRMED", status: "cancelled", flowSettled: true, commands: [{ stepId: "check", pid: group }],
        message: expect.stringMatching(/command of step check may still be at work/u),
      };
      await expect(cancel()).rejects.toMatchObject(left);
      expect((await stored(runId)).status).toBe("cancelled");
      await expect(cancel()).rejects.toMatchObject(left);
      expect(() => process.kill(pid, 0)).not.toThrow(); // nobody proved whose group it is, so it got no signal
    } finally { await writeFile(join(project, "go"), ""); }
    await until("the group to end", () => { try { killGroup(group, 0); return false; } catch (error) { return isGone(error); } });
    expect(await cancel()).toMatchObject({ status: "cancelled", acknowledged: true });
    expect((await stored(runId)).commands).toBeUndefined();
    expect(existsSync(join(state, ".commands", runId))).toBe(false);
  }, 60_000);

  it("a command whose start moment was never readable is not called ended", async () => {
    const { runId, pid } = await killedMidCommand();
    const run = await stored(runId);
    const record = Object.values(run.commands!)[0]!;
    delete record.processStart;
    await writeFile(join(state, `${runId}.json`), JSON.stringify(run));
    await expect(cancelFlow(engine(), runId, { registryRoot: join(base, "agents") }))
      .rejects.toMatchObject({ code: "CANCELLATION_UNCONFIRMED", commands: [{ stepId: "check", pid: record.pid }] });
    // The tool answer names it too, in its declared shape.
    await expect(createToolDispatcher({ engine: engine(), foregroundRegistryRoot: join(base, "agents") }).call("stratum_flow_cancel", { runId }))
      .rejects.toMatchObject({ data: { code: "CANCELLATION_UNCONFIRMED", status: "cancelled", flowSettled: true, commands: [{ stepId: "check", pid: record.pid }] } });
    expect(() => process.kill(pid, 0)).not.toThrow();
  }, 60_000);
});

it("a run file from before this record opens, and its open command step runs", async () => {
  const { runId, pid } = await killedMidCommand();
  const { commands, ...old } = await stored(runId);
  process.kill(-(Object.values(commands ?? {})[0]?.pid ?? pid), "SIGKILL");
  await writeFile(join(state, `${runId}.json`), JSON.stringify(old));
  await writeFile(join(project, "go"), "");
  expect(await engine().resume(runId)).toMatchObject({ status: "completed" });
  const run = await stored(runId);
  expect(run.steps.check!.attempts).toMatchObject([{ attempt: 1, result: JSON.parse(verdict) }]);
  // Nothing of the command stays behind beside the run.
  expect(run.commands).toBeUndefined();
  expect(existsSync(join(state, ".commands", runId))).toBe(false);
}, 60_000);

it("a step set back since: the earlier command is ended and its answer is not taken", async () => {
  const { runId, pid } = await killedMidCommand();
  const run = await stored(runId);
  run.steps.check!.epoch = 1;
  await writeFile(join(state, `${runId}.json`), JSON.stringify(run));
  const resumed = engine().resume(runId);
  await until("the second start", async () => (await starts()).length === 2);
  await noteCommands();
  expect(() => process.kill(pid, 0)).toThrow();
  await writeFile(join(project, "go"), "");
  expect(await resumed).toMatchObject({ status: "completed" });
  expect((await stored(runId)).events.filter((event) => event.type === "command_interrupted")).toHaveLength(1);
}, 60_000);

/** A command whose answer (or failure) is there while a helper it started works on, holding none of its output. */
describe("a command that left a helper at work", () => {
  const leaving = (last: string) => `echo $$ >> starts; sleep 300 </dev/null >/dev/null 2>&1 & echo $! >> helpers; sleep 0.2; ${last}`;
  const helpers = async () => (await readFile(join(project, "helpers"), "utf8")).trim().split("\n").map(Number);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const task = { id: "ship", do: "ship", out: "Check", attempts: 1 };
  const gated = (last: string) => ({
    version: 1, contracts: spec().contracts,
    flows: { entry: "main", main: {
      input: {}, output: { from: "${ship.output}", contract: "Check" }, max_rounds: 3,
      steps: [
        { id: "check", evaluate: { command: leaving(last), timeout_ms: 20_000 }, out: "Check" },
        { id: "ask", after: ["check"], gate: { on_approve: "ship", on_revise: "check", on_kill: "ship" } }, task,
      ],
    } },
  });
  const alone = (last: string) => { const { flows, ...rest } = spec(); return { ...rest, flows: { ...flows, main: { ...flows.main,
    steps: [{ id: "check", evaluate: { command: leaving(last), timeout_ms: 20_000 }, out: "Check" }] } } }; };
  const plan = (flow: unknown) => engine().plan(flow, {}, { workspaceRoot: project });
  const cancel = (runId: string) => cancelFlow(engine(), runId, { registryRoot: join(base, "agents") });
  afterEach(async () => { for (const pid of await helpers().catch(() => [])) if (alive(pid)) process.kill(pid, "SIGKILL"); });

  it("its answer counts, and a cancel at the next step ends the helper before it is confirmed", async () => {
    const { runId } = await plan(gated(`printf '${verdict}'`));
    const [helper] = await helpers();
    expect((await stored(runId)).steps.check).toMatchObject({ status: "succeeded", output: JSON.parse(verdict) });
    expect(alive(helper!)).toBe(true);
    expect(await cancel(runId)).toMatchObject({ status: "cancelled", acknowledged: true });
    expect(alive(helper!)).toBe(false);
    expect((await stored(runId)).commands).toBeUndefined();
  }, 60_000);

  it("sent back: the helper of the first start is ended before the second start", async () => {
    const first = await plan(gated(`printf '${verdict}'`));
    const gateToken = (await stored(first.runId)).steps.ask!.gateToken!;
    await engine().gateResolve(first.runId, "ask", "revise", gateToken);
    const [old, fresh] = await helpers();
    expect(alive(old!)).toBe(false);
    expect(alive(fresh!)).toBe(true);
    expect((await stored(first.runId)).steps.check!.output).toEqual(JSON.parse(verdict));
  }, 60_000);

  it("a run that failed is over: its helper is ended with it", async () => {
    const { runId, status } = await plan(alone("exit 3"));
    expect(status).toBe("failed");
    expect(alive((await helpers())[0]!)).toBe(false);
    expect((await stored(runId)).commands).toBeUndefined();
  }, 60_000);

  it("a completed run says what is still at work until a cancel ends it", async () => {
    const flow = alone(`printf '${verdict}'`);
    const { runId, status } = await plan(flow);
    expect(status).toBe("completed");
    const [helper] = await helpers();
    const group = await processGroupId(helper!);
    const preview = () => engine().retryPreview({ runId, spec: flow, input: {}, workspaceRoot: project }, { registryRoot: join(base, "agents") });
    const tool = (name: "stratum_audit" | "stratum_flow_cancel") =>
      createToolDispatcher({ engine: engine(), foregroundRegistryRoot: join(base, "agents") }).call(name, { runId });
    expect(await tool("stratum_audit")).toMatchObject({ status: "completed", commands: [{ stepId: "check", pid: group }] });
    expect(await preview()).toMatchObject({ status: "restart", reason: "run_busy" });

    // Nobody can prove any more whose group it is: no signal, and no "it is over".
    const file = join(state, `${runId}.json`);
    const whole = await readFile(file, "utf8");
    const run = JSON.parse(whole) as PersistedRun;
    delete run.commands!.check!.members;
    await writeFile(file, JSON.stringify(run));
    await expect(tool("stratum_flow_cancel")).rejects.toMatchObject({
      data: { code: "CANCELLATION_UNCONFIRMED", status: "completed", flowSettled: false, commands: [{ stepId: "check", pid: group }] },
    });
    expect(alive(helper!)).toBe(true);

    await writeFile(file, whole);
    expect(await tool("stratum_flow_cancel")).toMatchObject({ status: "completed" });
    expect(alive(helper!)).toBe(false);
    expect(await tool("stratum_audit")).not.toHaveProperty("commands");
    expect(await preview()).toMatchObject({ reason: "run_completed" });
  }, 60_000);
});
