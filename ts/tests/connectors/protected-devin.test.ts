/** Devin while STRATUM_PROTECTED_ROOTS is set: refused, unless the person's own config file allows it. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { DEVIN_UNPROTECTED_WARNING } from "../../src/config/devin-protection.js";
import { cancelBackgroundRun, pollBackgroundRun, startBackgroundRun } from "../../src/connectors/background.js";
import * as cancellation from "../../src/connectors/cancellation.js";
import { DevinConnector, prepareDevinRun } from "../../src/connectors/devin.js";
import * as identity from "../../src/connectors/proc_identity.js";
import { assertProtectedRun, type ProtectedRun } from "../../src/connectors/protected-work.js";
import { runAgent, type AgentRunOptions } from "../../src/connectors/runner.js";
import { StratumEngine } from "../../src/engine/engine.js";
import { StateStore } from "../../src/engine/state.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { mcpSurface } from "../../src/mcp/contracts.js";
import { createToolDispatcher } from "../../src/mcp/server.js";
import { needsMacSandbox } from "../helpers/devin_platform.js";
import { testModels } from "../helpers/models.js";
import { protectedWorld, type ProtectedWorld } from "../helpers/protected-world.js";

vi.mock("node:os", async original => (await import("../helpers/account-home.js")).withAccountHome(original));
vi.setConfig({ testTimeout: 30_000 });

const ON = "[protectedRoots]\nallowDevin = true\n";
const REFUSED = /STRATUM_PROTECTED_ROOTS is set, and devin cannot be kept out/;
const FACT = { status: "off", reason: "devin-allowed-in-user-config" };
const MODEL = testModels.devinMedium;

const foreground = (world: ProtectedWorld, change: Partial<AgentRunOptions> = {}) =>
  runAgent({ agent: "devin", model: MODEL, prompt: "work", cwd: world.copy, env: world.env, registryRoot: world.registry, ...change });
const background = (world: ProtectedWorld, env = world.env) =>
  startBackgroundRun({ agent: "devin", model: MODEL, prompt: "work", cwd: world.copy, env, registryRoot: world.registry });

/** Every way a Devin run is started, each with the given environment. */
const routes = (world: ProtectedWorld, env = world.env): Array<() => Promise<unknown>> => [
  () => foreground(world, { env }),
  () => foreground(world, { env, background: true }),
  () => background(world, env),
  async () => new DevinConnector({ model: MODEL, cwd: world.copy, env }).run("work"),
  () => prepareDevinRun({ root: world.registry, prompt: "work", cwd: world.copy, model: MODEL, sandboxMode: "workspace-write", writableRoots: [], env }),
];

async function finished(world: ProtectedWorld, runId: string) {
  return vi.waitFor(async () => {
    const seen = await pollBackgroundRun(runId, { registryRoot: world.registry });
    if (seen.status === "running") throw new Error("still running");
    return seen;
  }, { timeout: 15_000, interval: 50 });
}
const check = (world: ProtectedWorld, change: Partial<ProtectedRun> = {}) =>
  assertProtectedRun({ agent: "devin", cwd: world.copy, env: world.env, sandboxMode: "workspace-write", ...change });

// ── Off ─────────────────────────────────────────────────────────────────────

it.each([
  ["absent", undefined, undefined],
  ["off", "[protectedRoots]\nallowDevin = false\n", undefined],
  ["a wrong value", '[protectedRoots]\nallowDevin = "true"\n', /counts as off: .*must be true or false/s],
  ["broken", "[protectedRoots\n", /counts as off: /],
])("refuses Devin on every route and names the switch: %s", async (_name, text, problem) => {
  const cleanUps: Array<() => void> = [];
  const world = protectedWorld(fn => cleanUps.push(fn));
  try {
    const file = world.userConfig(text ?? "");
    for (const start of routes(world)) {
      // runAgent reads the same file for its other settings first, so a broken file may stop it there.
      const error = await start().then(() => { throw new Error("it started"); }, (reason: Error) => reason);
      if (problem === undefined || REFUSED.test(error.message)) {
        expect(error.message).toMatch(REFUSED);
        expect(error.message).toContain(`set allowDevin = true under [protectedRoots] in ${file}. ${DEVIN_UNPROTECTED_WARNING}`);
        if (problem === undefined) expect(error.message).not.toContain("counts as off");
        else expect(error.message).toMatch(problem);
      } else expect(error.message).toContain("config.toml");
    }
    expect(world.devinStarts()).toBe(0);
  } finally { for (const fn of cleanUps) fn(); }
});

// ── Ways that must not turn it on ───────────────────────────────────────────

it("cannot be turned on by STRATUM_CONFIG_FILE or HOME, given with the call or set for Stratum itself", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const other = join(world.root, "other", ".stratum", "config.toml");
  mkdirSync(dirname(other), { recursive: true });
  writeFileSync(other, ON);
  const moved = { STRATUM_CONFIG_FILE: other, HOME: join(world.root, "other") };
  for (const start of routes(world, { ...world.env, ...moved })) await expect(start()).rejects.toThrow(REFUSED);
  for (const [name, value] of Object.entries(moved)) vi.stubEnv(name, value);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const start of routes(world)) await expect(start()).rejects.toThrow(REFUSED);
  expect(world.devinStarts()).toBe(0);
});

it("cannot be turned on by the project's stratum.toml", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  writeFileSync(join(world.copy, "stratum.toml"), ON);
  const [viaRunner, viaRunnerBackground, ...direct] = routes(world);
  for (const start of [viaRunner!, viaRunnerBackground!]) await expect(start()).rejects.toThrow(/\[protectedRoots\] is not allowed in a project stratum\.toml/);
  for (const start of direct) await expect(start()).rejects.toThrow(REFUSED);
  expect(world.devinStarts()).toBe(0);
});

it("cannot be turned on by an option of a call", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const wish = { allowDevin: true, protectedRoots: { allowDevin: true }, writeProtection: FACT };
  await expect(foreground(world, wish as never)).rejects.toThrow(REFUSED);
  await expect(foreground(world, { background: true, ...wish } as never)).rejects.toThrow(REFUSED);
  // Over MCP such a field is not even accepted, and neither is an environment.
  const agentRun = vi.fn();
  const dispatcher = createToolDispatcher({ runAgent: agentRun, foregroundRegistryRoot: world.registry });
  for (const extra of [{ allowDevin: true }, { protectedRoots: { allowDevin: true } }, { env: { HOME: world.root } }]) {
    await expect(dispatcher.call("stratum_agent_run", { agent: "devin", prompt: "work", cwd: world.copy, ...extra })).rejects.toThrow(/undeclared|unknown/i);
  }
  expect(agentRun).not.toHaveBeenCalled();
  expect(Object.keys((await mcpSurface()).tools.stratum_agent_run!.request as object)).not.toContain("env?");
});

it("cannot be turned on by a flow", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const engine = new StratumEngine({ stateRoot: join(world.root, "state"), evaluator: createEvaluator() });
  const flow = (top: object, step: object) => ({
    version: 1, ...top, contracts: { Result: { value: "string" } },
    flows: { entry: "main", main: { input: {}, output: { from: "${work.output}", contract: "Result" },
      steps: [{ id: "work", do: "work", agent: "devin", out: "Result", ...step }] } },
  });
  const plan = (top: object, step: object) => engine.plan(flow(top, step), {}, { workspaceRoot: world.copy });
  for (const [top, step, key] of [[{ protectedRoots: { allowDevin: true } }, {}, "protectedRoots"], [{}, { allowDevin: true }, "allowDevin"], [{}, { env: { HOME: world.root } }, "env"]] as const) {
    const refused = await plan(top, step).then(() => undefined, (error: { errors?: unknown }) => error);
    expect(JSON.stringify(refused?.errors)).toContain(key);
  }
  // The same flow without those fields is a good one.
  expect(await plan({}, {})).toMatchObject({ status: "ready" });
});

it("starts no agent that could write the person's file and so turn it on for the next run", ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const file = world.userConfig(ON);
  const home = dirname(dirname(file));
  symlinkSync(home, join(world.root, "alias"));
  for (const agent of ["claude", "codex", "devin"]) {
    for (const cwd of [home, dirname(file), join(world.root, "alias")]) {
      expect(() => check(world, { agent, cwd })).toThrow(/STRATUM_PROTECTED_ROOTS .*holds your own settings/);
    }
    expect(() => check(world, { agent, env: { ...world.env, TMPDIR: home } })).toThrow(/STRATUM_PROTECTED_ROOTS .*holds your own settings/);
    expect(() => check(world, { agent })).not.toThrow();
  }
  // Without the setting an agent may work there, as before.
  expect(check(world, { cwd: home, env: {} })).toBeUndefined();
});

it("starts no agent when a link leads from the person's file into a temp folder the run may write", ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const file = world.userConfig(ON);
  const held = /STRATUM_PROTECTED_ROOTS .*holds your own settings/;
  // TMPDIR of the run is another folder: only the full list of temp folders has these.
  const places = [tmpdir(), "/tmp", ...(process.platform === "darwin" ? [execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim()] : [])];
  for (const temp of places) {
    const away = mkdtempSync(join(temp, "test_stratum_linked_"));
    onTestFinished(() => rmSync(away, { recursive: true, force: true }));
    writeFileSync(join(away, "config.toml"), ON);
    const refused = () => { for (const agent of ["claude", "codex", "devin"]) expect(() => check(world, { agent })).toThrow(held); };
    rmSync(file);
    symlinkSync(join(away, "config.toml"), file);
    refused();
    // The run could also make a file that is not there yet. The switch is off then, so Devin has its own refusal.
    rmSync(join(away, "config.toml"));
    for (const agent of ["claude", "codex"]) expect(() => check(world, { agent })).toThrow(held);
  }
  // The other way round: the file is elsewhere, but the link to it could be replaced.
  const elsewhere = join(dirname(dirname(file)), "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "config.toml"), ON);
  rmSync(file);
  symlinkSync(join(elsewhere, "config.toml"), file);
  for (const agent of ["claude", "codex", "devin"]) {
    expect(() => check(world, { agent, cwd: dirname(file) })).toThrow(held);
    expect(() => check(world, { agent })).not.toThrow();
  }
});

// ── On ──────────────────────────────────────────────────────────────────────

it("on: starts Devin in the foreground with its own sandbox and says so in the result and the telemetry", async (context) => {
  needsMacSandbox(context);
  const world = protectedWorld(context.onTestFinished);
  world.userConfig(ON);
  const result = await foreground(world);
  expect(result).toMatchObject({ writeProtection: FACT, telemetry: { runner: { writeProtection: FACT } } });
  expect(await new DevinConnector({ model: MODEL, cwd: world.copy, env: world.env }).run("work")).toMatchObject({ writeProtection: FACT });
  expect(world.devinStarts()).toBe(2);
});

it("on: prepares exactly the start it prepares without the setting", async (context) => {
  needsMacSandbox(context);
  const world = protectedWorld(context.onTestFinished);
  world.userConfig(ON);
  const { STRATUM_PROTECTED_ROOTS: _off, ...plain } = world.env;
  const prepare = async (env: NodeJS.ProcessEnv) => {
    const made = await prepareDevinRun({ root: world.registry, prompt: "work", cwd: world.copy, model: MODEL, sandboxMode: "workspace-write", writableRoots: [], env });
    const same = (text: string) => text.replaceAll(made.runId, "RUN");
    return { made, argv: made.argv.map(same), profile: same(readFileSync(made.layout.profilePath, "utf8")) };
  };
  const on = await prepare(world.env), without = await prepare(plain);
  expect(on.made.writeProtection).toEqual(FACT);
  expect(without.made).not.toHaveProperty("writeProtection");
  expect(on.argv[0]).toBe("sandbox-exec");
  expect([on.argv, on.profile]).toEqual([without.argv, without.profile]);
});

it("on: says so in the background record, in the answer to the start and in each poll", async (context) => {
  needsMacSandbox(context);
  const world = protectedWorld(context.onTestFinished);
  world.userConfig(ON);
  for (const [env, status] of [[world.env, "complete"], [{ ...world.env, DEVIN_FAILS: "1" }, "error"]] as const) {
    const started = await background(world, env);
    expect(started.writeProtection).toEqual(FACT);
    expect(JSON.parse(readFileSync(join(world.registry, started.runId, "meta.json"), "utf8"))).toMatchObject({ writeProtection: FACT });
    const early = await pollBackgroundRun(started.runId, { registryRoot: world.registry });
    expect(early).toMatchObject({ writeProtection: FACT });
    expect(await finished(world, started.runId)).toMatchObject({ status, writeProtection: FACT });
  }
});

it("on: a run that fails says it too, on the error, over MCP and in the step's record", async (context) => {
  needsMacSandbox(context);
  const world = protectedWorld(context.onTestFinished);
  world.userConfig(ON);
  const env = { ...world.env, DEVIN_FAILS: "1" };
  await expect(foreground(world, { env })).rejects.toMatchObject({ writeProtection: FACT, telemetry: { runner: { writeProtection: FACT } } });
  const dispatcher = createToolDispatcher({ foregroundRegistryRoot: world.registry, runAgent: options => runAgent({ ...options, env }) });
  await expect(dispatcher.call("stratum_agent_run", { agent: "devin", model: MODEL, prompt: "work", cwd: world.copy }))
    .rejects.toMatchObject({ data: { code: "agent_run_failed", writeProtection: FACT } });
});

it("on: a background start that fails after the launch says it, also when the clean-up fails", async (context) => {
  needsMacSandbox(context);
  const world = protectedWorld(context.onTestFinished);
  world.userConfig(ON);
  context.onTestFinished(() => { vi.restoreAllMocks(); });
  const noRecord = { devinWriteMeta: async () => { throw new Error("r3 test metadata write failed"); } };
  const start = (seam: object) => startBackgroundRun({ agent: "devin", model: MODEL, prompt: "work", cwd: world.copy, env: { ...world.env, DEVIN_WAITS: "1" }, registryRoot: world.registry, ...seam });
  const failure = (seam: object) => start(seam).then(() => { throw new Error("it started"); }, (error: Error) => error);
  const dispatcher = createToolDispatcher({ foregroundRegistryRoot: world.registry, runAgent: () => start(noRecord) as never });

  expect(await failure(noRecord)).toMatchObject({ message: "r3 test metadata write failed", writeProtection: FACT });
  expect(await failure({ devinProcStartTime: async () => undefined })).toMatchObject({ message: expect.stringContaining("identity could not be captured"), writeProtection: FACT });
  await expect(dispatcher.call("stratum_agent_run", { agent: "devin", model: MODEL, prompt: "work", cwd: world.copy, background: true }))
    .rejects.toMatchObject({ data: { code: "agent_run_failed", writeProtection: FACT } });

  const real = cancellation.processTermination;
  vi.spyOn(cancellation, "processTermination").mockImplementation((...args) => {
    const termination = real(...args);
    return { ...termination, terminate: async () => { await termination.terminate(); throw new Error("clean-up failed"); } };
  });
  const both = await failure(noRecord);
  expect(both).toBeInstanceOf(AggregateError);
  expect(both).toMatchObject({ message: expect.stringContaining("r3 test metadata write failed"), writeProtection: FACT });
});

it("on: a run that fails before it has any telemetry, or with something that is no error, says it", async (context) => {
  needsMacSandbox(context);
  const world = protectedWorld(context.onTestFinished);
  world.userConfig(ON);
  const controller = new AbortController();
  const waiting = foreground(world, { env: { ...world.env, DEVIN_WAITS: "1" }, signal: controller.signal, ownProcessGroup: true, onSpawn: () => { setTimeout(() => controller.abort("stopped by hand"), 100); } });
  await expect(waiting).rejects.toMatchObject({ writeProtection: FACT, telemetry: { runner: { writeProtection: FACT } } });
  rmSync(join(world.env.HOME!, ".local/share/devin/credentials.toml"));
  const error = await foreground(world).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ message: expect.stringContaining("not logged in"), writeProtection: FACT });
  expect(error).not.toHaveProperty("telemetry");
});

it("on: every answer to a cancel says it: cancelled, already_complete and already_error", async (context) => {
  needsMacSandbox(context);
  const world = protectedWorld(context.onTestFinished);
  world.userConfig(ON);
  const cancel = (runId: string) => cancelBackgroundRun(runId, { registryRoot: world.registry });
  const dispatcher = createToolDispatcher({ foregroundRegistryRoot: world.registry, cancelBackgroundRun: cancel });
  const overMcp = (runId: string) => dispatcher.call("stratum_cancel_agent_run", { runId });

  const waiting = await background(world, { ...world.env, DEVIN_WAITS: "1" });
  expect(await cancel(waiting.runId)).toEqual({ status: "cancelled", runId: waiting.runId, writeProtection: FACT });
  await finished(world, waiting.runId);
  for (const [change, status] of [[{}, "already_complete"], [{ DEVIN_FAILS: "1" }, "already_error"]] as const) {
    const { runId } = await background(world, { ...world.env, ...change });
    await finished(world, runId);
    expect(await cancel(runId)).toEqual({ status, runId, writeProtection: FACT });
    expect(await overMcp(runId)).toEqual({ status, runId, writeProtection: FACT });
  }
});

it("on: a poll or a cancel that breaks says it on the error", async (context) => {
  needsMacSandbox(context);
  const world = protectedWorld(context.onTestFinished);
  world.userConfig(ON);
  const { runId } = await background(world);
  await finished(world, runId);
  // Without its exit code the run's process is looked at, and that look breaks.
  rmSync(join(world.registry, runId, "exit.rc"));
  const look = vi.spyOn(identity, "processIdentityMatches").mockRejectedValue(new Error("no answer about the process"));
  context.onTestFinished(() => look.mockRestore());
  for (const ask of [pollBackgroundRun, cancelBackgroundRun]) {
    await expect(ask(runId, { registryRoot: world.registry })).rejects.toMatchObject({ message: "no answer about the process", writeProtection: FACT });
  }
});

it("on: keeps every other check", ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  world.userConfig(ON);
  expect(check(world)).toEqual({ root: world.copy, denyWrite: [world.project], writeProtection: FACT });
  mkdirSync(join(world.project, "sub"));
  symlinkSync(join(world.project, "sub"), join(world.copy, "link"));
  const roots = (value: string) => ({ env: { ...world.env, STRATUM_PROTECTED_ROOTS: value } });
  expect(() => check(world, roots(""))).toThrow(/STRATUM_PROTECTED_ROOTS is set but empty/);
  expect(() => check(world, roots('["relative"]'))).toThrow(/other than an absolute path/);
  expect(() => check(world, { cwd: world.project })).toThrow(/overlaps/);
  expect(() => check(world, { cwd: join(world.copy, "link") })).toThrow(/overlaps/);
  expect(() => check(world, { sandboxMode: "danger-full-access" })).toThrow(/would have no sandbox at all/);
  const extra = (path: string) => () => check(world, { writableRoots: [path] });
  expect(extra(world.project)).toThrow(/may write only inside its working folder/);
  expect(extra(join(world.copy, "link"))).toThrow(/may write only inside its working folder/);
  expect(extra("out")).toThrow(/full path without "\.\."/);
  expect(extra(`${world.copy}/link/../x`)).toThrow(/full path without "\.\."/);
  expect(extra(join(world.copy, "out"))).not.toThrow();
});

it("on: passes the run's access and write folders to the check on every route", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  world.userConfig(ON);
  const wide = { sandboxMode: "workspace-write" as const, writableRoots: [world.project] };
  const words = /STRATUM_PROTECTED_ROOTS .*Remove the extra writable folder/;
  await expect(foreground(world, wide)).rejects.toThrow(words);
  await expect(foreground(world, { ...wide, background: true })).rejects.toThrow(words);
  await expect(startBackgroundRun({ agent: "devin", model: MODEL, prompt: "work", cwd: world.copy, env: world.env, registryRoot: world.registry, ...wide })).rejects.toThrow(words);
  expect(() => new DevinConnector({ model: MODEL, cwd: world.copy, env: world.env, ...wide })).toThrow(words);
  await expect(prepareDevinRun({ root: world.registry, prompt: "work", cwd: world.copy, model: MODEL, env: world.env, ...wide })).rejects.toThrow(words);
  expect(world.devinStarts()).toBe(0);
});

it("on: opens nothing for any other agent", ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  world.userConfig(ON);
  expect(() => check(world, { agent: "added-later" })).toThrow(/added-later cannot be kept out/);
  expect(() => check(world, { agent: "codex", appServer: true })).toThrow(/app-server cannot keep an agent out/);
  expect(() => check(world, { agent: "codex", sandboxMode: "danger-full-access" })).toThrow(/could write into the protected folders/);
  for (const agent of ["claude", "codex"]) expect(check(world, { agent })).toEqual({ root: world.copy, denyWrite: [world.project] });
});

// ── Without the setting ─────────────────────────────────────────────────────

it("says nothing about protection when the setting is absent, with the switch on or off", async (context) => {
  needsMacSandbox(context);
  const world = protectedWorld(context.onTestFinished);
  const { STRATUM_PROTECTED_ROOTS: _off, ...env } = world.env;
  for (const text of ["", ON]) {
    world.userConfig(text);
    const result = await foreground(world, { env });
    const started = await background(world, env);
    const done = await finished(world, started.runId);
    expect(done.status).toBe("complete");
    expect(await cancelBackgroundRun(started.runId, { registryRoot: world.registry })).toEqual({ status: "already_complete", runId: started.runId });
    const noRecord = await startBackgroundRun({ agent: "devin", model: MODEL, prompt: "work", cwd: world.copy, env, registryRoot: world.registry,
      devinWriteMeta: async () => { throw new Error("no record"); } }).catch((reason: unknown) => reason);
    expect(noRecord).toMatchObject({ message: "no record" });
    expect(noRecord).not.toHaveProperty("writeProtection");
    const error = await foreground(world, { env: { ...env, DEVIN_FAILS: "1" } }).catch((reason: unknown) => reason);
    expect(error).not.toHaveProperty("telemetry");
    expect(JSON.stringify([result, started, done, error, readFileSync(join(world.registry, started.runId, "meta.json"), "utf8")])).not.toContain("writeProtection");
  }
});

// ── The step's record ───────────────────────────────────────────────────────

it("keeps the fact with each attempt of a step, succeeded or failed, in a split step and in the background", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const telemetry = { durationMs: 1, model: MODEL, runner: { planned: {}, used: {}, writeProtection: { ...FACT, extra: "dropped" } } } as never;
  const steps = {
    plain: { id: "work", do: "work", agent: "devin", out: "Result", attempts: 1 },
    split: { id: "work", fanout: { over: "${input.items}", steps: [{ do: "one ${item}", agent: "devin", out: "Result", attempts: 1 }], concurrency: 1, isolation: "none", require: "all", merge: "sequential" } },
  };
  for (const kind of ["plain", "split"] as const) for (const fails of [false, true]) for (const known of [true, false]) {
    const stateRoot = join(world.root, `state-${kind}-${fails}-${known}`);
    const engine = new StratumEngine({ stateRoot, evaluator: createEvaluator(), connector: async () => {
      if (fails) throw Object.assign(new Error("devin broke"), known ? { telemetry } : {});
      return { output: { value: "ok" }, ...(known ? { telemetry } : {}) };
    } });
    const run = await engine.flowRunBg({ version: 1, contracts: { Result: { value: "string" } }, flows: { entry: "main", main: {
      input: { items: "string[]" }, output: { from: kind === "plain" ? "${work.output}" : "${work.output[0]}", contract: "Result" }, steps: [steps[kind]] } } } as never,
      { items: ["a"] }, { workspaceRoot: world.copy } as never);
    const store = new StateStore(stateRoot);
    await expect.poll(async () => (await store.load(run.runId)).status, { timeout: 10_000 }).toBe(fails ? "failed" : "completed");
    const work = (await store.load(run.runId)).steps.work!;
    const attempts = kind === "plain" ? work.attempts : work.fanout!.items[0]!.attempts;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.runner?.writeProtection).toEqual(known ? FACT : undefined);
  }
});
