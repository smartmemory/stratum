/** The try before a protected run: what lets the run start, what stops it, and that nothing of it stays. */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startBackgroundRun } from "../../src/connectors/background.js";
import { CodexConnector } from "../../src/connectors/codex.js";
import { assertCodexSandboxStarts, type CodexSandboxTry } from "../../src/connectors/sandbox-preflight.js";
import { protectedWorld, type ProtectedWorld } from "../helpers/protected-world.js";

vi.mock("node:os", async original => (await import("../helpers/account-home.js")).withAccountHome(original));

const MODEL = "gpt-5.6-sol";

/** A world whose own temp folder is also the one Stratum uses, so leftovers can be counted. */
function setUp(cleanUp: (fn: () => void) => void) {
  const world = protectedWorld(cleanUp);
  const temp = join(world.root, "temp");
  vi.stubEnv("TMPDIR", temp);
  cleanUp(() => { vi.unstubAllEnvs(); });
  return { world, temp, left: () => readdirSync(temp).filter(name => name.startsWith("stratum-sandbox-try-")) };
}

function tryCodex(world: ProtectedWorld, sandbox: string, change: Partial<CodexSandboxTry> = {}) {
  return assertCodexSandboxStarts({ work: { root: world.copy, denyWrite: [world.project] }, env: { ...world.env, SANDBOX: sandbox },
    sandboxMode: "workspace-write", networkAccess: false, ...change });
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

it("refuses a sandbox that lets the closed folder be written, or the working folder not", async ({ onTestFinished }) => {
  const { world, left } = setUp(onTestFinished);
  await expect(tryCodex(world, "leaks")).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*closed to it/);
  await expect(tryCodex(world, "leaks", { sandboxMode: "read-only" })).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*closed to it/);
  await expect(tryCodex(world, "closed")).rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*its own working folder/);
  await tryCodex(world, "works");
  await tryCodex(world, "works", { sandboxMode: "read-only" });
  expect(left()).toEqual([]);
  expect(readdirSync(world.project)).toEqual(["draft"]);
  expect(readdirSync(world.copy)).toEqual([]);
});

it("hands the sandbox mode and network of the run to the try, in the foreground and in the background", async ({ onTestFinished }) => {
  const { world } = setUp(onTestFinished);
  const env = { ...world.env, SANDBOX: "refused" };
  const run = { model: MODEL, cwd: world.copy, env, sandboxMode: "read-only" as const, networkAccess: true };
  await expect(new CodexConnector(run).run("work")).rejects.toThrow(/did not start the sandbox/);
  await expect(startBackgroundRun({ ...run, agent: "codex", prompt: "work", registryRoot: world.registry })).rejects.toThrow(/did not start the sandbox/);
  expect(world.sandboxTries()).toHaveLength(2);
  for (const line of world.sandboxTries()) {
    expect(line).toContain('sandbox_mode="read-only"');
    expect(line).toContain("network_access=true");
    expect(line).toContain("writable_roots=[]");
  }
});

it("says that background Codex needs the program on PATH, although a bundled one exists", async ({ onTestFinished }) => {
  const { world } = setUp(onTestFinished);
  const env = { ...world.env, PATH: "/usr/bin:/bin" };
  await expect(startBackgroundRun({ agent: "codex", model: MODEL, prompt: "work", cwd: world.copy, env, registryRoot: world.registry }))
    .rejects.toThrow(/STRATUM_PROTECTED_ROOTS .*no codex program on PATH/);
  expect(existsSync(world.registry)).toBe(false);
});

it("does not refuse a machine for being slow, but says so and stops the try", async ({ onTestFinished }) => {
  const { world, left } = setUp(onTestFinished);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  await tryCodex(world, "hangs", { waitMs: 4_000 });
  expect(warn.mock.calls.flat().join(" ")).toMatch(/did not end in time.*starts anyway/);
  expect(alive(Number(readFileSync(join(world.root, "calls.pid"), "utf8")))).toBe(false);
  expect(left()).toEqual([]);
});

it("ends the try when the run is cancelled", async ({ onTestFinished }) => {
  const { world, left } = setUp(onTestFinished);
  const controller = new AbortController();
  const run = new CodexConnector({ model: MODEL, cwd: world.copy, env: { ...world.env, SANDBOX: "hangs" }, sandboxMode: "workspace-write", signal: controller.signal }).run("work");
  const ended = expect(run).rejects.toThrow("enough");
  const pid = join(world.root, "calls.pid");
  await vi.waitFor(() => { if (!existsSync(pid) || !readFileSync(pid, "utf8")) throw new Error("not yet"); }, { timeout: 15_000 });
  const cancelled = Date.now();
  controller.abort(new Error("enough"));
  await ended;
  expect(Date.now() - cancelled).toBeLessThan(5_000);
  expect(alive(Number(readFileSync(pid, "utf8")))).toBe(false);
  expect(left()).toEqual([]);
  expect(world.codexCalls()).toEqual([]);
});

it("never makes the throwaway folders inside a protected folder", async ({ onTestFinished }) => {
  const { world } = setUp(onTestFinished);
  const inside = join(world.project, "tmp");
  mkdirSync(inside);
  vi.stubEnv("TMPDIR", inside);
  writeFileSync(join(world.root, "bin", "codex"), `#!/bin/sh\nls "${inside}" > "${world.root}/seen"\nfor a; do work="$last"; last="$a"; done\necho x > "$work/made"\n`);
  await tryCodex(world, "works");
  expect(readFileSync(join(world.root, "seen"), "utf8")).toBe("");
});
