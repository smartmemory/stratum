import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DataClientProvider, GatesInbox, RunDetail, RunsList, type DataClient } from "../src";
import type { RunDetail as RunDetailData, RunSummary } from "../src/data-client";
import { fakeClient, fakeDetail, fakeGate } from "./fixtures";

// Proof that no screen fetches: any network call fails the test.
const fetchSpy = vi.fn(() => { throw new Error("component called fetch"); });
beforeEach(() => { vi.stubGlobal("fetch", fetchSpy); fetchSpy.mockClear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); expect(fetchSpy).not.toHaveBeenCalled(); });

const mount = (client: DataClient, ui: React.ReactNode) => render(<DataClientProvider client={client}>{ui}</DataClientProvider>);

describe("RunsList", () => {
  it("names each run's project, unless the host already shows it", async () => {
    const { client } = fakeClient({ async listRuns() {
      const row = { ...fakeDetail, project: { name: "paper-lane" } };
      return [row, { ...row, id: "run-shown", projectShown: true }, { ...row, id: "run-old", project: undefined }];
    } });
    const { container } = mount(client, <RunsList onOpenRun={vi.fn()} />);
    await waitFor(() => expect(container.querySelectorAll("[data-run-id]")).toHaveLength(3));
    const text = (id: string) => container.querySelector(`[data-run-id="${id}"] .sui-runs-sub`)!.textContent;
    expect(text("run-aaaa1111")).toContain("paper-lane");
    expect(text("run-shown")).not.toContain("paper-lane");
    expect(text("run-old")).toContain("project not recorded");
  });

  it("renders rows from listRuns, filters, and opens a run through the callback", async () => {
    const { client, calls } = fakeClient();
    const onOpenRun = vi.fn();
    const { container } = mount(client, <RunsList onOpenRun={onOpenRun} now={Date.parse("2026-10-30T02:00:00Z")} />); // setup change: the default tab is time-based, so pin the clock to the fixtures
    await screen.findByText("review the draft");
    expect(container.querySelectorAll("[data-run-id]")).toHaveLength(2);
    fireEvent.click(screen.getByRole("tab", { name: "awaiting gate" }));
    expect(container.querySelectorAll("[data-run-id]")).toHaveLength(1);
    fireEvent.click(container.querySelector('[data-run-id="run-aaaa1111"]')!);
    expect(onOpenRun).toHaveBeenCalledWith("run-aaaa1111");
    expect(calls.map((call) => call.method)).toEqual(["listRuns"]);
  });
});

describe("RunsList when it cannot be read, and its filters", () => {
  it("says it in words, keeps the raw text to the console and reads again on request", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const good = fakeClient().client;
    let broken = true;
    mount({ ...good, listRuns: async () => { if (broken) throw new Error("/runs: HTTP 500"); return good.listRuns(); } }, <RunsList onOpenRun={vi.fn()} filter="all" />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load this from Stratum.");
    expect(alert.textContent).not.toContain("HTTP");
    expect(warn).toHaveBeenCalledWith(expect.any(String), "/runs: HTTP 500");
    broken = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("review the draft");
    expect(screen.queryByRole("alert")).toBeNull();
    warn.mockRestore();
  });

  it("failed counts no run that a person cancelled or killed; these have their own filter", async () => {
    const base = (await fakeClient().client.listRuns())[0]!;
    const run = (displayStatus: RunSummary["displayStatus"]) => ({ ...base, id: `run-${displayStatus}`, displayStatus, waitingGates: 0 });
    const { container } = mount({ ...fakeClient().client, listRuns: async () => [run("failed"), run("budget_exhausted"), run("cancelled"), run("killed")] }, <RunsList onOpenRun={vi.fn()} />);
    const rows = () => [...container.querySelectorAll("[data-run-id]")].map((row) => row.getAttribute("data-run-id"));
    fireEvent.click(await screen.findByRole("tab", { name: "failed" }));
    await waitFor(() => expect(rows()).toEqual(["run-failed", "run-budget_exhausted"]));
    fireEvent.click(screen.getByRole("tab", { name: "cancelled or killed" }));
    expect(rows()).toEqual(["run-cancelled", "run-killed"]);
  });
});

describe("RunsList with runs that cannot be read", () => {
  const NOW = Date.parse("2026-10-30T02:00:00Z");
  it("says how many and which, and counts them nowhere else", async () => {
    const { client } = fakeClient();
    const good = await client.listRuns();
    const broken = (id: string): RunSummary => ({ ...good[0]!, id, label: "This run could not be read", flowName: "", status: "unreadable", displayStatus: "unreadable", waitingGates: 0, startedAt: null, updatedAt: null, lastEventAt: null });
    const { container } = mount({ ...client, listRuns: async () => [...good, broken("broken-run"), broken("other-run")] }, <RunsList onOpenRun={vi.fn()} now={NOW} />);
    expect((await screen.findByText(/could not be read:/)).textContent).toBe("2 runs could not be read: broken-run, other-run");
    fireEvent.click(screen.getByRole("tab", { name: "all" }));
    expect(container.querySelectorAll("[data-run-id]")).toHaveLength(good.length);
    expect(container.textContent).toContain(`${good.length} of ${good.length}`);
  });
  it("says nothing when every run can be read", async () => {
    mount(fakeClient().client, <RunsList onOpenRun={vi.fn()} now={NOW} />);
    await screen.findByText("review the draft");
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });
});

describe("RunsList stale and recent filters", () => {
  const NOW = Date.parse("2026-10-31T00:00:00Z");
  const day = 86400e3;
  const at = (ms: number) => new Date(ms).toISOString();
  const runs = (first: RunSummary): RunSummary[] => { const base = { ...first, waitingGates: 0 }; return [
    { ...base, id: "run-fresh0001", label: "fresh", flowName: "gsd", displayStatus: "running", stale: false, lastEventAt: at(NOW - 3600e3) },
    { ...base, id: "run-stale0001", label: "abandoned", flowName: "gsd", displayStatus: "running", stale: true, lastEventAt: at(NOW - 38 * day) },
    { ...base, id: "run-done00001", label: "finished", flowName: "gsd", displayStatus: "complete", stale: false, lastEventAt: at(NOW - 2 * day) },
    { ...base, id: "run-olddone01", label: "ancient", flowName: "gsd", displayStatus: "complete", stale: false, lastEventAt: at(NOW - 30 * day) },
    { ...base, id: "run-gated0001", label: "old gate", flowName: "gsd", displayStatus: "awaiting_gate", waitingGates: 1, stale: true, lastEventAt: at(NOW - 77 * day) },
  ]; };
  // tab label | run ids shown (the tab's count equals their number)
  const TABS: Array<[string, string[]]> = [
    ["active, last 7 d", ["run-fresh0001", "run-done00001"]],
    ["stale", ["run-stale0001", "run-gated0001"]],
    ["awaiting gate", ["run-gated0001"]],
    ["all", ["run-fresh0001", "run-stale0001", "run-done00001", "run-olddone01", "run-gated0001"]],
  ];
  it("opens on active, last 7 d, and each tab lists its runs with counts; stale rows read stale with the age", async () => {
    const { client } = fakeClient();
    const base = (await client.listRuns())[0];
    const { container } = mount({ ...client, listRuns: async () => runs(base) }, <RunsList onOpenRun={vi.fn()} now={NOW} />);
    await screen.findByText("fresh");
    const ids = () => [...container.querySelectorAll("[data-run-id]")].map((node) => node.getAttribute("data-run-id"));
    expect(screen.getByRole("tab", { name: "active, last 7 d" }).getAttribute("aria-selected")).toBe("true");
    for (const [label, expected] of TABS) {
      const tab = screen.getByRole("tab", { name: label });
      fireEvent.click(tab);
      expect(ids()).toEqual(expected);
      expect(tab.textContent).toBe(`${label} ${expected.length}`);
    }
    const cell = container.querySelector('[data-run-id="run-stale0001"] [data-stale]')!;
    expect(cell.textContent).toMatch(/^stale · no event since .+ \(38 d\)$/);
    const gatedCell = container.querySelector('[data-run-id="run-gated0001"] [data-stale]')!;
    expect(gatedCell.textContent).toMatch(/^stale · awaiting gate · no event since .+ \(77 d\)$/);
    expect(container.querySelector('[data-run-id="run-stale0001"] [data-label]')!.textContent).toBe("abandoned");
    expect(container.querySelector('[data-run-id="run-stale0001"] .sui-runs-sub')!.textContent).toMatch(/^gsd · .*run-stal$/);
    expect(cell.getAttribute("title")).toBe("No run event for more than 7 d. Stratum stores no heartbeat; this is the time of the last run event.");
    expect(container.querySelector('[data-run-id="run-fresh0001"] [data-status="running"]')).not.toBeNull();
  });
});

describe("RunDetail", () => {
  it("draws the DAG coloured by status, focuses the waiting gate, and opens a step drawer", async () => {
    const { client } = fakeClient();
    const onBack = vi.fn();
    const { container } = mount(client, <RunDetail runId="run-aaaa1111" onBack={onBack} />);
    await screen.findByTestId("dag");
    const nodes = container.querySelectorAll("[data-step-id]");
    expect([...nodes].map((node) => `${node.getAttribute("data-step-id")}:${node.getAttribute("data-status")}`))
      .toEqual(["draft:succeeded", "critique:failed", "approve:waiting_gate"]);
    // edges: data ref draft→critique, after critique→approve, revise approve→draft
    expect([...container.querySelectorAll("[data-edge]")].map((edge) => edge.getAttribute("data-edge")).sort())
      .toEqual(["after:critique->approve", "data:draft->critique", "revise:approve->draft"]);
    expect((await screen.findByTestId("step-drawer")).getAttribute("aria-label")).toBe("step approve"); // focus is set in an effect after the first paint
    fireEvent.click(container.querySelector('[data-step-id="critique"]')!);
    expect(screen.getByTestId("step-drawer").getAttribute("aria-label")).toBe("step critique");
    expect(screen.getAllByText("ensure failed").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText("← runs"));
    expect(onBack).toHaveBeenCalled();
  });

  it("shows not-found for an unknown run", async () => {
    const { client } = fakeClient();
    mount(client, <RunDetail runId="nope" />);
    await screen.findByText(/No run with id nope/);
  });

  it("shows the run's project and the version of the workflow it ran", async () => {
    const version = "0123456789abcdef".repeat(4);
    const { client } = fakeClient({ async getRun() { return { ...fakeDetail, project: { name: "paper-lane" }, workflowVersion: version }; } });
    mount(client, <RunDetail runId={fakeDetail.id} />);
    const about = await screen.findByTestId("run-about");
    expect(about.textContent).toBe("project paper-lane · workflow version 0123456789");
    expect(about.querySelector(`[title*="${version}"]`)).toBeTruthy();
  });

  it("says unknown for an old run that recorded neither, and leaves the project out when the host already shows it", async () => {
    const { client } = fakeClient();
    mount(client, <RunDetail runId={fakeDetail.id} />);
    expect((await screen.findByTestId("run-about")).textContent).toBe("project not recorded · workflow version unknown");
    cleanup();
    const hosted = fakeClient({ async getRun() { return { ...fakeDetail, project: { name: "paper-lane" }, projectShown: true }; } });
    mount(hosted.client, <RunDetail runId={fakeDetail.id} />);
    expect((await screen.findByTestId("run-about")).textContent).toBe("workflow version unknown");
  });
});

describe("GatesInbox", () => {
  it("asks before it approves, and the question names the run and its project", async () => {
    const { client, resolved } = fakeClient({ async listGates() { return [{ ...fakeGate, project: { name: "paper-lane" } }]; } });
    mount(client, <GatesInbox />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await act(async () => {});
    expect(resolved).toHaveLength(0);
    expect(screen.getByRole("group", { name: "confirm approve" }).textContent).toContain("Approve the step approve of review in the project paper-lane?");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(resolved).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(document.body.textContent).toContain("Reject the step approve of review in the project paper-lane?");
  });

  it("approves with the gate token the inbox showed, and requires a note to revise", async () => {
    const { client, resolved } = fakeClient();
    mount(client, <GatesInbox onOpenRun={vi.fn()} />);
    await screen.findByText("1 waiting");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm approve" }));
    await waitFor(() => expect(resolved).toHaveLength(1));
    expect(resolved[0]).toEqual({ runId: fakeGate.runId, stepId: "approve", action: "approve", note: undefined, gateToken: "tok-1" });
    await screen.findByText(/approve → complete/);

    fireEvent.click(screen.getByRole("button", { name: "Revise" }));
    const submit = screen.getByRole("button", { name: "Request revision" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText(/What should change/), { target: { value: "tighten scope" } });
    fireEvent.click(submit);
    await waitFor(() => expect(resolved).toHaveLength(2));
    expect(resolved[1]).toMatchObject({ action: "revise", note: "tighten scope", gateToken: "tok-1" });
  });

  it("a revise that opens a new gate round shows that round fresh, with its new token", async () => {
    let token = "tok-1";
    const { client, resolved } = fakeClient({
      async listGates() { return [{ ...fakeGate, gateToken: token }]; },
      async resolveGate(request) {
        resolved.push(request);
        token = "tok-2";
        return { ok: true, runId: request.runId, stepId: request.stepId, outcome: "revise", result: "execute_step" };
      },
    });
    mount(client, <GatesInbox />);
    await screen.findByText("1 waiting");
    fireEvent.click(screen.getByRole("button", { name: "Revise" }));
    fireEvent.change(screen.getByPlaceholderText(/What should change/), { target: { value: "tighten scope" } });
    fireEvent.click(screen.getByRole("button", { name: "Request revision" }));
    await screen.findByText(/revise → execute_step/);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm approve" }));
    await waitFor(() => expect(resolved).toHaveLength(2));
    expect(screen.queryByPlaceholderText(/What should change/)).toBeNull();
    expect(resolved.map((request) => `${request.action}:${request.gateToken}`)).toEqual(["revise:tok-1", "approve:tok-2"]);
  });

  it("reject needs a confirm, and a refusal is shown, not thrown", async () => {
    const { client, resolved } = fakeClient({
      async resolveGate(request) {
        resolved.push(request);
        return { ok: false, kind: "conflict", code: "CONFLICT", message: "Flow is already complete" };
      },
    });
    mount(client, <GatesInbox />);
    await screen.findByText("1 waiting");
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(resolved).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Confirm reject" }));
    await screen.findByText(/conflict \(CONFLICT\): Flow is already complete/);
    expect(resolved[0]!.action).toBe("reject");
  });
});

describe("RunDetail live updates", () => {
  it("uses the client's subscribe when it has one, renders pushes, never polls, and unsubscribes on unmount", async () => {
    let push: (run: RunDetailData | null) => void = () => {};
    let unsubscribed = 0;
    const { client, calls } = fakeClient({
      subscribe(runId, cb) { push = cb; calls.push({ method: "subscribe", args: [runId] }); return () => { unsubscribed += 1; }; },
    });
    const view = mount(client, <RunDetail runId={fakeDetail.id} pollMs={30} />);
    await screen.findByText(/waiting on gate/i);
    await new Promise((done) => setTimeout(done, 120)); // several poll periods
    expect(calls.filter((call) => call.method === "getRun")).toHaveLength(1);
    act(() => push({ ...fakeDetail, displayStatus: "complete", status: "completed", waitingGates: 0, stepStates: { ...fakeDetail.stepStates, approve: { status: "succeeded", attempts: [] } } }));
    await waitFor(() => expect(screen.queryByText(/waiting on gate/i)).toBeNull());
    view.unmount();
    expect(unsubscribed).toBe(1);
  });

  it("polls getRun on the interval when the client has no subscribe", async () => {
    const { client, calls } = fakeClient();
    mount(client, <RunDetail runId={fakeDetail.id} pollMs={30} />);
    await waitFor(() => expect(calls.filter((call) => call.method === "getRun").length).toBeGreaterThanOrEqual(3));
  });
});
