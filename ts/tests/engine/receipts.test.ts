import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StratumEngine, type EngineConnector, type JudgeRunner } from "../../src/engine/engine.js";
import { buildReceipt, ReceiptValidationError, spineSpent } from "../../src/engine/receipts.js";
import { StateStore, type AuditEvent, type PersistedRun } from "../../src/engine/state.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { tokenEchoingEngine, type TokenEchoingEngine } from "../helpers/token_echoing_engine.js";
import { inProject } from "../helpers/in_project.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

async function subject(options: { connector?: EngineConnector; judge?: JudgeRunner } = {}): Promise<{
  engine: TokenEchoingEngine;
  store: StateStore;
}> {
  const root = await mkdtemp(join(tmpdir(), "stratum-receipts-"));
  roots.push(root);
  const store = new StateStore(root);
  const engine = tokenEchoingEngine(inProject(new StratumEngine({
    stateRoot: root,
    evaluator: createEvaluator(),
    ...(options.connector ? { connector: options.connector } : {}),
    ...(options.judge ? { judge: options.judge } : {}),
  })));
  return { engine, store };
}

function receiptRun(): PersistedRun {
  return {
    id: "run-1",
    spec: {},
    input: {},
    flowName: "main",
    status: "running",
    flowSpent: {},
    steps: {},
    events: [],
  };
}

function linearSpec(options: { flowBudget?: Record<string, number>; taskBudget?: Record<string, number>; twoSteps?: boolean } = {}) {
  const second = options.twoSteps
    ? [{ id: "second", after: ["first"], do: "second", out: "Result", ...(options.taskBudget ? { budget: options.taskBudget } : {}) }]
    : [];
  return {
    version: 1,
    contracts: { Result: { value: "string" } },
    flows: {
      entry: "main",
      main: {
        input: { name: "string" },
        output: { from: options.twoSteps ? "${second.output}" : "${first.output}", contract: "Result" },
        ...(options.flowBudget ? { budget: options.flowBudget } : {}),
        steps: [
          { id: "first", do: "first", out: "Result", ...(options.taskBudget ? { budget: options.taskBudget } : {}) },
          ...second,
        ],
      },
    },
  };
}

async function waitForTerminal(engine: StratumEngine, store: StateStore, runId: string) {
  for (let tick = 0; tick < 200; tick += 1) {
    const poll = await engine.flowPoll(runId, 0);
    if (poll.status !== "running") {
      for (let persistedTick = 0; persistedTick < 400; persistedTick += 1) {
        if ((await store.load(runId)).status !== "running") return poll;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("terminal flow was not persisted");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("flow did not finish");
}

function usageDebits(events: AuditEvent[]) {
  return events.filter((event) => event.type === "usage_debit");
}

describe("receipt builder", () => {
  it("rejects dispatches because dispatch counts are engine-accounted", () => {
    expect(() => buildReceipt(receiptRun(), {
      dispatchId: "dispatch-1", source: "client", usage: { tokens: 2, dispatches: 1 },
    })).toThrowError(ReceiptValidationError);
    expect(() => buildReceipt(receiptRun(), {
      dispatchId: "dispatch-1", source: "client", usage: { tokens: 2, dispatches: 1 },
    })).toThrow(/dispatches/);
  });

  it("requires usdSource whenever usage contains usd", () => {
    expect(() => buildReceipt(receiptRun(), {
      dispatchId: "dispatch-1", source: "client", usage: { usd: 0.02 },
    })).toThrowError(ReceiptValidationError);
    expect(() => buildReceipt(receiptRun(), {
      dispatchId: "dispatch-1", source: "client", usage: { usd: 0.02 },
    })).toThrow(/usdSource/);
  });

  it("accepts only plain-object receipt detail", () => {
    expect(() => buildReceipt(receiptRun(), {
      dispatchId: "dispatch-1", source: "client", usage: {},
      detail: [] as unknown as Record<string, unknown>,
    })).toThrow(/detail must be a plain object/);
    expect(() => buildReceipt(receiptRun(), {
      dispatchId: "dispatch-1", source: "client", usage: {},
      detail: new Date() as unknown as Record<string, unknown>,
    })).toThrow(/detail must be a plain object/);
    expect(buildReceipt(receiptRun(), {
      dispatchId: "dispatch-1", source: "client", usage: {}, detail: { epoch: 2 },
    })).toMatchObject({ detail: { epoch: 2 } });
  });

  it("defaults absent telemetry and allocates strictly increasing receipt sequences", () => {
    const run = receiptRun();
    const first = buildReceipt(run, { dispatchId: "dispatch-1", source: "client", usage: { tokens: 2 } });
    const second = buildReceipt(run, {
      dispatchId: "dispatch-2", source: "client", usage: { tokens: 3 },
      telemetry: { model: "fixture", durationMs: 4 },
    });
    expect(first).toMatchObject({ seq: 1, telemetry: { model: "unknown", durationMs: 0 }, egress: "pending" });
    expect(second).toMatchObject({ seq: 2, telemetry: { model: "fixture", durationMs: 4 }, egress: "pending" });
    expect(second.seq).toBeGreaterThan(first.seq);
    expect(run.receiptCounter).toBe(2);
    run.receipts = [first, second];
    expect(spineSpent(run)).toEqual({ tokens: 5 });
  });
});

describe("StratumEngine usage receipts", () => {
  it("returns duplicate without changing the ledger, event stream, or receipt spine", async () => {
    const { engine, store } = await subject();
    const planned = await engine.plan(linearSpec(), { name: "x" });
    const receipt = { dispatchId: "same-call", source: "client", usage: { tokens: 5 } };
    const first = await engine.usageReport(planned.runId, receipt);
    const beforeAudit = await engine.audit(planned.runId);
    const beforeRun = await store.load(planned.runId);
    const duplicate = await engine.usageReport(planned.runId, receipt);
    const afterAudit = await engine.audit(planned.runId);
    const afterRun = await store.load(planned.runId);

    expect(first).toMatchObject({ status: "ok", seq: 1, ledger: { spent: { tokens: 5 } } });
    expect(duplicate).toEqual({ status: "duplicate", runId: planned.runId, seq: 1, ledger: first.ledger });
    expect(afterAudit.flowSpent).toEqual(beforeAudit.flowSpent);
    expect(afterAudit.events).toEqual(beforeAudit.events);
    expect(afterRun.receipts).toEqual(beforeRun.receipts);
    expect(usageDebits(afterAudit.events)).toHaveLength(1);
  });

  it("completes a usage-bearing stepDone after its dispatch receipt settled first without double-debiting", async () => {
    const { engine, store } = await subject();
    const planned = await engine.plan(linearSpec(), { name: "x" });
    if (planned.status !== "ready") throw new Error("expected first ready");
    const dispatchId = planned.ready[0]!.dispatchToken;

    expect(await engine.usageReport(planned.runId, {
      dispatchId, stepId: "first", source: "client", usage: { tokens: 2 },
      telemetry: { model: "worker", durationMs: 3 },
    })).toMatchObject({ status: "ok", ledger: { spent: { dispatches: 1, tokens: 2 } } });
    const beforeStepDone = await engine.audit(planned.runId);

    expect(await engine.stepDone(planned.runId, "first", {
      output: { value: "done" }, usage: { tokens: 2 }, telemetry: { model: "worker", durationMs: 3 },
    }, dispatchId)).toMatchObject({ status: "completed", output: { value: "done" } });

    const afterStepDone = await engine.audit(planned.runId);
    const run = await store.load(planned.runId);
    expect(afterStepDone.flowSpent).toEqual(beforeStepDone.flowSpent);
    expect(afterStepDone.flowSpent).toEqual({ dispatches: 1, tokens: 2 });
    expect(run.receipts).toHaveLength(1);
    expect(usageDebits(run.events)).toHaveLength(1);
    expect(run.steps.first).toMatchObject({ status: "succeeded", acceptedDispatchToken: dispatchId });
  });

  it("completes a duplicate settlement from a persisted pre-verdict receipt", async () => {
    const { engine, store } = await subject();
    const planned = await engine.plan(linearSpec({ flowBudget: { tokens: 10 }, taskBudget: { tokens: 2 } }), { name: "x" });
    if (planned.status !== "ready") throw new Error("expected first ready");
    const dispatchId = planned.ready[0]!.dispatchToken;

    await engine.usageReport(planned.runId, {
      dispatchId, stepId: "first", source: "client", usage: { tokens: 1 },
      telemetry: { model: "legacy-worker", durationMs: 3 },
    });
    const legacyRun = await store.load(planned.runId);
    const legacyReceipt = legacyRun.receipts?.[0] as { budgetVerdict?: unknown } | undefined;
    if (legacyReceipt === undefined) throw new Error("expected persisted receipt");
    delete legacyReceipt.budgetVerdict;
    await store.save(legacyRun);
    expect((await store.load(planned.runId)).receipts?.[0]).not.toHaveProperty("budgetVerdict");

    await expect(engine.stepDone(planned.runId, "first", {
      output: { value: "done" }, usage: { tokens: 1 }, telemetry: { model: "legacy-worker", durationMs: 3 },
    }, dispatchId)).resolves.toMatchObject({ status: "completed", output: { value: "done" } });

    const run = await store.load(planned.runId);
    expect(run.flowSpent).toEqual({ dispatches: 1, tokens: 1 });
    expect(run.receipts).toHaveLength(1);
    expect(usageDebits(run.events)).toHaveLength(1);
    expect(run.steps.first).toMatchObject({ status: "succeeded", acceptedDispatchToken: dispatchId });
  });

  it("replays a receipt-first success after an unrelated receipt exhausts the shared task budget", async () => {
    const { engine, store } = await subject();
    const planned = await engine.plan(linearSpec({ flowBudget: { tokens: 10 }, taskBudget: { tokens: 2 } }), { name: "x" });
    if (planned.status !== "ready") throw new Error("expected first ready");
    const dispatchId = planned.ready[0]!.dispatchToken;

    expect(await engine.usageReport(planned.runId, {
      dispatchId, stepId: "first", source: "client", usage: { tokens: 1 },
      telemetry: { model: "worker-a", durationMs: 3 },
    })).toMatchObject({ status: "ok", ledger: { spent: { dispatches: 1, tokens: 1 } } });
    expect(await engine.usageReport(planned.runId, {
      dispatchId: "unrelated-call", stepId: "first", source: "client", usage: { tokens: 2 },
      telemetry: { model: "worker-b", durationMs: 4 },
    })).toMatchObject({ status: "ok", budget: "task_exhausted", ledger: { spent: { dispatches: 1, tokens: 3 } } });

    expect(await engine.stepDone(planned.runId, "first", {
      output: { value: "done" }, usage: { tokens: 1 }, telemetry: { model: "worker-a", durationMs: 3 },
    }, dispatchId)).toMatchObject({ status: "completed", output: { value: "done" } });

    const run = await store.load(planned.runId);
    expect(run.flowSpent).toEqual({ dispatches: 1, tokens: 3 });
    expect(run.receipts).toHaveLength(2);
    expect(usageDebits(run.events)).toHaveLength(2);
    expect(run.steps.first).toMatchObject({ status: "succeeded", acceptedDispatchToken: dispatchId });
  });

  it("fails a usage-bearing stepDone when its receipt-first settlement exhausted the task budget", async () => {
    const { engine, store } = await subject();
    const planned = await engine.plan(linearSpec({ flowBudget: { tokens: 10 }, taskBudget: { tokens: 1 } }), { name: "x" });
    if (planned.status !== "ready") throw new Error("expected first ready");
    const dispatchId = planned.ready[0]!.dispatchToken;

    expect(await engine.usageReport(planned.runId, {
      dispatchId, stepId: "first", source: "client", usage: { tokens: 2 },
      telemetry: { model: "worker", durationMs: 3 },
    })).toMatchObject({ status: "ok", budget: "task_exhausted", ledger: { spent: { dispatches: 1, tokens: 2 } } });

    expect(await engine.stepDone(planned.runId, "first", {
      output: { value: "done" }, usage: { tokens: 2 }, telemetry: { model: "worker", durationMs: 3 },
    }, dispatchId)).toMatchObject({ status: "failed", failure: { reason: "task budget exhausted" } });

    const run = await store.load(planned.runId);
    expect(run.flowSpent).toEqual({ dispatches: 1, tokens: 2 });
    expect(run.receipts).toHaveLength(1);
    expect(run.steps.first?.attempts[0]).toMatchObject({
      failure: { reason: "task budget exhausted" }, usage: { tokens: 2 },
    });
  });

  it("rejects a receipt-first duplicate attributed to a different step", async () => {
    const { engine, store } = await subject();
    const planned = await engine.plan(linearSpec({ twoSteps: true }), { name: "x" });
    if (planned.status !== "ready") throw new Error("expected first ready");
    const dispatchId = planned.ready[0]!.dispatchToken;

    expect(await engine.usageReport(planned.runId, {
      dispatchId, stepId: "second", source: "client", usage: { tokens: 2 },
      telemetry: { model: "worker", durationMs: 3 },
    })).toMatchObject({ status: "ok" });

    await expect(engine.stepDone(planned.runId, "first", {
      output: { value: "done" }, usage: { tokens: 2 }, telemetry: { model: "worker", durationMs: 3 },
    }, dispatchId)).rejects.toThrow(/receipt.*belongs to.*second.*not.*first/i);

    const run = await store.load(planned.runId);
    expect(run.receipts).toHaveLength(1);
    expect(run.steps.first).toMatchObject({ status: "ready", attempts: [] });
  });

  it("records a late terminal-run receipt without changing terminal status", async () => {
    const { engine, store } = await subject();
    const planned = await engine.plan(linearSpec({ flowBudget: { tokens: 1 } }), { name: "x" });
    if (planned.status !== "ready") throw new Error("expected first ready");
    expect((await engine.stepDone(planned.runId, "first", { output: { value: "done" } })).status).toBe("completed");

    const reported = await engine.usageReport(planned.runId, {
      dispatchId: "late-call", source: "client", usage: { tokens: 2 },
    });
    expect(reported).toMatchObject({ status: "ok", budget: "flow_exhausted_after_terminal", ledger: { spent: { tokens: 2 } } });
    expect((await engine.audit(planned.runId)).status).toBe("completed");
    expect((await store.load(planned.runId)).receipts).toHaveLength(1);
  });

  it("terminalizes only a running flow-level exhaustion and reports lower-scope exhaustion without failing the attempt", async () => {
    const flow = await subject();
    const flowPlan = await flow.engine.plan(linearSpec({ flowBudget: { tokens: 1 } }), { name: "x" });
    expect(await flow.engine.usageReport(flowPlan.runId, {
      dispatchId: "flow-over", source: "client", usage: { tokens: 2 },
    })).toMatchObject({ status: "ok", budget: "flow_exhausted" });
    expect((await flow.engine.audit(flowPlan.runId)).status).toBe("budget_exhausted");

    const task = await subject();
    const taskPlan = await task.engine.plan(linearSpec({ flowBudget: { tokens: 20 }, taskBudget: { tokens: 1 } }), { name: "x" });
    expect(await task.engine.usageReport(taskPlan.runId, {
      dispatchId: "task-over", stepId: "first", source: "client", usage: { tokens: 2 },
    })).toMatchObject({ status: "ok", budget: "task_exhausted" });
    const taskAudit = await task.engine.audit(taskPlan.runId);
    expect(taskAudit.status).toBe("running");
    expect(taskAudit.steps.first?.spent).toMatchObject({ tokens: 2 });

    const subflow = await subject();
    const subflowSpec = {
      version: 1,
      contracts: { Result: { value: "string" } },
      flows: {
        entry: "main",
        main: {
          input: { name: "string" }, output: { from: "${wrap.output}", contract: "Result" }, budget: { tokens: 20 },
          steps: [{ id: "wrap", run: "child", with: { name: "${input.name}" }, budget: { tokens: 1 } }],
        },
        child: {
          input: { name: "string" }, output: { from: "${work.output}", contract: "Result" },
          steps: [{ id: "work", do: "work", out: "Result" }],
        },
      },
    };
    const subflowPlan = await subflow.engine.plan(subflowSpec, { name: "x" });
    expect(await subflow.engine.usageReport(subflowPlan.runId, {
      dispatchId: "subflow-over", stepId: "wrap/work", source: "client", usage: { tokens: 2 },
    })).toMatchObject({ status: "ok", budget: "subflow_exhausted" });
    const subflowAudit = await subflow.engine.audit(subflowPlan.runId);
    expect(subflowAudit.status).toBe("running");
    expect(subflowAudit.steps.wrap?.spent).toMatchObject({ tokens: 2 });
    expect(subflowAudit.steps.wrap?.sub?.steps.work?.spent).toMatchObject({ tokens: 2 });
  });

  it("charges a gate receipt to flow only", async () => {
    const { engine } = await subject();
    const spec = {
      version: 1,
      contracts: { Result: { value: "string" } },
      flows: { entry: "main", main: {
        input: { name: "string" }, output: { from: "${build.output}", contract: "Result" }, budget: { tokens: 20 }, max_rounds: 1,
        steps: [
          { id: "build", do: "build", out: "Result" },
          { id: "review", after: ["build"], gate: { on_approve: null, on_revise: "build", on_kill: null } },
        ],
      } },
    };
    const planned = await engine.plan(spec, { name: "x" });
    if (planned.status !== "ready") throw new Error("expected build ready");
    await engine.stepDone(planned.runId, "build", { output: { value: "done" } });
    const result = await engine.usageReport(planned.runId, {
      dispatchId: "gate-call", stepId: "review", source: "gate_qa", usage: { tokens: 3 },
    });
    const audit = await engine.audit(planned.runId);
    expect(result).toMatchObject({ status: "ok", ledger: { spent: { tokens: 3 } } });
    expect(result).not.toHaveProperty("budget");
    expect(audit.steps.review?.spent).toEqual({});
  });

  it("rejects an unknown attributed step with a typed validation error", async () => {
    const { engine } = await subject();
    const planned = await engine.plan(linearSpec(), { name: "x" });
    await expect(engine.usageReport(planned.runId, {
      dispatchId: "unknown-step", stepId: "missing", source: "client", usage: { tokens: 1 },
    })).rejects.toMatchObject({ name: "ReceiptValidationError", errorType: "invalid_step" });
  });

  it("persists the unknown telemetry default on an accepted report", async () => {
    const { engine, store } = await subject();
    const planned = await engine.plan(linearSpec(), { name: "x" });
    await engine.usageReport(planned.runId, { dispatchId: "no-telemetry", source: "client", usage: { ms: 7 } });
    const run = await store.load(planned.runId);
    expect(run.receipts?.[0]?.telemetry).toEqual({ model: "unknown", durationMs: 0 });
    expect(usageDebits(run.events)[0]?.detail).toMatchObject({ model: "unknown", durationMs: 0 });
  });

  it("emits exactly one usage_debit for each ordinary, fanout, and judged legacy debit", async () => {
    const ordinary = await subject();
    const ordinaryPlan = await ordinary.engine.plan(linearSpec(), { name: "x" });
    if (ordinaryPlan.status !== "ready") throw new Error("expected ordinary step");
    await ordinary.engine.stepDone(ordinaryPlan.runId, "first", {
      output: { value: "done" }, usage: { tokens: 2 }, telemetry: { model: "worker", durationMs: 3 },
    });
    const ordinaryEvents = usageDebits((await ordinary.engine.audit(ordinaryPlan.runId)).events);
    expect(ordinaryEvents).toHaveLength(1);
    expect(ordinaryEvents[0]?.detail).toMatchObject({ source: "step_done", model: "worker", amount: { tokens: 2 } });

    const fanout = await subject({ connector: async ({ prompt }) => ({
      output: { value: prompt }, usage: { tokens: 3 }, telemetry: { model: "fanout-worker", durationMs: 4 },
    }) });
    const fanoutSpec = {
      version: 1,
      contracts: { Result: { value: "string" } },
      flows: { entry: "main", main: {
        input: { items: "string[]" }, output: { from: "${fan.output[0]}", contract: "Result" },
        steps: [{ id: "fan", fanout: {
          over: "${input.items}", concurrency: 1, isolation: "none", require: "all", merge: "sequential",
          steps: [{ do: "fan ${item}", out: "Result" }],
        } }],
      } },
    };
    const fanoutPlan = await fanout.engine.plan(fanoutSpec, { items: ["a"] });
    await waitForTerminal(fanout.engine, fanout.store, fanoutPlan.runId);
    const fanoutEvents = usageDebits((await fanout.engine.audit(fanoutPlan.runId)).events);
    expect(fanoutEvents).toHaveLength(1);
    {
      const run = await fanout.store.load(fanoutPlan.runId);
      expect(costOnly(spineSpent(run))).toEqual(costOnly(run.flowSpent));
    }
    expect(fanoutEvents[0]?.detail).toMatchObject({
      source: "fanout", model: "fanout-worker", amount: { tokens: 3 }, item: { itemIndex: 0, stage: 0, generation: 1 },
    });

    const judged = await subject({ judge: async () => ({
      holds: true, reason: "sound", model: "judge-model", usage: { tokens: 5, usd: 0.04 },
    }) });
    const judgedSpec = {
      version: 1,
      contracts: { Result: { value: "string" } },
      flows: { entry: "main", main: {
        input: { name: "string" }, output: { from: "${checked.output}", contract: "Result" },
        steps: [{ id: "checked", do: "checked", out: "Result", ensure: [{ judged: { statement: "sound", stakes: "cheap" } }] }],
      } },
    };
    const judgedPlan = await judged.engine.plan(judgedSpec, { name: "x" });
    if (judgedPlan.status !== "ready") throw new Error("expected judged step");
    await judged.engine.stepDone(judgedPlan.runId, "checked", { output: { value: "done" } });
    const judgedEvents = usageDebits((await judged.engine.audit(judgedPlan.runId)).events);
    expect(judgedEvents).toHaveLength(1);
    {
      const run = await judged.store.load(judgedPlan.runId);
      expect(costOnly(spineSpent(run))).toEqual(costOnly(run.flowSpent));
    }
    expect(judgedEvents[0]?.detail).toMatchObject({
      source: "judged", model: "judge-model", amount: { tokens: 5, usd: 0.04 }, usdSource: "legacy",
    });
  });

  it("uses real issuance ids for stepDone and connector fanout receipts and keeps the legacy fallback when none exists", async () => {
    const ordinary = await subject();
    const planned = await ordinary.engine.plan(linearSpec(), { name: "x" });
    if (planned.status !== "ready") throw new Error("expected ordinary step");
    const dispatchId = planned.ready[0]!.dispatchToken;
    await ordinary.engine.stepDone(planned.runId, "first", {
      output: { value: "done" }, usage: { tokens: 2 }, telemetry: { model: "worker", durationMs: 3 },
    }, dispatchId);
    const ordinaryReceipt = (await ordinary.store.load(planned.runId)).receipts?.[0];
    expect(ordinaryReceipt?.dispatchId).toBe(dispatchId);
    expect(ordinaryReceipt?.dispatchId).not.toMatch(/^legacy:/);

    const fanout = await subject({ connector: async ({ prompt }) => ({
      output: { value: prompt }, usage: { tokens: 3 }, telemetry: { model: "fanout-worker", durationMs: 4 },
    }) });
    const fanoutSpec = {
      version: 1,
      contracts: { Result: { value: "string" } },
      flows: { entry: "main", main: {
        input: { items: "string[]" }, output: { from: "${fan.output[0]}", contract: "Result" },
        steps: [{ id: "fan", fanout: {
          over: "${input.items}", concurrency: 1, isolation: "none", require: "all", merge: "sequential",
          steps: [{ do: "fan ${item}", out: "Result" }],
        } }],
      } },
    };
    const fanoutPlan = await fanout.engine.plan(fanoutSpec, { items: ["a"] });
    await waitForTerminal(fanout.engine, fanout.store, fanoutPlan.runId);
    const fanoutRun = await fanout.store.load(fanoutPlan.runId);
    const fanoutReceipt = fanoutRun.receipts?.find((receipt) => receipt.source === "fanout");
    const fanoutDispatchId = fanoutRun.steps.fan?.fanout?.items[0]?.acceptedDispatchToken;
    expect(fanoutDispatchId).toEqual(expect.any(String));
    expect(fanoutReceipt?.dispatchId).toBe(fanoutDispatchId);
    expect(fanoutReceipt?.dispatchId).not.toMatch(/^legacy:/);

    const judged = await subject({ judge: async () => ({
      holds: true, reason: "sound", model: "judge-model", usage: { tokens: 5 },
    }) });
    const judgedSpec = {
      version: 1,
      contracts: { Result: { value: "string" } },
      flows: { entry: "main", main: {
        input: { name: "string" }, output: { from: "${checked.output}", contract: "Result" },
        steps: [{ id: "checked", do: "checked", out: "Result", ensure: [{ judged: { statement: "sound", stakes: "cheap" } }] }],
      } },
    };
    const judgedPlan = await judged.engine.plan(judgedSpec, { name: "x" });
    if (judgedPlan.status !== "ready") throw new Error("expected judged step");
    await judged.engine.stepDone(judgedPlan.runId, "checked", { output: { value: "done" } }, judgedPlan.ready[0]!.dispatchToken);
    const judgedReceipt = (await judged.store.load(judgedPlan.runId)).receipts?.[0];
    expect(judgedReceipt?.dispatchId).toMatch(/^legacy:\d+$/);
  });

  it("books a judge's call whose use nobody measured, so its cost stays unknown instead of unmentioned", async () => {
    const judged = await subject({ judge: async () => ({ holds: true, reason: "sound", model: "judge-model", usage: {} }) });
    const spec = {
      version: 1,
      contracts: { Result: { value: "string" } },
      flows: { entry: "main", main: {
        input: { name: "string" }, output: { from: "${checked.output}", contract: "Result" },
        steps: [{ id: "checked", do: "checked", out: "Result", ensure: [{ judged: { statement: "sound", stakes: "cheap" } }] }],
      } },
    };
    const planned = await judged.engine.plan(spec, { name: "x" });
    if (planned.status !== "ready") throw new Error("expected judged step");
    await judged.engine.stepDone(planned.runId, "checked", { output: { value: "done" } }, planned.ready[0]!.dispatchToken);
    expect((await judged.store.load(planned.runId)).receipts).toMatchObject([{ source: "judged", amount: {} }]);
  });

  it('rejects client receipts in the reserved "legacy:" namespace', async () => {
    const { engine } = await subject();
    const planned = await engine.plan(linearSpec(), { name: "x" });
    await expect(engine.usageReport(planned.runId, { dispatchId: "legacy:2", source: "client", usage: { tokens: 1 } }))
      .rejects.toThrow(/reserved/);
  });

  it("still settles a judge-reported dispatch against the ledger without a receipt", async () => {
    const judged = await subject({ judge: async () => ({
      holds: true, reason: "sound", model: "judge-model", usage: { dispatches: 1, tokens: 5 },
    }) });
    const spec = {
      version: 1,
      contracts: { Result: { value: "string" } },
      flows: { entry: "main", main: {
        input: { name: "string" }, output: { from: "${checked.output}", contract: "Result" },
        steps: [{ id: "checked", do: "checked", out: "Result", ensure: [{ judged: { statement: "sound", stakes: "cheap" } }] }],
      } },
    };
    const planned = await judged.engine.plan(spec, { name: "x" });
    if (planned.status !== "ready") throw new Error("expected judged step");
    await judged.engine.stepDone(planned.runId, "checked", { output: { value: "done" } });
    const run = await judged.store.load(planned.runId);
    expect(run.flowSpent.dispatches).toBe(2); // engine reservation + judge-reported dispatch
    expect(usageDebits(run.events)).toHaveLength(1);
    expect(usageDebits(run.events)[0]?.detail).toMatchObject({ amount: { tokens: 5 } });
    // The judge named no price: the record says nothing about it, it does not say 0.
    expect(run.events.find((event) => event.type === "judged")?.detail).toMatchObject({ usage: { tokens: 5 } });
    expect((run.events.find((event) => event.type === "judged")?.detail as { usage: object }).usage).not.toHaveProperty("usd");
    expect(spineSpent(run).dispatches).toBeUndefined();
  });

  it("keeps the judged per-item fanout_ledger_debit event complete, dispatches included", async () => {
    const judged = await subject({
      connector: async ({ prompt }) => ({ output: { value: prompt }, usage: { tokens: 3 }, telemetry: { model: "fanout-worker", durationMs: 4 } }),
      judge: async () => ({ holds: true, reason: "sound", model: "", usage: { dispatches: 1, tokens: 5 } }),
    });
    const spec = {
      version: 1,
      contracts: { Result: { value: "string" } },
      flows: { entry: "main", main: {
        input: { items: "string[]" }, output: { from: "${fan.output[0]}", contract: "Result" },
        steps: [{ id: "fan", fanout: {
          over: "${input.items}", concurrency: 1, isolation: "none", require: "all", merge: "sequential",
          steps: [{ do: "fan ${item}", out: "Result", ensure: [{ judged: { statement: "sound", stakes: "cheap" } }] }],
        } }],
      } },
    };
    const planned = await judged.engine.plan(spec, { items: ["a"] });
    await waitForTerminal(judged.engine, judged.store, planned.runId);
    const run = await judged.store.load(planned.runId);
    const judgedItemDebits = run.events.filter((event) => event.type === "fanout_ledger_debit"
      && (event.detail as { source?: string }).source === "judged");
    expect(judgedItemDebits).toHaveLength(1);
    expect((judgedItemDebits[0]?.detail as { amount: unknown }).amount).toEqual({ dispatches: 1, tokens: 5 });
    const judgedReceipts = usageDebits(run.events).filter((event) => (event.detail as { source: string }).source === "judged");
    expect(judgedReceipts).toHaveLength(1);
    expect(judgedReceipts[0]?.detail).toMatchObject({ model: "unknown", amount: { tokens: 5 } });
    expect(run.status).toBe("completed");
  });

  it("names the in-flight attempt for a receipt on a consumer fanout item awaiting its result", async () => {
    const { engine } = await subject();
    const spec = {
      version: 1,
      contracts: { Result: { value: "string" } },
      flows: { entry: "main", main: {
        input: { items: "string[]" }, output: { from: "${fan.output[0]}", contract: "Result" },
        steps: [{ id: "fan", fanout: {
          over: "${input.items}", dispatch: "consumer", concurrency: 1, isolation: "none", require: "all", merge: "sequential",
          steps: [{ do: "fan ${item}", out: "Result" }],
        } }],
      } },
    };
    const planned = await engine.plan(spec, { items: ["a"] });
    if (planned.status !== "ready") throw new Error("expected a consumer item to be ready");
    const reported = await engine.usageReport(planned.runId, {
      dispatchId: "consumer-call-1", stepId: "fan/0", source: "consumer", usage: { tokens: 4 },
      telemetry: { model: "consumer-worker", durationMs: 9 },
    });
    expect(reported.status).toBe("ok");
    const events = usageDebits((await engine.audit(planned.runId)).events);
    expect(events).toHaveLength(1);
    expect(events[0]?.detail).toMatchObject({ attempt: 1, item: { itemIndex: 0 } });
  });

  it("keeps usage_debit cost totals equal to flow cost spend", async () => {
    const { engine } = await subject();
    const planned = await engine.plan(linearSpec({ twoSteps: true }), { name: "x" });
    if (planned.status !== "ready") throw new Error("expected first step");
    const second = await engine.stepDone(planned.runId, "first", {
      output: { value: "one" }, usage: { tokens: 2, ms: 10 }, telemetry: { model: "one", durationMs: 10 },
    });
    if (second.status !== "ready") throw new Error("expected second step");
    await engine.stepDone(planned.runId, "second", {
      output: { value: "two" }, usage: { tokens: 3, usd: 0.02 }, telemetry: { model: "two", durationMs: 20 },
    });
    const audit = await engine.audit(planned.runId);
    const totals = usageDebits(audit.events).reduce((sum, event) => {
      const amount = (event.detail as { amount: Record<string, number> }).amount;
      for (const key of ["tokens", "usd", "ms"] as const) sum[key] += amount[key] ?? 0;
      return sum;
    }, { tokens: 0, usd: 0, ms: 0 });
    expect(totals).toEqual({
      tokens: audit.flowSpent.tokens ?? 0,
      usd: audit.flowSpent.usd ?? 0,
      ms: audit.flowSpent.ms ?? 0,
    });
  });
});

function costOnly(budget: Record<string, number | undefined>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of ["tokens", "usd", "ms"]) if (budget[key] !== undefined && budget[key] !== 0) out[key] = budget[key]!;
  return out;
}
