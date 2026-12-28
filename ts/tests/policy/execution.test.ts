import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bundleIdForRules } from "../../src/policy/bundle.js";
import {
  evaluateExecution,
  ExecutionPolicyError,
  resolveExecutionRule,
  type EvaluateInput,
  type ExecutionRule,
} from "../../src/policy/execution.js";
import type { PolicyBundle, Rule, RuleVerdict } from "../../src/policy/types.js";

// ---------------------------------------------------------------- 1. fixture
const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40);
const subject = { workspace: "ws", project: "app", work: "ship-1" };
const proof = (char: string) => ({ locator: "proof-" + char, sha256: char.repeat(64) });
const proof3 = proof("3");
const TARGETS = { client: A, corelib: B };
const TREES = { client: "d".repeat(40), corelib: "e".repeat(40) };
const attemptOf = (name: string) => ({ assignment: "A-1", revision: 1, attempt: name });

const RULE: ExecutionRule = {
  class: "security", step: "merge", exceptions: [], retryable: ["conflict"], sticky: ["owner-word"], retryLimit: 1,
  reviewPolicy: { timing: "before_merge", blockingSeverities: ["HIGH"], leadAcceptsUpTo: "MEDIUM", reviewerConstraints: ["non_author"] },
};

const bundleOf = (rules: Rule[] = [], overrides: Partial<PolicyBundle> = {}): PolicyBundle => ({
  bundle_id: bundleIdForRules(rules), workspace_id: "ws", compiled_at: "2026-12-22T00:00:00.000Z",
  selector: { status: ["active"] }, rules, ...overrides,
});

function policyOf(rules: unknown[], bundle: PolicyBundle, overrides: Record<string, unknown> = {}) {
  const policyText = JSON.stringify({ workflow: "release", workflowRevision: "r1", workspace: "ws", bundleId: bundle.bundle_id, rules, ...overrides });
  return { policyText, policy: { locator: "policy.json", sha256: createHash("sha256").update(policyText).digest("hex") } };
}

const selection = (rules: unknown[] = [RULE], bundle = bundleOf(), overrides: Record<string, unknown> = {}) =>
  ({ ...policyOf(rules, bundle, overrides), workflowRevision: "r1", bundle, workspace: "ws", class: "security", step: "merge" });

/** One work history. Each call appends a row and returns its event id. */
function history() {
  const facts: Array<Record<string, any>> = [];
  const add = (event: string, actor: string, change: unknown, extra: Record<string, unknown> = {}) => {
    const { issuedAttempt, receipt, ...rest } = extra as Record<string, any>;
    facts.push({ receipt: { subject, request: "R", idempotencyKey: event, operationDigest: "0".repeat(64), actor,
      at: "2026-12-22T00:00:00Z", version: facts.length + 1, event, outcome: "applied", reason: "x", ...receipt },
    entry: { context: { subject, request: "R", baseVersion: facts.length, idempotencyKey: event, actor }, change }, ...(issuedAttempt ? { issuedAttempt } : {}), ...rest });
    return event;
  };
  const request = (name: string, step = "merge", targets: Record<string, string> = TARGETS) => add("req-" + name, "worker",
    { op: "execution", assignment: "A-1", revision: 1, step, action: { op: "request_execution", class: "security", lane: "example", input: proof("1"), targets,
      ...(step === "merge" ? { merge: Object.fromEntries(Object.keys(targets).map((r) => [r, { destination: "refs/heads/main", expectedBase: C, tree: (TREES as Record<string, string>)[r] }])) } : {}) } },
    { issuedAttempt: attemptOf(name) });
  const act = (event: string, actor: string, action: Record<string, unknown>, name = "one", step = "merge", extra = {}) =>
    add(event, actor, { op: "execution", attempt: attemptOf(name), step, action }, extra);
  const review = (event: string, change: Record<string, unknown> = {}, { actor = "reviewer", model = "model-r", extra = {}, items = [] as Array<{ id: string; severity: string }> } = {}) =>
    act(event, actor, { op: "record_review", reviewed: TARGETS, trees: TREES, report: proof("2"), verdict: items.length ? "findings" : "pass",
      findings: { HIGH: 0, MEDIUM: 0, LOW: 0, items }, reviewer: { actor, session: "s", ...(model ? { model } : {}), source: proof("3") }, ...change }, "one", "merge", extra);
  const outcome = (event: string, name: string, status: string, code: string, { step = "merge", repository = "corelib", sha = "4" } = {}) =>
    act(event, "observer", { op: "observe_outcome", requestEvent: "req-" + name, repository, result: { status, code, reason: "r", evidence: proof(sha) } }, name, step);
  return { facts, add, request, act, review, outcome };
}
type History = ReturnType<typeof history>;

const CONTRIBUTORS = { client: { [A]: [{ actor: "worker", session: "w", model: "model-w" }] }, corelib: { [B]: [{ actor: "worker", session: "w", model: "model-w" }] } };

function run(h: History, { rule = RULE, bundle = bundleOf(), requestEvent = "req-one", ...rest }: Partial<EvaluateInput> & { rule?: ExecutionRule; bundle?: PolicyBundle; requestEvent?: string } = {}) {
  const { policyText, policy } = policyOf([rule], bundle);
  const evaluation = { subject, requestEvent, evaluatedVersion: h.facts.length, workflowRevision: "r1", bundleId: bundle.bundle_id, policy, rule, facts: h.facts };
  return evaluateExecution({ evaluation, bundle, policyText, proof: { contributors: CONTRIBUTORS, executor: "worker", unproven: [] }, ruleVerdicts: [], ...rest } as EvaluateInput);
}
const verdict = (h: History, options: Parameters<typeof run>[1] = {}) => {
  const { verdict: v, reasonCode } = run(h, options);
  return v + ":" + reasonCode;
};
const reviewed = () => { const h = history(); h.request("one"); h.review("rev"); return h; };
const withRule = (change: Partial<ExecutionRule>): ExecutionRule => ({ ...RULE, ...change });
const withReview = (change: Partial<ExecutionRule["reviewPolicy"]>) => withRule({ reviewPolicy: { ...RULE.reviewPolicy, ...change } });

// ---------------------------------------------------------------- 2. rule selection
describe("resolveExecutionRule", () => {
  const code = (input: unknown) => {
    try { resolveExecutionRule(input as Parameters<typeof resolveExecutionRule>[0]); } catch (error) { return (error as ExecutionPolicyError).code; }
    return "resolved";
  };
  it("resolves exactly one rule for the class and step", () => {
    expect(resolveExecutionRule(selection([RULE, withRule({ step: "deploy" })]))).toEqual(RULE);
  });
  it("refuses a missing, duplicate or contradictory rule", () => {
    expect(code(selection([withRule({ step: "deploy" })]))).toBe("rule_missing");
    expect(code(selection([RULE, withRule({ retryLimit: 2 })]))).toBe("rule_ambiguous");
    expect(code(selection([withRule({ sticky: ["conflict"] })]))).toBe("codes_overlap");
    expect(code(selection([withReview({ blockingSeverities: ["HIGH", "MEDIUM"] })]))).toBe("review_settings");
    expect(code(selection([withReview({ timing: "none" })]))).toBe("review_settings");
    expect(code(selection([withRule({ class: "ordinary", exceptions: ["urgent_security"] })]))).toBe("exception_class");
    expect(code(selection([{ ...RULE, selector: "*" }]))).toBe("policy_unreadable");
  });
  it("refuses a wrong digest, workflow revision, workspace or bundle", () => {
    const good = selection();
    expect(code({ ...good, policyText: good.policyText + " " })).toBe("policy_digest");
    expect(code({ ...good, workflowRevision: "r2" })).toBe("workflow_revision");
    expect(code({ ...good, workspace: "other" })).toBe("workspace");
    expect(code(selection([RULE], bundleOf([], { workspace_id: "other" })))).toBe("workspace");
    expect(code({ ...good, bundle: { ...good.bundle, bundle_id: "f".repeat(64) } })).toBe("bundle_invalid");
    expect(code({ ...good, bundle: null })).toBe("bundle_invalid");
    expect(code(selection([RULE], bundleOf(), { bundleId: "f".repeat(64) }))).toBe("bundle_mismatch");
    expect(code(selection([RULE], bundleOf([], { selector: { workflow: "other", status: ["active"] } })))).toBe("workflow");
    expect(code(selection([RULE], bundleOf([], { selector: { domain: "other", status: ["active"] } })))).toBe("domain");
  });
  it("refuses a bundle rule whose selector picks no step of this policy", () => {
    const source = { record_id: "d", memory_type: "decision", version: 1, content_hash: "a".repeat(64), chain_hash: "b".repeat(64), workspace_id: "ws" };
    const selecting = (step_selector?: string) => bundleOf([{ rule_id: "d#0", source, bind: { kind: "ensure", ...(step_selector ? { step_selector } : {}) }, predicate: { expr: "true" }, on_fail: "refuse" }]);
    expect(code(selection([RULE], selecting("Merge")))).toBe("selector_unknown");
    for (const known of [undefined, "*", "mer*"]) expect(code(selection([RULE], selecting(known)))).toBe("resolved");
    expect(code(selection([RULE, withRule({ step: "deploy" })], selecting("deploy")))).toBe("resolved");
  });
});

// ---------------------------------------------------------------- 3. inputs
describe("evaluateExecution inputs", () => {
  it("binds the decision to its exact inputs and is the same for any fact order", () => {
    const h = reviewed(), decision = run(h);
    expect(decision).toMatchObject({ requestEvent: "req-one", evaluatedVersion: 2, workflowRevision: "r1", verdict: "allow", evidenceEvents: ["req-one", "rev"] });
    const { policyText, policy } = policyOf([RULE], bundleOf());
    const evaluation = { subject, requestEvent: "req-one", evaluatedVersion: 2, workflowRevision: "r1", bundleId: bundleOf().bundle_id, policy, rule: RULE, facts: [...h.facts].reverse() };
    expect(evaluateExecution({ evaluation, bundle: bundleOf(), policyText, proof: { contributors: CONTRIBUTORS, executor: "worker", unproven: [] }, ruleVerdicts: [] } as unknown as EvaluateInput)).toEqual(decision);
  });
  it("rejects a rule, fact or version that is not its own", () => {
    const h = reviewed();
    const { policyText, policy } = policyOf([RULE], bundleOf());
    const evaluation = { subject, requestEvent: "req-one", evaluatedVersion: 2, workflowRevision: "r1", bundleId: bundleOf().bundle_id, policy, rule: RULE, facts: h.facts };
    const go = (change: Record<string, unknown>) => () => evaluateExecution({ evaluation: { ...evaluation, ...change }, bundle: bundleOf(), policyText,
      proof: { contributors: CONTRIBUTORS, executor: "worker", unproven: [] }, ruleVerdicts: [] } as unknown as EvaluateInput);
    expect(go({ rule: withRule({ retryLimit: 9 }) })).toThrow(/rule/i);
    expect(go({ requestEvent: "nope" })).toThrow(/request/i);
    expect(go({ evaluatedVersion: 1 })).toThrow(/version/i);
    expect(go({ facts: [...h.facts, h.facts[0]] })).toThrow(/twice/i);
    const foreign = structuredClone(h.facts); foreign[1]!.receipt.subject.work = "ship-2";
    expect(go({ facts: foreign })).toThrow(/other work/i);
  });
  it("refuses values it does not know instead of passing over them", () => {
    const odd = reviewed(); odd.outcome("o", "one", "exploded", "conflict");
    expect(() => run(odd)).toThrow(/exploded/);
    const reject = history(); reject.request("one"); reject.review("rev", { verdict: "reject" });
    expect(() => run(reject)).toThrow(/reject/);
    const proof = { contributors: CONTRIBUTORS, unproven: [] };
    expect(() => run(reviewed(), { proof: proof as unknown as EvaluateInput["proof"] })).toThrow(/executor/);
    const nameless = { client: { [A]: [{ actor: "worker" }] }, corelib: CONTRIBUTORS.corelib };
    expect(() => run(reviewed(), { proof: { contributors: nameless, executor: "worker", unproven: [] } as unknown as EvaluateInput["proof"] })).toThrow(/session/);
    const borrowed = history(); borrowed.request("one"); borrowed.review("rev", { reviewer: { actor: "other", session: "s", source: proof3 } });
    expect(() => run(borrowed)).toThrow(/reviewer/);
    const lost = reviewed(); lost.act("done", "worker", { op: "report_outcome", claimEvent: "gone", result: { status: "failed", code: "x", reason: "r", evidence: proof3 } });
    expect(() => run(lost)).toThrow(/claim/);
  });
  it("holds on anything the caller could not prove", () => {
    expect(verdict(reviewed(), { proof: { contributors: CONTRIBUTORS, executor: "worker", unproven: [{ code: "base_moved", reason: "moved" }] } })).toBe("hold:base_moved");
  });
});

// ---------------------------------------------------------------- 4. precedence
describe("stops and unresolved work", () => {
  const scope = { workspace: "ws" };
  it("a stop holds ahead of everything and is cited", () => {
    const h = reviewed();
    h.outcome("bad", "one", "failed", "conflict");
    h.add("stop", "boss", { op: "stop", scope, reason: "freeze" }, { receipt: { subject: { workspace: "ws", project: "compose:workspace", work: "compose:controls" }, version: 1 } });
    expect(run(h)).toMatchObject({ verdict: "hold", reasonCode: "human_stop", evidenceEvents: expect.arrayContaining(["stop", "req-one"]) });
  });
  it("an unresolved outcome or claim holds until it is settled", () => {
    const h = reviewed();
    h.outcome("u", "one", "unconfirmed", "lost");
    expect(verdict(h)).toBe("hold:unresolved_outcome");
    h.outcome("s", "one", "succeeded", "merged");
    expect(verdict(h)).toBe("allow:requirements_met");
    h.act("claim", "worker", { op: "claim_dispatch", decisionEvent: "d", repository: "corelib" });
    expect(verdict(h)).toBe("hold:unresolved_claim");
    h.act("done", "worker", { op: "report_outcome", claimEvent: "claim", result: { status: "succeeded", code: "merged", reason: "r", evidence: proof("5") } });
    expect(verdict(h)).toBe("allow:requirements_met");
  });
});

describe("reviews", () => {
  it("holds when missing, for other commits, rejected or asking for changes", () => {
    const none = history(); none.request("one");
    expect(verdict(none)).toBe("hold:review_missing");
    const other = history(); other.request("one"); other.review("rev", { reviewed: { client: A, corelib: C }, trees: { ...TREES, corelib: C } });
    expect(verdict(other)).toBe("hold:review_missing");
    const changes = history(); changes.request("one"); changes.review("rev", { verdict: "changes_requested" });
    expect(verdict(changes)).toBe("hold:changes_requested");
    const rejected = reviewed(); rejected.review("bad", {}, { actor: "second", extra: { receipt: { outcome: "rejected" } } });
    expect(verdict(rejected)).toBe("hold:review_rejected");
  });
  it("covers an identical replay and a difference a non-author lead accepted", () => {
    const replay = history(); replay.request("one"); replay.review("rev", { reviewed: { client: A, corelib: C } });
    expect(verdict(replay)).toBe("allow:requirements_met");
    const accept = (actor: string) => {
      const h = history(), before = { client: A, corelib: C };
      h.request("one"); h.review("rev", { reviewed: before, trees: { ...TREES, corelib: C } });
      h.act("acc", actor, { op: "accept_change", reviewEvent: "rev", reviewed: before, accepted: TARGETS, reason: "checked" });
      return verdict(h);
    };
    expect(accept("lead")).toBe("allow:requirements_met");
    expect(accept("worker")).toBe("hold:review_missing");
  });
  it("enforces an independent reviewer and a different model", () => {
    const own = history(); own.request("one"); own.review("rev", {}, { actor: "worker" });
    expect(verdict(own)).toBe("hold:review_not_independent");
    // Review round 1, M1: another name on an author's session is still an author.
    const shared = structuredClone(CONTRIBUTORS) as Record<string, Record<string, Array<{ actor: string; session: string; model: string }>>>;
    shared.corelib![B]!.push({ actor: "someone-else", session: "s", model: "model-x" });
    expect(verdict(reviewed(), { proof: { contributors: shared, executor: "worker", unproven: [] } })).toBe("hold:review_not_independent");
    const rule = withReview({ reviewerConstraints: ["non_author", "different_model"] });
    const model = (name: string) => { const h = history(); h.request("one"); h.review("rev", {}, { model: name }); return verdict(h, { rule }); };
    expect(model("model-r")).toBe("allow:requirements_met");
    expect(model("model-w")).toBe("hold:review_not_independent");
    expect(model("")).toBe("hold:review_not_independent");
    expect(verdict(reviewed(), { proof: { contributors: { client: CONTRIBUTORS.client }, executor: "worker", unproven: [] } })).toBe("hold:authorship_unknown");
  });
  it("needs a lead for MEDIUM, never takes one for HIGH, and keeps a later review owed", () => {
    const finding = (severity: string) => { const h = history(); h.request("one"); h.review("rev", {}, { items: [{ id: "f", severity }] }); return h; };
    const accept = (h: History) => { h.act("acc", "lead", { op: "accept_findings", reviewEvent: "rev", findings: ["f"], targets: TARGETS, reason: "ok" }); return verdict(h); };
    expect(verdict(finding("LOW"))).toBe("allow:requirements_met");
    expect(verdict(finding("MEDIUM"))).toBe("hold:findings_open");
    expect(accept(finding("MEDIUM"))).toBe("allow:requirements_met");
    expect(accept(finding("HIGH"))).toBe("hold:findings_open");
    const none = history(); none.request("one");
    expect(verdict(none, { rule: withReview({ timing: "after_merge" }) })).toBe("allow:requirements_met_followup_owed");
  });
});

describe("failures and retries", () => {
  it("refuses a proven failed check and passes once it succeeds on the same commits", () => {
    const h = reviewed(); h.request("test", "test"); h.outcome("t1", "test", "failed", "assertion", { step: "test" });
    expect(run(h)).toMatchObject({ verdict: "refuse", reasonCode: "mandatory_check_failed", evidenceEvents: expect.arrayContaining(["t1"]) });
    h.request("test2", "test"); h.outcome("t2", "test2", "succeeded", "passed", { step: "test" });
    expect(verdict(h)).toBe("allow:requirements_met");
  });
  it("ignores a failure on other commits", () => {
    const h = reviewed(); h.request("old", "test", { client: A, corelib: C }); h.outcome("t1", "old", "failed", "assertion", { step: "test" });
    expect(verdict(h)).toBe("allow:requirements_met");
  });
  // Review round 1, M2: what is recorded against a commit follows that commit into any target set.
  const only = { corelib: B };
  const merging = (targets: Record<string, string>) => { const h = history(); h.request("one", "merge", targets);
    h.review("rev", { reviewed: targets, trees: Object.fromEntries(Object.keys(targets).map((r) => [r, (TREES as Record<string, string>)[r]])) }); return h; };
  const ran = (h: History, name: string, status: string, targets?: Record<string, string>, { step = "test", code = "assertion", repository = "corelib" } = {}) => {
    h.request(name, step, targets ?? {}); if (!targets) delete (h.facts.at(-1)!.entry as Record<string, any>).change.action.targets;
    h.outcome(name + "-o", name, status, code, { step, repository }); };
  it("keeps a failed check on its commit whatever set the merge names", () => {
    for (const [failedOn, asked] of [[TARGETS, TARGETS], [only, TARGETS], [TARGETS, only]] as const) {
      const h = merging(asked); ran(h, "t", "failed", failedOn);
      expect(run(h)).toMatchObject({ verdict: "refuse", reasonCode: "mandatory_check_failed", evidenceEvents: expect.arrayContaining(["t-o"]) });
    }
    const other = merging(only); ran(other, "t", "failed", TARGETS, { repository: "client" });
    expect(verdict(other)).toBe("allow:requirements_met");
  });
  it("keeps a sticky refusal and an unknown code on their commit, and lets a named clearance lift the refusal", () => {
    const h = merging(only); ran(h, "m", "refused", TARGETS, { step: "merge", code: "owner-word" });
    expect(verdict(h)).toBe("hold:sticky_refusal");
    h.act("clear", "lead", { op: "clear_refusal", refusalEvent: "m-o", reason: "resolved" });
    expect(verdict(h)).toBe("allow:requirements_met");
    const odd = merging(only); ran(odd, "m", "failed", TARGETS, { step: "merge", code: "mystery" });
    expect(verdict(odd)).toBe("hold:unknown_outcome");
  });
  it("counts retries per target set", () => {
    const h = merging(only); for (const name of ["m1", "m2"]) ran(h, name, "failed", TARGETS, { step: "merge", code: "conflict" });
    expect(verdict(h)).toBe("allow:requirements_met");
  });
  it("retires a failed check only by the same run or a pass on exactly what is asked for", () => {
    const narrow = merging(TARGETS); ran(narrow, "t", "failed", TARGETS); ran(narrow, "t2", "succeeded", only);
    expect(verdict(narrow)).toBe("refuse:mandatory_check_failed");
    ran(narrow, "t3", "succeeded", TARGETS);
    expect(verdict(narrow)).toBe("allow:requirements_met");
    const wider = merging(TARGETS); ran(wider, "t", "failed", only); ran(wider, "t2", "succeeded", TARGETS);
    expect(verdict(wider)).toBe("allow:requirements_met");
  });
  it("holds on a failed check that names no commit until it passes on these commits", () => {
    const h = merging(TARGETS); ran(h, "t", "failed");
    expect(run(h)).toMatchObject({ verdict: "hold", reasonCode: "check_unbound", evidenceEvents: expect.arrayContaining(["t-o"]) });
    ran(h, "t2", "succeeded");
    expect(verdict(h)).toBe("hold:check_unbound");
    ran(h, "t3", "succeeded", only);
    expect(verdict(h)).toBe("hold:check_unbound");
    ran(h, "t4", "succeeded", TARGETS);
    expect(verdict(h)).toBe("allow:requirements_met");
    // A build makes the commit, so it cannot name one beforehand.
    const built = merging(TARGETS); ran(built, "b", "failed", undefined, { step: "build" });
    expect(verdict(built)).toBe("hold:check_unbound");
    ran(built, "b2", "succeeded", undefined, { step: "build" });
    expect(verdict(built)).toBe("allow:requirements_met");
  });
  it("lets a check run again on new commits, and never lets another step escape by naming none", () => {
    const rule = (step: string) => withRule({ step, reviewPolicy: { ...RULE.reviewPolicy, timing: "none", reviewerConstraints: [] } });
    const next = (step: string, failedOn?: Record<string, string>, asked?: Record<string, string>, extra = {}) => { const h = history();
      ran(h, "old", extra && "status" in extra ? "refused" : "failed", failedOn, extra); h.request("one", step, asked ?? {});
      if (!asked) delete (h.facts.at(-1)!.entry as Record<string, any>).change.action.targets; return verdict(h, { rule: rule(step) }); };
    expect(next("test", undefined, TARGETS)).toBe("allow:requirements_met");
    expect(next("build", TARGETS)).toBe("allow:requirements_met");
    expect(next("deploy", TARGETS)).toBe("hold:check_unbound");
    expect(next("deploy", undefined, TARGETS)).toBe("hold:check_unbound");
    expect(next("test", undefined, TARGETS, { status: "refused", code: "owner-word" })).toBe("hold:sticky_refusal");
  });
  it("holds a sticky or unknown code, and a clearance lifts only the refusal it names", () => {
    const h = reviewed(); h.outcome("one-r", "one", "refused", "owner-word");
    expect(verdict(h)).toBe("hold:sticky_refusal");
    h.outcome("two-r", "one", "refused", "mystery", { repository: "client" });
    h.act("clear", "lead", { op: "clear_refusal", refusalEvent: "one-r", reason: "resolved" });
    expect(verdict(h)).toBe("hold:unknown_outcome");
    h.act("clear2", "lead", { op: "clear_refusal", refusalEvent: "two-r", reason: "resolved" });
    expect(verdict(h)).toBe("allow:requirements_met");
  });
  it("retries only while attempts remain and asks for a fresh request", () => {
    const h = reviewed(); h.outcome("c1", "one", "failed", "conflict"); h.outcome("c1b", "one", "failed", "conflict", { repository: "client" });
    expect(verdict(h)).toBe("retry:transient_failure");
    expect(verdict(h, { rule: withRule({ retryLimit: 0 }) })).toBe("hold:retry_limit");
    const fresh = history(); fresh.request("zero"); fresh.outcome("c1", "zero", "failed", "conflict"); fresh.request("one"); fresh.review("rev");
    expect(verdict(fresh)).toBe("allow:requirements_met");
    fresh.outcome("c2", "one", "failed", "conflict");
    expect(verdict(fresh)).toBe("hold:retry_limit");
  });
  it("uses the bundle's own rule verdicts and never a judged one", () => {
    const source = { record_id: "d", memory_type: "decision", version: 1, content_hash: "a".repeat(64), chain_hash: "b".repeat(64), workspace_id: "ws" };
    const rule: Rule = { rule_id: "d#0", source, bind: { kind: "ensure", step_selector: "mer*" }, predicate: { expr: "true" }, on_fail: "refuse" };
    const bundle = bundleOf([rule]);
    const said = (change: Partial<RuleVerdict>) => verdict(reviewed(), { bundle, ruleVerdicts: [{ rule_id: "d#0", source, met: true, predicate_type: "deterministic", ...change }] });
    expect(verdict(reviewed(), { bundle })).toBe("hold:rule_unproven");
    expect(said({})).toBe("allow:requirements_met");
    expect(said({ met: false })).toBe("refuse:rule_unmet");
    expect(said({ predicate_type: "judged" })).toBe("hold:rule_unproven");
    expect(said({ source: { ...source, version: 2 } })).toBe("hold:rule_unproven");
  });
});

// ---------------------------------------------------------------- 5. exceptions
describe("exceptions", () => {
  const stop = (h: History) => h.add("stop", "boss", { op: "stop", scope: { work: subject }, reason: "freeze" });
  const owner = (h: History, change: Record<string, unknown> = {}, actor = "owner", channel = "compose-ui") => h.act("exc", actor, { op: "owner_instruction", targets: TARGETS,
    instruction: proof("6"), findings: ["f"], mergedTests: proof("7"), provenance: { channel, recorder: actor, source: proof("8") }, ...change });
  const high = () => { const h = history(); h.request("one"); h.review("rev", {}, { items: [{ id: "f", severity: "HIGH" }, { id: "g", severity: "LOW" }] }); return h; };
  const allowed = withRule({ exceptions: ["owner_instruction", "paperwork_due", "urgent_security"] });

  it("owner_instruction covers only the named findings on these targets", () => {
    const go = (change?: Record<string, unknown>, actor?: string, channel?: string, rule = allowed) => { const h = high(); owner(h, change, actor, channel); return verdict(h, { rule }); };
    expect(go()).toBe("allow:requirements_met");
    expect(go({}, "owner", "compose-ui", RULE)).toBe("hold:findings_open");
    expect(go({ findings: ["g"] })).toBe("hold:findings_open");
    expect(go({ targets: { client: A, corelib: C } })).toBe("hold:findings_open");
    expect(go({}, "worker")).toBe("hold:findings_open");
    expect(go({}, "clerk", "relayed")).toBe("hold:findings_open");
    expect(go({}, "clerk", "relayed", { ...allowed, trustedOwnerRelays: ["clerk"] })).toBe("allow:requirements_met");
    const twice = high(); twice.review("rev2", {}, { actor: "second", items: [{ id: "f", severity: "HIGH" }] }); owner(twice);
    expect(verdict(twice, { rule: allowed })).toBe("hold:findings_open");
    const stopped = high(); owner(stopped); stop(stopped);
    expect(verdict(stopped, { rule: allowed })).toBe("hold:human_stop");
  });
  it("paperwork_due covers a named LOW and nothing above it, and stays owed", () => {
    const rule = { ...allowed, reviewPolicy: { ...RULE.reviewPolicy, blockingSeverities: ["HIGH", "LOW"] as Array<"HIGH" | "LOW">, leadAcceptsUpTo: "none" as const } };
    const go = (severity: string, use = rule) => { const h = history(); h.request("one"); h.review("rev", {}, { items: [{ id: "f", severity }] });
      h.act("exc", "lead", { op: "paperwork_due", targets: TARGETS, owed: "receipt", responsible: "clerk", findings: ["f"] }); return verdict(h, { rule: use }); };
    expect(go("LOW")).toBe("allow:requirements_met_followup_owed");
    expect(go("LOW", { ...rule, exceptions: [] })).toBe("hold:findings_open");
    expect(go("MEDIUM")).toBe("hold:findings_open");
    const none = history(); none.request("one"); none.act("exc", "lead", { op: "paperwork_due", targets: TARGETS, owed: "review", responsible: "clerk" });
    expect(verdict(none, { rule })).toBe("hold:review_missing");
  });
  it("urgent_security lifts one named tool failure past the limit and nothing else", () => {
    const used = (code = "conflict") => { const h = history(); h.request("zero"); h.outcome("c1", "zero", "failed", "conflict", { sha: "5" }); h.request("one"); h.review("rev"); h.outcome("c2", "one", "failed", code); return h; };
    const urgent = (h: History, change: Record<string, unknown> = {}, actor = "lead") => h.act("exc", actor, { op: "urgent_security", targets: TARGETS, toolFailure: proof("4"), localPass: proof("7"), securityReviewEvent: "rev", ...change });
    const go = (change?: Record<string, unknown>, rule = allowed, code?: string, actor?: string) => { const h = used(code); urgent(h, change, actor); return verdict(h, { rule }); };
    expect(go()).toBe("allow:requirements_met");
    expect(go({}, RULE)).toBe("hold:retry_limit");
    expect(go({ toolFailure: proof("9") })).toBe("hold:retry_limit");
    expect(go({ securityReviewEvent: "nope" })).toBe("hold:retry_limit");
    expect(go({}, allowed, "conflict", "worker")).toBe("hold:retry_limit");
    expect(go({}, allowed, "owner-word")).toBe("hold:sticky_refusal");
    const failing = used(); urgent(failing); failing.request("t", "test"); failing.outcome("t1", "t", "failed", "assertion", { step: "test" });
    expect(verdict(failing, { rule: allowed })).toBe("refuse:mandatory_check_failed");
    const stopped = used(); urgent(stopped); stop(stopped);
    expect(verdict(stopped, { rule: allowed })).toBe("hold:human_stop");
  });
});
