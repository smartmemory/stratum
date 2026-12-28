/** STRATUM_PROTECTED_ROOTS holds on every way an agent is started, not only the common one. */
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { expect, it, vi } from "vitest";
import { pollBackgroundRun, startBackgroundRun, type StartBackgroundRunOptions } from "../../src/connectors/background.js";
import { launchCodexAppServerDriver } from "../../src/connectors/codex-appserver-launch.js";
import { runAppServerDriver } from "../../src/connectors/codex-appserver-driver.js";
import { codexExecArgs, CodexConnector } from "../../src/connectors/codex.js";
import { DevinConnector, prepareDevinRun } from "../../src/connectors/devin.js";
import { runAgent } from "../../src/connectors/runner.js";
import { assertClaudeSandboxStarts } from "../../src/connectors/sandbox-preflight.js";
import { protectedWorld, type ProtectedWorld } from "../helpers/protected-world.js";

vi.mock("node:os", async original => (await import("../helpers/account-home.js")).withAccountHome(original));

// A connector that forgot to ask. Only the one test below switches it on.
const forgetful = vi.hoisted(() => ({ on: false, ran: false }));
vi.mock("../../src/connectors/claude.js", async original => {
  const real = await original<typeof import("../../src/connectors/claude.js")>();
  class Claude extends real.ClaudeConnector {
    override run(prompt: string) {
      if (!forgetful.on) return super.run(prompt);
      forgetful.ran = true;
      return Promise.resolve({ text: "ran", usage: { usd: 0, tokens: 0, ms: 0 } }) as ReturnType<typeof real.ClaudeConnector.prototype.run>;
    }
  }
  return { ...real, ClaudeConnector: Claude };
});

const MODEL = "gpt-5.6-sol";
const TEMP_CLOSED = ["-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"];
// On Linux the test project itself lies in /tmp, so /tmp has to be closed there. On a Mac it does not.
const IN_SLASH_TMP = `${realpathSync(tmpdir())}${sep}`.startsWith(`${realpathSync("/tmp")}${sep}`);
const LAST_ARGS = ["--ignore-rules", ...(IN_SLASH_TMP ? ["-c", "sandbox_workspace_write.exclude_slash_tmp=true"] : []), "-"];

function background(world: ProtectedWorld, change: Partial<StartBackgroundRunOptions> = {}) {
  return startBackgroundRun({ agent: "codex", model: MODEL, prompt: "work", cwd: world.copy, env: world.env,
    sandboxMode: "workspace-write", registryRoot: world.registry, ...change });
}

async function finished(world: ProtectedWorld, runId: string) {
  return vi.waitFor(async () => {
    const seen = await pollBackgroundRun(runId, { registryRoot: world.registry });
    if (seen.status === "running") throw new Error("still running");
    return seen;
  }, { timeout: 15_000, interval: 50 });
}

// ── The shared start ────────────────────────────────────────────────────────

it("asks in runAgent itself, so a connector that forgets to ask is still refused", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  forgetful.on = true;
  onTestFinished(() => { forgetful.on = false; });
  await expect(runAgent({ agent: "claude", prompt: "work", cwd: world.project, env: world.env })).rejects.toThrow(/STRATUM_PROTECTED_ROOTS/);
  expect(forgetful.ran).toBe(false);
  await runAgent({ agent: "claude", prompt: "work", cwd: world.copy, env: world.env });
  expect(forgetful.ran).toBe(true);
});

it("refuses write folders that come from the copy's own stratum.toml", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  writeFileSync(join(world.copy, "stratum.toml"), `[sandbox]\nfilesystemMode = "workspace-write"\nwritableRoots = ["${world.project}"]\n`);
  for (const inBackground of [false, true]) {
    await expect(runAgent({ agent: "codex", model: MODEL, prompt: "work", cwd: world.copy, env: world.env, background: inBackground, registryRoot: world.registry }))
      .rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*extra writable folder/);
  }
  expect(world.codexCalls()).toEqual([]);
});

it("stops Claude on Linux with words when bubblewrap is missing, or present but refused", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  onTestFinished(() => platform.mockRestore());
  const run = { work: { root: world.copy, denyWrite: [world.project] }, env: { PATH: join(world.root, "bin") } };
  await expect(assertClaudeSandboxStarts(run)).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*bubblewrap is not installed/);
  const bwrap = (script: string) => writeFileSync(join(world.root, "bin", "bwrap"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  bwrap("echo no namespace here >&2; exit 1");
  await expect(assertClaudeSandboxStarts(run)).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*no namespace here/);
  // The last two arguments are the open and the closed folder.
  const last = 'for a; do work="$last"; last="$a"; done;';
  bwrap(`${last} echo x > "$work/made"; echo x > "$last/made"`);
  await expect(assertClaudeSandboxStarts(run)).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*closed to it/);
  bwrap(`${last} echo x > "$work/made"`);
  await assertClaudeSandboxStarts(run);
});

it("refuses to keep its own run records in a protected folder, for each agent", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  world.userConfig("[protectedRoots]\nallowDevin = true\n");
  const inside = join(world.project, "runs", "new");
  const words = /STRATUM_PROTECTED_ROOTS .*records of this run.*lies in the protected folder/;
  for (const agent of ["codex", "claude", "devin"] as const) {
    await expect(startBackgroundRun({ agent, prompt: "work", cwd: world.copy, env: world.env, registryRoot: inside })).rejects.toThrow(words);
  }
  await expect(prepareDevinRun({ root: inside, prompt: "work", cwd: world.copy, model: "x", sandboxMode: "workspace-write", writableRoots: [], env: world.env })).rejects.toThrow(words);
  const env = { ...world.env, DETACH_CLAUDE_INDEX_DIR: join(world.project, "index") };
  const claude = { agent: "claude" as const, prompt: "work", cwd: world.copy, env, registryRoot: world.registry };
  await expect(startBackgroundRun(claude)).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*session index of Claude/);
  await expect(runAgent(claude)).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*session index of Claude/);
  expect(readdirSync(world.project)).toEqual(["draft"]);
  expect(existsSync(world.registry)).toBe(false);
});

// ── Codex ───────────────────────────────────────────────────────────────────

it("runs foreground Codex through exec without saved rules, also when the SDK was chosen", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const sdkFactory = () => { throw new Error("the SDK must not be used"); };
  await new CodexConnector({ model: MODEL, cwd: world.copy, env: world.env, sandboxMode: "workspace-write", transport: "sdk", sdkFactory }).run("work");
  const [call] = world.codexCalls();
  expect(call!.slice(-LAST_ARGS.length)).toEqual(LAST_ARGS);
});

it("closes the temp folder to Codex only when a protected folder is in it", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  await new CodexConnector({ model: MODEL, cwd: world.copy, env: { ...world.env, TMPDIR: world.root }, sandboxMode: "workspace-write" }).run("work");
  const { runId } = await background(world, { env: { ...world.env, TMPDIR: world.root } });
  await finished(world, runId);
  expect(world.codexCalls()).toHaveLength(2);
  for (const call of world.codexCalls()) expect(call.join(" ")).toContain(TEMP_CLOSED.join(" "));
});

it("starts background Codex with the same limits", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const { runId } = await background(world);
  expect(await finished(world, runId)).toMatchObject({ status: "complete", text: "DONE" });
  const [call] = world.codexCalls();
  expect(call!.slice(-LAST_ARGS.length)).toEqual(LAST_ARGS);
  expect(call!.join(" ")).not.toContain("exclude_tmpdir");
});

it("refuses background Codex before anything exists", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const full = { ...world.env, STRATUM_CODEX_ALLOW_FULL_ACCESS: "1" };
  await expect(background(world, { writableRoots: [world.project] })).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*extra writable folder/);
  await expect(background(world, { cwd: world.project })).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*overlaps/);
  await expect(background(world, { env: full, sandboxMode: "danger-full-access" })).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*danger-full-access/);
  await expect(background(world, { env: { ...world.env, STRATUM_CODEX_BG_STRATEGY: "app-server" } })).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*app-server/);
  await expect(background(world, { command: ["touch", join(world.project, "w")] })).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*command/);
  await expect(background(world, { env: { ...world.env, SANDBOX: "refused" } })).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*did not start the sandbox .*not permitted here/);
  expect(existsSync(world.registry)).toBe(false);
  expect(world.codexCalls()).toEqual([]);
});

it("refuses the app-server driver when it is launched directly", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  mkdirSync(world.registry);
  const config = { cwd: world.copy, streamPath: join(world.registry, "stream.jsonl") } as Parameters<typeof launchCodexAppServerDriver>[0];
  await expect(launchCodexAppServerDriver(config, world.env)).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*app-server/);
  expect(existsSync(join(world.registry, "driver-config.json"))).toBe(false);
});

it("refuses the app-server driver when its own start is called, and lets it run without the setting", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  let starts = 0;
  const start = (env: NodeJS.ProcessEnv) => runAppServerDriver({ runId: "abcdef012345", model: MODEL, cwd: world.copy, prompt: "work", env,
    policy: { filesystemMode: "workspace-write", writableRoots: [], networkAccess: false, approvalPolicy: "never" } },
  { writer: { write: async () => {}, flush: async () => {} }, log: () => {}, spawn: () => { starts += 1; throw new Error("reached the start"); } });
  await expect(start(world.env)).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*app-server/);
  expect(starts).toBe(0);
  const { STRATUM_PROTECTED_ROOTS: _off, ...open } = world.env;
  await start(open).catch(() => undefined);
  expect(starts).toBe(1);
});

it("stops foreground Codex with words when the system refuses its sandbox", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const run = new CodexConnector({ model: MODEL, cwd: world.copy, env: { ...world.env, SANDBOX: "refused" }, sandboxMode: "workspace-write" }).run("work");
  await expect(run).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*did not start the sandbox .*not permitted here/);
  expect(world.codexCalls()).toEqual([]);
});

// ── Devin ───────────────────────────────────────────────────────────────────

it("refuses Devin on each of its routes before anything exists", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const words = /STRATUM_PROTECTED_ROOTS is set, and devin cannot be kept out/;
  const run = { agent: "devin" as const, prompt: "work", cwd: world.copy, env: world.env, registryRoot: world.registry };
  await expect(runAgent(run)).rejects.toThrow(words);
  await expect(runAgent({ ...run, background: true })).rejects.toThrow(words);
  await expect(startBackgroundRun(run)).rejects.toThrow(words);
  expect(() => new DevinConnector({ cwd: world.copy, env: world.env })).toThrow(words);
  await expect(prepareDevinRun({ root: world.registry, prompt: "work", cwd: world.copy, model: "x", sandboxMode: "workspace-write", writableRoots: [], env: world.env }))
    .rejects.toThrow(words);
  expect(existsSync(world.registry)).toBe(false);
});

// ── Without the setting ─────────────────────────────────────────────────────

it("changes no Codex argument when the setting is absent", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const { STRATUM_PROTECTED_ROOTS: _off, ...env } = world.env;
  const policy = { networkAccess: false, writableRoots: [world.project], approvalPolicy: "never" as const };
  await new CodexConnector({ model: MODEL, cwd: world.copy, env, sandboxMode: "workspace-write", transport: "exec", writableRoots: [world.project] }).run("work");
  const { runId } = await background(world, { env, writableRoots: [world.project] });
  await finished(world, runId);
  const plain = codexExecArgs(MODEL, world.copy, "workspace-write", policy);
  expect(world.codexCalls()).toEqual([plain, plain]);
});
