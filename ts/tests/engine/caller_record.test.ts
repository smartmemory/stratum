import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StratumEngine, type EngineConnector, type EngineResponse, type ReadyEntry } from "../../src/engine/engine.js";
import { cliCaller, mcpCaller } from "../../src/engine/caller.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { type AuditEvent, type Caller, StateStore } from "../../src/engine/state.js";
import { assertEvent } from "../../src/mcp/contracts.js";
import { inProject } from "../helpers/in_project.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

const ada: Caller = { name: "claude-code", version: "2.1.0", via: "mcp", session: "session-ada", connection: "c0ffee01" };
const bob: Caller = { name: "codex", via: "mcp", connection: "c0ffee02" };
const contracts = { Result: { value: "string" }, Batch: { items: "string[]" } };
const flow = {
  version: 1, contracts, flows: { entry: "main", main: {
    input: { name: "string" }, output: { from: "${work.output}", contract: "Result" }, max_rounds: 3,
    steps: [
      { id: "work", do: "work ${input.name}", out: "Result", attempts: 3 },
      { id: "fixed", after: ["work"], set: { value: '"fixed"' }, out: "Result" },
      { id: "review", after: ["fixed"], gate: { on_approve: null, on_revise: "work", on_kill: null } },
    ],
  } },
};

async function subject(caller?: () => Caller | undefined, connector?: EngineConnector) {
  const root = await mkdtemp(join(tmpdir(), "stratum-caller-")); roots.push(root);
  const engine = (who = caller) => inProject(new StratumEngine({
    stateRoot: root, evaluator: createEvaluator(), ...(who ? { caller: who } : {}), ...(connector ? { connector } : {}),
  }));
  return { engine, store: new StateStore(root) };
}
function ready(response: EngineResponse): ReadyEntry {
  if (response.status !== "ready" || !response.ready[0]) throw new Error(`expected a ready step, got ${response.status}`);
  return response.ready[0];
}
const mark = (token: string | undefined) => createHash("sha256").update(token ?? "").digest("hex").slice(0, 12);
const last = (events: AuditEvent[], type: string, stepId?: string) => {
  const hit = events.filter((event) => event.type === type && (stepId === undefined || event.stepId === stepId)).at(-1);
  if (!hit) throw new Error(`no ${type} event`);
  return hit;
};

describe("who called, in the record of a run", () => {
  it("keeps caller, session, delivery and answer of a step together", async () => {
    const { engine, store } = await subject(() => ada);
    const planned = await engine().plan(flow, { name: "x" });
    const entry = ready(planned);
    await engine(() => bob).stepDone(planned.runId, entry.id, { output: { value: "done" } }, entry.dispatchToken);
    const { events } = await store.load(planned.runId);
    expect(last(events, "planned").by).toEqual(ada);
    expect(last(events, "ready", "work")).toMatchObject({ by: ada, delivery: mark(entry.dispatchToken) });
    expect(last(events, "result", "work")).toMatchObject({ by: bob, delivery: mark(entry.dispatchToken) });
    // A step Stratum works out itself was answered by nobody else.
    expect(last(events, "result", "fixed").by).toEqual({ name: "stratum", via: "engine" });
    expect(JSON.stringify(events)).not.toContain(entry.dispatchToken);
    for (const event of events) await assertEvent(event);
  });

  it("names who decided a gate, and the round it was decided for", async () => {
    const { engine, store } = await subject(() => ada);
    const planned = await engine().plan(flow, { name: "x" });
    const entry = ready(planned);
    await engine().stepDone(planned.runId, entry.id, { output: { value: "done" } }, entry.dispatchToken);
    const token = (await store.load(planned.runId)).steps.review?.gateToken;
    await engine(() => bob).gateResolve(planned.runId, "review", "approve", token!);
    const { events } = await store.load(planned.runId);
    expect(last(events, "gate_waiting", "review").delivery).toBe(mark(token));
    expect(last(events, "gate_resolved", "review")).toMatchObject({ by: bob, delivery: mark(token) });
    expect(JSON.stringify(events)).not.toContain(token);
  });

  it("names the caller on a failed answer, and gives the next attempt a delivery of its own", async () => {
    const { engine, store } = await subject(() => ada);
    const planned = await engine().plan(flow, { name: "x" });
    const first = ready(planned);
    const second = ready(await engine().stepDone(planned.runId, first.id, { failure: "no luck" }, first.dispatchToken));
    const { events } = await store.load(planned.runId);
    expect(last(events, "result", "work")).toMatchObject({ by: ada, delivery: mark(first.dispatchToken) });
    expect(last(events, "ready", "work").delivery).toBe(mark(second.dispatchToken));
  });

  it("says Stratum itself for a run it works on in the background", async () => {
    const connector = (async () => ({ output: { value: "done" } })) as unknown as EngineConnector;
    const { engine, store } = await subject(() => ada, connector);
    const own = engine();
    const { runId } = await own.flowRunBg(flow, { name: "x" });
    await expect.poll(async () => (await store.load(runId)).steps.review?.status, { timeout: 10_000 }).toBe("waiting_gate");
    const { events } = await store.load(runId);
    expect(last(events, "planned").by).toEqual(ada);
    expect(last(events, "result", "work").by).toEqual({ name: "stratum", via: "engine" });
  });

  it("keeps each item of a hand fan-out with its own delivery", async () => {
    const { engine, store } = await subject(() => ada);
    const planned = await engine().plan({
      version: 1, contracts, flows: { entry: "main", main: { input: { name: "string" }, output: { from: "${prep.output}", contract: "Batch" }, steps: [
        { id: "prep", do: "prep", out: "Batch" },
        { id: "fan", fanout: { over: "${prep.output.items}", concurrency: 2, isolation: "none", require: "all", merge: "sequential", dispatch: "consumer", steps: [{ do: "fan ${item}", out: "Result" }] } },
      ] } },
    }, { name: "x" });
    const prep = ready(planned);
    const items = await engine().stepDone(planned.runId, prep.id, { output: { items: ["a", "b"] } }, prep.dispatchToken);
    if (items.status !== "ready") throw new Error(items.status);
    const second = items.ready[1]!;
    await engine(() => bob).stepDone(planned.runId, second.id, { output: { value: "b" } }, second.dispatchToken);
    const { events } = await store.load(planned.runId);
    expect(events.filter((event) => event.type === "fanout_item_ready").map((event) => event.delivery)).toEqual(items.ready.map((entry) => mark(entry.dispatchToken)));
    expect(last(events, "fanout_attempt_result", "fan")).toMatchObject({ by: bob, delivery: mark(second.dispatchToken), detail: { itemIndex: 1 } });
    for (const event of events) await assertEvent(event);
  });

  it("takes a session only from who has one", () => {
    const env = { CLAUDE_CODE_SESSION_ID: "claude-session" };
    expect(mcpCaller({ name: "claude-code", version: "2" }, env)).toMatchObject({ name: "claude-code", version: "2", session: "claude-session", via: "mcp" });
    expect(mcpCaller({ name: "compose-build", version: "1" }, env)).not.toHaveProperty("session");
    expect(mcpCaller(undefined, {})).not.toHaveProperty("name");
    expect(cliCaller({ ...env, STRATUM_CALLER: "Compose" })).toEqual({ via: "cli", name: "Compose" });
    expect(cliCaller({ STRATUM_CALLER_SESSION: "own" })).toEqual({ via: "cli", session: "own" });
  });

  it("writes nothing where nobody said who calls", async () => {
    const { engine, store } = await subject();
    const planned = await engine().plan(flow, { name: "x" });
    const entry = ready(planned);
    await engine().stepDone(planned.runId, entry.id, { output: { value: "done" } }, entry.dispatchToken);
    for (const event of (await store.load(planned.runId)).events) {
      expect(event).not.toHaveProperty("by");
      expect(event).not.toHaveProperty("delivery");
    }
  });
});
