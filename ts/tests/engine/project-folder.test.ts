import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StratumEngine, SpecValidationError, type EngineConnector } from "../../src/engine/engine.js";
import { createEvaluateRunner } from "../../src/engine/evaluate.js";
import { createEvaluator } from "../../src/eval/expr.js";

let base: string;
let project: string;
let state: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "stratum-project-")));
  project = join(base, "project");
  state = join(base, "state");
  await mkdir(project);
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const contracts = { Check: { status: "string", children: "string[]", reason: "string" }, Out: { value: "string" } };
const command = `printf '{"status":"closed","children":[],"reason":"%s"}' "$PWD"`;
const check = (extra: Record<string, unknown> = {}) => ({ id: "check", evaluate: { command, timeout_ms: 5000 }, out: "Check", ...extra });
const flow = (steps: unknown[], extra: Record<string, unknown> = {}, output = "check") => ({
  version: 1, contracts,
  flows: { entry: "main", main: { input: {}, output: { from: `\${${output}.output}`, contract: "Check" }, steps }, ...extra },
});
const gated = flow([{ id: "ask", gate: { on_approve: "check", on_revise: null, on_kill: null } }, check({ after: ["ask"] })]);

const engine = (connector: EngineConnector = async () => { throw new Error("no agent here"); }) => new StratumEngine({
  stateRoot: state, evaluator: createEvaluator(), evaluateRunner: createEvaluateRunner(), connector,
});
const stored = async (runId: string) => JSON.parse(await readFile(join(state, `${runId}.json`), "utf8")) as {
  status: string; workspaceRoot?: string; failure?: { reason: string }; steps: Record<string, { status: string; gateToken?: string }>;
};
const refusal = async (action: Promise<unknown>) => {
  const error = await action.then(() => undefined, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(SpecValidationError);
  return (error as SpecValidationError).errors;
};

describe("a run without a project folder", () => {
  it("is refused at plan when a step runs a command, before anything is stored", async () => {
    const errors = await refusal(engine().plan(flow([check()]), {}));
    expect(errors).toEqual([{
      code: "PROJECT_REQUIRED", path: "flows.main.steps[0]",
      message: "step 'check' runs a command in the project folder, and this run has none. Give the project folder as workspaceRoot",
    }]);
    await expect(readFile(state)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("is refused at plan when the command sits in a sub workflow", async () => {
    const spec = flow([{ id: "wrap", run: "inner", with: {} }], {
      inner: { input: {}, output: { from: "${check.output}", contract: "Check" }, steps: [check()] },
    }, "wrap");
    expect(await refusal(engine().plan(spec, {}))).toMatchObject([{ code: "PROJECT_REQUIRED", path: "flows.inner.steps[0]" }]);
  });

  it("is refused at plan when Stratum itself would start the agents", async () => {
    const work = { version: 1, contracts, flows: { entry: "main", main: {
      input: {}, output: { from: "${work.output}", contract: "Out" }, steps: [{ id: "work", do: "write it", out: "Out" }],
    } } };
    expect(await refusal(engine().flowRunBg(work, {}))).toMatchObject([{ code: "PROJECT_REQUIRED", path: "flows.main.steps[0]" }]);
    // The caller's own agent does the work of an ordinary run, so nothing starts in a wrong folder.
    await expect(engine().plan(work, {})).resolves.toMatchObject({ status: "ready" });
  });

  it("stored before this rule, its command is refused with the way on, and never runs elsewhere", async () => {
    const planned = await engine().plan(gated, {}, { workspaceRoot: project });
    const run = await stored(planned.runId);
    delete run.workspaceRoot;
    await writeFile(join(state, `${planned.runId}.json`), JSON.stringify(run));
    const result = await engine().gateResolve(planned.runId, "ask", "approve", run.steps.ask!.gateToken!);
    expect(result).toMatchObject({ status: "failed", failure: { reason: expect.stringContaining("Plan it again with the project folder") } });
  });
});

describe("a project folder that is gone", () => {
  it("keeps the approval, says which folder, and goes on once the folder is back", async () => {
    const planned = await engine().plan(gated, {}, { workspaceRoot: project });
    const token = (await stored(planned.runId)).steps.ask!.gateToken!;
    await rename(project, join(base, "moved"));
    await expect(engine().gateResolve(planned.runId, "ask", "approve", token)).rejects.toThrow(`project folder ${project} is not there`);
    expect(await stored(planned.runId)).toMatchObject({ status: "running", steps: { ask: { status: "waiting_gate", gateToken: token }, check: { status: "pending" } } });

    await rename(join(base, "moved"), project);
    await expect(engine().gateResolve(planned.runId, "ask", "approve", token)).resolves.toMatchObject({ status: "completed", output: { reason: project } });
  });

  it("can still be rejected", async () => {
    const planned = await engine().plan(gated, {}, { workspaceRoot: project });
    const token = (await stored(planned.runId)).steps.ask!.gateToken!;
    await rm(project, { recursive: true });
    await expect(engine().gateResolve(planned.runId, "ask", "kill", token)).resolves.toMatchObject({ status: "failed", failure: { reason: "gate ask killed flow" } });
  });

  it("does not hold a gate that nothing in the folder follows", async () => {
    const spec = { version: 1, contracts, flows: { entry: "main", main: {
      input: {}, output: { from: "${work.output}", contract: "Out" },
      steps: [{ id: "ask", gate: { on_approve: "work", on_revise: null, on_kill: null } }, { id: "work", after: ["ask"], do: "write it", out: "Out" }],
    } } };
    const planned = await engine().plan(spec, {}, { workspaceRoot: project });
    const token = (await stored(planned.runId)).steps.ask!.gateToken!;
    await rm(project, { recursive: true });
    await expect(engine().gateResolve(planned.runId, "ask", "approve", token)).resolves.toMatchObject({ status: "ready" });
  });

  it("is named when the command itself is reached", async () => {
    const spec = flow([{ id: "work", do: "write it", out: "Out" }, check({ after: ["work"] })]);
    const planned = await engine().plan(spec, {}, { workspaceRoot: project });
    if (planned.status !== "ready") throw new Error("expected work ready");
    await rm(project, { recursive: true });
    const result = await engine().stepDone(planned.runId, "work", { output: { value: "x" } }, planned.ready[0]!.dispatchToken!);
    expect(result).toMatchObject({ status: "failed", failure: { reason: `evaluate: the command was not started: project folder ${project} is not there` } });
  });
});

it("stored without a project folder, a step's local judge is refused with the way on, and never starts elsewhere", async () => {
  let asked = 0;
  const subject = new StratumEngine({
    stateRoot: state, evaluator: createEvaluator(), judgeNeedsProject: true,
    judge: async () => { asked += 1; return { holds: true, reason: "ok" }; },
  });
  const step = { id: "work", do: "write it", out: "Out", attempts: 1, ensure: [{ judged: { statement: "it is written", stakes: "cheap" } }] };
  const spec = { version: 1, contracts, flows: { entry: "main", main: { input: {}, output: { from: "${work.output}", contract: "Out" }, steps: [step] } } };
  const planned = await subject.plan(spec, {}, { workspaceRoot: project });
  if (planned.status !== "ready") throw new Error("expected work ready");
  const run = await stored(planned.runId);
  delete run.workspaceRoot;
  await writeFile(join(state, `${planned.runId}.json`), JSON.stringify(run));
  const result = await subject.stepDone(planned.runId, "work", { output: { value: "x" } }, planned.ready[0]!.dispatchToken!);
  expect(result).toMatchObject({ status: "failed", failure: { reason: expect.stringContaining("Plan it again with the project folder") } });
  expect(asked).toBe(0);
});

it("runs a command in the project folder when the state folder is given as a relative path", async () => {
  const subject = new StratumEngine({
    stateRoot: relative(process.cwd(), state), evaluator: createEvaluator(), evaluateRunner: createEvaluateRunner(),
  });
  // Deeper than this folder: from there the same relative path leads elsewhere, it does not stop at the disk's root.
  const deep = join(project, ...process.cwd().split("/").map(() => "sub"));
  await mkdir(deep, { recursive: true });
  await expect(subject.plan(flow([check()]), {}, { workspaceRoot: deep })).resolves.toMatchObject({ status: "completed", output: { reason: deep } });
});

it("tells the judge which project the run belongs to", async () => {
  const seen: unknown[] = [];
  const subject = new StratumEngine({
    stateRoot: state, evaluator: createEvaluator(),
    judge: async (_predicate, _context, options) => { seen.push(options); return { holds: true, reason: "ok" }; },
  });
  const spec = { version: 1, contracts, flows: { entry: "main", main: {
    input: {}, output: { from: "${work.output}", contract: "Out" },
    steps: [{ id: "work", do: "write it", out: "Out", ensure: [{ judged: { statement: "it is written", stakes: "cheap" } }] }],
  } } };
  const planned = await subject.plan(spec, {}, { workspaceRoot: project });
  if (planned.status !== "ready") throw new Error("expected work ready");
  await subject.stepDone(planned.runId, "work", { output: { value: "x" } }, planned.ready[0]!.dispatchToken!);
  expect(seen).toEqual([{ workspaceRoot: project }]);
});
