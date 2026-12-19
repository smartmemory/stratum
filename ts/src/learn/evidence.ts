import { resolveLearnConfig } from "../config/learn.js";
import { readLifecycle } from "./lifecycle.js";
import { observedOutcomes } from "./outcomes.js";
import { lessonSelection } from "./select.js";
import { canonicalWorkspace } from "./workspace.js";

/** Explicit local query. Neither switch is changed, even when both are off. */
export async function lessonEvidence(store: string, workspace: string) {
  const root = await canonicalWorkspace(workspace);
  const { inline, deliver } = resolveLearnConfig({ projectRoot: root });
  const { candidates, lessons, diagnostics } = await lessonSelection(root);
  const active = new Map(lessons.map((lesson) => [lesson.candidate.revisionId, lesson]));
  const issues: string[] = diagnostics.map(({ reason }) => reason);
  const revisions = [];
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
    revisions.push({
      revisionId, clusterId: row.clusterId, flow: row.scope.flowName, claim: row.claim,
      guidance: typeof row.rendered.guidance === "string" ? row.rendered.guidance : null,
      activeReceipt: selected ? { applyId: selected.applyId, at: selected.appliedAt } : null,
      origins: row.evidence.map(({ runId, stepId, at }) => ({ runId, stepId, at })),
    });
  }
  const { rows, skipped } = await readLifecycle(root, () => {});
  if (skipped) issues.push("invalid-decisions");
  const decisions = rows.map(({ clusterId, kind, at, reason, fixRef, withdrawn, ackKinds }) =>
    ({ clusterId, kind, at, reason, fixRef, withdrawn, ackKinds }));
  const index = new Map(revisions.map((r) => [r.revisionId, r.clusterId]));
  const scan = await observedOutcomes(store, root, index);
  return { schema: "stratum.lesson-evidence.v1", root, inline, deliver, revisions, decisions,
    offers: scan.offers, issues: [...new Set([...issues, ...scan.issues])] };
}
