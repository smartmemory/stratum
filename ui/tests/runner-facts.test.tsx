import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StepDrawer } from "../src/components/StepDrawer";
// @ts-expect-error plain JS module
import { detail } from "../server/project.mjs";

// ── Fixtures ────────────────────────────────────────────────────────────────
const at = "2026-12-24T13:00:00.000Z";
const flow = { layer: "flow", source: "this step in the flow" };
const facts = (model: unknown) => ({
  runner: { value: "claude", from: flow }, account: { value: ".claude-seat2", default: "default sign-in on this computer", from: { layer: "env", source: "CLAUDE_CONFIG_DIR" } },
  protocol: { value: "Claude Agent SDK", from: { layer: "enforced", source: "fixed by this runner" } }, model,
  effort: { value: "unknown", reason: "No effort is set." }, tools: { value: ["Read", "Edit"], without: ["Bash"], from: flow },
  access: { value: "unknown", reason: "Claude has no fixed limit for files." }, network: { value: "unknown", reason: "None known." }, approval: { value: "never asks", from: flow }, lookedUpAt: at,
});
const runner = {
  planned: facts({ value: "claude-planned", default: "claude-usual", from: { layer: "profile", source: "the flow's saved agent profile" } }),
  used: facts({ value: "claude-really-used", from: { layer: "reported", source: "reported by the runner" } }),
};
const attempt = (extra = {}) => ({ attempt: 1, at, result: "ok", ...extra });
const view = (step: Record<string, unknown>, state: Record<string, unknown>) => detail({
  id: "r1", flowName: "main", status: "running", rounds: 0, flowSpent: {}, events: [], input: {},
  spec: { version: 1, flows: { entry: "main", main: { steps: [{ id: "work", ...step }] } } }, steps: { work: { status: "succeeded", spent: {}, ...state } },
});
const show = (step: Record<string, unknown>, state: Record<string, unknown>) => {
  const run = view(step, state);
  render(<StepDrawer runId="r1" step={run.steps[0]} state={run.stepStates.work} events={[]} />);
};
afterEach(cleanup);

// ── Tests ───────────────────────────────────────────────────────────────────
describe("what an attempt ran on", () => {
  it("shows the plan next to what was used, with source, default and time", () => {
    show({ do: "work" }, { attempts: [attempt({ runner })] });
    const table = screen.getByRole("table", { name: "what attempt 1 ran on" });
    const model = within(table).getByRole("row", { name: /^model/ });
    expect(model.textContent).toContain("claude-planned");
    expect(model.textContent).toContain("the flow's saved agent profile, otherwise claude-usual");
    expect(model.textContent).toContain("claude-really-used");
    expect(within(table).getByRole("row", { name: /^tools/ }).textContent).toContain("Read, Edit, without Bash");
    expect(within(table).getByRole("row", { name: /^files/ }).textContent).toContain("unknownClaude has no fixed limit for files.");
    expect(within(table).getAllByRole("row")).toHaveLength(10);
    expect(table.parentElement!.textContent).toMatch(/looked up .+ before the start/);
  });

  it("says unknown for an attempt nobody recorded it for, and nothing for a step without an agent", () => {
    show({ do: "work" }, { attempts: [attempt({ model: "sonnet" })] });
    expect(screen.getByTestId("runner-facts").textContent).toContain("unknown. Nobody recorded the runner, account, tools or limits of this attempt.");
    cleanup();
    show({ set: { value: "1" } }, { attempts: [attempt()] });
    expect(screen.queryByTestId("runner-facts")).toBeNull();
  });

  it("follows the opened attempt and shows the last one otherwise", () => {
    show({ do: "work" }, { attempts: [attempt(), attempt({ attempt: 2, runner })] });
    expect(screen.getByRole("table", { name: "what attempt 2 ran on" })).toBeTruthy();
    fireEvent.click(screen.getAllByTitle("show all")[0]!);
    expect(screen.getByTestId("runner-facts").textContent).toContain("Nobody recorded");
  });

  it("shows it for each item of a fan-out", () => {
    show({ fanout: { over: "x", steps: [{ do: "one" }] } }, { attempts: [], fanout: { items: [{ index: 0, status: "succeeded", attempts: [attempt({ runner })] }] } });
    expect(screen.queryByTestId("runner-facts")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /#0/ }));
    expect(screen.getByRole("table", { name: "what attempt 1 ran on" }).textContent).toContain("claude-really-used");
  });

  it("still hides a key that stands in an old or foreign record", () => {
    const key = "sk-" + "ant-api03-PLANTED0123456789abcdefghij";
    const bad = { ...runner, used: { ...runner.used, account: { value: key, from: flow } }, extra: key };
    expect(JSON.stringify(view({ do: "work" }, { attempts: [attempt({ runner: bad })] }))).not.toContain("PLANTED");
  });
});
