import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module
import { detail } from "../server/project.mjs";

// Every value here is invented.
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
    // The record itself is not touched (nor the flow the builder opens and saves: label-secrets.test.ts). The page hides it in a step text too.
    expect(JSON.stringify(stored)).toBe(before);
    expect(view.steps[0]).toMatchObject({ do: "write password=[hidden] down" });
  });

  it("who called and the delivery reach the page, a key in a name does not", () => {
    const by = { via: "mcp", name: "claude-code", session: "s-1" };
    const stored = { ...run({}), events: [{ at: "2026-12-24T00:00:00Z", type: "result", stepId: "token", detail: {}, by, delivery: "a1b2c3" }, { at: "2026-12-24T00:00:00Z", type: "planned", by: { via: "cli", name: KEY } }] };
    const { events } = detail(stored) as { events: unknown[] };
    expect(events[0]).toMatchObject({ by, delivery: "a1b2c3" });
    expect(JSON.stringify(events)).not.toContain(KEY);
  });

  it("ordinary answers read as before", () => {
    const output = { tokens: 5200, tokenCount: "12", note: "sk-learn was used, the bearer of news and three tokens", commit: "9e7a5ff".repeat(5), password: null, author: "x" };
    const view = detail(run(output));
    expect((view as { output?: unknown }).output).toEqual(output);
    expect(view.stepStates.token).toMatchObject({ status: "succeeded", output });
  });
});
