import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli/stratum.js";
import { RUNNER_FACT_KEYS, type RunnerFacts } from "../../src/connectors/runner-facts.js";

// ── Setup ───────────────────────────────────────────────────────────────────
const NAMES = ["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "CODEX_HOME", "CODEX_API_KEY", "STRATUM_HOME", "HOME"] as const;
const before = new Map(NAMES.map((name) => [name, process.env[name]]));
let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "stratum-query-runners-"));
  for (const name of NAMES) delete process.env[name];
  process.env.HOME = root;
});
afterEach(async () => {
  for (const [name, value] of before) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  await rm(root, { recursive: true, force: true });
});

async function run(argv: string[]) {
  let stdout = "";
  let stderr = "";
  const out = process.stdout.write;
  const err = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  try { return { code: await main(argv), stdout, stderr }; } finally { process.stdout.write = out; process.stderr.write = err; }
}
interface Answer { lookedUpAt: string; steps: Array<{ id: string; stage?: number; facts: RunnerFacts | null; note?: string }> }
const ask = async (request: unknown): Promise<Answer> => {
  const result = await run(["query", "runners", JSON.stringify(request)]);
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as Answer;
};

// ── Tests ───────────────────────────────────────────────────────────────────
describe("stratum query runners", () => {
  it("answers every fact for every step a client names, with the time of the lookup", async () => {
    const answer = await ask({ cwd: root, steps: [
      { id: "plan", agent: "claude", model: "claude-opus-5-5", allowedTools: ["Read"], from: { model: "profile", tools: "profile" } },
      { id: "build", agent: "codex", sandboxMode: "workspace-write", ownProcessGroup: true },
    ] });
    expect(answer.steps.map((step) => step.id)).toEqual(["plan", "build"]);
    for (const step of answer.steps) {
      for (const key of RUNNER_FACT_KEYS) expect(step.facts?.[key].value, `${step.id} ${key}`).toBeTruthy();
      expect(step.facts?.lookedUpAt).toBe(answer.lookedUpAt);
    }
    expect(answer.steps[0]!.facts!.model).toMatchObject({ value: "claude-opus-5-5", from: { layer: "profile" } });
  });

  it("reads the steps of a flow file: each fan-out stage, the agent used when none is named, and steps without an agent", async () => {
    const spec = join(root, "flow.stratum.yaml");
    await writeFile(spec, JSON.stringify({ version: 1, contracts: { R: { value: "string" }, L: { items: "string[]" } }, flows: { entry: "main", main: {
      input: {}, output: { from: "${plan.output}", contract: "L" }, steps: [
        { id: "plan", do: "plan it", out: "L" },
        { id: "each", after: ["plan"], fanout: { over: "${plan.output.items}", steps: [{ do: "one", agent: "codex", out: "R" }], concurrency: 1, isolation: "none", require: "all", merge: "sequential" } },
        { id: "check", after: ["each"], gate: { on_approve: null, on_revise: null, on_kill: null } },
      ] } } }));
    const result = await run(["query", "runners", spec]);
    expect(result.stderr).toBe("");
    const { steps } = JSON.parse(result.stdout) as Answer;
    expect(steps.map(({ id, stage }) => [id, stage])).toEqual([["plan", undefined], ["each", 0], ["check", undefined]]);
    expect(steps[0]!.facts!.runner).toMatchObject({ value: "claude", from: { layer: "default" } });
    expect(steps[1]!.facts!.runner).toMatchObject({ value: "codex", from: { layer: "flow" } });
    expect(steps[1]!.facts!.access.value).toBe("may only read files");
    expect(steps[2]!.facts).toBeNull();
    expect(steps[2]!.note).toBe("a person decides here, no agent runs");
  });

  it("lets no secret through, neither from the environment nor from the request", async () => {
    const secret = "sk-ant-api03-PLANTED-SECRET-0123456789";
    process.env.ANTHROPIC_API_KEY = secret;
    process.env.CODEX_API_KEY = secret;
    const result = await run(["query", "runners", JSON.stringify({ cwd: root, steps: [
      { id: "a", agent: "claude", model: secret, effort: secret, allowedTools: [`Bash(curl -H ${secret})`], from: { model: secret } },
      { id: "b", agent: "codex", apiKey: secret, env: { CODEX_API_KEY: secret } },
      { id: "c", agent: secret },
    ] })]);
    expect(result.code).toBe(0);
    expect(result.stdout + result.stderr).not.toContain("PLANTED");
    expect(result.stdout).toContain("sign-in from CODEX_API_KEY");
  });

  it("refuses a request it cannot read without repeating it", async () => {
    for (const text of ["{not json PLANTED", "{}", '{"steps":[{"agent":"PLANTED"}]}', '{"steps":[{"id":"PLANTED\\u0000","agent":"claude"}]}']) {
      const result = await run(["query", "runners", text]);
      expect(result.code).toBe(1);
      expect(result.stdout + result.stderr).not.toContain("PLANTED");
    }
  });
});
