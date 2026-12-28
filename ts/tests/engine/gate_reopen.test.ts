import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { StratumEngine, type EngineConnector, type EngineResponse } from "../../src/engine/engine.js";
import { StateStore, type StepState } from "../../src/engine/state.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { dependencyIds } from "../../src/ir/validate.js";
import type { Flow, Specification } from "../../src/ir/schema.js";
import { inProject } from "../helpers/in_project.js";

/** A step that an approval, a rejection or a failure opened, and every way back to it. */

// 1. A run driven by a script: which steps fail, what each gate is told, in order

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

type Decision = "approve" | "revise" | "kill";
type StepSpec = Record<string, unknown> & { id: string };
interface Script { gates?: Record<string, Decision[]>; fail?: Record<string, number>; restart?: boolean; connector?: EngineConnector; before?: (at: string, store: StateStore, runId: string) => Promise<void> }
interface Told { ran: string[]; notes: string[]; reasons: Record<string, string[]>; end: EngineResponse; steps: Record<string, StepState>; runId: string; engine: StratumEngine }

const contracts = { Result: { value: "string" }, Batch: { items: "string[]" } };
const work = (id: string, extra: object = {}): StepSpec => ({ id, do: id, out: "Result", attempts: 1, ...extra });
const gate = (id: string, after: string, routes: { approve?: string; revise?: string; kill?: string }, extra: object = {}): StepSpec =>
  ({ id, after: [after], gate: { on_approve: routes.approve ?? null, on_revise: routes.revise ?? null, on_kill: routes.kill ?? null }, ...extra });
const plan = (steps: StepSpec[], output = steps[0]!.id, others: Record<string, unknown> = {}) => ({
  version: 1, contracts,
  flows: { entry: "main", main: { input: {}, output: { from: `\${${output}.output}`, contract: "Result" }, max_rounds: 9, steps }, ...others },
});

async function drive(spec: unknown, script: Script = {}): Promise<Told> {
  const root = await mkdtemp(join(tmpdir(), "stratum-gate-reopen-")); roots.push(root);
  const start = () => inProject(new StratumEngine({ stateRoot: root, evaluator: createEvaluator(), ...(script.connector ? { connector: script.connector } : {}) }));
  let engine = start();
  const store = new StateStore(root);
  const told: Pick<Told, "ran" | "notes" | "reasons"> = { ran: [], notes: [], reasons: {} };
  const gates = structuredClone(script.gates ?? {});
  const failures = { ...script.fail };
  let response: EngineResponse = await engine.plan(spec, {});
  const runId = response.runId;
  for (let turn = 0; turn < 300; turn += 1) {
    if (response.status !== "ready" && response.status !== "running") return { ...told, end: response, steps: (await engine.audit(runId)).steps, runId, engine };
    if (response.status === "ready") {
      const entry = response.ready[0]!;
      told.ran.push(entry.id);
      await script.before?.(entry.id, store, runId);
      if (script.restart) { engine = start(); await engine.resume(runId); }
      if ("gateNote" in entry && entry.gateNote) told.notes.push(`${entry.id}: ${entry.gateNote.note}`);
      (told.reasons[entry.id] ??= []).push(("previousFailure" in entry ? entry.previousFailure?.reason : undefined) ?? "");
      const fails = (failures[entry.id] ?? 0) > 0;
      if (fails) failures[entry.id]! -= 1;
      const output = entry.id === "split" ? { items: ["a", "b"] } : { value: entry.id };
      response = await engine.stepDone(runId, entry.id, fails ? { failure: `${entry.id} broke` } : { output }, entry.dispatchToken);
      continue;
    }
    const waiting = waitingGate((await engine.audit(runId)).steps);
    if (waiting === undefined) { await new Promise((resolve) => setTimeout(resolve, 5)); response = await engine.resume(runId); continue; }
    const decision = gates[waiting.id]?.shift() ?? "approve";
    await script.before?.(waiting.id, store, runId);
    if (script.restart) engine = start();
    told.ran.push(`${waiting.id}=${decision}`);
    response = await engine.gateResolve(runId, waiting.id, decision, waiting.token, undefined, decision === "revise" ? `note ${told.notes.length + 1}` : undefined);
  }
  throw new Error(`the run did not end: ${told.ran.join(" ")}`);
}

function waitingGate(steps: Record<string, StepState>, prefix = ""): { id: string; token: string } | undefined {
  for (const [id, state] of Object.entries(steps)) {
    if (state.status === "waiting_gate") return { id: prefix + id, token: state.gateToken! };
    const inner = state.sub ? waitingGate(state.sub.steps, `${prefix}${id}/`) : undefined;
    if (inner) return inner;
  }
  return undefined;
}

const path = (told: Told) => told.ran.join(" ");

// 2. One gate opens the step, a later gate sends the work back

const twoGates = plan([work("draft"), gate("a", "draft", { approve: "build", revise: "draft" }), work("build", { after: ["a"] }), gate("b", "build", { revise: "build" })], "build");

describe("a later approval sends the work back to a step that an earlier one opened", () => {
  it("runs that step again with the text and the run ends complete", async () => {
    const told = await drive(twoGates, { gates: { b: ["revise"] } });
    expect(path(told)).toBe("draft a=approve build b=revise build b=approve");
    expect(told.notes).toEqual(["build: note 1"]);
    expect(told.end.status).toBe("completed");
  });

  it("does so twice, and after a restart of the engine from the saved run", async () => {
    const told = await drive(twoGates, { gates: { b: ["revise", "revise"] }, restart: true });
    expect(path(told)).toBe("draft a=approve build b=revise build b=revise build b=approve");
    expect(told.notes).toEqual(["build: note 1", "build: note 2"]);
    expect(told.end.status).toBe("completed");
  });

  it("does so over three gates, one after the other and back over the middle one", async () => {
    const steps = (last: string) => [
      work("draft"), gate("a", "draft", { approve: "build", revise: "draft" }), work("build", { after: ["a"] }),
      gate("b", "build", { approve: "ship", revise: "build" }), work("ship", { after: ["b"] }), gate("c", "ship", { revise: last }),
    ];
    const each = await drive(plan(steps("ship"), "ship"), { gates: { a: ["revise"], b: ["revise"], c: ["revise"] } });
    expect(path(each)).toBe("draft a=revise draft a=approve build b=revise build b=approve ship c=revise ship c=approve");
    const far = await drive(plan(steps("build"), "ship"), { gates: { c: ["revise", "revise"] } });
    expect(path(far)).toBe("draft a=approve build b=approve ship c=revise build b=approve ship c=revise build b=approve ship c=approve");
    const whole = await drive(plan(steps("draft"), "ship"), { gates: { c: ["revise"] } });
    expect(path(whole)).toBe("draft a=approve build b=approve ship c=revise draft a=approve build b=approve ship c=approve");
    expect([each, far, whole].map(({ end }) => end.status)).toEqual(["completed", "completed", "completed"]);
  });

  it("goes back to a step after the opened one and leaves the opened one alone", async () => {
    const told = await drive(plan([work("draft"), gate("a", "draft", { approve: "build" }), work("build"), work("test", { after: ["build"] }), gate("b", "test", { revise: "test" })], "test"), { gates: { b: ["revise"] } });
    expect(path(told)).toBe("draft a=approve build test b=revise test b=approve");
    expect(told.end.status).toBe("completed");
  });

  it("opens a step again that was reset only because it follows the one sent back to", async () => {
    // `build` is opened by gate a and also needs `side`, which no gate opens.
    const told = await drive(plan([
      work("draft"), work("side"), gate("a", "draft", { approve: "build" }), work("build", { after: ["side"] }), gate("b", "build", { revise: "side" }),
    ], "build"), { gates: { b: ["revise"] } });
    expect(path(told)).toBe("draft side a=approve build b=revise side build b=approve");
    expect(told.end.status).toBe("completed");
  });

  it("opens a gate again that another gate opened", async () => {
    const told = await drive(plan([
      work("draft"), work("side"), gate("a", "draft", { approve: "b" }), gate("b", "side", { revise: "side" }),
    ], "side"), { gates: { b: ["revise"] } });
    expect(path(told)).toBe("draft side a=approve b=revise side b=approve");
    expect(told.end.status).toBe("completed");
  });
});

// 3. The other two ways a step is opened: a rejection and a failure

describe("a step that a rejection or a failure opened is sent back to", () => {
  it("runs again after a rejection, and the step of the approval stays closed", async () => {
    const told = await drive(plan([work("draft"), gate("a", "draft", { approve: "build", kill: "clean" }), work("build"), work("clean"), gate("b", "clean", { revise: "clean" })], "clean"),
      { gates: { a: ["kill"], b: ["revise"] } });
    expect(path(told)).toBe("draft a=kill clean b=revise clean b=approve");
    expect(told.end.status).toBe("completed");
    expect(told.steps.build).toMatchObject({ status: "pending" });
  });

  it("runs the repair again after a failure and tells it the failure again", async () => {
    const told = await drive(plan([work("draft"), work("try", { after: ["draft"], on_fail: "repair" }), work("repair"), gate("b", "repair", { revise: "repair" })], "repair"),
      { fail: { try: 1 }, gates: { b: ["revise", "revise"] } });
    expect(path(told)).toBe("draft try repair b=revise repair b=revise repair b=approve");
    expect(told.reasons.repair).toEqual(["try broke", "try broke", "try broke"]);
    expect(told.end.status).toBe("completed");
  });

  it("leaves a repair closed when the step before it passes the second time", async () => {
    const told = await drive(plan([work("draft"), work("try", { after: ["draft"], on_fail: "repair" }), work("repair"), gate("b", "repair", { revise: "try" })], "draft"),
      { fail: { try: 1 }, gates: { b: ["revise"] } });
    expect(path(told)).toBe("draft try repair b=revise try b=approve");
    expect(told.steps.repair?.status).toBe("skipped");
    expect(told.end.status).toBe("completed");
  });
});

// 4. What must stay closed

describe("a step no router has chosen stays closed", () => {
  // Both ways lead on to a gate of their own that can go back to the start.
  const fork = plan([
    work("draft"), gate("a", "draft", { approve: "build", kill: "clean" }), work("build"), work("clean"),
    gate("b", "build", { revise: "draft" }), gate("c", "clean", { revise: "draft" }),
  ]);

  it("lets a branch that is redone choose the other way, both times round", async () => {
    const told = await drive(fork, { gates: { a: ["approve", "kill", "approve"], b: ["revise"], c: ["revise"] } });
    expect(path(told)).toBe("draft a=approve build b=revise draft a=kill clean c=revise draft a=approve build b=approve");
    expect(told.end.status).toBe("completed");
    expect(told.steps.clean).toMatchObject({ status: "pending", attempts: [] });
    expect(told.steps.clean).not.toHaveProperty("routed");
  });

  it("waits for the approval again when the work before it is sent back, whatever the earlier answer was", async () => {
    const closed: unknown[] = [];
    await drive(fork, {
      gates: { a: ["approve", "kill"], b: ["revise"] },
      before: async (at, store, runId) => {
        const { steps } = await store.load(runId);
        if (at === "a" || at === "draft") closed.push([at, steps.build!.status, steps.build!.routed, steps.clean!.status, steps.clean!.routed]);
      },
    });
    const shut = ["pending", undefined, "pending", undefined];
    expect(closed).toEqual([["draft", ...shut], ["a", ...shut], ["draft", ...shut], ["a", ...shut]]);
  });

  it("keeps the step of the other branch closed when only one branch is sent back", async () => {
    const steps = [
      work("draft"), work("side"), gate("a", "draft", { approve: "build", kill: "clean" }),
      work("build", { after: ["side"] }), work("clean", { after: ["side"] }), gate("b", "build", { revise: "side" }),
    ];
    const told = await drive(plan(steps, "build"), { gates: { b: ["revise"] }, restart: true });
    expect(path(told)).toBe("draft side a=approve build b=revise side build b=approve");
    expect(told.steps.clean).toMatchObject({ status: "pending", attempts: [] });
    expect(told.steps.clean).not.toHaveProperty("routed");
  });

  it("with two routers to one step, only the one whose choice still stands opens it", async () => {
    // `fix` is opened by a failure of `try` or by the approval of `a`. Sent back to `try`, which now passes.
    const steps = [work("draft"), gate("a", "draft", { approve: "fix", kill: "try" }), work("try", { on_fail: "fix" }), work("fix"), gate("b", "fix", { revise: "try" })];
    const told = await drive(plan(steps), { gates: { a: ["kill"], b: ["revise"] }, fail: { try: 1 } });
    expect(path(told)).toBe("draft a=kill try fix b=revise try b=approve");
    expect(told.steps.fix?.status).toBe("skipped");
    expect(told.end.status).toBe("completed");
  });
});

// 5. Inside a sub workflow, a split step, a background run

describe("the same way back in the other kinds of run", () => {
  const inner = { input: {}, output: { from: "${build.output}", contract: "Result" }, max_rounds: 9, steps: twoGates.flows.main.steps };

  it("inside a sub workflow, and when the whole sub workflow is sent back", async () => {
    const told = await drive(plan([{ id: "wrap", run: "inner", with: {} }, gate("out", "wrap", { revise: "wrap" })], "wrap", { inner }),
      { gates: { "wrap/b": ["revise"], out: ["revise"] }, restart: true });
    expect(path(told)).toBe("wrap/draft wrap/a=approve wrap/build wrap/b=revise wrap/build wrap/b=approve out=revise wrap/draft wrap/a=approve wrap/build wrap/b=approve out=approve");
    expect(told.end.status).toBe("completed");
  });

  it("a sub workflow that an approval opened starts from its beginning, its first gate not answered", async () => {
    const told = await drive(plan([work("draft"), gate("a", "draft", { approve: "wrap" }), { id: "wrap", run: "inner", with: {} }, gate("out", "wrap", { revise: "wrap" })], "wrap", { inner }), { gates: { out: ["revise"] } });
    expect(path(told)).toBe("draft a=approve wrap/draft wrap/a=approve wrap/build wrap/b=approve out=revise wrap/draft wrap/a=approve wrap/build wrap/b=approve out=approve");
    expect(told.end.status).toBe("completed");
  });

  const fan = (extra: object) => plan([
    { id: "split", do: "split", out: "Batch" }, gate("a", "split", { approve: "fan", revise: "split" }),
    { id: "fan", fanout: { over: "${split.output.items}", concurrency: 1, isolation: "none", require: "all", merge: "sequential", ...extra, steps: [{ do: "fan ${item}", out: "Result" }] } },
    gate("b", "fan", { revise: "fan" }),
  ]);

  it("a split step whose parts are handed out", async () => {
    const spec = fan({ dispatch: "consumer" });
    spec.flows.main.output.from = "${fan.output[0]}";
    const told = await drive(spec, { gates: { b: ["revise"] }, restart: true });
    expect(path(told)).toBe("split a=approve fan/0 fan/1 b=revise fan/0 fan/1 b=approve");
    expect(told.notes).toContain("fan/0: note 1");
    expect(told.end.status).toBe("completed");
  });

  it("a split step whose agents the engine starts itself", async () => {
    const seen: string[] = [];
    const spec = fan({});
    spec.flows.main.output.from = "${fan.output[0]}";
    const told = await drive(spec, { gates: { b: ["revise"] }, connector: async ({ prompt }) => { seen.push(prompt); return { output: { value: prompt } }; } });
    expect(seen).toEqual(["fan a", "fan b", "fan a", "fan b"]);
    expect(told.end.status).toBe("completed");
  });

  it("a background run", async () => {
    const seen: string[] = [];
    const root = await mkdtemp(join(tmpdir(), "stratum-gate-reopen-")); roots.push(root);
    const engine = inProject(new StratumEngine({ stateRoot: root, evaluator: createEvaluator(), connector: async ({ prompt }) => { seen.push(prompt); return { output: { value: prompt } }; } }));
    const { runId } = await engine.flowRunBg(twoGates, {});
    for (const [id, decision] of [["a", "approve"], ["b", "revise"], ["b", "approve"]] as const) {
      let token: string | undefined;
      for (let tick = 0; tick < 400 && token === undefined; tick += 1) {
        const state = (await engine.audit(runId)).steps[id]!;
        if (state.status === "waiting_gate" && (await engine.flowBgPoll(runId)).bg.status === "paused_gate") token = state.gateToken; else await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await engine.gateResolve(runId, id, decision, token!);
    }
    expect(seen).toEqual(["draft", "build", "build"]);
    expect((await engine.audit(runId)).status).toBe("completed");
  });
});

// 6. A run saved by an engine that dropped the mark

describe("a run saved by an older engine", () => {
  it("whose opened step lost its mark goes on, and one nobody chose stays closed", async () => {
    // Older engines deleted the mark while `other` was still at work, so the run was saved open and without it.
    const spec = plan([
      work("draft"), work("side"), gate("a", "draft", { approve: "build", kill: "clean" }),
      work("build", { after: ["side"] }), work("clean"), gate("b", "build", { revise: "side" }),
    ], "build");
    let stripped = 0;
    const told = await drive(spec, {
      restart: true, gates: { b: ["revise"] },
      before: async (at, store, runId) => {
        const run = await store.load(runId);
        if (at !== "side" || run.steps.build!.epoch === undefined) return;
        expect(run.steps.build!.status).toBe("pending");
        delete run.steps.build!.routed;
        await store.save(run);
        stripped += 1;
      },
    });
    expect(stripped).toBe(1);
    expect(path(told)).toBe("draft side a=approve build b=revise side build b=approve");
    expect(told.steps.clean).toMatchObject({ status: "pending" });
    expect(told.end.status).toBe("completed");
  });
});

// 7. The shipped pipelines: their real order and gates, with a plain step in place of each piece of work

const shipped = process.env.STRATUM_TEST_PIPELINES ?? new URL("../../../pipelines", import.meta.url).pathname;
const sources = new Map<string, Specification>();
for (const name of (await readdir(shipped)).filter((entry) => entry.endsWith(".stratum.yaml")).sort()) {
  const source = parse(await readFile(join(shipped, name), "utf8")) as Specification;
  if (source.version === 1) sources.set(name, source);   // the engine refuses the older form, so nothing runs it
}

function skeleton(source: Specification): { spec: unknown; gates: Array<{ id: string; target: string }> } {
  const flows: Record<string, unknown> = { entry: source.flows.entry };
  const gates: Array<{ id: string; target: string }> = [];
  const prefixes = new Map<string, string>([[source.flows.entry as string, ""]]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, prefix] of [...prefixes]) for (const step of (source.flows[name] as Flow).steps) {
      if (step.run !== undefined && !prefixes.has(step.run)) { prefixes.set(step.run, `${prefix}${step.id}/`); grew = true; }
    }
  }
  for (const [name, prefix] of prefixes) {
    const flow = source.flows[name] as Flow;
    const steps = flow.steps.map((step) => {
      const base = { id: step.id, after: [...dependencyIds(step)] };
      if (step.gate) {
        if (step.gate.on_revise) gates.push({ id: prefix + step.id, target: prefix + step.gate.on_revise });
        return { ...base, gate: step.gate };
      }
      return { ...base, ...(step.on_fail ? { on_fail: step.on_fail } : {}), ...(step.run ? { run: step.run, with: {} } : { do: step.id, out: "Result", attempts: 1 }) };
    });
    const first = steps.find((step) => "do" in step)!.id;
    flows[name] = { input: {}, output: { from: `\${${first}.output}`, contract: "Result" }, max_rounds: 9, steps };
  }
  return { spec: { version: 1, contracts, flows }, gates };
}

describe("every approval of every shipped pipeline can be sent back", () => {
  it.each([...sources.keys()])("%s", async (name) => {
    const { spec, gates } = skeleton(sources.get(name)!);
    const plain = await drive(spec);
    expect(plain.end.status).toBe("completed");
    for (const { id, target } of gates) {
      const told = await drive(spec, { gates: { [id]: ["revise", "revise"] } });
      const asked = told.ran.indexOf(`${id}=revise`);
      expect({ id, end: told.end.status, next: told.ran[asked + 1]?.startsWith(target), rounds: told.ran.filter((entry) => entry.startsWith(`${id}=`)) })
        .toEqual({ id, end: "completed", next: true, rounds: [`${id}=revise`, `${id}=revise`, `${id}=approve`] });
    }
    const all = await drive(spec, { gates: Object.fromEntries(gates.map(({ id }) => [id, ["revise" as const]])), restart: true });
    expect(all.end.status).toBe("completed");
    if (process.env.STRATUM_TEST_PIPELINES) console.log(`${name}: ${gates.map(({ id, target }) => `${id} -> ${target}`).join(", ") || "no approval that can be sent back"}\n  all sent back once: ${path(all)}`);
  });
});
