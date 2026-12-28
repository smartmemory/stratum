import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanRunnerRecord, plannedRunnerFacts, RUNNER_FACT_KEYS, usedRunnerFacts } from "../../src/connectors/runner-facts.js";
import type { QueryFunction } from "../../src/connectors/claude.js";
import { runAgent } from "../../src/connectors/runner.js";
import { catalog } from "../../src/config/models.js";

const KEY = "sk-ant-api03-PLANTEDplantedPLANTED0123456789";
const claudeModel = catalog.claude.default.model;
let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-facts-"));
  env = { HOME: dir, STRATUM_CONFIG_FILE: join(dir, "user.toml") };
  vi.stubEnv("CLAUDE_MODEL", undefined);
  vi.stubEnv("CODEX_MODEL", undefined);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

describe("what a step will use", () => {
  it("names every fact for a plain Claude step, with the reason where Stratum cannot tell", () => {
    const facts = plannedRunnerFacts({ agent: "claude", cwd: dir, env }, new Date("2026-12-24T10:00:00Z"));
    expect(Object.keys(facts).sort()).toEqual([...RUNNER_FACT_KEYS, "lookedUpAt"].sort());
    expect(facts.lookedUpAt).toBe("2026-12-24T10:00:00.000Z");
    expect(facts.runner).toMatchObject({ value: "claude" });
    expect(facts.account).toEqual({ value: "default sign-in on this computer", from: { layer: "default", source: "Stratum's default" } });
    expect(facts.protocol).toMatchObject({ value: "Claude Agent SDK" });
    expect(facts.model).toEqual({ value: claudeModel, from: { layer: "default", source: "Stratum's default" } });
    expect(facts.tools).toMatchObject({ value: "all Claude Code tools" });
    expect(facts.effort).toMatchObject({ value: "unknown", reason: expect.stringMatching(/No effort is set/) });
    expect(facts.access).toMatchObject({ value: "unknown", reason: expect.stringMatching(/no fixed limit/) });
  });

  it("says what overrides a default and where it comes from", () => {
    const other = catalog.models.claude.find((id) => id !== claudeModel && !catalog.retired.claude.includes(id))!;
    const facts = plannedRunnerFacts({
      agent: "claude", model: other, effort: "high", allowedTools: ["Read", "Bash(git log *)"], disallowedTools: ["Write"], env,
      from: { runner: "flow", model: "profile", effort: "profile", tools: "run" },
    });
    expect(facts.runner).toEqual({ value: "claude", from: { layer: "flow", source: "this step in the flow" } });
    expect(facts.model).toEqual({ value: other, default: claudeModel, from: { layer: "profile", source: "the flow's saved agent profile" } });
    expect(facts.effort).toMatchObject({ value: "high", from: { layer: "profile" } });
    expect(facts.tools).toEqual({
      value: ["Read", "Bash (limited)", "ToolSearch"], without: ["Write"], default: "all Claude Code tools",
      from: { layer: "run", source: "chosen when the flow was started" },
    });
    expect(plannedRunnerFacts({ agent: "claude", allowedTools: ["Read"], exactTools: true, env }).tools).toMatchObject({ value: ["Read"] });
    vi.stubEnv("CLAUDE_MODEL", other);
    expect(plannedRunnerFacts({ agent: "claude", env }).model).toEqual({ value: other, default: claudeModel, from: { layer: "env", source: "CLAUDE_MODEL" } });
  });

  it("reads Codex file access, network and approval with the file or variable that set them", () => {
    writeFileSync(join(dir, "user.toml"), '[sandbox]\nnetworkAccess = true\n');
    writeFileSync(join(dir, "stratum.toml"), '[sandbox]\nfilesystemMode = "workspace-write"\nwritableRoots = ["/very/private/place"]\n');
    env.STRATUM_CODEX_APPROVAL_POLICY = "on-request";
    const facts = plannedRunnerFacts({ agent: "codex", cwd: dir, env });
    expect(facts.access).toEqual({ value: "may change files in its work folder and 1 more", default: "may only read files", from: { layer: "project", source: "the project's stratum.toml" } });
    expect(facts.network).toEqual({ value: "yes", default: "no", from: { layer: "user", source: "your Stratum settings" } });
    expect(facts.approval).toMatchObject({ from: { layer: "env", source: "STRATUM_CODEX_APPROVAL_POLICY" } });
    expect(facts.tools).toMatchObject({ value: "unknown", reason: expect.stringMatching(/no list of tools/) });
    expect(facts.protocol).toMatchObject({ value: "Codex SDK" });
    expect(plannedRunnerFacts({ agent: "codex", cwd: dir, env, ownProcessGroup: true }).protocol).toMatchObject({ value: "Codex command line", default: "Codex SDK" });
    expect(JSON.stringify(facts)).not.toContain("private");
  });

  it("names the account by its folder or variable, never by its content", () => {
    const seat = join(dir, ".claude-seat2");
    mkdirSync(seat);
    expect(plannedRunnerFacts({ agent: "claude", env: { ...env, CLAUDE_CONFIG_DIR: seat } }).account)
      .toEqual({ value: "claude-seat2", default: "default sign-in on this computer", from: { layer: "env", source: "CLAUDE_CONFIG_DIR" } });
    expect(plannedRunnerFacts({ agent: "claude", env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: KEY } }).account)
      .toMatchObject({ value: "sign-in from CLAUDE_CODE_OAUTH_TOKEN" });
    expect(plannedRunnerFacts({ agent: "codex", env: { ...env, OPENAI_API_KEY: KEY } }).account).toMatchObject({ value: "default sign-in on this computer" });
    expect(plannedRunnerFacts({ agent: "devin", cwd: dir, env }).account).toMatchObject({ value: "unknown" });
  });

  it("does not guess: a runner, model or settings file it cannot read is unknown with the reason", () => {
    expect(plannedRunnerFacts({ agent: "$.input.agent", env }).runner).toMatchObject({ value: "unknown", reason: expect.any(String) });
    expect(plannedRunnerFacts({ agent: "codex", cwd: dir, model: "no-such-model", env }).model).toMatchObject({ value: "unknown", reason: expect.stringMatching(/does not accept/) });
    writeFileSync(join(dir, "stratum.toml"), `[sandbox]\nfilesystemMode = "${KEY}"\n`);
    const facts = plannedRunnerFacts({ agent: "codex", cwd: dir, env });
    expect(facts.access).toMatchObject({ value: "unknown", reason: expect.stringMatching(/could not be read/) });
    expect(JSON.stringify(facts)).not.toContain("sk-ant");
  });
});

describe("no secret can come through", () => {
  const secrets = [KEY, "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "maya.private@example.com", "0123456789abcdef0123456789abcdef", "/Users/someone/private/place"];
  it.each(secrets)("in any setting or variable: %#", (secret) => {
    for (const name of ["CLAUDE_MODEL", "CODEX_MODEL"]) vi.stubEnv(name, secret);
    const dirty: NodeJS.ProcessEnv = {
      ...env, ANTHROPIC_API_KEY: secret, OPENAI_API_KEY: secret, CODEX_API_KEY: secret, ANTHROPIC_AUTH_TOKEN: secret, CLAUDE_CODE_OAUTH_TOKEN: secret,
      STRATUM_CODEX_TRANSPORT: secret, STRATUM_CODEX_SANDBOX_MODE: secret, SMARTMEMORY_API_KEY: secret,
    };
    const folder: NodeJS.ProcessEnv = { ...env, CLAUDE_CONFIG_DIR: join(dir, secret), CODEX_HOME: join(dir, secret) };
    for (const agent of ["claude", "codex", "devin", secret]) {
      for (const environment of [dirty, folder]) {
        const planned = plannedRunnerFacts({ agent, cwd: dir, env: environment, model: secret, effort: secret, allowedTools: ["Read", `Bash(${secret})`, secret], disallowedTools: [secret] });
        const bare = plannedRunnerFacts({ agent, cwd: dir, env: environment, allowedTools: [`Bash(${secret})`] });
        const used = usedRunnerFacts(planned, { model: secret, tools: [secret], keySource: secret });
        if (!secret.startsWith("/")) expect(JSON.stringify([planned, bare, used])).not.toContain(secret);
        expect(JSON.stringify([planned, bare, used])).not.toContain("private");
      }
    }
  });

  it.each(secrets)("in a record a client hands in: %#", (secret) => {
    const facts = Object.fromEntries(RUNNER_FACT_KEYS.map((key) => [key, { value: secret, default: secret, without: [secret], extra: secret, from: { layer: "env", source: secret } }]));
    const reasons = Object.fromEntries(RUNNER_FACT_KEYS.map((key) => [key, { value: "unknown", reason: secret }]));
    const cleaned = cleanRunnerRecord({ planned: { ...facts, lookedUpAt: secret, more: secret }, used: { ...reasons, tools: { value: [secret], from: { layer: "reported", source: secret } } }, [secret]: secret });
    expect(JSON.stringify(cleaned)).not.toContain(secret);
    expect(cleaned!.used.model).toEqual({ value: "unknown", reason: "Nobody recorded it." });
  });

  it("takes in unchanged what it wrote itself, and nothing where there was nothing", () => {
    writeFileSync(join(dir, "stratum.toml"), '[sandbox]\nwritableRoots = ["/a", "/b"]\nfilesystemMode = "workspace-write"\n');
    for (const request of [
      { agent: "claude", allowedTools: ["Read", "Bash(git *)"], disallowedTools: ["Edit"], effort: "max" }, { agent: "codex", ownProcessGroup: true }, { agent: "devin" }, { agent: "claude", isolated: true },
    ]) {
      const planned = plannedRunnerFacts({ ...request, cwd: dir, env });
      const record = { planned, used: usedRunnerFacts(planned, { model: claudeModel, tools: ["Read", "mcp__stratum__plan"], keySource: "user" }) };
      expect(cleanRunnerRecord(record)).toEqual(record);
    }
    expect(cleanRunnerRecord(undefined)).toBeUndefined();
  });
});

describe("what a run really used", () => {
  const answering = (init: Record<string, unknown>, fail = false): QueryFunction => async function* () {
    yield { type: "system", subtype: "init", ...init };
    yield fail ? { type: "result", subtype: "error_during_execution", is_error: true, errors: ["stopped"], duration_ms: 1, usage: {} }
      : { type: "result", subtype: "success", result: "ok", duration_ms: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } };
  };

  it("keeps what Claude reported next to what was planned", async () => {
    const other = catalog.models.claude.find((id) => id !== claudeModel)!;
    const result = await runAgent({ agent: "claude", prompt: "x", cwd: dir, env: { ...env, DETACH_CLAUDE_INDEX_DIR: dir } },
      { claudeQuery: answering({ model: other, tools: ["Read", "Edit"], apiKeySource: "none" }) });
    const runner = (result as { telemetry: { runner: ReturnType<typeof cleanRunnerRecord> } }).telemetry.runner!;
    expect(runner.planned.model).toMatchObject({ value: claudeModel });
    expect(runner.used.model).toEqual({ value: other, from: { layer: "reported", source: "reported by the runner" } });
    expect(runner.used.tools).toMatchObject({ value: ["Read", "Edit"] });
    expect(runner.used.account).toMatchObject({ value: "default sign-in on this computer", from: { layer: "started" } });
  });

  it("does not fill in the planned model when nobody said which one answered", async () => {
    const result = await runAgent({ agent: "claude", prompt: "x", cwd: dir, env: { ...env, DETACH_CLAUDE_INDEX_DIR: dir } }, { claudeQuery: answering({}) });
    const runner = (result as { telemetry: { runner: ReturnType<typeof cleanRunnerRecord> } }).telemetry.runner!;
    expect(runner.planned.model).toMatchObject({ value: claudeModel });
    expect(runner.used.model).toMatchObject({ value: "unknown", reason: "Claude did not say which model answered." });
  });

  it("keeps the record of a run that failed", async () => {
    const error = await runAgent({ agent: "claude", prompt: "x", cwd: dir, env: { ...env, DETACH_CLAUDE_INDEX_DIR: dir } },
      { claudeQuery: answering({ model: claudeModel, tools: [] }, true) }).then(() => undefined, (thrown: unknown) => thrown);
    expect((error as { telemetry: { runner: { used: unknown } } }).telemetry.runner.used).toMatchObject({ model: { value: claudeModel }, tools: { value: "no tools" } });
  });
});
