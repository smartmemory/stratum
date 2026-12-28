import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareRuns, DataClientProvider, firstDifference, firstTurn, RunCompare, RunDetail, type DataClient } from "../src";
import type { RunDetail as RunDetailData } from "../src/data-client";
import { fakeClient, fakeDetail } from "./fixtures";

afterEach(cleanup);
const at = "2026-10-30T01:00:05Z";
const attempt = { attempt: 1, at };
const step = (id: string) => ({ id, kind: "do" as const, do: id });
const steps = [step("draft"), step("check"), step("extra"), step("publish")];
const left: RunDetailData = {
  ...fakeDetail, id: "left-run-1", displayStatus: "awaiting_gate", workflowVersion: "v1", project: { name: "paper-lane" }, steps,
  stepStates: {
    draft: { status: "succeeded", attempts: [attempt], output: { a: 1, b: "same" } },
    check: { status: "succeeded", attempts: [attempt], output: "checked" },
    extra: { status: "skipped", attempts: [] },
    publish: { status: "waiting_gate", attempts: [] },
  },
  events: [{ at, type: "skipped", stepId: "extra", detail: { reason: "not needed" } }],
};
const right: RunDetailData = {
  ...left, id: "right-run-2", status: "failed", displayStatus: "failed", workflowVersion: "v2", steps: [step("draft"), step("new-step"), step("check"), step("publish")],
  stepStates: {
    draft: { status: "succeeded", attempts: [attempt], output: { b: "same", a: 1 } },
    "new-step": { status: "succeeded", attempts: [attempt] },
    check: { status: "failed", attempts: [attempt], failure: { attempt: 1, reason: "no luck" } },
    publish: { status: "pending", attempts: [] },
  },
  events: [],
};
const client = (runs: RunDetailData[] = [left, right]): DataClient => fakeClient({
  async getRun(id) { return runs.find((run) => run.id === id) ?? null; },
  async listRuns() { return runs; },
}).client;
const mount = (ui: React.ReactNode, runs?: RunDetailData[]) => render(<DataClientProvider client={client(runs)}>{ui}</DataClientProvider>);

describe("compareRuns", () => {
  it("lines the steps up by name and says how each differs", () => {
    const rows = compareRuns(left, right);
    expect(rows.map((row) => [row.id, row.difference])).toEqual([["draft", null], ["new-step", "missing"], ["check", "status"], ["extra", "missing"], ["publish", "status"]]);
    expect(firstDifference(rows)?.id).toBe("new-step");
  });

  it("tells another wording from another outcome", () => {
    const other = { ...left, stepStates: { ...left.stepStates, draft: { ...left.stepStates.draft!, output: "x" }, publish: { status: "succeeded" as const, attempts: [] } } };
    const rows = compareRuns(left, other);
    expect(firstDifference(rows)).toMatchObject({ id: "draft", difference: "result" });
    expect(firstTurn(rows)?.id).toBe("publish");
  });

  it("finds nothing between a run and itself", () => expect(firstDifference(compareRuns(left, left))).toBeUndefined());
});

describe("RunCompare", () => {
  it("puts both runs beside each other and marks the first difference", async () => {
    const { container } = mount(<RunCompare runId="left-run-1" otherId="right-run-2" />);
    await waitFor(() => expect(container.querySelectorAll("[data-compare-step]")).toHaveLength(5));
    expect([...container.querySelectorAll("[data-first]")].map((row) => row.getAttribute("data-compare-step"))).toEqual(["new-step"]);
    expect(screen.getByTestId("compare-first").textContent).toContain("First difference: new-step, only in one run");
    expect(screen.getByTestId("compare-version").textContent).toBe("the workflow was changed between these runs");
  });

  it("tells skipped and waiting from failed, and opens each output", async () => {
    const onOpenRun = vi.fn();
    const { container } = mount(<RunCompare runId="left-run-1" otherId="right-run-2" onOpenRun={onOpenRun} />);
    const choose = async (id: string) => { fireEvent.click(await screen.findByRole("button", { name: id })); return screen.getByTestId("compare-step"); };
    expect((await choose("extra")).textContent).toMatch(/Skipped, this is not a failure\. Reason: not needed.*no such step/);
    expect((await choose("publish")).textContent).toMatch(/Waits for a decision, this is not a failure\..*Never started\./);
    const check = await choose("check");
    expect(check.textContent).toContain("checked");
    expect(check.textContent).toContain("Failed: no luck");
    expect(check.querySelectorAll(".sui-callout-bad")).toHaveLength(1);
    const side = container.querySelector<HTMLElement>('[data-run="right-run-2"]')!;
    fireEvent.click(within(side).getByRole("button", { name: "open this step" }));
    expect(onOpenRun).toHaveBeenCalledWith("right-run-2", "check");
  });

  it("does not claim the same workflow where a run recorded no version", async () => {
    mount(<RunCompare runId="left-run-1" otherId="right-run-2" />, [left, { ...right, workflowVersion: undefined }]);
    expect((await screen.findByTestId("compare-version")).textContent).toContain("unknown");
  });

  it("says when one of the two runs is gone", async () => {
    mount(<RunCompare runId="left-run-1" otherId="gone" />);
    expect(await screen.findByText("No run with id gone.")).toBeTruthy();
  });
});

describe("from a run", () => {
  it("offers only other runs of the same workflow", async () => {
    const onCompare = vi.fn();
    mount(<RunDetail runId="left-run-1" onCompare={onCompare} />, [left, right, { ...right, id: "other-flow", flowName: "build" }]);
    fireEvent.click(await screen.findByRole("button", { name: "compare with another run" }));
    const pick = await screen.findByLabelText("compare with");
    expect([...pick.querySelectorAll("option")].map((option) => option.getAttribute("value"))).toEqual(["", "right-run-2"]);
    fireEvent.change(pick, { target: { value: "right-run-2" } });
    expect(onCompare).toHaveBeenCalledWith("left-run-1", "right-run-2");
  });

  it("says so when there is nothing to compare with", async () => {
    mount(<RunDetail runId="left-run-1" onCompare={vi.fn()} />, [left]);
    fireEvent.click(await screen.findByRole("button", { name: "compare with another run" }));
    expect(await screen.findByText("No other run of this workflow is stored.")).toBeTruthy();
  });

  it("names who called, their session, the delivery and when the answer was taken", async () => {
    const by = { via: "mcp" as const, name: "claude-code", version: "2.1", session: "session-ada-1" };
    mount(<RunDetail runId="left-run-1" stepId="check" actions={(run) => <span>offer for {run.id}</span>} />, [{ ...left, events: [
      { at, type: "ready", stepId: "check", detail: { attempt: 1 }, by, delivery: "a1b2c3" },
      { at, type: "result", stepId: "check", detail: { attempt: 1, result: "checked" }, by: { via: "mcp", name: "compose-build" }, delivery: "a1b2c3" },
    ] }]);
    const calls = await screen.findByTestId("step-calls");
    expect(calls.textContent).toMatch(/on call ofClaude Code 2\.1 · session session-.*deliverya1b2c3answered byCompose · session not named.*confirmed.*taken over/);
    expect(screen.getByText("offer for left-run-1")).toBeTruthy();
    expect(screen.queryByText("Who called was not recorded for this run.")).toBeNull();
  });

  it("shows unknown on a run stored before callers were recorded", async () => {
    mount(<RunDetail runId="left-run-1" stepId="check" />, [{ ...left, events: [
      { at, type: "ready", stepId: "check", detail: { attempt: 1 } }, { at, type: "result", stepId: "check", detail: { attempt: 1 } },
    ] }]);
    expect((await screen.findByTestId("step-calls")).textContent).toMatch(/on call ofunknowndeliveryunknownanswered byunknown/);
    expect(screen.getByText("Who called was not recorded for this run.")).toBeTruthy();
  });
});
