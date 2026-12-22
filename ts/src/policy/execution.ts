/**
 * Execution policy (COMP-WORK-CONTROL-1 1.4). Decides whether one exact request may run.
 *
 * Pure and deterministic: no clock, file, network or model call. The caller proves its facts
 * first and passes what it could not prove in \`proof.unproven\`, which always holds. A decision
 * is evidence for the caller, never a right to run something offline.
 *
 * Order of precedence, first match wins: unproven inputs, stops and unresolved work, required
 * review, failed checks and refusals, retries, allow. No exception reaches the first two.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "../guard/canonical.js";
import { globMatches, validateBundle } from "./bundle.js";
import type { PolicyBundle, RuleVerdict } from "./types.js";

// ---------------------------------------------------------------- 1. shapes
const Id = z.string().regex(/\S/);
const Codes = z.array(Id).refine((codes) => new Set(codes).size === codes.length, "duplicate codes");
const EvidenceSchema = z.object({ locator: Id, sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const SeveritySchema = z.enum(["HIGH", "MEDIUM", "LOW"]);

const ReviewPolicySchema = z.object({
  timing: z.enum(["before_merge", "after_merge", "none"]),
  blockingSeverities: z.array(SeveritySchema),
  leadAcceptsUpTo: z.enum(["MEDIUM", "LOW", "none"]),
  reviewerConstraints: z.array(z.enum(["non_author", "different_model"])),
}).strict();

const ExecutionRuleSchema = z.object({
  class: Id,
  step: Id,
  exceptions: z.array(z.enum(["owner_instruction", "paperwork_due", "urgent_security"])),
  retryable: Codes,
  retryLimit: z.number().int().min(0),
  sticky: Codes,
  trustedOwnerRelays: z.array(Id).optional(),
  reviewPolicy: ReviewPolicySchema,
}).strict();

/** The immutable policy source of one workflow revision, bound to one bundle and workspace. */
const PolicySourceSchema = z.object({
  workflow: Id,
  workflowRevision: Id,
  workspace: Id,
  bundleId: Id,
  rules: z.array(ExecutionRuleSchema).min(1),
}).strict();

const ReceiptSchema = z.object({
  subject: z.object({ workspace: Id, project: Id, work: Id }).strict(),
  actor: Id,
  version: z.number().int().min(1),
  event: Id,
  outcome: z.string(),
}).passthrough();

const FactSchema = z.object({
  receipt: ReceiptSchema,
  entry: z.object({ change: z.record(z.unknown()) }).passthrough(),
  issuedAttempt: z.unknown().optional(),
}).passthrough();

const EvaluationSchema = z.object({
  subject: ReceiptSchema.shape.subject,
  requestEvent: Id,
  evaluatedVersion: z.number().int().min(1),
  workflowRevision: Id,
  bundleId: Id,
  policy: EvidenceSchema,
  rule: ExecutionRuleSchema,
  facts: z.array(FactSchema).min(1),
}).strict();

export type ExecutionRule = z.infer<typeof ExecutionRuleSchema>;
export type ExecutionEvaluation = z.infer<typeof EvaluationSchema>;
type Severity = z.infer<typeof SeveritySchema>;
type Targets = Record<string, string>;

export interface Author { actor: string; session?: string; job?: string; model?: string }

/** What the caller proved against live sources, and what it could not. */
export interface ExecutionProof {
  contributors: Record<string, Record<string, Author[]>>;
  executor: string | null;
  unproven: Array<{ code: string; reason: string }>;
}

export interface EvaluateInput {
  evaluation: ExecutionEvaluation;
  bundle: unknown;
  policyText: string;
  proof: ExecutionProof;
  /** Verdicts for bundle rules that select this step. A missing one holds. */
  ruleVerdicts: RuleVerdict[];
}

export interface ExecutionDecision {
  requestEvent: string;
  evaluatedVersion: number;
  workflowRevision: string;
  bundleId: string;
  policy: { locator: string; sha256: string };
  evidenceEvents: string[];
  reasonCode: string;
  verdict: "allow" | "hold" | "refuse" | "retry";
  reason: string;
}

export class ExecutionPolicyError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ExecutionPolicyError";
  }
}

const fail = (code: string, message: string): never => { throw new ExecutionPolicyError(code, message); };
const same = (a: unknown, b: unknown): boolean => canonicalJson(a ?? null) === canonicalJson(b ?? null);

// ---------------------------------------------------------------- 2. rule selection
export interface RuleSelection {
  policyText: string;
  policy: { locator: string; sha256: string };
  workflowRevision: string;
  bundle: unknown;
  workspace: string;
  class: string;
  step: string;
}

/** Exactly one rule for the class and step, from the pinned source of the pinned bundle. */
export function resolveExecutionRule(input: RuleSelection): ExecutionRule {
  const source = readPolicySource(input);
  readBundle(input.bundle, source, input.workspace);
  const found = source.rules.filter((rule) => rule.class === input.class && rule.step === input.step);
  if (!found[0]) return fail("rule_missing", `no execution rule for class ${input.class} and step ${input.step}`);
  return found[0];
}

function readPolicySource(input: RuleSelection): z.infer<typeof PolicySourceSchema> {
  if (createHash("sha256").update(input.policyText, "utf8").digest("hex") !== input.policy.sha256)
    fail("policy_digest", "policy source does not match its pinned digest");
  let body: unknown;
  try { body = JSON.parse(input.policyText); } catch { fail("policy_unreadable", "policy source is not JSON"); }
  const parsed = PolicySourceSchema.safeParse(body);
  if (!parsed.success) return fail("policy_unreadable", `invalid policy source: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`);
  if (parsed.data.workflowRevision !== input.workflowRevision) fail("workflow_revision", "policy source is for another workflow revision");
  if (parsed.data.workspace !== input.workspace) fail("workspace", "policy source is for another workspace");
  checkRules(parsed.data.rules);
  return parsed.data;
}

function readBundle(value: unknown, source: z.infer<typeof PolicySourceSchema>, workspace: string): PolicyBundle {
  let bundle: PolicyBundle;
  try { bundle = validateBundle(value); } catch (error) { return fail("bundle_invalid", `invalid policy bundle: ${(error as Error).message.slice(0, 200)}`); }
  if (bundle.workspace_id !== workspace) fail("workspace", "policy bundle is for another workspace");
  if (bundle.bundle_id !== source.bundleId) fail("bundle_mismatch", "policy source names another bundle");
  if (bundle.selector.workflow !== undefined && bundle.selector.workflow !== source.workflow) fail("workflow", "policy bundle is for another workflow");
  return bundle;
}

const RANK: Record<Severity | "none", number> = { none: 0, LOW: 1, MEDIUM: 2, HIGH: 3 };

/** One bad rule rejects the whole source: a policy that contradicts itself decides nothing. */
function checkRules(rules: ExecutionRule[]): void {
  const seen = new Set<string>();
  for (const rule of rules) {
    const name = `${rule.class}/${rule.step}`, key = canonicalJson([rule.class, rule.step]);
    if (seen.has(key)) fail("rule_ambiguous", `more than one rule for ${name}`);
    seen.add(key);
    if (rule.retryable.some((code) => rule.sticky.includes(code))) fail("codes_overlap", `${name} lists a code as both retryable and sticky`);
    const { timing, blockingSeverities, leadAcceptsUpTo, reviewerConstraints } = rule.reviewPolicy;
    if (blockingSeverities.some((severity) => RANK[severity] <= RANK[leadAcceptsUpTo])) fail("review_settings", `${name} lets a lead accept a blocking severity`);
    if (timing === "none" && reviewerConstraints.length) fail("review_settings", `${name} constrains reviewers but asks for no review`);
    if (rule.exceptions.includes("urgent_security") && !/^security(-|$)/.test(rule.class)) fail("exception_class", `${name} is not a security class`);
  }
}

// ---------------------------------------------------------------- 3. facts
interface Fact {
  event: string;
  actor: string;
  version: number;
  rejected: boolean;
  op: string;
  step: string;
  attempt: string | null;
  action: Record<string, any>;
}
interface Outcome { fact: Fact; attempt: string; step: string; repository: string; status: string; code: string; sha256: string }
interface Scene {
  rule: ExecutionRule;
  proof: ExecutionProof;
  bundle: PolicyBundle;
  ruleVerdicts: RuleVerdict[];
  request: Fact;
  facts: Fact[];
  targets: Targets | null;
  authors: Author[];
  outcomes: Outcome[];
}
interface Finding { verdict: ExecutionDecision["verdict"]; reasonCode: string; reason: string; cites: string[] }

const hold = (reasonCode: string, reason: string, cites: string[] = []): Finding => ({ verdict: "hold", reasonCode, reason, cites });

function readFacts({ subject, facts, evaluatedVersion }: ExecutionEvaluation): Fact[] {
  const seen = new Set<string>();
  const read = facts.map(({ receipt, entry, issuedAttempt }): Fact => {
    const change = entry.change as Record<string, any>, own = same(receipt.subject, subject);
    if (seen.has(receipt.event)) throw new Error("fact given twice: " + receipt.event);
    seen.add(receipt.event);
    if (!own && !(change.op === "stop" && receipt.subject.workspace === subject.workspace)) throw new Error("fact is for other work: " + receipt.event);
    if (own && receipt.version > evaluatedVersion) throw new Error("fact is newer than the evaluated version: " + receipt.event);
    const attempt = issuedAttempt ?? change.attempt;
    return { event: receipt.event, actor: receipt.actor, version: receipt.version, rejected: receipt.outcome === "rejected",
      op: change.action?.op ?? change.op, step: change.step ?? "", attempt: attempt ? canonicalJson(attempt) : null, action: change.action ?? change };
  });
  return read.sort((a, b) => a.version - b.version || (a.event < b.event ? -1 : 1));
}

/** Observed results name their repository. A claimed result inherits it from its claim. */
function readOutcomes(facts: Fact[]): Outcome[] {
  const claims = new Map(facts.filter((f) => f.op === "claim_dispatch").map((f) => [f.event, f]));
  return facts.flatMap((fact) => {
    const { result, repository, claimEvent } = fact.action, claim = claims.get(claimEvent);
    if (!result || !fact.attempt || (claimEvent && !claim)) return [];
    return [{ fact, attempt: fact.attempt, step: fact.step, repository: repository ?? claim?.action.repository,
      status: result.status, code: result.code, sha256: result.evidence.sha256 }];
  });
}

function buildScene(input: EvaluateInput, evaluation: ExecutionEvaluation, bundle: PolicyBundle): Scene {
  const facts = readFacts(evaluation), { rule } = evaluation, { proof } = input;
  const request = facts.find((f) => f.event === evaluation.requestEvent && f.op === "request_execution" && f.attempt);
  if (!request || request.step !== rule.step || request.action.class !== rule.class) throw new Error("the request is not among the facts of its rule");
  return { rule, proof, bundle, ruleVerdicts: input.ruleVerdicts, request, facts, targets: request.action.targets ?? null,
    authors: Object.values(proof.contributors).flatMap((commits) => Object.values(commits).flat()), outcomes: readOutcomes(facts) };
}

const wroteIt = ({ authors, proof }: Scene, actor: string): boolean => actor === proof.executor || authors.some((a) => a.actor === actor);
const inAttempt = (scene: Scene, op: string): Fact[] => scene.facts.filter((f) => f.op === op && f.attempt === scene.request.attempt);

// ---------------------------------------------------------------- 4. exceptions
/** Enabled by the rule, on these exact targets and this attempt, and not from an author. */
function exceptions(scene: Scene, op: ExecutionRule["exceptions"][number]): Fact[] {
  if (!scene.rule.exceptions.includes(op) || !scene.targets) return [];
  return inAttempt(scene, op).filter((f) => !f.rejected && same(f.action.targets, scene.targets) && !wroteIt(scene, f.actor));
}

/** Findings an owner instruction or a paperwork note covers. An id used by two reviews names neither. */
function excused(scene: Scene): { covers: (id: string, severity: Severity) => boolean } {
  const ids = reviewsOf(scene).flatMap((r) => (r.action.findings.items as Array<{ id: string }>).map((i) => i.id));
  const unique = (id: string) => ids.filter((other) => other === id).length === 1;
  const names = (facts: Fact[]) => new Set(facts.flatMap((f) => (f.action.findings ?? []) as string[]));
  const owner = names(exceptions(scene, "owner_instruction").filter(({ actor, action: { provenance } }) =>
    provenance.recorder === actor && (provenance.channel === "compose-ui" || scene.rule.trustedOwnerRelays?.includes(actor))));
  const paperwork = names(exceptions(scene, "paperwork_due"));
  return { covers: (id, severity) => unique(id) && (owner.has(id) || (severity === "LOW" && paperwork.has(id))) };
}

/** One named tooling failure, with a matching security review. Never a sticky code or a failed check. */
function urgentLifts(scene: Scene, outcome: Outcome): boolean {
  return exceptions(scene, "urgent_security").some(({ action }) => action.toolFailure.sha256 === outcome.sha256 &&
    reviewsOf(scene).some((r) => r.event === action.securityReviewEvent && qualifies(scene, r)));
}

// ---------------------------------------------------------------- 5. reviews
const reviewsOf = (scene: Scene): Fact[] => inAttempt(scene, "record_review").filter((r) => !r.rejected);

/** The same commits, a replay with identical trees everywhere, or one accepted exact difference. */
function covers(scene: Scene, review: Fact): boolean {
  const { targets, request } = scene, { reviewed, trees } = review.action;
  if (!targets) return false;
  if (same(reviewed, targets)) return true;
  const merge = request.action.merge as Record<string, { tree: string }> | undefined;
  if (merge && same(trees, Object.fromEntries(Object.entries(merge).map(([name, { tree }]) => [name, tree])))) return true;
  return inAttempt(scene, "accept_change").some((f) => !f.rejected && f.action.reviewEvent === review.event &&
    same(f.action.reviewed, reviewed) && same(f.action.accepted, targets) && !wroteIt(scene, f.actor));
}

/** A model the record does not name proves no difference, so it does not count as independent. */
function independent(scene: Scene, review: Fact): boolean {
  const { reviewerConstraints } = scene.rule.reviewPolicy, model = review.action.reviewer.model as string | undefined;
  if (reviewerConstraints.includes("non_author") && wroteIt(scene, review.actor)) return false;
  return !reviewerConstraints.includes("different_model") || Boolean(model && scene.authors.every((a) => a.model && a.model !== model));
}

const qualifies = (scene: Scene, review: Fact): boolean => covers(scene, review) && independent(scene, review) && review.action.verdict !== "changes_requested";

function openFindings(scene: Scene, review: Fact): boolean {
  const { leadAcceptsUpTo, blockingSeverities } = scene.rule.reviewPolicy, { covers: isExcused } = excused(scene);
  const accepted = new Set(inAttempt(scene, "accept_findings").filter((f) => !f.rejected && f.action.reviewEvent === review.event &&
    same(f.action.targets, scene.targets) && !wroteIt(scene, f.actor)).flatMap((f) => f.action.findings as string[]));
  return (review.action.findings.items as Array<{ id: string; severity: Severity }>).some(({ id, severity }) => {
    if (RANK[severity] < RANK.MEDIUM && !blockingSeverities.includes(severity)) return false;
    return !(accepted.has(id) && severity !== "HIGH" && RANK[severity] <= RANK[leadAcceptsUpTo]) && !isExcused(id, severity);
  });
}

function reviewGate(scene: Scene): Finding | null {
  const { timing } = scene.rule.reviewPolicy, reviews = reviewsOf(scene);
  const rejected = inAttempt(scene, "record_review").filter((r) => r.rejected);
  if (rejected.length) return hold("review_rejected", "A review submission failed its checks", rejected.map((r) => r.event));
  const unknown = timing !== "none" && Object.entries(scene.targets ?? {}).some(([name, commit]) => !scene.proof.contributors[name]?.[commit]?.length);
  if (unknown) return hold("authorship_unknown", "Nobody is proved to have written a target commit");
  const asked = reviews.filter((r) => r.action.verdict === "changes_requested");
  if (asked.length) return hold("changes_requested", "A reviewer asked for changes", asked.map((r) => r.event));
  const open = reviews.filter((r) => openFindings(scene, r));
  if (open.length) return hold("findings_open", "A review has unresolved findings", open.map((r) => r.event));
  if (timing !== "before_merge") return null;
  const covering = reviews.filter((r) => covers(scene, r));
  if (!covering.length) return hold("review_missing", "No review covers these exact commits", reviews.map((r) => r.event));
  if (!covering.some((r) => independent(scene, r))) return hold("review_not_independent", "No covering review is independent of the authors", covering.map((r) => r.event));
  return null;
}

// ---------------------------------------------------------------- 6. stops, failures and retries
function stopGate({ facts, outcomes }: Scene): Finding | null {
  const stops = facts.filter((f) => f.op === "stop");
  if (stops.length) return hold("human_stop", "An active stop covers this work", stops.map((f) => f.event));
  const latest = new Map<string, Outcome>();
  for (const o of outcomes) latest.set(o.fact.action.claimEvent ?? canonicalJson([o.attempt, o.repository]), o);
  const claims = facts.filter((f) => f.op === "claim_dispatch" && !latest.has(f.event));
  if (claims.length) return hold("unresolved_claim", "A dispatch has no recorded result", claims.map((f) => f.event));
  const open = [...latest.values()].filter((o) => o.status === "unconfirmed");
  return open.length ? hold("unresolved_outcome", "An earlier result is still unconfirmed", open.map((o) => o.fact.event)) : null;
}

/** Steps whose recorded failure is itself proof that a mandatory check failed. */
const CHECK_STEPS = ["build", "test"];

/** Failures on these exact targets that still count: not cleared by name, and not followed by a
 * success of the same step and repository. A sticky refusal ends only with its own clearance. */
function standing(scene: Scene): Outcome[] {
  const { outcomes, rule, targets, facts } = scene;
  const wanted = new Set(facts.filter((f) => f.op === "request_execution" && same(f.action.targets, targets)).map((f) => f.attempt));
  const mine = outcomes.filter((o) => wanted.has(o.attempt) && (o.step === rule.step || CHECK_STEPS.includes(o.step)));
  const cleared = new Set(facts.filter((f) => f.op === "clear_refusal" && !f.rejected).map((f) => f.action.refusalEvent));
  const passedSince = (o: Outcome) => mine.some((later) => later.status === "succeeded" && later.step === o.step &&
    later.repository === o.repository && later.fact.version > o.fact.version);
  return mine.filter((o) => ["failed", "refused"].includes(o.status) && !cleared.has(o.fact.event) && (rule.sticky.includes(o.code) || !passedSince(o)));
}

const isTransient = ({ rule }: Scene, o: Outcome): boolean => o.step === rule.step && rule.retryable.includes(o.code);

function failureGate(scene: Scene): Finding | null {
  const { rule } = scene, open = standing(scene).filter((o) => !isTransient(scene, o)), cite = (list: Outcome[]) => list.map((o) => o.fact.event);
  const known = (o: Outcome) => rule.sticky.includes(o.code) || rule.retryable.includes(o.code);
  const failed = open.filter((o) => o.status === "failed" && CHECK_STEPS.includes(o.step) && !known(o));
  if (failed.length) return { verdict: "refuse", reasonCode: "mandatory_check_failed", reason: "A mandatory check failed on these commits", cites: cite(failed) };
  const bundled = bundleGate(scene);
  if (bundled) return bundled;
  const sticky = open.filter((o) => rule.sticky.includes(o.code));
  if (sticky.length) return hold("sticky_refusal", "A refusal needs its own clearance", cite(sticky));
  return open.length ? hold("unknown_outcome", "An earlier result has a code this policy cannot resolve", cite(open)) : null;
}

/** Bundle rules that select this step need their own proved verdict. A judged answer proves nothing here. */
function bundleGate({ bundle, rule, ruleVerdicts }: Scene): Finding | null {
  const own = bundle.rules.filter((r) => r.bind.kind === "ensure" && globMatches(r.bind.step_selector ?? "*", rule.step));
  const said = own.map((r) => ruleVerdicts.filter((v) => v.rule_id === r.rule_id && same(v.source, r.source) && v.predicate_type !== "judged"));
  if (said.some((verdicts) => verdicts.some((v) => !v.met))) return { verdict: "refuse", reasonCode: "rule_unmet", reason: "A policy rule for this step is not met", cites: [] };
  return said.some((verdicts) => !verdicts.length) ? hold("rule_unproven", "A policy rule for this step has no proved verdict") : null;
}

function retryGate(scene: Scene): Finding | null {
  const open = standing(scene).filter((o) => isTransient(scene, o) && !urgentLifts(scene, o));
  const attempts = new Set(open.map((o) => o.attempt)), cites = open.map((o) => o.fact.event);
  if (attempts.size > scene.rule.retryLimit) return hold("retry_limit", "No retries are left for this work, step and commits", cites);
  if (!attempts.has(scene.request.attempt!)) return null;
  return { verdict: "retry", reasonCode: "transient_failure", reason: "A known transient failure: submit a fresh request", cites };
}

// ---------------------------------------------------------------- 7. decision
function integrityGate({ proof }: Scene): Finding | null {
  const [first] = proof.unproven;
  return first ? hold(first.code, first.reason) : null;
}

function allow(scene: Scene): Finding {
  const owed = exceptions(scene, "paperwork_due").length > 0 ||
    (scene.rule.reviewPolicy.timing === "after_merge" && !reviewsOf(scene).some((r) => qualifies(scene, r)));
  return { verdict: "allow", reasonCode: owed ? "requirements_met_followup_owed" : "requirements_met", cites: scene.facts.map((f) => f.event),
    reason: owed ? "Allowed for these exact commits, with follow-up still owed" : "Every requirement is met for these exact commits" };
}

/** One decision for one request at one version. Throws when the inputs do not belong together. */
export function evaluateExecution(input: EvaluateInput): ExecutionDecision {
  const evaluation = EvaluationSchema.parse(input.evaluation), { subject, policy, workflowRevision, bundleId, requestEvent, evaluatedVersion, rule } = evaluation;
  const selected = resolveExecutionRule({ policyText: input.policyText, policy, workflowRevision, bundle: input.bundle,
    workspace: subject.workspace, class: rule.class, step: rule.step });
  if (!same(selected, rule)) throw new Error("the rule is not the one its policy source selects");
  const bundle = validateBundle(input.bundle);
  if (bundle.bundle_id !== bundleId) throw new Error("the bundle is not the one being evaluated");
  const scene = buildScene(input, evaluation, bundle);
  const { verdict, reasonCode, reason, cites } =
    integrityGate(scene) ?? stopGate(scene) ?? reviewGate(scene) ?? failureGate(scene) ?? retryGate(scene) ?? allow(scene);
  const cited = new Set([requestEvent, ...cites]);
  return { requestEvent, evaluatedVersion, workflowRevision, bundleId, policy, verdict, reasonCode, reason,
    evidenceEvents: scene.facts.filter((f) => cited.has(f.event)).map((f) => f.event) };
}
