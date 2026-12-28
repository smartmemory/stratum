import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error untyped .mjs
import { createHandler } from "../server/handler.mjs";
// @ts-expect-error untyped .mjs
import { detail, displayStatus, gateResolution, pendingGate, summarize } from "../server/project.mjs";
import { persistedRun } from "./fixtures";

describe("projection (server/project.mjs)", () => {
  it("answers with the workflow version the engine stored with the run, and says nothing for a run without one", () => {
    const version = "ab".repeat(32);
    expect(summarize(persistedRun({ revisionDigest: version })).workflowVersion).toBe(version);
    expect(detail(persistedRun({ revisionDigest: version })).workflowVersion).toBe(version);
    for (const old of [undefined, null, "", 7]) expect(summarize(persistedRun({ revisionDigest: old }))).not.toHaveProperty("workflowVersion");
  });

  it("summarizes and details a persisted run, dropping engine tokens and receipts", () => {
    const run = persistedRun();
    expect(summarize(run)).toMatchObject({
      id: "run-aaaa1111", displayStatus: "awaiting_gate", stepCount: 3, completedSteps: 2,
      currentStepId: "approve", startedAt: "2026-10-30T01:00:00Z", spent: { usd: 0.42 }, waitingGates: 1,
    });
    const view = detail(run);
    expect(view.steps.map((step: { id: string; kind: string }) => `${step.id}:${step.kind}`)).toEqual(["draft:do", "critique:do", "approve:gate"]);
    expect(view.maxRounds).toBe(3);
    const text = JSON.stringify(view);
    expect(text).not.toContain("secret-dispatch");
    expect(text).not.toContain("tok-1");
    expect(text).not.toContain("receipts");
  });

  // engine status | failure | step statuses | expected display
  const rows: Array<[string, unknown, Record<string, string>, string]> = [
    ["completed", undefined, {}, "complete"],
    ["budget_exhausted", undefined, {}, "budget_exhausted"],
    ["failed", { attempt: 0, reason: "gate approve killed flow" }, {}, "killed"],
    ["failed", { attempt: 0, reason: "gate nope killed flow" }, {}, "failed"],
    ["cancelled", undefined, { approve: "waiting_gate" }, "cancelled"],
    ["running", undefined, { approve: "waiting_gate" }, "awaiting_gate"],
    ["running", undefined, { approve: "pending" }, "running"],
  ];
  it.each(rows)("displayStatus %s %j %j → %s", (status, failure, states, expected) => {
    const steps = Object.fromEntries(Object.entries(states).map(([id, s]) => [id, { status: s, attempts: [] }]));
    expect(displayStatus(persistedRun({ status, failure, steps }))).toBe(expected);
  });

  it.each(["cancelled", "failed", "budget_exhausted"])("a run that ended (%s) waits nowhere and works on nothing, whatever its steps last said", (status) => {
    const step = (state: string) => ({ status: state, attempts: [] });
    const run = persistedRun({ status, steps: { draft: step("running"), critique: { ...step("ready"), sub: { steps: { inner: step("waiting_gate") } } }, approve: step("waiting_gate") } });
    expect(summarize(run)).toMatchObject({ waitingGates: 0, currentStepId: null });
    const { stepStates } = detail(run);
    expect([stepStates.draft.status, stepStates.critique.status, stepStates.critique.sub.steps.inner.status, stepStates.approve.status]).toEqual(["stopped", "stopped", "stopped", "stopped"]);
    expect(detail(persistedRun()).stepStates.approve.status).toBe("waiting_gate");
  });

  it("a kill at a gate inside a sub workflow is killed, any other end of it is failed", () => {
    const base = persistedRun() as { spec: { flows: Record<string, unknown> }; steps: Record<string, unknown> };
    const ended = (reason: string) => displayStatus(persistedRun({
      status: "failed", failure: { attempt: 1, reason }, flowName: "outer",
      spec: { ...base.spec, flows: { ...base.spec.flows, outer: { steps: [{ id: "wrap", run: "review" }] } } },
      steps: { wrap: { status: "failed", attempts: [], spent: {}, sub: { input: {}, steps: { ...base.steps, approve: { status: "succeeded", attempts: [] } } } } },
    }));
    expect([ended("gate wrap/approve killed flow"), ended("gate wrap/nope killed flow"), ended("gate revision rounds exhausted")]).toEqual(["killed", "failed", "failed"]);
  });

  // name | run | now | expected stale
  const T0 = Date.parse("2026-10-30T01:00:07Z");
  const pending = { approve: { status: "pending", attempts: [] } };
  const STALE_ROWS: Array<[string, unknown, number, boolean]> = [
    ["running, event 1 h ago", persistedRun({ steps: pending }), T0 + 3600e3, false],
    ["running, last event 7 h ago", persistedRun({ steps: pending }), T0 + 7 * 3600e3, false],
    ["running, last event 6 d ago", persistedRun({ steps: pending }), T0 + 6 * 86400e3, false],
    ["running, last event 8 d ago", persistedRun({ steps: pending }), T0 + 8 * 86400e3, true],
    ["running, no events", persistedRun({ steps: pending, events: [] }), T0, true],
    ["completed, old", persistedRun({ status: "completed" }), T0 + 40 * 86400e3, false],
    ["awaiting gate, 6 d", persistedRun(), T0 + 6 * 86400e3, false],
    ["awaiting gate, 8 d", persistedRun(), T0 + 8 * 86400e3, true],
    ["awaiting gate, 40 d", persistedRun(), T0 + 40 * 86400e3, true],
  ];
  for (const [name, run, now, expected] of STALE_ROWS) {
    it(`stale: ${name}`, () => {
      const row = summarize(run, now);
      expect(row.stale).toBe(expected);
      expect(row.lastEventAt).toBe(row.updatedAt);
    });
  }

  it("maps CLI gate rows and gate results", () => {
    const gate = pendingGate({ flow_id: "run-aaaa1111", flow_name: "review", step_id: "approve", on_approve: null, on_revise: "draft", on_kill: null, gate_token: "tok-1" }, persistedRun());
    expect(gate).toEqual({ runId: "run-aaaa1111", flowName: "review", stepId: "approve", gateToken: "tok-1", onApprove: null, onRevise: "draft", onKill: null, round: 1, maxRounds: 3, reviseEndsRun: false, waitingSince: "2026-10-30T01:00:07Z" });
    // revise ends the run: no route | no flow max_rounds | flow budget spent | gate budget spent
    const row = { flow_id: "run-aaaa1111", flow_name: "review", step_id: "approve", on_revise: "draft", gate_token: "t" };
    const flows = (flow: object) => ({ entry: "review", review: flow });
    const base = persistedRun();
    const reviseRows: Array<[string, object, boolean]> = [
      ["no route", pendingGate({ ...row, on_revise: null }, base), true],
      ["no flow max_rounds", pendingGate(row, persistedRun({ spec: { ...base.spec, flows: flows({ steps: base.spec.flows.review.steps }) } })), true],
      ["flow budget spent", pendingGate(row, persistedRun({ rounds: 3 })), true],
      ["gate budget spent", pendingGate(row, persistedRun({ spec: { ...base.spec, flows: flows({ max_rounds: 3, steps: [base.spec.flows.review.steps[0], base.spec.flows.review.steps[1], { ...base.spec.flows.review.steps[2], gate: { on_approve: null, on_revise: "draft", on_kill: null, max_rounds: 1 } }] }) }, steps: { ...base.steps, approve: { ...base.steps.approve, iterations: 1 } } })), true],
      ["rounds left", pendingGate(row, base), false],
      ["rounds left inside a sub workflow", pendingGate({ ...row, step_id: "wrap/approve" }, persistedRun({
        rounds: 3,
        spec: { ...base.spec, flows: { ...base.spec.flows, outer: { steps: [{ id: "wrap", run: "review" }] } } }, flowName: "outer",
        steps: { wrap: { status: "running", attempts: [], spent: {}, sub: { input: {}, steps: base.steps, rounds: 0 } } },
      })), false],
    ];
    for (const [name, gateView, expected] of reviseRows) expect([name, (gateView as { reviseEndsRun: boolean }).reviseEndsRun]).toEqual([name, expected]);
    expect(gateResolution(0, JSON.stringify({ ok: true, flow_id: "r", step_id: "s", outcome: "approve", result: "complete" }))).toEqual({ ok: true, runId: "r", stepId: "s", outcome: "approve", result: "complete" });
    expect(gateResolution(2, JSON.stringify({ conflict: true, detail: "Flow is already complete" }))).toMatchObject({ ok: false, kind: "conflict" });
    expect(gateResolution(1, JSON.stringify({ error: { code: "INVALID", message: "stale gate token" } }))).toMatchObject({ ok: false, kind: "error", code: "INVALID" });
    expect(gateResolution(2, "")).toMatchObject({ ok: false, code: "USAGE" });
  });
});

describe("HTTP handler (server/handler.mjs)", () => {
  let dir: string;
  let server: Server;
  let base: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "stratum-ui-test-"));
    writeFileSync(join(dir, "run-aaaa1111.json"), JSON.stringify(persistedRun()));
    writeFileSync(join(dir, "junk.json"), "{}");
    const handler = createHandler({ flowsDir: dir, stratumBin: join(dir, "missing-stratum.js") });
    server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address() as { port: number };
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists runs (skipping non-runs), returns detail, 404s unknown runs, rejects bad ids", async () => {
    const runs = await (await fetch(`${base}/api/runs`)).json();
    expect(runs.map((run: { id: string }) => run.id)).toEqual(["run-aaaa1111"]);
    expect((await (await fetch(`${base}/api/runs/run-aaaa1111`)).json()).steps).toHaveLength(3);
    expect((await fetch(`${base}/api/runs/nope`)).status).toBe(404);
    expect((await fetch(`${base}/api/runs/..%2Fetc`)).status).toBe(400);
    // STRAT-UI-LINKS-1: the run's own spec, for "edit this flow" (read-only; no token, receipt or state in it)
    const spec = await (await fetch(`${base}/api/runs/run-aaaa1111/spec`)).json();
    expect(spec.version).toBe(1);
    expect(spec.flows.review.steps.map((step: { id: string }) => step.id)).toEqual(["draft", "critique", "approve"]);
    expect(JSON.stringify(spec)).not.toContain("tok-1");
    expect((await fetch(`${base}/api/runs/nope/spec`)).status).toBe(404);
    expect((await fetch(`${base}/api/runs/..%2Fetc/spec`)).status).toBe(400);
    expect((await fetch(`${base}/api/runs/run-aaaa1111/spec`, { method: "POST" })).status).toBeGreaterThanOrEqual(400);
  });

  it("refuses gate posts that are not JSON or lack a token, before touching the CLI", async () => {
    const url = `${base}/api/gates/run-aaaa1111/approve/approve`;
    expect((await fetch(url, { method: "POST", body: "gateToken=x", headers: { "content-type": "application/x-www-form-urlencoded" } })).status).toBe(415);
    expect((await fetch(url, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBe(400);
    const sub = await fetch(`${base}/api/gates/run-aaaa1111/${encodeURIComponent("wrap/approve")}/approve`, { method: "POST", body: JSON.stringify({ gateToken: "t" }), headers: { "content-type": "application/json" } });
    expect(sub.status, "a gate inside a sub workflow has an address").not.toBe(400);
    expect((await fetch(`${base}/api/gates/run-aaaa1111/approve/launch`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBe(400);
  });
});

describe("who decided (server/handler.mjs)", () => {
  // name | handler option | the name the CLI is started with
  it.each([["the window itself", {}, "Stratum window"], ["a host that mounts it", { caller: "Compose" }, "Compose"]])("a gate decision names %s", async (_name, options, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "stratum-ui-caller-"));
    const bin = join(dir, "stratum.cjs");
    writeFileSync(join(dir, "run-aaaa1111.json"), JSON.stringify(persistedRun()));
    writeFileSync(bin, "process.stdout.write(JSON.stringify({ error: { code: 'INVALID', message: 'called by ' + process.env.STRATUM_CALLER } })); process.exitCode = 1;");
    const handler = createHandler({ flowsDir: dir, stratumBin: bin, ...options });
    const server = createServer((req, res) => void handler(req, res));
    try {
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const answer = await (await fetch("http://127.0.0.1:" + (server.address() as { port: number }).port + "/api/gates/run-aaaa1111/approve/approve", {
        method: "POST", body: JSON.stringify({ gateToken: "t" }), headers: { "content-type": "application/json" },
      })).json();
      expect(answer.message).toBe("called by " + expected);
    } finally {
      handler.close();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("whose run it is, and runs that cannot be read (server/handler.mjs)", () => {
  const ROOT = "/Users/someone/work/shop";
  const cleanups: Array<() => void | Promise<unknown>> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  /** A handler over real files and a CLI stand-in that answers one waiting gate per run. */
  const start = async (options: { allowed?: boolean; projectRoot?: boolean } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "stratum-ui-project-"));
    writeFileSync(join(dir, "run-mine.json"), JSON.stringify(persistedRun({ id: "run-mine", workspaceRoot: ROOT, input: { folder: ROOT + "/src" } })));
    writeFileSync(join(dir, "run-old.json"), JSON.stringify(persistedRun({ id: "run-old" })));
    const bin = join(dir, "stratum.cjs");
    const row = (id: string) => ({ flow_id: id, flow_name: "review", step_id: "approve", on_approve: null, on_revise: "draft", on_kill: null, gate_token: "t" });
    const gone = JSON.stringify({ error: { code: "INVALID", message: "project folder " + ROOT + " is not there" } });
    writeFileSync(bin, "if (process.argv[2] === 'gate') { process.stdout.write(" + JSON.stringify(gone) + "); process.exitCode = 1; } else process.stdout.write(" + JSON.stringify(JSON.stringify([row("run-mine"), row("run-old")])) + ")");
    let handler: { (req: unknown, res: unknown): Promise<void>; close(): void };
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const host = "127.0.0.1:" + (server.address() as { port: number }).port;
    handler = createHandler({ flowsDir: dir, stratumBin: bin, watchIntervalMs: 50, ...(options.allowed ? { allowedHosts: [host] } : {}), ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}) });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => { handler.close(); server.closeAllConnections(); return new Promise((done) => server.close(done)); });
    const get = async (path: string) => { const res = await fetch("http://" + host + path); return { status: res.status, text: await res.text() }; };
    const live = async (id: string) => {
      const stop = new AbortController();
      const reader = (await fetch("http://" + host + "/api/runs/" + id + "/live", { signal: stop.signal })).body!.getReader();
      let text = "";
      while (!text.includes("data: ")) text += new TextDecoder().decode((await reader.read()).value);
      stop.abort();
      return JSON.parse(text.slice(text.indexOf("data: ") + 6).split("\n")[0]!);
    };
    const approve = async (id: string) => (await fetch("http://" + host + "/api/gates/" + id + "/approve/approve", {
      method: "POST", body: JSON.stringify({ gateToken: "t" }), headers: { "content-type": "application/json" },
    })).json();
    return { dir, get, live, approve };
  };

  /** `project` of the same run in the list, the run itself, the live stream and the gates. */
  const projects = async ({ get, live }: Awaited<ReturnType<typeof start>>, id: string) => {
    const list = JSON.parse((await get("/api/runs")).text).find((run: { id: string }) => run.id === id);
    const gate = JSON.parse((await get("/api/gates")).text).find((row: { runId: string }) => row.runId === id);
    return [list, JSON.parse((await get("/api/runs/" + id)).text), await live(id), gate];
  };

  // name | options | the project every answer carries
  const HOSTS: Array<[string, Parameters<typeof start>[0], object]> = [
    ["a host that guards who asks gets folder and name", { allowed: true }, { root: ROOT, name: "shop" }],
    ["a host that guards nothing gets the name only", {}, { name: "shop" }],
    ["a host that says no gets the name only", { allowed: true, projectRoot: false }, { name: "shop" }],
  ];
  it.each(HOSTS)("list, run, live run and gate: %s", async (_name, options, project) => {
    const app = await start(options);
    const before = readFileSync(join(app.dir, "run-old.json"), "utf8");
    for (const answer of await projects(app, "run-mine")) expect(answer.project).toEqual(project);
    for (const answer of await projects(app, "run-old")) expect(answer).not.toHaveProperty("project");
    const held = await app.approve("run-mine");
    const folder = "root" in project ? ROOT : "shop";
    expect(held).toMatchObject({ ok: false, message: "project folder " + folder + " is not there" });
    expect(readFileSync(join(app.dir, "run-old.json"), "utf8")).toBe(before);
  });

  it("the standalone server, which has no sign-in, sends no folder", async () => {
    const { dir } = await start();
    const probe = createServer();
    await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
    const port = String((probe.address() as { port: number }).port);
    await new Promise((done) => probe.close(done));
    const child = spawn(process.execPath, [join(process.cwd(), "server", "serve.mjs"), "--port", port, "--flows-dir", dir, "--stratum-bin", join(dir, "stratum.cjs")], { stdio: ["ignore", "pipe", "ignore"] });
    cleanups.push(() => { child.kill("SIGKILL"); });
    await new Promise((done) => child.stdout.once("data", done));
    const answers = await Promise.all(["runs", "runs/run-mine", "gates"].map(async (path) => (await fetch("http://127.0.0.1:" + port + "/api/" + path)).text()));
    for (const text of answers) {
      expect(text).toContain('"project":{"name":"shop"}');
      expect(text).not.toContain(ROOT);
    }
  });

  it("lists a run whose file is broken or closed to us, by name, and says so when it is opened", async () => {
    const { dir, get } = await start({ allowed: true });
    writeFileSync(join(dir, "broken-run.json"), '{"id": "broken-run", "flowName": ');
    writeFileSync(join(dir, "closed-run.json"), "{}");
    chmodSync(join(dir, "closed-run.json"), 0o000);
    writeFileSync(join(dir, "not-a-run.json"), "{}");
    for (let round = 0; round < 2; round += 1) { // the second read comes from the cache
      const { status, text } = await get("/api/runs");
      expect(status).toBe(200);
      const rows = JSON.parse(text) as Array<{ id: string; displayStatus: string; label: string }>;
      expect(rows.map((row) => row.id).sort()).toEqual(["broken-run", "closed-run", "run-mine", "run-old"]);
      expect(rows.filter((row) => row.displayStatus === "unreadable").map((row) => row.id).sort()).toEqual(["broken-run", "closed-run"]);
      expect(text).not.toContain(dir);
    }
    for (const path of ["/api/runs/broken-run", "/api/runs/closed-run", "/api/runs/broken-run/spec"]) {
      const { status, text } = await get(path);
      expect([status, JSON.parse(text)]).toEqual([422, { error: { code: "UNREADABLE", message: "This run's file could not be read." } }]);
    }
    chmodSync(join(dir, "closed-run.json"), 0o600);
    writeFileSync(join(dir, "broken-run.json"), JSON.stringify(persistedRun({ id: "broken-run" })));
    const healed = JSON.parse((await get("/api/runs")).text) as Array<{ id: string; displayStatus: string }>;
    expect(healed.map((row) => row.id + " " + row.displayStatus).sort()).toEqual(["broken-run awaiting_gate", "run-mine awaiting_gate", "run-old awaiting_gate"]);
  });

  it("lists a run whose file is whole but lost its workflow the same way, and says so when it is opened", async () => {
    const { dir, get } = await start({ allowed: true });
    const { spec: _spec, ...lost } = persistedRun({ id: "lost-run" }) as Record<string, unknown>;
    writeFileSync(join(dir, "lost-run.json"), JSON.stringify(lost));
    for (let round = 0; round < 2; round += 1) {
      const rows = JSON.parse((await get("/api/runs")).text) as Array<{ id: string; displayStatus: string }>;
      expect(rows.filter((row) => row.displayStatus === "unreadable").map((row) => row.id)).toEqual(["lost-run"]);
    }
    expect((await get("/api/runs/lost-run")).status).toBe(422);
    writeFileSync(join(dir, "lost-run.json"), JSON.stringify(persistedRun({ id: "lost-run" })));
    expect((await get("/api/runs/lost-run")).status).toBe(200);
  });

  it("a folder that cannot be read answers without its path", async () => {
    const { dir, get } = await start({ allowed: true });
    chmodSync(dir, 0o000);
    const { status, text } = await get("/api/runs").finally(() => chmodSync(dir, 0o700));
    expect(status).toBe(500);
    expect(text).not.toContain(dir);
  });
});
