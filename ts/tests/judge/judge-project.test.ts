import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GUARDS_DIR, setGuardsDir } from "../../src/guard/store.js";
import { guardTransition, registerGuard } from "../../src/guard/transition.js";
import { evaluateJudgedViaCodex } from "../../src/judge/codex_judged.js";
import { createToolDispatcher } from "../../src/mcp/server.js";

// The local judge is a program: only where it would be started matters here, so none is.
vi.mock("../../src/judge/codex_judged.js", () => ({
  evaluateJudgedViaCodex: vi.fn(async () => ({ holds: true, reason: "ok", stakes: "cheap", model: "judge", usage: { tokens: 1 } })),
}));
const started = vi.mocked(evaluateJudgedViaCodex);

const originalGuards = GUARDS_DIR;
let base: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "stratum-judge-project-")));
  setGuardsDir(join(base, "guards"));
  vi.stubEnv("STRATUM_JUDGE_BACKEND", "codex");
  started.mockClear();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  setGuardsDir(originalGuards);
  await rm(base, { recursive: true, force: true });
});

const ensure = [{ judged: { statement: "it is written", stakes: "cheap" } }];
const spec = (steps: unknown[], output = "${work.output}") => ({
  version: 1, contracts: { Out: { value: "string" } },
  flows: { entry: "main", main: { input: {}, output: { from: output, contract: "Out" }, steps } },
});
const work = { id: "work", do: "write it", out: "Out", ensure };
const tools = () => createToolDispatcher({ flowStateRoot: join(base, "state") });

describe("the local judge without a project folder", () => {
  it("refuses the plan, so it never starts in the server's own folder", async () => {
    await expect(tools().call("stratum_plan", { spec: spec([work]), input: {} })).rejects.toMatchObject({
      data: { errors: [{ code: "PROJECT_REQUIRED", path: "flows.main.steps[0]", message: expect.stringContaining("Give the project folder as workspaceRoot") }] },
    });
  });

  it("does not ask a judge that is no local program for one", async () => {
    vi.stubEnv("STRATUM_JUDGE_BACKEND", "openai");
    await expect(tools().call("stratum_plan", { spec: spec([work]), input: {} })).resolves.toMatchObject({ status: "ready" });
  });

  it("starts in the project folder a guard was registered with", async () => {
    await registerGuard("r", { a: ["b"], b: [] }, { "a->b": [{ id: "j", type: "judged", statement: "sound" }] }, "a", ["b"], { "a->b": "cheap" }, base);
    await expect(guardTransition("r", "a", "b")).resolves.toMatchObject({ status: "applied" });
    expect(started.mock.calls.map(([, , options]) => options)).toEqual([{ cwd: base }]);
  });
});
