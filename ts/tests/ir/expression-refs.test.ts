import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { projectStatus } from "../../src/cli/query_gate.js";
import { SpecValidationError, StratumEngine } from "../../src/engine/engine.js";
import { StateStore } from "../../src/engine/state.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { validateSpec } from "../../src/ir/validate.js";
import { tokenEchoingEngine } from "../helpers/token_echoing_engine.js";
import { inProject } from "../helpers/in_project.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

type Extra = Record<string, unknown>;
interface Change { step?: number; fields?: Extra; stage?: Extra }
/** filter -> loose -> ask (gate), filter -> each (fanout), join (set) -> note, with one field replaced per case. */
const spec = (change: Change = {}) => {
  const steps: Extra[] = [
    { id: "filter", do: "filter ${input.region}", out: "Part" },
    { id: "loose", after: ["filter"], do: "no contract" },
    { id: "ask", after: ["loose"], gate: { on_approve: null, on_revise: null, on_kill: null } },
    { id: "each", after: ["filter"], fanout: {
      over: "${filter.output.rows}", concurrency: 1, isolation: "none", require: "all", merge: "sequential",
      steps: [{ do: "row ${item}", out: "Part", ...change.stage }],
    } },
    { id: "join", after: ["each", "ask"], set: { summary: "result.filter.summary", rows: "result.filter.rows" }, out: "Part" },
    { id: "note", after: ["join"], do: "note", out: "Part" },
  ];
  if (change.step !== undefined) Object.assign(steps[change.step]!, change.fields);
  return {
    version: 1,
    contracts: { Part: { summary: "string", rows: "string[]", more: "object?" } },
    flows: { entry: "main", main: {
      input: { region: "string", limits: "object" }, output: { from: "${note.output}", contract: "Part" }, steps,
    } },
  };
};
const set = (summary: string): Change => ({ step: 4, fields: { set: { summary, rows: "result.filter.rows" } } });
const at = (step: number, field: string) => `flows.main.steps[${step}].${field}`;

// name | change | code | path | words the message carries
const REFUSED: Array<[string, Change, string, string, string]> = [
  ["unknown step in set", set("result.filterz.summary"), "REF_UNKNOWN_STEP", at(4, "set.summary"), "filterz"],
  ["unknown input in set", set("input.regionn"), "REF_UNKNOWN_PATH", at(4, "set.summary"), "input.regionn"],
  ["unknown field of a known step in set", set("result.filter.sumary"), "REF_UNKNOWN_PATH", at(4, "set.summary"), "result.filter.sumary"],
  ["a ${} reference in set", set("${filter.output.summary}"), "REF_IN_EXPRESSION", at(4, "set.summary"), "result.<step>.<field>"],
  ["a ${} reference inside a quoted text", { step: 5, fields: { when: "input.region == '${input.region}'" } }, "REF_IN_EXPRESSION", at(5, "when"), "plain expression"],
  ["unknown step in when", { step: 5, fields: { when: "result.joined.summary == 'x'" } }, "REF_UNKNOWN_STEP", at(5, "when"), "joined"],
  ["unknown input deep in when", { step: 5, fields: { when: "input.region == 'x' || !(len(input.lmits) > 1)" } }, "REF_UNKNOWN_PATH", at(5, "when"), "input.lmits"],
  ["a step named without result", { step: 5, fields: { when: "filter.summary == 'x'" } }, "REF_UNKNOWN_NAME", at(5, "when"), "filter"],
  ["a gate's output", { step: 5, fields: { when: "result.ask.outcome == 'approve'" } }, "REF_UNKNOWN_PATH", at(5, "when"), "gate"],
  ["a fanout read without its place", { step: 5, fields: { when: "result.each.summary == 'x'" } }, "REF_UNKNOWN_PATH", at(5, "when"), "result.each.summary"],
  ["item outside a fanout", { step: 5, fields: { when: "item == 'x'" } }, "REF_INVALID_SCOPE", at(5, "when"), "item"],
  ["broken expression", { step: 5, fields: { when: "input.region ==" } }, "EXPR_INVALID", at(5, "when"), "cannot be read"],
  ["ensure on a field the output lacks", { step: 5, fields: { ensure: [{ expr: "result.sumary != ''" }] } }, "REF_UNKNOWN_PATH", at(5, "ensure[0].expr"), "Part"],
  ["ensure on an unknown input", { step: 5, fields: { ensure: [{ expr: "result.summary == input.regionn" }] } }, "REF_UNKNOWN_PATH", at(5, "ensure[0].expr"), "input.regionn"],
  ["until on a field the output lacks", { step: 5, fields: { iterate: { max: 2, until: "result.sumary == 'x'" } } }, "REF_UNKNOWN_PATH", at(5, "iterate.until"), "result.sumary"],
  ["fanout stage when", { stage: { when: "result.filterz.summary == item" } }, "REF_UNKNOWN_STEP", at(3, "fanout.steps[0].when"), "filterz"],
  ["fanout stage ensure", { stage: { ensure: [{ expr: "result.sumary == item" }] } }, "REF_UNKNOWN_PATH", at(3, "fanout.steps[0].ensure[0].expr"), "result.sumary"],
];

const RIGHT: Array<[string, Change]> = [
  ["the spec as written", {}],
  ["whole values", set("str(result.filter)")],
  ["an index into a list", { step: 5, fields: { when: "result.filter.rows[0] == 'a' && len(result) > 0" } }],
  ["fields of an open object", { step: 5, fields: { when: "input.limits.any.thing == 1 && result.filter.more.x == 1" } }],
  ["a guard for a skipped step", { step: 5, fields: { when: "'join' in result && result.join.summary != ''" } }],
  ["a step that declares no shape", { step: 5, fields: { when: "result.loose.ok == true" } }],
  ["one item of a fanout", { step: 5, fields: { when: "result.each[0].summary == 'x'" } }],
  ["own output in ensure and until", { step: 5, fields: { ensure: [{ expr: "result.rows[0] == input.region" }], iterate: { max: 2, until: "result.summary == 'x'" } } }],
  ["own output of no known shape", { step: 1, fields: { ensure: [{ expr: "result.ok == true" }] } }],
  ["item in a stage", { stage: { when: "item != 'x' && result.filter.summary != ''", ensure: [{ expr: "result.summary == item" }] } }],
];

describe("names in plain expressions", () => {
  it.each(REFUSED)("refuses %s, with its place", (_name, change, code, path, words) => {
    const result = validateSpec(spec(change));
    expect(result).toMatchObject({ ok: false, errors: [{ code, path }] });
    expect(result.ok ? "" : result.errors[0]!.message).toContain(words);
  });

  it.each(RIGHT)("accepts %s", (_name, change) => {
    expect(validateSpec(spec(change))).toMatchObject({ ok: true });
  });

  it("says why a step id with a dash cannot be named", () => {
    const dashed = spec({ step: 5, fields: { when: "result.no-shape.ok == true" } });
    const steps = dashed.flows.main.steps;
    steps[1]!.id = "no-shape";
    steps[2]!.after = ["no-shape"];
    const result = validateSpec(dashed);
    expect(result).toMatchObject({ ok: false, errors: [{ code: "REF_UNKNOWN_STEP", path: at(5, "when") }] });
    expect(result.ok ? "" : result.errors[0]!.message).toContain("no-shape as minus");
  });
});

describe("plan, background start and runs on their way", () => {
  const subject = async () => {
    const root = await mkdtemp(join(tmpdir(), "stratum-expr-refs-"));
    roots.push(root);
    return { root, engine: tokenEchoingEngine(inProject(new StratumEngine({ stateRoot: root, evaluator: createEvaluator() }))) };
  };

  it("refuse the mistake before a run exists", async () => {
    const { root, engine } = await subject();
    const bad = spec(set("result.filterz.summary"));
    const input = { region: "north", limits: {} };
    for (const start of [() => engine.plan(bad, input), () => engine.flowRunBg(bad, input)]) {
      const error = await start().then(() => undefined, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(SpecValidationError);
      expect((error as SpecValidationError).errors).toMatchObject([{ code: "REF_UNKNOWN_STEP", path: at(4, "set.summary") }]);
    }
    expect(await readdir(root)).toEqual([]);
  });

  it("a run that began before the check goes on to its end", async () => {
    const { root, engine } = await subject();
    const flow = (when: string) => ({
      version: 1, contracts: { Part: { summary: "string" } },
      flows: { entry: "main", main: { input: { region: "string" }, output: { from: "${last.output}", contract: "Part" }, steps: [
        { id: "first", do: "first", out: "Part" },
        { id: "maybe", after: ["first"], do: "maybe", out: "Part", when },
        { id: "last", after: ["maybe"], do: "last", out: "Part" },
      ] } },
    });
    const planned = await engine.plan(flow("input.region == 'south'"), { region: "north" });
    const store = new StateStore(root);
    const run = await store.load(planned.runId);
    const old = flow("result.frist.summary == 'x'");
    expect(validateSpec(old).ok).toBe(false);
    run.spec = old as never;
    await store.save(run);

    expect(await engine.stepDone(planned.runId, "first", { output: { summary: "a" } })).toMatchObject({ status: "ready", ready: [{ id: "last" }] });
    expect(await engine.stepDone(planned.runId, "last", { output: { summary: "b" } })).toMatchObject({ status: "completed" });
  });

  it("an old run stopped at its gate still reads as killed", () => {
    const old = { version: 1, contracts: { Part: { summary: "string" } }, flows: { entry: "main", main: {
      input: {}, output: { from: "${first.output}", contract: "Part" }, steps: [
        { id: "first", do: "first", out: "Part", when: "result.gone.summary == 'x'" },
        { id: "ask", after: ["first"], gate: { on_approve: null, on_revise: null, on_kill: null } },
      ] } } };
    expect(validateSpec(old).ok).toBe(false);
    expect(projectStatus({ status: "failed", failure: { attempt: 0, reason: "gate ask killed flow" }, steps: {}, spec: old, flowName: "main" } as never)).toBe("killed");
  });
});
