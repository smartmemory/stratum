import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { learnCommand } from "../../src/cli/learn.js";
import { StratumEngine } from "../../src/engine/engine.js";
import { createEvaluator } from "../../src/eval/expr.js";
import { GUARDS_DIR, setGuardsDir } from "../../src/guard/store.js";
import { applyCandidate, revertApply } from "../../src/learn/apply.js";
import { appendCandidates, authorCandidate, type PatchCandidate } from "../../src/learn/candidate.js";
import { classify } from "../../src/learn/classify.js";
import { lessonBlock } from "../../src/learn/deliver.js";
import { lessonEvidence } from "../../src/learn/evidence.js";
import { harvest } from "../../src/learn/harvest.js";
import { appendLifecycle, decideProposal, LifecycleConflict, lessonLifecycle, localDay, proposeLesson } from "../../src/learn/lifecycle.js";
import { activeLessons } from "../../src/learn/select.js";
import { tokenEchoingEngine } from "../helpers/token_echoing_engine.js";

/** COMP-ROOM-LEARNING rows B-LD, B-LE, B-LO, B-LG, 066: proposal, reported use, comparison group, review state. */
vi.setConfig({ testTimeout: 30_000 });

const temporaries: string[] = [];
afterEach(async () => {
  setGuardsDir(GUARDS_DIR);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(temporaries.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 4));
const day = (offset: number) => localDay(new Date(Date.now() + offset * 86_400_000));
const spec = (attempts = 2) => ({
  version: 1, contracts: { Result: { outcome: "complete|failed", summary: "string" } },
  flows: { entry: "main", main: { input: {}, output: { from: "${plan.output}", contract: "Result" }, max_rounds: 1,
    steps: [{ id: "plan", do: "plan it", out: "Result", attempts }] } },
});
const FANOUT = {
  version: 1, contracts: { Result: { outcome: "complete|failed", summary: "string" } },
  flows: { entry: "main", main: { input: { items: "string[]" }, output: { from: "${fan.output[0]}", contract: "Result" },
    steps: [{ id: "fan", attempts: 2, fanout: { over: "${input.items}", dispatch: "consumer", concurrency: 2, isolation: "none",
      require: "all", merge: "sequential", steps: [{ do: "item ${item}", out: "Result", attempts: 2 }] } }] } },
};

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "learn-proposals-"));
  temporaries.push(dir);
  setGuardsDir(join(dir, "guards"));
  const ws = join(dir, "ws");
  const store = join(dir, "flows");
  await mkdir(ws);
  await mkdir(store);
  vi.stubEnv("STRATUM_CONFIG_FILE", join(dir, "no-user-config.toml"));
  vi.stubEnv("STRATUM_LEARN_INLINE", "");
  vi.stubEnv("STRATUM_LEARN_DELIVER", "");
  const engine = tokenEchoingEngine(new StratumEngine({ stateRoot: store, evaluator: createEvaluator() }));
  const fail = async (value: string) => {
    const p = await engine.plan(spec(1), {}, { workspaceRoot: ws });
    await engine.stepDone(p.runId, "plan", { output: { outcome: value, summary: "x" } });
  };
  const harvested = async () => authorCandidate(classify((await harvest(store)).records, { minRuns: 1, minPairs: 1 })
    .find((c) => c.class === "durable" && c.applyEligible && c.contract.code === "invalid_enum_value")!);
  await fail("done");
  const first = await harvested();
  await appendCandidates(ws, [first]);
  const apply = (lesson: PatchCandidate) => applyCandidate(lesson, { enabled: true });
  const run = async (summary: string, outcome = "complete") => {
    const p = await engine.plan(spec(), {}, { workspaceRoot: ws });
    await tick();
    await engine.stepDone(p.runId, "plan", { output: { outcome, summary } });
    await tick();
    return p.runId;
  };
  /** A later revision of the same lesson: its guidance names what was seen since. */
  const second = async () => {
    await fail("finished");
    const next = await harvested();
    await appendCandidates(ws, [next]);
    return next;
  };
  const deliver = (on: boolean) => vi.stubEnv("STRATUM_LEARN_DELIVER", on ? "1" : "");
  const evidence = (now?: Date) => lessonEvidence(store, ws, now);
  return { dir, ws, store, engine, first, second, apply, run, deliver, evidence };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const propose = (s: Setup, extra: object = {}) => proposeLesson(s.ws, { revisionId: s.first.revisionId,
  reason: "it came back twice", measure: "the step passes first time", reviewOn: day(7), ...extra });
const marker = (lesson: PatchCandidate) => `[followed lesson ${lesson.revisionId.slice(0, 12)}]`;

describe("a proposal is its own record (B-LD)", () => {
  it("keeps text, reason, whom it touches, measure and review date, and changes nothing by itself", async () => {
    const s = await setup();
    const row = await propose(s, { lane: "Fixes", by: "human" });
    const report = await s.evidence();
    expect(report.proposals).toEqual([{ proposalId: row.proposalId, clusterId: s.first.clusterId, revisionId: s.first.revisionId,
      text: s.first.rendered.guidance, reason: "it came back twice", measure: "the step passes first time", reviewOn: day(7),
      lane: "Fixes", flow: "main", steps: ["plan"], otherSteps: s.first.groupingKey === "step-agnostic",
      at: row.at, by: "human", decision: null, review: { state: "undecided" } }]);
    expect(report.decisions).toEqual([]);
    expect(await lessonLifecycle(s.ws, s.first.clusterId)).toEqual({ state: "active",
      watermarks: { "retire-candidate": undefined, "not-holding": undefined, "contract-changed": undefined, "recurred-after-retirement": undefined } });
    expect((await activeLessons(s.ws)).lessons).toEqual([]);
  });

  it("refuses an unknown revision, a missing measure, a date that does not exist and a date in the past", async () => {
    const s = await setup();
    await expect(propose(s, { revisionId: "f".repeat(64) })).rejects.toThrow("no lesson text");
    await expect(propose(s, { measure: " " })).rejects.toThrow("measure");
    await expect(propose(s, { reviewOn: "2027-02-30" })).rejects.toThrow("review date");
    await expect(propose(s, { reviewOn: day(-1) })).rejects.toThrow("review date");
    expect((await s.evidence()).proposals).toEqual([]);
  });

  it("decides once, apart from the proposal, and an approval offers nothing", async () => {
    const s = await setup();
    const { proposalId } = await propose(s);
    const approved = await decideProposal(s.ws, { proposalId, decision: "approved", reason: "worth a try", by: "human" });
    const [proposal] = (await s.evidence()).proposals;
    expect(proposal).toMatchObject({ reason: "it came back twice",
      decision: { outcome: "approved", reason: "worth a try", by: "human", at: approved.at }, review: { state: "planned" } });
    expect((await activeLessons(s.ws)).lessons).toEqual([]);
    await expect(decideProposal(s.ws, { proposalId, decision: "declined", reason: "no" })).rejects.toThrow("already decided");
    await expect(decideProposal(s.ws, { proposalId: "nope", decision: "approved", reason: "x" })).rejects.toThrow("no proposal");
  });

  it("refuses a write made for an older state of the lesson", async () => {
    const s = await setup();
    expect((await s.evidence()).lessons).toEqual([{ clusterId: s.first.clusterId, version: 0 }]);
    await proposeLesson(s.ws, { revisionId: s.first.revisionId, reason: "a", measure: "b", reviewOn: day(1) }, 0);
    expect((await s.evidence()).lessons).toEqual([{ clusterId: s.first.clusterId, version: 1 }]);
    await expect(proposeLesson(s.ws, { revisionId: s.first.revisionId, reason: "a", measure: "b", reviewOn: day(1) }, 0))
      .rejects.toBeInstanceOf(LifecycleConflict);
    await expect(appendLifecycle(s.ws, { clusterId: s.first.clusterId, kind: "retire", withdrawn: true, reason: "x" }, 0))
      .rejects.toBeInstanceOf(LifecycleConflict);
    expect((await s.evidence()).proposals).toHaveLength(1);
  });

  it("after a withdrawal nothing more is offered, no new proposal is taken and the history stays", async () => {
    const s = await setup();
    const { proposalId } = await propose(s);
    await decideProposal(s.ws, { proposalId, decision: "approved", reason: "ok" });
    await s.apply(s.first);
    s.deliver(true);
    const before = await s.run("fine");
    await appendLifecycle(s.ws, { clusterId: s.first.clusterId, kind: "retire", withdrawn: true, reason: "too vague", by: "human" });
    const after = await s.run("fine");
    const report = await s.evidence();
    expect(report.offers.map((o) => o.runId)).toEqual([before]);
    expect(report.offers.map((o) => o.runId)).not.toContain(after);
    expect(report.decisions).toMatchObject([{ kind: "retire", withdrawn: true, reason: "too vague", by: "human" }]);
    expect(report.proposals).toMatchObject([{ decision: { outcome: "approved" }, review: { state: "done", result: "withdrawn", reason: "too vague" } }]);
    await expect(propose(s)).rejects.toThrow("withdrawn");
  });
});

describe("review state (B-LG, 066)", () => {
  it("is planned, due, overdue or done, and an overdue review triggers nothing", async () => {
    const s = await setup();
    const { proposalId } = await propose(s, { reviewOn: day(2) });
    const at = async (offset: number) => (await s.evidence(new Date(Date.now() + offset * 86_400_000))).proposals[0]!.review;
    expect(await at(9)).toEqual({ state: "undecided" });
    await decideProposal(s.ws, { proposalId, decision: "approved", reason: "ok" });
    const log = join(s.ws, ".stratum", "learn", "lifecycle.jsonl");
    const stored = await readFile(log, "utf8");
    expect([await at(0), await at(2), await at(3)]).toEqual([{ state: "planned" }, { state: "due" }, { state: "overdue" }]);
    expect(await readFile(log, "utf8")).toBe(stored);
    const kept = await appendLifecycle(s.ws, { clusterId: s.first.clusterId, kind: "ack", reason: "still useful", proposalId });
    expect(await at(9)).toEqual({ state: "done", result: "kept", at: kept.at, reason: "still useful", by: null });
  });

  it("a review needs an approved proposal of that lesson", async () => {
    const s = await setup();
    const { proposalId } = await propose(s);
    await expect(appendLifecycle(s.ws, { clusterId: s.first.clusterId, kind: "ack", reason: "x", proposalId })).rejects.toThrow("approved");
  });

  it("a declined proposal has no review, and a later approved one takes the place of the earlier", async () => {
    const s = await setup();
    const a = await propose(s);
    await decideProposal(s.ws, { proposalId: a.proposalId!, decision: "declined", reason: "no" });
    const b = await propose(s);
    await decideProposal(s.ws, { proposalId: b.proposalId!, decision: "approved", reason: "yes" });
    const c = await propose(s);
    await decideProposal(s.ws, { proposalId: c.proposalId!, decision: "approved", reason: "yes" });
    expect((await s.evidence()).proposals.map((p) => p.review.state)).toEqual(["declined", "replaced", "planned"]);
  });
});

describe("later runs (B-LE, B-LO)", () => {
  it("the prompt names each lesson and asks for the report without printing one", () => {
    const block = lessonBlock({ lessons: [{ revisionId: "a".repeat(64), clusterId: "c", guidance: "First." }] });
    expect(block).toContain("## Lessons from prior runs\n- First. (lesson aaaaaaaaaaaa)\n");
    expect(block).toContain("[followed lesson <id>]");
    expect(block).not.toContain("[followed lesson aaaaaaaaaaaa]");
  });

  it("ties each run to the revision offered to it, not to the newest", async () => {
    const s = await setup();
    const { applyId } = await s.apply(s.first);
    s.deliver(true);
    const early = await s.run("fine");
    s.deliver(false);
    const next = await s.second();
    expect(next.revisionId).not.toBe(s.first.revisionId);
    expect(next.clusterId).toBe(s.first.clusterId);
    await revertApply(applyId, s.ws, { enabled: true });
    await s.apply(next);
    s.deliver(true);
    const late = await s.run("fine");
    const report = await s.evidence();
    expect(Object.fromEntries(report.offers.map((o) => [o.runId, o.revisionId]))).toEqual({ [early]: s.first.revisionId, [late]: next.revisionId });
    const after = async () => (await s.evidence()).revisions.map((r) => r.applied);
    const applied = [[{ at: expect.any(String), reverted: true }], [{ at: expect.any(String), reverted: false }]];
    expect(await after()).toEqual(applied);
    expect(report.issues, "a revert is history, not a gap in it").toEqual([]);
    await appendLifecycle(s.ws, { clusterId: next.clusterId, kind: "retire", withdrawn: true, reason: "x" });
    expect((await s.evidence()).issues, "and so is a withdrawal").toEqual([]);
    expect(await after(), "a withdrawal takes nothing out of the history").toEqual(applied);
    expect(report.revisions.map((r) => [r.revisionId, r.number, r.recurrence.distinctRuns]))
      .toEqual([[s.first.revisionId, 1, 1], [next.revisionId, 2, 2]]);
  });

  it("records use only from the step's own answer, never from the offer or from another revision's name", async () => {
    const s = await setup();
    await s.apply(s.first);
    s.deliver(true);
    const silent = await s.run("all good");
    const told = await s.run(`all good ${marker(s.first)}`);
    const wrong = await s.run("all good [followed lesson 000000000000]");
    const echoed = await s.run(`(lesson ${s.first.revisionId.slice(0, 12)}) [followed lesson <id>]`);
    s.deliver(false);
    const notOffered = await s.run(`all good ${marker(s.first)}`);
    const offers = new Map((await s.evidence()).offers.map((o) => [o.runId, o]));
    expect(offers.get(told)!.reportedUse).toEqual({ at: expect.any(String), attempt: 1 });
    for (const id of [silent, wrong, echoed]) expect(offers.get(id)!.reportedUse).toBeNull();
    expect(offers.has(notOffered)).toBe(false);
  });

  it("reads the report of a failed try and of one fan-out item", async () => {
    const s = await setup();
    await s.apply(s.first);
    s.deliver(true);
    const failed = await s.run(marker(s.first), "done");
    const p = await s.engine.plan(FANOUT, { items: ["a", "b"] }, { workspaceRoot: s.ws });
    if (p.status !== "ready") throw new Error(p.status);
    await s.engine.stepDone(p.runId, p.ready[0]!.id, { output: { outcome: "complete", summary: marker(s.first) } }, p.ready[0]!.dispatchToken);
    const offers = new Map((await s.evidence()).offers.map((o) => [o.runId, o]));
    expect(offers.get(failed)).toMatchObject({ outcome: "not-holding", reportedUse: { attempt: 1 } });
    expect(offers.get(p.runId)).toMatchObject({ stepId: "fan", reportedUse: { attempt: 1 } });
  });
});

describe("comparison group", () => {
  it("counts runs of the same step in the same period without the lesson, and says when they are too few", async () => {
    const s = await setup();
    s.deliver(false);
    const before = await s.run("before the first offer");
    await s.apply(s.first);
    s.deliver(true);
    await s.run("fine");
    s.deliver(false);
    const held = await s.run("fine");
    const back = await s.run("fine", "done");
    const [group] = (await s.evidence()).groups;
    expect(group).toMatchObject({ revisionId: s.first.revisionId, flow: "main", steps: ["plan"], to: null, minKnown: 5, tooFew: true,
      offered: { runs: 1, held: 1, cameBack: 0, unknown: 0 }, without: { runs: 2, held: 1, cameBack: 1, unknown: 0 } });
    expect(group!.others.map((o) => [o.runId, o.outcome])).toEqual(expect.arrayContaining([[held, "held"], [back, "not-holding"]]));
    expect(group!.others.map((o) => o.runId)).not.toContain(before);
  });

  it("ends with the withdrawal, and has enough at five known results on both sides", async () => {
    const s = await setup();
    await s.apply(s.first);
    for (let i = 0; i < 5; i += 1) {
      s.deliver(true); await s.run("fine");
      s.deliver(false); await s.run("fine");
    }
    s.deliver(true); await s.run("fine");
    const row = await appendLifecycle(s.ws, { clusterId: s.first.clusterId, kind: "retire", withdrawn: true, reason: "x" });
    await tick();
    await s.run("after");
    const [group] = (await s.evidence()).groups;
    expect(group).toMatchObject({ to: row.at, tooFew: false, offered: { runs: 6 }, without: { runs: 5 } });
  });

  it("a lesson that was never offered has no group", async () => {
    const s = await setup();
    await s.run("fine");
    expect((await s.evidence()).groups).toEqual([]);
  });
});

describe("the commands", () => {
  async function cli(args: string[]) {
    let out = "";
    let err = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { out += String(chunk); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { err += String(chunk); return true; });
    const code = await learnCommand(args);
    vi.restoreAllMocks();
    return { code, out, err };
  }

  it("propose, decide, ack and withdraw, with a refusal of its own for a stale write", async () => {
    const s = await setup();
    const at = ["--root", s.ws];
    const proposed = await cli(["propose", s.first.revisionId.slice(0, 12), "--reason", "why", "--measure", "how", "--review-on", day(1), "--lane", "Fixes", "--by", "human", "--seen", "0", ...at]);
    expect(proposed).toMatchObject({ code: 0 });
    const { proposalId } = JSON.parse(proposed.out);
    expect(await cli(["decide", proposalId, "--approve", "--reason", "yes", "--seen", "0", ...at])).toMatchObject({ code: 3 });
    expect(await cli(["decide", proposalId, "--approve", "--decline", "--reason", "yes", ...at])).toMatchObject({ code: 2 });
    expect(await cli(["decide", proposalId, "--approve", "--reason", "yes", "--seen", "1", ...at])).toMatchObject({ code: 0 });
    expect(await cli(["ack", s.first.clusterId, "--proposal", proposalId, "--reason", "keep", "--seen", "2", ...at])).toMatchObject({ code: 0 });
    expect(await cli(["retire", s.first.clusterId, "--withdrawn", "--reason", "gone", "--by", "human", "--seen", "3", ...at])).toMatchObject({ code: 0 });
    expect((await s.evidence()).lessons).toEqual([{ clusterId: s.first.clusterId, version: 4 }]);
  });

  it("rows written before these fields stay readable and say unknown", async () => {
    const s = await setup();
    const log = join(s.ws, ".stratum", "learn", "lifecycle.jsonl");
    await writeFile(log, JSON.stringify({ clusterId: s.first.clusterId, kind: "ack", reason: "old", at: "2026-10-01T00:00:00.000Z" }) + "\n");
    const report = await s.evidence();
    expect(report.decisions).toMatchObject([{ kind: "ack", reason: "old" }]);
    expect(report.decisions[0]!.by).toBeUndefined();
    expect(report.issues).toEqual([]);
  });
});
