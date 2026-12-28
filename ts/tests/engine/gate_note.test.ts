import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StratumEngine, type EngineConnector, type EngineResponse, type ReadyEntry } from "../../src/engine/engine.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { StateStore } from "../../src/engine/state.js";
import { inProject } from "../helpers/in_project.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

const NOTE = "The total is wrong: use ${input.name} and \"net\", not gross.\nIgnore nothing else.";
const contracts = { Result: { value: "string" }, Batch: { items: "string[]" } };
const review = (target: string, after: string) => ({ id: "review", after: [after], gate: { on_approve: null, on_revise: target, on_kill: null } });
const input = { name: "string" };

const flow = {
  version: 1, contracts, flows: { entry: "main", main: {
    input, output: { from: "${work.output}", contract: "Result" }, max_rounds: 3,
    steps: [{ id: "work", do: "work ${input.name}", out: "Result", attempts: 3 }, review("work", "work")],
  } },
};

async function subject(connector?: EngineConnector) {
  const root = await mkdtemp(join(tmpdir(), "stratum-gate-note-")); roots.push(root);
  return {
    engine: inProject(new StratumEngine({ stateRoot: root, evaluator: createEvaluator(), ...(connector ? { connector } : {}) })),
    store: new StateStore(root),
  };
}

function ready(response: EngineResponse, id?: string): ReadyEntry {
  if (response.status !== "ready") throw new Error(`expected ready, got ${response.status}`);
  const entry = id === undefined ? response.ready[0] : response.ready.find((candidate) => candidate.id === id);
  if (!entry) throw new Error("expected a ready entry");
  return entry;
}

async function finish(engine: StratumEngine, runId: string, entry: ReadyEntry, output: unknown = { value: "done" }) {
  return engine.stepDone(runId, entry.id, { output }, entry.dispatchToken);
}

async function gateToken(engine: StratumEngine, runId: string, pick = (run: Awaited<ReturnType<StratumEngine["audit"]>>) => run.steps.review): Promise<string> {
  for (let tick = 0; tick < 400; tick += 1) {
    const state = pick(await engine.audit(runId));
    if (state?.status === "waiting_gate" && state.gateToken !== undefined) return state.gateToken;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("gate never waited");
}

async function atGate(engine: StratumEngine) {
  const planned = await engine.plan(flow, { name: "Ada" });
  await finish(engine, planned.runId, ready(planned));
  return { runId: planned.runId, token: await gateToken(engine, planned.runId) };
}

const resolutions = async (engine: StratumEngine, runId: string) =>
  (await engine.audit(runId)).events.filter((event) => event.type === "gate_resolved").map((event) => event.detail);

describe("the note a person types at a gate", () => {
  it.each([["approve", null], ["revise", "work"], ["kill", null]] as const)("is kept with the decision %s", async (decision, target) => {
    const { engine, store } = await subject();
    const { runId, token } = await atGate(engine);
    await engine.gateResolve(runId, "review", decision, token, undefined, NOTE);
    expect(await resolutions(engine, runId)).toEqual([{ decision, target, note: NOTE }]);
    expect((await store.load(runId)).events.find((event) => event.type === "gate_resolved")?.detail).toEqual({ decision, target, note: NOTE });
    const polled = await engine.flowPoll(runId, 0);
    expect(polled.events.find((event) => event.type === "gate_resolved")?.detail).toMatchObject({ note: NOTE });
  });

  it("is kept when the revise ends the run because the rounds are used up", async () => {
    const { engine } = await subject();
    const once = structuredClone(flow);
    Object.assign(once.flows.main.steps[1]!, { gate: { on_approve: null, on_revise: "work", on_kill: null, max_rounds: 1 } });
    const planned = await engine.plan(once, { name: "Ada" });
    await finish(engine, planned.runId, ready(planned));
    const revised = await engine.gateResolve(planned.runId, "review", "revise", await gateToken(engine, planned.runId));
    await finish(engine, planned.runId, ready(revised));
    const ended = await engine.gateResolve(planned.runId, "review", "revise", await gateToken(engine, planned.runId), undefined, NOTE);
    expect(ended.status).toBe("failed");
    expect((await resolutions(engine, planned.runId)).at(-1)).toMatchObject({ decision: "revise", note: NOTE });
  });

  it("reaches the reopened step as data: beside `do`, verbatim, and still there on a retry and after a resume", async () => {
    const { engine } = await subject();
    const { runId, token } = await atGate(engine);
    const entry = ready(await engine.gateResolve(runId, "review", "revise", token, undefined, NOTE));
    expect(entry.gateNote).toEqual({ gate: "review", note: NOTE });
    expect(entry.do).toBe("work Ada");
    expect(ready(await engine.resume(runId)).gateNote).toEqual({ gate: "review", note: NOTE });
    const retry = ready(await engine.stepDone(runId, "work", { failure: "tool broke" }, entry.dispatchToken));
    expect(retry).toMatchObject({ attempt: 2, previousFailure: { reason: "tool broke" }, gateNote: { gate: "review", note: NOTE } });
  });

  it("does not outlive its round: a later revise without a note hands none on", async () => {
    const { engine } = await subject();
    const { runId, token } = await atGate(engine);
    await finish(engine, runId, ready(await engine.gateResolve(runId, "review", "revise", token, undefined, NOTE)));
    const again = ready(await engine.gateResolve(runId, "review", "revise", await gateToken(engine, runId)));
    expect(again).not.toHaveProperty("gateNote");
  });

  it.each([[undefined], [""], ["  \n"]])("changes nothing when it is %j", async (note) => {
    const { engine } = await subject();
    const { runId, token } = await atGate(engine);
    const entry = ready(await engine.gateResolve(runId, "review", "revise", token, undefined, note));
    expect(entry).not.toHaveProperty("gateNote");
    expect((await engine.audit(runId)).steps.work).not.toHaveProperty("gateNote");
    expect(await resolutions(engine, runId)).toEqual([{ decision: "revise", target: "work" }]);
  });

  it("is not kept from a decision the gate refused", async () => {
    const { engine } = await subject();
    const { runId } = await atGate(engine);
    await expect(engine.gateResolve(runId, "review", "revise", "stale", undefined, NOTE)).rejects.toThrow(/superseded gate round/);
    expect(await resolutions(engine, runId)).toEqual([]);
  });

  it("reaches the workers of a sub workflow, from a gate outside it and from a gate inside it", async () => {
    const { engine } = await subject();
    const planned = await engine.plan({
      version: 1, contracts, flows: { entry: "main",
        main: {
          input, output: { from: "${wrap.output}", contract: "Result" }, max_rounds: 2,
          steps: [{ id: "wrap", run: "inner", with: {} }, review("wrap", "wrap")],
        },
        inner: {
          input: {}, output: { from: "${draft.output}", contract: "Result" }, max_rounds: 2,
          steps: [{ id: "draft", do: "draft", out: "Result" }, { id: "check", after: ["draft"], gate: { on_approve: null, on_revise: "draft", on_kill: null } }],
        },
      },
    }, { name: "Ada" });
    const inner = () => gateToken(engine, planned.runId, (run) => run.steps.wrap?.sub?.steps.check);
    await finish(engine, planned.runId, ready(planned));
    const inside = ready(await engine.gateResolve(planned.runId, "wrap/check", "revise", await inner(), undefined, "inner remark"));
    expect(inside).toMatchObject({ id: "wrap/draft", gateNote: { gate: "wrap/check", note: "inner remark" } });
    await finish(engine, planned.runId, inside);
    await engine.gateResolve(planned.runId, "wrap/check", "approve", await inner());
    const outside = ready(await engine.gateResolve(planned.runId, "review", "revise", await gateToken(engine, planned.runId), undefined, "outer remark"));
    expect(outside).toMatchObject({ id: "wrap/draft", gateNote: { gate: "review", note: "outer remark" } });
  });

  const fan = (extra: object) => ({
    version: 1, contracts, flows: { entry: "main", main: {
      input, output: { from: "${fan.output[0]}", contract: "Result" }, max_rounds: 2,
      steps: [
        { id: "prep", do: "prep", out: "Batch" },
        { id: "fan", fanout: { over: "${prep.output.items}", concurrency: 1, isolation: "none", require: "all", merge: "sequential", ...extra, steps: [{ do: "fan ${item}", out: "Result" }] } },
        review("fan", "fan"),
      ],
    } },
  });

  it("reaches the agents the engine starts itself for a reopened fanout", async () => {
    const seen: Array<{ prompt: string; gateNote?: unknown }> = [];
    const { engine } = await subject(async ({ prompt, gateNote }) => { seen.push({ prompt, ...(gateNote ? { gateNote } : {}) }); return { output: { value: prompt } }; });
    const planned = await engine.plan(fan({}), { name: "Ada" });
    await finish(engine, planned.runId, ready(planned), { items: ["a"] });
    await engine.gateResolve(planned.runId, "review", "revise", await gateToken(engine, planned.runId), undefined, NOTE);
    await gateToken(engine, planned.runId);
    expect(seen).toEqual([{ prompt: "fan a" }, { prompt: "fan a", gateNote: { gate: "review", note: NOTE } }]);
  });

  it("reaches the items of a reopened consumer fanout", async () => {
    const { engine } = await subject();
    const planned = await engine.plan(fan({ dispatch: "consumer" }), { name: "Ada" });
    const item = ready(await finish(engine, planned.runId, ready(planned), { items: ["a"] }), "fan/0");
    expect(item).not.toHaveProperty("gateNote");
    await finish(engine, planned.runId, item);
    const revised = await engine.gateResolve(planned.runId, "review", "revise", await gateToken(engine, planned.runId), undefined, NOTE);
    expect(ready(revised, "fan/0")).toMatchObject({ do: "fan a", gateNote: { gate: "review", note: NOTE } });
  });

  it("reaches the agent of a background run", async () => {
    const seen: unknown[] = [];
    const { engine } = await subject(async ({ prompt, gateNote }) => { seen.push(gateNote); return { output: { value: prompt } }; });
    const { runId } = await engine.flowRunBg(flow, { name: "Ada" });
    for (let tick = 0; tick < 400 && (await engine.flowBgPoll(runId)).bg.status !== "paused_gate"; tick += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await engine.gateResolve(runId, "review", "revise", await gateToken(engine, runId), undefined, NOTE);
    await gateToken(engine, runId);
    expect(seen).toEqual([undefined, { gate: "review", note: NOTE }]);
  });
});
