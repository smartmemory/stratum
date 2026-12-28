import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { plannedRunnerFacts, usedRunnerFacts } from "../../src/connectors/runner-facts.js";
import { StratumEngine, type EngineConnector } from "../../src/engine/engine.js";
import { StateStore } from "../../src/engine/state.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { inProject } from "../helpers/in_project.js";
import { testModels } from "../helpers/models.js";
import { tokenEchoingEngine } from "../helpers/token_echoing_engine.js";

// ── Setup ───────────────────────────────────────────────────────────────────
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))); });

const SECRET = "sk-ant-api03-PLANTED-SECRET-0123456789";
const planned = plannedRunnerFacts({ agent: "claude", model: testModels.claudeDefault, allowedTools: ["Read"], env: {} });
const record = { planned, used: usedRunnerFacts(planned, { model: testModels.claudeDefault, tools: ["Read"] }) };
const poisoned = { ...record, apiKey: SECRET, used: { ...record.used, note: SECRET, account: { value: SECRET, from: { layer: "reported", source: SECRET } } } };

async function subject(connector?: EngineConnector) {
  const root = await mkdtemp(join(tmpdir(), "stratum-runner-record-"));
  roots.push(root);
  const engine = tokenEchoingEngine(inProject(new StratumEngine({ stateRoot: root, evaluator: createEvaluator(), ...(connector ? { connector } : {}) })));
  return { root, engine, store: new StateStore(root) };
}
const spec = (steps: unknown[], from: string) => ({
  version: 1, contracts: { Result: { value: "string" } },
  flows: { entry: "main", main: { input: { items: "string[]" }, output: { from, contract: "Result" }, steps } },
});
async function written(root: string): Promise<string> {
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  return (await Promise.all(files.map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")))).join("\n");
}
const oneStep = spec([{ id: "work", do: "work", out: "Result", attempts: 1 }], "${work.output}");

// ── Tests ───────────────────────────────────────────────────────────────────
describe("runner record of an attempt", () => {
  it("keeps what was planned and what was used, survives a restart and drops everything else", async () => {
    const { root, engine, store } = await subject();
    const run = await engine.plan(oneStep, { items: [] });
    const done = await engine.stepDone(run.runId, "work", {
      output: { value: "ok" }, telemetry: { durationMs: 5, model: testModels.claudeDefault, runner: poisoned } as never,
    });
    expect(done.status).toBe("completed");
    const kept = (await store.load(run.runId)).steps.work!.attempts[0]!.runner!;
    expect(kept.planned).toEqual(record.planned);
    expect(kept.used.model).toMatchObject({ value: testModels.claudeDefault });
    expect(kept.used.account).toMatchObject({ value: "unknown" });
    expect(await written(root)).not.toContain("PLANTED");
  });

  it("keeps the record of each item of a fan-out", async () => {
    const { root, engine, store } = await subject(async () => ({
      output: { value: "ok" }, telemetry: { durationMs: 5, model: testModels.claudeDefault, runner: poisoned } as never,
    }));
    const run = await engine.plan(spec([
      { id: "fan", fanout: { over: "${input.items}", steps: [{ do: "one ${item}", out: "Result" }], concurrency: 1, isolation: "none", require: "all", merge: "sequential" } },
    ], "${fan.output[0]}"), { items: ["a"] });
    await expect.poll(async () => (await store.load(run.runId)).status, { timeout: 10_000 }).not.toBe("running");
    const stored = await store.load(run.runId);
    expect(JSON.stringify(stored.steps.fan)).toContain('"runner":{"planned"');
    expect(await written(root)).not.toContain("PLANTED");
  });

  it("records nothing for a client that sends none, and never fails a step over a broken record", async () => {
    for (const [runner, expected] of [[undefined, false], [{}, true]] as const) {
      const { engine, store } = await subject();
      const run = await engine.plan(oneStep, { items: [] });
      const done = await engine.stepDone(run.runId, "work", {
        output: { value: "ok" }, telemetry: { durationMs: 5, model: "m", ...(runner ? { runner } : {}) } as never,
      });
      expect(done.status).toBe("completed");
      const attempt = (await store.load(run.runId)).steps.work!.attempts[0]!;
      expect("runner" in attempt).toBe(expected);
      if (expected) expect(attempt.runner!.used.model).toEqual({ value: "unknown", reason: "Nobody recorded it." });
    }
  });
});
