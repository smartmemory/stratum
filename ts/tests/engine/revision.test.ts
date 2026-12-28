import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StratumEngine } from "../../src/engine/engine.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { workflowVersion } from "../../src/engine/revision.js";

let state: string;
beforeEach(async () => { state = await mkdtemp(join(tmpdir(), "stratum-revision-")); });
afterEach(async () => { await rm(state, { recursive: true, force: true }); });

const spec = (text = "write a line") => ({
  version: 1, contracts: { Out: { value: "string" } },
  flows: { entry: "main", main: { input: {}, output: { from: "${draft.output}", contract: "Out" }, steps: [{ id: "draft", do: text, out: "Out" }] } },
});

describe("workflowVersion", () => {
  it("is the version a run of that workflow stores", async () => {
    const engine = new StratumEngine({ stateRoot: state, evaluator: createEvaluator() });
    const planned = await engine.plan(spec(), {});
    expect(planned.revisionDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(workflowVersion(spec())).toEqual({ ok: true, version: planned.revisionDigest });
  });

  it("stays the same for another key order and changes with the content", () => {
    const { flows, ...rest } = spec();
    const version = (value: unknown) => { const out = workflowVersion(value); return out.ok ? out.version : null; };
    expect(version({ flows, ...rest })).toBe(version(spec()));
    expect(version(spec("write two lines"))).not.toBe(version(spec()));
  });

  it("gives no version for a workflow the engine refuses, with the engine's reasons", () => {
    const refused = workflowVersion({ version: 1, contracts: {}, flows: { entry: "gone" } });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.errors.length).toBeGreaterThan(0);
  });
});
