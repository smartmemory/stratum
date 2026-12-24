import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { learnCommand } from "../../src/cli/learn.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { GUARDS_DIR, setGuardsDir } from "../../src/guard/store.js";
import { applyCandidate, revertApply } from "../../src/learn/apply.js";
import { appendCandidates, authorCandidate, type PatchCandidate } from "../../src/learn/candidate.js";
import { classify } from "../../src/learn/classify.js";
import { harvest } from "../../src/learn/harvest.js";
import { appendLifecycle } from "../../src/learn/lifecycle.js";
import { unreviewedLessons } from "../../src/learn/unreviewed.js";

vi.setConfig({ testTimeout: 30_000 });

const temporaries: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  setGuardsDir(GUARDS_DIR);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(temporaries.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "learn-surface-"));
  temporaries.push(dir);
  setGuardsDir(join(dir, "guards"));
  const ws = join(dir, "ws");
  const store = join(dir, "flows");
  await mkdir(ws);
  await mkdir(store);
  vi.stubEnv("STRATUM_CONFIG_FILE", join(dir, "no-user-config.toml"));
  vi.stubEnv("STRATUM_LEARN_INLINE", "");
  vi.stubEnv("STRATUM_LEARN_DELIVER", "");
  const server = await createMcpServer({ flowStateRoot: store });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "learn-surface", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as { content: Array<{ text?: string }>; isError?: boolean };
    const body = JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
    if (result.isError || body.status === "error") throw new Error(`${name}: ${JSON.stringify(body)}`);
    return body;
  };
  return { dir, ws, store, call };
}

const SPEC = {
  version: 1, contracts: { Result: { outcome: "complete|failed" } },
  flows: { entry: "main", main: { input: {}, output: { from: "${plan.output}", contract: "Result" }, steps: [{ id: "plan", do: "plan it", out: "Result", attempts: 1 }] } },
};

type Setup = Awaited<ReturnType<typeof setup>>;

/** A failing run through MCP, harvested into one staged candidate for this workspace. */
async function stagedLesson(s: Setup): Promise<PatchCandidate> {
  const planned = await s.call("stratum_plan", { spec: SPEC, input: {}, workspaceRoot: s.ws });
  const token = (planned.ready as Array<{ dispatchToken: string }>)[0]!.dispatchToken;
  await s.call("stratum_step_done", { runId: planned.runId, stepId: "plan", dispatchToken: token, result: { output: { outcome: "done" } } });
  const { records } = await harvest(s.store);
  const cluster = classify(records, { minRuns: 1, minPairs: 1 }).find((c) => c.class === "durable" && c.applyEligible && c.contract.code === "invalid_enum_value")!;
  const candidate = authorCandidate(cluster);
  await appendCandidates(s.ws, [candidate]);
  return candidate;
}

describe("unreviewedLessons (INLINE-TS-1 §A5)", () => {
  it("shows a staged lesson until it is applied, dismissed or retired — recomputed every call", async () => {
    const s = await setup();
    const lesson = await stagedLesson(s);
    const listed = [{ clusterId: lesson.clusterId, revisionId: lesson.revisionId, claim: lesson.claim, guidance: lesson.rendered.guidance }];
    expect(await unreviewedLessons(s.ws)).toEqual(listed);
    const { applyId } = await applyCandidate(lesson, { enabled: true });
    expect(await unreviewedLessons(s.ws)).toEqual([]);
    await revertApply(applyId, s.ws, { enabled: true });
    expect(await unreviewedLessons(s.ws)).toEqual(listed);
    await appendLifecycle(s.ws, { clusterId: lesson.clusterId, kind: "dismiss", reason: "not useful" });
    expect(await unreviewedLessons(s.ws)).toEqual([]);
    await appendLifecycle(s.ws, { clusterId: lesson.clusterId, kind: "reactivate", reason: "reconsidered" });
    expect(await unreviewedLessons(s.ws)).toEqual(listed);
    await appendLifecycle(s.ws, { clusterId: lesson.clusterId, kind: "retire", reason: "fixed", fixRef: "abc1234" });
    expect(await unreviewedLessons(s.ws)).toEqual([]);
  });

  it("throws on an unreadable lifecycle log so callers choose to fail or omit", async () => {
    const s = await setup();
    await stagedLesson(s);
    await mkdir(join(s.ws, ".stratum", "learn", "lifecycle.jsonl"));
    await expect(unreviewedLessons(s.ws)).rejects.toThrow();
  });
});

describe("stratum learn list --unreviewed", () => {
  async function run(args: string[]): Promise<{ code: number; out: string }> {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { writes.push(String(chunk)); return true; });
    try { return { code: await learnCommand(args), out: writes.join("") }; } finally { spy.mockRestore(); }
  }

  it("--if-enabled prints nothing while the switch is OFF, even with a populated sidecar", async () => {
    const s = await setup();
    await stagedLesson(s);
    expect(await run(["list", "--unreviewed", "--json", "--if-enabled", "--root", s.ws])).toEqual({ code: 0, out: "" });
  });

  it("answers without --if-enabled, and with it once the switch is on; reports the winning layer", async () => {
    const s = await setup();
    const lesson = await stagedLesson(s);
    const plain = await run(["list", "--unreviewed", "--root", s.ws]);
    expect(plain.out).toContain("inline: off (default)");
    expect(plain.out).toContain(lesson.revisionId.slice(0, 12));
    await writeFile(join(s.ws, "stratum.toml"), "[learn]\ninline = true\n");
    const json = await run(["list", "--unreviewed", "--json", "--if-enabled", "--root", s.ws]);
    expect(JSON.parse(json.out)).toEqual([expect.objectContaining({ revisionId: lesson.revisionId })]);
    expect((await run(["list", "--unreviewed", "--root", s.ws])).out).toContain(`inline: on (project: ${join(s.ws, "stratum.toml")})`);
  });
});

describe("stratum learn list --reviews", () => {
  it("--if-enabled is silent with both switches off; --json lists open reviews over --flows", async () => {
    const s = await setup();
    const lesson = await stagedLesson(s);
    await applyCandidate(lesson, { enabled: true });
    vi.stubEnv("STRATUM_LEARN_DELIVER", "1");
    const planned = await s.call("stratum_plan", { spec: SPEC, input: {}, workspaceRoot: s.ws });
    const token = (planned.ready as Array<{ dispatchToken: string }>)[0]!.dispatchToken;
    await s.call("stratum_step_done", { runId: planned.runId, stepId: "plan", dispatchToken: token, result: { output: { outcome: "complete" } } });
    const writes: string[] = [];
    const capture = async (args: string[]) => {
      writes.length = 0;
      const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { writes.push(String(chunk)); return true; });
      try { expect(await learnCommand(args)).toBe(0); } finally { spy.mockRestore(); }
      return writes.join("");
    };
    const args = ["list", "--reviews", "--json", "--flows", s.store, "--root", s.ws];
    expect(JSON.parse(await capture(args))).toEqual([]);
    vi.stubEnv("STRATUM_LEARN_RETIRE_REVIEW_AFTER", "1");
    expect(JSON.parse(await capture(args))).toEqual([expect.objectContaining({ kind: "retire-candidate", clusterId: lesson.clusterId })]);
    vi.stubEnv("STRATUM_LEARN_DELIVER", "");
    expect(await capture([...args, "--if-enabled"])).toBe("");
  });
});

/** COMP-V2-ACCEPTANCE-FIXES-1, A12 F5: what the list prints is what works. */
describe("closing a lesson with what the list shows", () => {
  const run = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const spies = [vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { out.push(String(chunk)); return true; }),
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { err.push(String(chunk)); return true; })];
    try { return { code: await learnCommand(args), out: out.join(""), err: err.join("") }; } finally { for (const spy of spies) spy.mockRestore(); }
  };
  /** The commands of a printed list, as a shell would hand them on. */
  const commands = (text: string) => [...text.matchAll(/^\s+stratum learn (.+)$/gmu)]
    .map((match) => [...match[1]!.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map((part) => part[1] ?? part[2] ?? part[3]!));

  async function openReview(s: Setup) {
    const lesson = await stagedLesson(s);
    const applied = await applyCandidate(lesson, { enabled: true });
    vi.stubEnv("STRATUM_LEARN_DELIVER", "1");
    vi.stubEnv("STRATUM_LEARN_RETIRE_REVIEW_AFTER", "1");
    const planned = await s.call("stratum_plan", { spec: SPEC, input: {}, workspaceRoot: s.ws });
    const dispatchToken = (planned.ready as Array<{ dispatchToken: string }>)[0]!.dispatchToken;
    await s.call("stratum_step_done", { runId: planned.runId, stepId: "plan", dispatchToken, result: { output: { outcome: "complete" } } });
    return { lesson, applied };
  }

  it("every command printed under a review works as it stands", async () => {
    const s = await setup();
    const { lesson } = await openReview(s);
    const listed = await run(["list", "--reviews", "--flows", s.store, "--root", s.ws]);
    const printed = commands(listed.out);
    expect(printed.map(([verb, id]) => [verb, id])).toEqual(["retire", "retire", "dismiss", "ack"].map((verb) => [verb, lesson.clusterId.slice(0, 12)]));
    for (const command of printed) {
      expect(await run(command)).toMatchObject({ code: 0 });
      if (command[0] !== "ack") expect(await run(["reactivate", lesson.clusterId.slice(0, 12), "--reason", "next one", "--root", s.ws])).toMatchObject({ code: 0 });
    }
  });

  it("the dismiss printed under unreviewed lessons works too", async () => {
    const s = await setup();
    await stagedLesson(s);
    const printed = commands((await run(["list", "--unreviewed", "--root", s.ws])).out);
    expect(printed).toHaveLength(1);
    expect(await run(printed[0]!)).toMatchObject({ code: 0, err: "" });
    expect(await unreviewedLessons(s.ws)).toEqual([]);
  });

  it("refuses a short id that fits no lesson or more than one, and writes nothing", async () => {
    const s = await setup();
    for (const id of ["ab" + "0".repeat(62), "ab" + "1".repeat(62)]) await appendLifecycle(s.ws, { clusterId: id, kind: "ack", reason: "seen" });
    const log = join(s.ws, ".stratum", "learn", "lifecycle.jsonl");
    const before = await readFile(log, "utf8");
    expect(await run(["retire", "ab", "--reason", "r", "--withdrawn", "--root", s.ws])).toMatchObject({ code: 2, err: expect.stringContaining("the start of 2 lessons") });
    expect(await run(["dismiss", "cd", "--reason", "r", "--root", s.ws])).toMatchObject({ code: 2, err: expect.stringContaining("no lesson of this project") });
    expect(await readFile(log, "utf8")).toBe(before);
    expect(await run(["dismiss", "ab0", "--reason", "r", "--root", s.ws])).toMatchObject({ code: 0 });
  });

  it("after withdrawn it says that the text stays, and the command it names takes it out", async () => {
    const s = await setup();
    const { lesson, applied } = await openReview(s);
    const closed = await run(["retire", lesson.clusterId.slice(0, 12), "--reason", "wrong", "--withdrawn", "--root", s.ws]);
    expect(JSON.parse(closed.out)).toMatchObject({ clusterId: lesson.clusterId, withdrawn: true });
    expect(closed.err).toContain("Its text stays in .stratum/learn/NOTES.md");
    expect(closed.err).toContain(`STRATUM_LEARN_APPLY_ENABLED=1 stratum learn revert ${applied.applyId} --root ${s.ws}`);
    vi.stubEnv("STRATUM_LEARN_APPLY_ENABLED", "1");
    expect(await run(["revert", applied.applyId, "--root", s.ws])).toMatchObject({ code: 0 });
    expect(await readFile(lesson.targetPath, "utf8").catch(() => "")).not.toContain(lesson.rendered.content);
  });

  it("names the entry to take out by hand when the notes have changed since", async () => {
    const s = await setup();
    const { lesson } = await openReview(s);
    await writeFile(lesson.targetPath, (await readFile(lesson.targetPath, "utf8")) + "\nMy own line.\n");
    const closed = await run(["retire", lesson.clusterId, "--reason", "wrong", "--withdrawn", "--root", s.ws]);
    expect(closed.err).toContain(`take it out by hand: the entry with "learn:${lesson.clusterId.slice(0, 12)}"`);
    expect(closed.err).not.toContain("learn revert");
  });
});

describe("MCP surface carries the new fields through the strict contracts", () => {
  it("stratum_audit includes learn_inline when on and unreviewed lessons exist; absent when off", async () => {
    const s = await setup();
    const lesson = await stagedLesson(s);
    const planned = await s.call("stratum_plan", { spec: SPEC, input: {}, workspaceRoot: s.ws });
    expect(await s.call("stratum_audit", { runId: planned.runId })).not.toHaveProperty("learn_inline");
    vi.stubEnv("STRATUM_LEARN_INLINE", "1");
    const audit = await s.call("stratum_audit", { runId: planned.runId });
    expect(audit.learn_inline).toEqual({ unreviewed: [
      { clusterId: lesson.clusterId, revisionId: lesson.revisionId, claim: lesson.claim, guidance: lesson.rendered.guidance },
    ] });
  });

  it("stratum_audit carries D6 reviews under learn_inline.reviews when delivery is on", async () => {
    const s = await setup();
    const lesson = await stagedLesson(s);
    await applyCandidate(lesson, { enabled: true });
    vi.stubEnv("STRATUM_LEARN_DELIVER", "1");
    vi.stubEnv("STRATUM_LEARN_RETIRE_REVIEW_AFTER", "1");
    const planned = await s.call("stratum_plan", { spec: SPEC, input: {}, workspaceRoot: s.ws });
    const token = (planned.ready as Array<{ dispatchToken: string }>)[0]!.dispatchToken;
    await s.call("stratum_step_done", { runId: planned.runId, stepId: "plan", dispatchToken: token, result: { output: { outcome: "complete" } } });
    const audit = await s.call("stratum_audit", { runId: planned.runId });
    expect(audit.learn_inline).toEqual({ reviews: [
      expect.objectContaining({ kind: "retire-candidate", clusterId: lesson.clusterId, revisionId: lesson.revisionId, runs: [planned.runId] }),
    ] });
    vi.stubEnv("STRATUM_LEARN_DELIVER", "");
    expect(await s.call("stratum_audit", { runId: planned.runId })).not.toHaveProperty("learn_inline");
  });

  it("with delivery ON, the lesson-bearing ready event passes audit and flow_poll event contracts", async () => {
    const s = await setup();
    const lesson = await stagedLesson(s);
    await applyCandidate(lesson, { enabled: true });
    vi.stubEnv("STRATUM_LEARN_DELIVER", "1");
    const planned = await s.call("stratum_plan", { spec: SPEC, input: {}, workspaceRoot: s.ws });
    expect((planned.ready as Array<{ do: string }>)[0]!.do).toContain(lesson.rendered.guidance!);
    const audit = await s.call("stratum_audit", { runId: planned.runId });
    const ready = (audit.events as Array<{ type: string; detail?: { lessons?: string[] } }>).filter((event) => event.type === "ready");
    expect(ready.at(-1)!.detail!.lessons).toEqual([lesson.revisionId]);
    await s.call("stratum_flow_poll", { runId: planned.runId, cursor: 0 });
  });
});
