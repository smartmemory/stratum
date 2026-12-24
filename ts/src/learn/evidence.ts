import { resolveLearnConfig } from "../config/learn.js";
import { lifecycleVersion, localDay, readLifecycle, type LifecycleRow } from "./lifecycle.js";
import { observedOutcomes } from "./outcomes.js";
import { lessonSelection } from "./select.js";
import { canonicalWorkspace } from "./workspace.js";

export type ProposalReview =
  | { state: "undecided" | "declined" | "closed" | "replaced" | "planned" | "due" | "overdue" }
  | { state: "done"; result: "kept" | "retired" | "withdrawn" | "dismissed"; at: string; reason: string; by: string | null };

/** Where the review a proposal asked for stands. Read each time from the rows and the day; nothing is written or started. */
function reviewOf(proposal: LifecycleRow, rows: readonly LifecycleRow[], today: string): ProposalReview {
  const later = rows.slice(rows.indexOf(proposal) + 1).filter((row) => row.clusterId === proposal.clusterId);
  const decided = later.findIndex((row) => row.kind === "decide" && row.proposalId === proposal.proposalId);
  if (decided < 0) return { state: later.some((row) => row.kind === "retire" || row.kind === "dismiss") ? "closed" : "undecided" };
  if (later[decided]!.decision === "declined") return { state: "declined" };
  for (const row of later.slice(decided + 1)) {
    const done = { state: "done" as const, at: row.at, reason: row.reason, by: row.by ?? null };
    if (row.kind === "ack" && row.proposalId === proposal.proposalId) return { ...done, result: "kept" };
    if (row.kind === "dismiss") return { ...done, result: "dismissed" };
    if (row.kind === "retire") return { ...done, result: row.withdrawn ? "withdrawn" : "retired" };
    if (row.kind === "decide" && row.decision === "approved") return { state: "replaced" };
  }
  return { state: today < proposal.reviewOn! ? "planned" : today === proposal.reviewOn ? "due" : "overdue" };
}

function proposalsOf(rows: readonly LifecycleRow[], today: string) {
  return rows.filter((row) => row.kind === "propose").map((row) => {
    const decided = rows.find((r) => r.kind === "decide" && r.proposalId === row.proposalId);
    const { flow, steps, otherSteps, lane } = row.touches!;
    return {
      proposalId: row.proposalId!, clusterId: row.clusterId, revisionId: row.revisionId!, text: row.text!, reason: row.reason,
      measure: row.measure!, reviewOn: row.reviewOn!, lane: lane ?? null, flow, steps, otherSteps, at: row.at, by: row.by ?? null,
      decision: decided ? { outcome: decided.decision!, at: decided.at, reason: decided.reason, by: decided.by ?? null } : null,
      review: reviewOf(row, rows, today),
    };
  });
}

/** Explicit local query. Neither switch is changed, even when both are off. */
export async function lessonEvidence(store: string, workspace: string, now = new Date()) {
  const root = await canonicalWorkspace(workspace);
  const { inline, deliver } = resolveLearnConfig({ projectRoot: root });
  const { candidates, lessons, diagnostics, applied } = await lessonSelection(root);
  const active = new Map(lessons.map((lesson) => [lesson.candidate.revisionId, lesson]));
  // A revert, a withdrawal and a later text are why a text is not offered now. The reading shows them, so they are no gap in it.
  const issues: string[] = diagnostics.filter(({ reason, detail }) => reason !== "lifecycle-inactive" && reason !== "superseded-revision"
    && !(reason === "receipt-not-applied" && detail === "reverted")).map(({ reason }) => reason);
  const revisions = [];
  const numbers = new Map<string, number>();
  for (const [revisionId, rows] of candidates) {
    const row = rows[0]!;
    if (row.scope?.workspaceRoot !== root || typeof row.scope.flowName !== "string"
      || typeof row.claim !== "string" || !Array.isArray(row.evidence)
      || row.evidence.some((e) => e?.workspaceRoot !== root || typeof e.runId !== "string"
        || !(e.stepId === null || typeof e.stepId === "string") || typeof e.at !== "string")) {
      issues.push("unscoped-candidate");
      continue;
    }
    const selected = active.get(revisionId);
    const number = (numbers.get(row.clusterId) ?? 0) + 1;
    numbers.set(row.clusterId, number);
    revisions.push({
      revisionId, clusterId: row.clusterId, number, flow: row.scope.flowName, claim: row.claim,
      guidance: typeof row.rendered.guidance === "string" ? row.rendered.guidance : null,
      activeReceipt: selected ? { applyId: selected.applyId, at: selected.appliedAt } : null,
      // Every time this text was put into the guidance, also after a revert or a withdrawal. When a revert happened is not stored.
      applied: applied.filter((entry) => entry.revisionId === revisionId).map(({ at, reverted }) => ({ at, reverted })),
      steps: row.scope.stepIds, otherSteps: row.groupingKey === "step-agnostic",
      recurrence: { records: row.recurrence.records, distinctRuns: row.recurrence.distinctRuns },
      origins: row.evidence.map(({ runId, stepId, at }) => ({ runId, stepId, at })),
    });
  }
  const { rows, skipped } = await readLifecycle(root, () => {});
  if (skipped) issues.push("invalid-decisions");
  const decisions = rows.filter(({ kind }) => kind !== "propose" && kind !== "decide")
    .map(({ clusterId, kind, at, reason, fixRef, withdrawn, ackKinds, by }) =>
      ({ clusterId, kind, at, reason, fixRef, withdrawn, ackKinds, by }));
  const index = new Map(revisions.map((r) => [r.revisionId, r.clusterId]));
  const closedAt = new Map([...numbers.keys()].map((id) => [id, rows.filter((row) => row.clusterId === id
    && (row.kind === "retire" || row.kind === "dismiss")).map((row) => row.at)]));
  const scan = await observedOutcomes(store, root, index, closedAt);
  return { schema: "stratum.lesson-evidence.v1", root, inline, deliver, revisions, decisions,
    lessons: [...numbers.keys()].map((clusterId) => ({ clusterId, version: lifecycleVersion(rows, clusterId) })),
    proposals: proposalsOf(rows, localDay(now)), offers: scan.offers, groups: scan.groups, issues: [...new Set([...issues, ...scan.issues])] };
}
