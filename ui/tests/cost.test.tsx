import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
// @ts-expect-error untyped .mjs
import { detail, summarize } from "../server/project.mjs";
import { StepDrawer } from "../src/components/StepDrawer";
import { money } from "../src/model/timing";
import { persistedRun } from "./fixtures";

/** A cost nobody measured is unknown, never $0.00 (COMP-V2-ACCEPTANCE-FIXES-1). */
const call = (usage?: object) => ({ attempt: 1, at: "2026-12-24T01:00:01Z", result: "r", ...(usage ? { usage } : {}) });
const receipt = (seq: number, stepId: string, amount: object, source = "step_done") => ({ seq, stepId, source, amount, dispatchId: `d${seq}` });
const step = (usage?: object, spent: object = {}) => ({ status: "succeeded", attempts: [call(usage)], spent: { dispatches: 1, ...spent } });
const run = (steps: object, receipts: object[], flowSpent: object = { dispatches: 1 }) => persistedRun({ steps, receipts, flowSpent });
const gate = { status: "waiting_gate", attempts: [], spent: {} };

describe("what a run cost", () => {
  // name | run | page text
  const ROWS: Array<[string, unknown, string]> = [
    ["a finished call nobody priced", run({ draft: step() }, []), "unknown"],
    ["a call with tokens and no price", run({ draft: step({ tokens: 9 }) }, [receipt(1, "draft", { tokens: 9 })]), "unknown"],
    ["a call measured as free", run({ draft: step({ usd: 0 }) }, [receipt(1, "draft", { usd: 0 })]), "$0.00"],
    ["a priced call", run({ draft: step({ usd: 0.42 }, { usd: 0.42 }) }, [receipt(1, "draft", { usd: 0.42 })], { dispatches: 1, usd: 0.42 }), "$0.42"],
    ["one priced, one not", run({ draft: step({ usd: 0.42 }, { usd: 0.42 }), critique: step() }, [receipt(1, "draft", { usd: 0.42 })], { dispatches: 2, usd: 0.42 }), "$0.42 + unknown"],
    ["less than a cent", run({ draft: step({ usd: 0.001 }, { usd: 0.001 }) }, [receipt(1, "draft", { usd: 0.001 })], { dispatches: 1, usd: 0.001 }), "<$0.01"],
    ["only a person's answer", run({ approve: gate }, [], {}), "—"],
    ["a call still at work", run({ draft: { status: "ready", attempts: [], spent: { dispatches: 1 } } }, []), "—"],
    ["a step set back costs nothing by itself", run({ approve: gate }, [{ seq: 1, source: "engine", amount: {}, dispatchId: "engine:step_reset:1" }], {}), "—"],
    ["an old run without receipts", run({ draft: step({ usd: 0.3 }, { usd: 0.3 }) }, [], { dispatches: 1, usd: 0.3 }), "$0.30"],
    ["a call inside a step that runs another flow", run({ wrap: { status: "succeeded", attempts: [], spent: {}, sub: { steps: { draft: step() } } } }, []), "unknown"],
    ["a call of a parallel item", run({ fan: { status: "succeeded", attempts: [], spent: { dispatches: 1 }, fanout: { items: [{ index: 0, status: "succeeded", attempts: [call()] }] } } }, []), "unknown"],
  ];
  it.each(ROWS)("%s", (_name, value, text) => expect(money(summarize(value).spent)).toBe(text));

  it("a step says it for itself, and only for the round since it was set back", () => {
    const view = detail(run({ draft: step({ usd: 0 }), critique: step() }, [
      receipt(1, "draft", { tokens: 4 }),
      { seq: 2, source: "engine", amount: {}, dispatchId: "engine:step_reset:2", detail: { reset: [{ stepId: "draft" }] } },
      receipt(3, "draft", { usd: 0 }),
    ]));
    expect(money(view.stepStates.draft.spent)).toBe("$0.00");
    expect(money(view.stepStates.critique.spent)).toBe("unknown");
    expect(money(view.spent)).toBe("$0.00 + unknown");
  });

  it("the step panel shows it", () => {
    const view = detail(run({ draft: step() }, []));
    render(<StepDrawer runId="r" step={view.steps[0]} state={view.stepStates.draft} events={[]} />);
    expect(screen.getByText(/^unknown · 1 dispatches$/)).toBeTruthy();
  });
});
