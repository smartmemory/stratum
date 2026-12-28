import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { mkdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StratumEngine, type RetryPreview } from "../../src/engine/engine.js";
import { StateStore } from "../../src/engine/state.js";
import { procStartTime } from "../../src/connectors/proc_identity.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { createToolDispatcher } from "../../src/mcp/server.js";
import { inProject } from "../helpers/in_project.js";
import { tokenEchoingEngine } from "../helpers/token_echoing_engine.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "stratum-retry-preview-"));
  const registryRoot = await mkdtemp(join(tmpdir(), "stratum-retry-preview-reg-"));
  roots.push(root, registryRoot);
  const raw = new StratumEngine({ stateRoot: root, evaluator: createEvaluator() });
  const engine = tokenEchoingEngine(inProject(raw));
  const preview = (spec: unknown, runId?: string, input: unknown = { name: "Ada" }): Promise<RetryPreview> =>
    raw.retryPreview({ ...(runId !== undefined ? { runId } : {}), spec, input, workspaceRoot: root }, { registryRoot });
  return { root, registryRoot, raw, engine, preview };
}

const contracts = { Result: { value: "string" }, Batch: { items: "string[]" } };
const flow = (steps: unknown[], from: string, extra = {}) => ({
  version: 1, contracts,
  flows: { entry: "main", main: { input: { name: "string" }, output: { from, contract: "Result" }, steps, ...extra } },
});
const task = (id: string, after: string[] = [], extra = {}) => ({ id, after, do: `do ${id}`, out: "Result", attempts: 1, ...extra });
const chain = flow([task("read"), task("plan", ["read"]), task("write", ["plan"]), task("ship", ["write"])], "${ship.output}");
const branches = flow([task("start"), task("left", ["start"]), task("right", ["start"]), task("merge", ["left", "right"])], "${merge.output}");
const ok = { output: { value: "x" } };
const ids = (list: Array<{ stepId: string }>) => list.map(({ stepId }) => stepId);

async function files(root: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) found[entry.name] = await readFile(join(entry.parentPath, entry.name), "utf8");
  }
  return found;
}

describe("what a retry runs again", () => {
  it("a chain left open in the middle: goes on, keeps the passed steps, and the resumed run does exactly that", async () => {
    const { root, engine, preview } = await setup();
    const planned = await engine.plan(chain, { name: "Ada" });
    await engine.stepDone(planned.runId, "read", ok);
    await engine.stepDone(planned.runId, "plan", ok);
    const before = await files(root);
    const shown = await preview(chain, planned.runId);
    expect(shown.status).toBe("continue");
    expect(ids(shown.kept)).toEqual(["read", "plan"]);
    expect(ids(shown.runAgain)).toEqual(["write", "ship"]);
    expect(shown.invalidated).toEqual([]);
    expect(shown.joins).toEqual([]);
    expect(await files(root)).toEqual(before); // read-only
    expect((await preview(chain, planned.runId)).digest).toBe(shown.digest);

    // The run after it: only the steps named under runAgain are ever handed out.
    let step = await engine.resume(planned.runId);
    const handedOut: string[] = [];
    while (step.status === "ready") {
      const id = step.ready[0]!.id;
      handedOut.push(id);
      step = await engine.stepDone(planned.runId, id, ok) as typeof step;
    }
    expect(step.status).toBe("completed");
    expect(handedOut).toEqual(ids(shown.runAgain));
    const audit = await engine.audit(planned.runId);
    for (const { stepId } of shown.kept) expect(audit.steps[stepId]!.attempts).toHaveLength(1);
  });

  it("a chain whose step failed for good: starts over, keeps nothing, and names the results that go", async () => {
    const { engine, preview } = await setup();
    const planned = await engine.plan(chain, { name: "Ada" });
    await engine.stepDone(planned.runId, "read", ok);
    expect((await engine.stepDone(planned.runId, "plan", { failure: "no" })).status).toBe("failed");
    const shown = await preview(chain, planned.runId);
    expect(shown).toMatchObject({ status: "restart", reason: "run_failed", previousRun: { known: true, status: "failed" }, kept: [] });
    expect(ids(shown.runAgain)).toEqual(["read", "plan", "write", "ship"]);
    expect(ids(shown.invalidated)).toEqual(["read"]);
    // And it is true: the engine does not reopen that run.
    expect((await engine.resume(planned.runId)).status).toBe("failed");
  });

  it("a branch that stopped before a join: the join has the passed branch and needs the other one", async () => {
    const { engine, preview } = await setup();
    const planned = await engine.plan(branches, { name: "Ada" });
    await engine.stepDone(planned.runId, "start", ok);
    await engine.stepDone(planned.runId, "left", ok);
    const open = await preview(branches, planned.runId);
    expect(open.status).toBe("continue");
    expect(open.joins).toEqual([{ stepId: "merge", has: ["left"], needs: ["right"], without: [] }]);
    expect(ids(open.kept)).toEqual(["start", "left"]);

    expect((await engine.stepDone(planned.runId, "right", { failure: "no" })).status).toBe("failed");
    const failed = await preview(branches, planned.runId);
    expect(failed.status).toBe("restart");
    expect(failed.joins).toEqual([{ stepId: "merge", has: [], needs: ["left", "right"], without: [] }]);
    expect(ids(failed.invalidated)).toEqual(["start", "left"]);
    expect(failed.digest).not.toBe(open.digest);
  });

  it("a stopped run starts over", async () => {
    const { raw, engine, preview } = await setup();
    const planned = await engine.plan(chain, { name: "Ada" });
    await engine.stepDone(planned.runId, "read", ok);
    await raw.flowCancel(planned.runId);
    const shown = await preview(chain, planned.runId);
    expect(shown).toMatchObject({ status: "restart", reason: "run_cancelled", kept: [] });
    expect(ids(shown.invalidated)).toEqual(["read"]);
  });

  it("a changed plan, changed input or another folder starts over; a run nobody can read is unknown", async () => {
    const { root, raw, engine, preview } = await setup();
    const planned = await engine.plan(chain, { name: "Ada" });
    await engine.stepDone(planned.runId, "read", ok);
    const longer = flow([task("read"), task("plan", ["read"]), task("check", ["plan"])], "${check.output}");
    const changed = await preview(longer, planned.runId);
    expect(changed).toMatchObject({ status: "restart", reason: "plan_changed" });
    expect(ids(changed.runAgain)).toEqual(["read", "plan", "check"]);
    expect(await preview(chain, planned.runId, { name: "Bob" })).toMatchObject({ status: "restart", reason: "input_changed" });
    expect(await raw.retryPreview({ runId: planned.runId, spec: chain, input: { name: "Ada" }, workspaceRoot: tmpdir() }))
      .toMatchObject({ status: "restart", reason: "folder_changed" });

    const gone = await preview(chain, "00000000-0000-4000-8000-000000000000");
    expect(gone).toMatchObject({ status: "restart", reason: "run_missing", previousRun: { known: false }, invalidated: [] });
    expect(await preview(chain)).toMatchObject({ status: "restart", reason: "run_missing", previousRun: { known: false } });
    await writeFile(join(root, `${planned.runId}.json`), "{ torn");
    expect(await preview(chain, planned.runId)).toMatchObject({ reason: "run_unreadable", previousRun: { known: false } });
    await expect(preview({ version: 1 }, planned.runId)).rejects.toThrow();
  });

  it("tells ordinary steps, steps that only a failure or a condition starts, and switched-off steps apart", async () => {
    const { engine, preview } = await setup();
    const spec = flow([
      task("read"),
      { id: "ask", after: ["read"], gate: { on_approve: "draft", on_revise: "read", on_kill: "cleanup" } },
      task("draft", [], { when: "false" }),
      task("cleanup"),
      task("build", ["draft"], { on_fail: "repair" }),
      task("repair"),
      task("maybe", ["build"], { when: "result.build.value == 'y'" }),
      task("ship", ["maybe", "build"]),
    ], "${ship.output}", { max_rounds: 2 });
    const fresh = await preview(spec);
    expect(ids(fresh.runAgain)).toEqual(["read", "ask", "build", "ship"]);
    expect(fresh.conditional).toEqual([
      { stepId: "cleanup", kind: "do", onlyIf: "rejected" },
      { stepId: "repair", kind: "do", onlyIf: "failure" },
      { stepId: "maybe", kind: "do", onlyIf: "condition" },
    ]);
    expect(fresh.notRun).toEqual([{ stepId: "draft", kind: "do", reason: "off" }]);
    expect(fresh.joins).toEqual([]); // build is already behind maybe: one way in, no join

    const planned = await engine.plan(spec, { name: "Ada" });
    await engine.stepDone(planned.runId, "read", ok);
    const waiting = await preview(spec, planned.runId);
    expect(waiting.status).toBe("continue");
    expect(waiting.reopens).toEqual([{ stepId: "ask", steps: ["read"] }]);
  });

  it("counts the finished parts of a split step and looks inside a sub workflow", async () => {
    const { engine, preview } = await setup();
    const split = flow([
      { id: "list", do: "list", out: "Batch" },
      { id: "work", after: ["list"], fanout: { over: "${list.output.items}", concurrency: 2, isolation: "none", require: "all", merge: "sequential", dispatch: "consumer", steps: [{ do: "${item}", out: "Result" }] } },
      task("ship", ["work"]),
    ], "${ship.output}");
    const planned = await engine.plan(split, { name: "Ada" });
    const items = await engine.stepDone(planned.runId, "list", { output: { items: ["a", "b"] } });
    if (items.status !== "ready") throw new Error("the parts were not handed out");
    const first = items.ready.find(({ id }) => id === "work/0")!;
    await engine.stepDone(planned.runId, "work/0", ok, (first as { dispatchToken: string }).dispatchToken);
    const shown = await preview(split, planned.runId);
    expect(shown.runAgain).toEqual([{ stepId: "work", kind: "fanout", items: { total: 2, kept: 1 } }, { stepId: "ship", kind: "do" }]);
    const resumed = await engine.resume(planned.runId);
    expect(resumed.status === "ready" && resumed.ready.map(({ id }) => id)).toEqual(["work/1"]);

    const nested = {
      version: 1, contracts,
      flows: {
        entry: "main",
        main: { input: { name: "string" }, output: { from: "${ship.output}", contract: "Result" }, steps: [{ id: "check", run: "sub", with: { name: "${input.name}" } }, task("ship", ["check"])] },
        sub: { input: { name: "string" }, output: { from: "${two.output}", contract: "Result" }, steps: [task("one"), task("two", ["one"])] },
      },
    };
    const inner = await engine.plan(nested, { name: "Ada" });
    await engine.stepDone(inner.runId, "check/one", ok);
    const inside = await preview(nested, inner.runId);
    expect(ids(inside.kept)).toEqual(["check/one"]);
    expect(ids(inside.runAgain)).toEqual(["check", "check/two", "ship"]);
  });

  it("does not promise to go on while a worker of the old attempt still runs", async () => {
    const { registryRoot, engine, preview } = await setup();
    const planned = await engine.plan(chain, { name: "Ada" });
    await engine.stepDone(planned.runId, "read", ok);
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const start = await procStartTime(child.pid!);
      await mkdir(join(registryRoot, "abcdefabcdef"));
      const entry = (state: string) => writeFile(join(registryRoot, "abcdefabcdef", "meta.json"), JSON.stringify({
        runId: "abcdefabcdef", foreground: true, state, agent: "codex", cancellationId: "c", serverPid: 999999999,
        flow: { runId: planned.runId }, cwd: "/", createdAt: "x", groups: [{ childPid: child.pid, procStartTime: start }],
      }));
      await entry("running");
      expect(await preview(chain, planned.runId)).toMatchObject({ status: "restart", reason: "run_busy" });
      await entry("settled");
      expect(await preview(chain, planned.runId)).toMatchObject({ status: "continue" });
    } finally { child.kill("SIGKILL"); }
  });

  it("starts over when the caller cannot go on with an open run, and still names what that costs", async () => {
    const { registryRoot, root, raw, engine, preview } = await setup();
    const planned = await engine.plan(chain, { name: "Ada" });
    await engine.stepDone(planned.runId, "read", ok);
    const answer = await createToolDispatcher({ engine: raw, foregroundRegistryRoot: registryRoot })
      .call("stratum_retry_preview", { runId: planned.runId, spec: chain, input: { name: "Ada" }, workspaceRoot: root, startOver: true });
    expect(answer).toMatchObject({ status: "restart", reason: "start_over", previousRun: { known: true, status: "running" }, kept: [], invalidated: [{ stepId: "read" }] });
    expect(answer.digest).not.toBe((await preview(chain, planned.runId)).digest);
  });

  it("answers over the tool surface with the same calculation", async () => {
    const { root, registryRoot, raw, engine, preview } = await setup();
    const planned = await engine.plan(chain, { name: "Ada" });
    await engine.stepDone(planned.runId, "read", ok);
    const dispatcher = createToolDispatcher({ engine: raw, foregroundRegistryRoot: registryRoot });
    const answer = await dispatcher.call("stratum_retry_preview", { runId: planned.runId, spec: chain, input: { name: "Ada" }, workspaceRoot: root });
    expect(answer).toEqual(await preview(chain, planned.runId));
    const fresh = await dispatcher.call("stratum_retry_preview", { spec: chain, input: { name: "Ada" } });
    expect(fresh.status).toBe("restart");
    expect((await new StateStore(root).load(planned.runId)).events.some(({ type }) => type === "resumed")).toBe(false);
  });
});
