/** STRATUM_PROTECTED_ROOTS: the shared check, and what Claude is told when it is on. */
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ClaudeConnector, type QueryFunction } from "../../src/connectors/claude.js";
import { CodexConnector } from "../../src/connectors/codex.js";
import { assertProtectedRun, type ProtectedRun } from "../../src/connectors/protected-work.js";
import { askable } from "../helpers/claude-session.js";
import { protectedWorld, type ProtectedWorld } from "../helpers/protected-world.js";

vi.mock("node:os", async original => (await import("../helpers/account-home.js")).withAccountHome(original));

type Hook = (event: unknown) => Promise<unknown>;
type Hooks = Record<"PreToolUse" | "PostToolUse", Array<{ matcher: string; hooks: Hook[] }>>;
const denied = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } };
const done = { type: "result", subtype: "success", result: "claims success" };

function check(world: ProtectedWorld, change: Partial<ProtectedRun> = {}, roots?: string) {
  const env = roots === undefined ? world.env : { ...world.env, STRATUM_PROTECTED_ROOTS: roots };
  return assertProtectedRun({ agent: "claude", cwd: world.copy, env, ...change });
}

async function claude(world: ProtectedWorld, act: (before: Hook, after: Hook, options: Record<string, unknown>) => Promise<void>, env = world.env) {
  const query = askable(async function* ({ options }) {
    const hooks = options!.hooks as Hooks;
    await act(hooks.PreToolUse[0]!.hooks[0]!, hooks.PostToolUse[0]!.hooks[0]!, options!);
    yield done;
  });
  return new ClaudeConnector({ cwd: world.copy, env, query }).run("work");
}

// ── The shared check ────────────────────────────────────────────────────────

it("allows a copy beside the project, and one whose name only starts the same", ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const near = join(world.root, "project-copy");
  mkdirSync(near);
  expect(check(world)).toEqual({ root: world.copy, denyWrite: [world.project] });
  expect(check(world, { cwd: near })).toMatchObject({ root: near });
});

it("refuses to work in the protected folder itself or below it", ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  mkdirSync(join(world.project, "sub"));
  expect(() => check(world, { cwd: world.project })).toThrow(/STRATUM_PROTECTED_ROOTS protects .*overlaps/);
  expect(() => check(world, { cwd: join(world.project, "sub") })).toThrow(/STRATUM_PROTECTED_ROOTS protects .*overlaps/);
});

it("refuses a protected folder inside the working folder, also when it is named by a link", ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  mkdirSync(join(world.copy, "inner"));
  symlinkSync(join(world.copy, "inner"), join(world.root, "alias"));
  expect(() => check(world, {}, JSON.stringify([join(world.copy, "inner")]))).toThrow(/overlaps/);
  expect(() => check(world, {}, JSON.stringify([join(world.root, "alias")]))).toThrow(/overlaps/);
});

it("refuses a linked working folder that leads into the project", ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  mkdirSync(join(world.project, "sub"));
  symlinkSync(join(world.project, "sub"), join(world.copy, "linked"));
  expect(() => check(world, { cwd: join(world.copy, "linked") })).toThrow(/overlaps/);
});

it("sees the same folder in another letter case, where the disk ignores case", ({ onTestFinished, skip }) => {
  const world = protectedWorld(onTestFinished);
  const shouted = join(world.root, "PROJECT");
  if (!existsSync(shouted)) skip("this disk tells upper and lower case apart");
  expect(() => check(world, { cwd: shouted })).toThrow(/overlaps/);
  expect(check(world, {}, JSON.stringify([shouted]))).toMatchObject({ denyWrite: [world.project] });
});

it.each([
  ["an empty text", "", /is set but empty/],
  ["broken JSON", "[", /is not valid JSON/],
  ["something other than a list", "{}", /does not name any folder/],
  ["an empty list", "[]", /does not name any folder/],
  ["a relative path", '["project"]', /other than an absolute path/],
  ["a number", "[1]", /other than an absolute path/],
  ["a missing folder", '["/no/such/folder"]', /cannot be opened \(ENOENT\)/],
])("names the setting when it holds %s", (_name, value, words) => {
  const cwd = process.cwd();
  const run = () => assertProtectedRun({ agent: "claude", cwd, env: { STRATUM_PROTECTED_ROOTS: value } });
  expect(run).toThrow(words);
  expect(run).toThrow(/^STRATUM_PROTECTED_ROOTS/);
});

it("refuses every agent type that nobody has listed, and names what to do", ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  for (const agent of ["devin", "added-later"]) {
    expect(() => check(world, { agent })).toThrow(new RegExp(`STRATUM_PROTECTED_ROOTS is set, and ${agent} cannot .*Use claude or codex`));
  }
  expect(assertProtectedRun({ agent: "added-later", cwd: world.copy, env: {} })).toBeUndefined();
});

it("keeps Codex to its working folder", ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  symlinkSync(world.project, join(world.copy, "linked"));
  symlinkSync(join(world.root, "gone"), join(world.copy, "dangling"));
  mkdirSync(join(world.copy, "out"));
  const options = { cwd: world.copy, env: world.env, sandboxMode: "workspace-write" as const };
  expect(() => new CodexConnector({ ...options, writableRoots: ["out"] })).not.toThrow();
  for (const extra of [world.project, world.root, join(world.copy, "linked"), join(world.copy, "dangling"), "../project"]) {
    expect(() => new CodexConnector({ ...options, writableRoots: [extra] })).toThrow(/STRATUM_PROTECTED_ROOTS .*extra writable folder/);
  }
  const open = { ...world.env, STRATUM_CODEX_ALLOW_FULL_ACCESS: "1" };
  expect(() => new CodexConnector({ ...options, env: open, sandboxMode: "danger-full-access" })).toThrow(/STRATUM_PROTECTED_ROOTS .*danger-full-access/);
});

// ── Claude ──────────────────────────────────────────────────────────────────

it("sets every switch that could open Claude's sandbox, and leaves the network", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  await claude(world, async (_before, _after, options) => {
    expect(options.sandbox).toMatchObject({
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
      allowAppleEvents: false, allowNestedUserNamespaces: false, enableWeakerNestedSandbox: false,
      network: { allowLocalBinding: true, allowedDomains: ["*"], allowAllUnixSockets: false },
      filesystem: { disabled: false, denyWrite: [world.project], allowWrite: expect.arrayContaining([world.env.TMPDIR]) },
    });
    // The folder that holds the project is not opened, although it is a temp folder.
    for (const open of (options.sandbox as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite) {
      expect(world.project.startsWith(`${open}/`)).toBe(false);
    }
    expect(options.settings).toEqual({ permissions: { ask: ["Bash"] }, env: { NODE_USE_ENV_PROXY: "1" } });
  });
});

it("gives a refused edit back to Claude, and the run still counts", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  symlinkSync(world.project, join(world.copy, "alias"));
  symlinkSync(join(world.project, "not-there"), join(world.copy, "dangling"));
  const result = await claude(world, async before => {
    for (const file of [join(world.project, "draft"), "../project/new", "alias/not-created/new", "alias/draft", "dangling", "/etc/hosts", undefined]) {
      for (const tool_name of ["Edit", "Write", "MultiEdit"]) {
        expect(await before({ tool_name, tool_input: { file_path: file } }), `${tool_name} ${file}`).toMatchObject(denied);
      }
    }
    const notebook = { file_path: "fine.ipynb", notebook_path: join(world.project, "book.ipynb") };
    expect(await before({ tool_name: "NotebookEdit", tool_input: notebook })).toMatchObject(denied);
  });
  expect(result.text).toBe("claims success");
});

it("leaves edits in the copy and in the temp folder alone, however the copy is spelled", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  symlinkSync(world.copy, join(world.root, "other-name"));
  const names = ["my-code", "new/deep/file", join(world.root, "other-name", "file"), join(world.env.TMPDIR!, "note")];
  if (existsSync(join(world.root, "COPY"))) names.push(join(world.root, "COPY", "file"));
  await claude(world, async (before, after) => {
    for (const file_path of names) {
      expect(await before({ tool_name: "Write", tool_input: { file_path } }), file_path).toEqual({});
      expect(await after({ tool_name: "Write", tool_input: { file_path } })).toEqual({});
    }
    expect(await before({ tool_name: "NotebookEdit", tool_input: { notebook_path: "book.ipynb" } })).toEqual({});
    expect(await before({ tool_name: "Read", tool_input: { file_path: join(world.project, "draft") } })).toEqual({});
  });
});

it("fails the run when an edit finished outside the copy after all", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const run = claude(world, async (before, after) => {
    mkdirSync(join(world.copy, "folder"));
    const edit = { tool_name: "Write", tool_input: { file_path: "swapped/draft" } };
    expect(await before(edit)).toEqual({});
    symlinkSync(world.project, join(world.copy, "swapped"));
    writeFileSync(join(world.copy, "swapped", "draft"), "changed");
    await after(edit);
  });
  await expect(run).rejects.toThrow(/STRATUM_PROTECTED_ROOTS is set, but a Write by Claude finished outside/);
});

it("refuses a protected working folder before Claude is called", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  let called = false;
  const query: QueryFunction = async function* () { called = true; yield done; };
  await expect(new ClaudeConnector({ cwd: world.project, env: world.env, query }).run("work")).rejects.toThrow(/STRATUM_PROTECTED_ROOTS/);
  expect(called).toBe(false);
});

it("adds nothing to Claude's options without the setting", async ({ onTestFinished }) => {
  const world = protectedWorld(onTestFinished);
  const { STRATUM_PROTECTED_ROOTS: _off, ...env } = world.env;
  let options: Record<string, unknown> = {};
  const query: QueryFunction = async function* (call) { options = call.options!; yield done; };
  await new ClaudeConnector({ cwd: world.project, env, query }).run("work");
  for (const name of ["sandbox", "hooks", "settings"]) expect(options).not.toHaveProperty(name);
});
