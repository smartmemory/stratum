import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module
import { detail } from "../server/project.mjs";

// COMP-V2-ACCEPTANCE-FIXES-1, A05 N8. Every value here is invented.
const KEY = "sk-" + "invented0123456789abcdef";
const run = (output: unknown) => ({
  id: "r1", flowName: "main", status: "complete", rounds: 0, flowSpent: {},
  spec: { version: 1, flows: { entry: "main", main: { steps: [{ id: "token", do: "write password=keep-in-the-spec down" }] } } },
  input: { code: "A1", apiKey: "my-invented-key" },
  steps: { token: { status: "succeeded", output, attempts: [{ attempt: 1, at: "2026-12-24T00:00:00Z", result: output, failure: { attempt: 1, reason: `refused ${KEY}` } }] } },
  events: [{ at: "2026-12-24T00:00:00Z", type: "step_done", stepId: "token", detail: { note: "Bearer invented-bearer-0123456789" } }],
  output,
});

describe("what looks like a password or key is not shown", () => {
  it("in the answer, the attempts, the events, the input and the end result", () => {
    const stored = run({ outcome: "complete", password: "hunter2", note: `use password: hunter2 and ${KEY}, then go on`, list: [{ access_token: "abc" }] });
    const before = JSON.stringify(stored);
    const view = detail(stored);
    const shown = JSON.stringify({ ...view, steps: [] });
    for (const secret of ["hunter2", KEY, "my-invented-key", "invented-bearer", "\"abc\""]) expect(shown).not.toContain(secret);
    expect((view as { output?: unknown }).output).toEqual({ outcome: "complete", password: "[hidden]", note: "use password: [hidden] and [hidden], then go on", list: [{ access_token: "[hidden]" }] });
    // The record itself and the flow the builder opens and saves are not touched.
    expect(JSON.stringify(stored)).toBe(before);
    expect(view.steps[0]).toMatchObject({ do: "write password=keep-in-the-spec down" });
  });

  it("ordinary answers read as before", () => {
    const output = { tokens: 5200, tokenCount: "12", note: "sk-learn was used, the bearer of news and three tokens", commit: "9e7a5ff".repeat(5), password: null, author: "x" };
    const view = detail(run(output));
    expect((view as { output?: unknown }).output).toEqual(output);
    expect(view.stepStates.token).toMatchObject({ status: "succeeded", output });
  });
});
