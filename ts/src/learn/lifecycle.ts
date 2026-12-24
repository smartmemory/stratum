import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readCandidates } from "./candidate.js";
import type { FailureRecord } from "./harvest.js";
import { appendJsonlUnderLock, canonicalWorkspace, withWorkspaceLock } from "./workspace.js";

export const REVIEW_KINDS = ["retire-candidate", "not-holding", "contract-changed", "recurred-after-retirement"] as const;
export type ReviewKind = typeof REVIEW_KINDS[number];
export type LifecycleKind = "retire" | "dismiss" | "reactivate" | "ack" | "propose" | "decide";
/** Whom a proposed text is for. The project is the workspace the row sits in; `flow` and `steps` are the revision's own. */
export interface ProposalTouches { flow: string; steps: string[]; otherSteps: boolean; lane?: string }
export interface LifecycleRow {
  clusterId: string;
  kind: LifecycleKind;
  reason: string;
  at: string;
  fixRef?: string;
  withdrawn?: true;
  ackKinds?: ReviewKind[];
  /** Who wrote the row, as the caller named them; absent in older rows and never guessed. */
  by?: string;
  /** `propose` makes it; `decide` answers it; `ack` with it is the review that proposal asked for. */
  proposalId?: string;
  /** `propose` only: the exact text and everything the decision is taken on. */
  revisionId?: string;
  text?: string;
  touches?: ProposalTouches;
  measure?: string;
  reviewOn?: string;
  /** `decide` only. It never applies, offers or stops anything. */
  decision?: "approved" | "declined";
}
export interface LessonLifecycle {
  state: "active" | "retired" | "dismissed";
  since?: string;
  fixRef?: string;
  watermarks: Record<ReviewKind, string | undefined>;
}
export class LifecycleError extends Error {}
/** The lesson's history grew since the caller read it: nothing was written. */
export class LifecycleConflict extends LifecycleError {}

/** The calendar day on this machine, as review dates are written. */
export function localDay(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateRow(value: unknown): asserts value is LifecycleRow {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new LifecycleError("invalid lifecycle row");
  const row = value as Record<string, unknown>;
  if (typeof row.clusterId !== "string" || !/^[a-f0-9]{64}$/.test(row.clusterId)) {
    throw new LifecycleError("clusterId must be 64 lowercase hex characters");
  }
  if (typeof row.kind !== "string" || !["retire", "dismiss", "reactivate", "ack", "propose", "decide"].includes(row.kind)) {
    throw new LifecycleError("invalid lifecycle kind");
  }
  if (!nonempty(row.reason)) throw new LifecycleError("reason must be non-empty");
  if (typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at)) || new Date(row.at).toISOString() !== row.at) {
    throw new LifecycleError("at must be an ISO timestamp from toISOString()");
  }
  if (row.fixRef !== undefined && !nonempty(row.fixRef)) throw new LifecycleError("fixRef must be non-empty");
  if (row.withdrawn !== undefined && row.withdrawn !== true) throw new LifecycleError("withdrawn must be true");
  if (row.kind === "retire") {
    if ((row.fixRef !== undefined) === (row.withdrawn === true)) {
      throw new LifecycleError("retire requires exactly one of fixRef or withdrawn:true");
    }
  } else if (row.fixRef !== undefined || row.withdrawn !== undefined) {
    throw new LifecycleError("fixRef and withdrawn are only allowed on retire");
  }
  if (row.ackKinds !== undefined && (row.kind !== "ack" || !Array.isArray(row.ackKinds)
    || !row.ackKinds.every((kind) => REVIEW_KINDS.includes(kind)))) {
    throw new LifecycleError("ackKinds is only allowed on ack and must contain known review kinds");
  }
  if (row.by !== undefined && !nonempty(row.by)) throw new LifecycleError("by must be non-empty");
  validateProposal(row);
}

/** The proposal fields belong to their own kinds: a proposal, its decision and its review never share a row. */
function validateProposal(row: Record<string, unknown>): void {
  if (row.kind === "propose" || row.kind === "decide") {
    if (!nonempty(row.proposalId)) throw new LifecycleError("proposalId must be non-empty");
  } else if (row.proposalId !== undefined && (row.kind !== "ack" || !nonempty(row.proposalId))) {
    throw new LifecycleError("proposalId is only allowed on propose, decide and ack");
  }
  if ((row.kind === "decide") !== (row.decision !== undefined)
    || (row.decision !== undefined && row.decision !== "approved" && row.decision !== "declined")) {
    throw new LifecycleError("decision must be approved or declined, and only on decide");
  }
  const { revisionId, text, touches, measure, reviewOn } = row;
  if (row.kind !== "propose") {
    if ([revisionId, text, touches, measure, reviewOn].some((value) => value !== undefined)) {
      throw new LifecycleError("text, touches, measure and review date are only allowed on propose");
    }
    return;
  }
  if (typeof revisionId !== "string" || !/^[a-f0-9]{64}$/.test(revisionId)) throw new LifecycleError("revisionId must be 64 lowercase hex characters");
  if (!nonempty(text)) throw new LifecycleError("text must be non-empty");
  if (!nonempty(measure)) throw new LifecycleError("measure must be non-empty: how will the change be judged");
  if (!isDay(reviewOn)) throw new LifecycleError("the review date must be a day like 2027-01-31");
  const scope = touches as ProposalTouches | null | undefined;
  if (!scope || typeof scope !== "object" || !nonempty(scope.flow) || !Array.isArray(scope.steps) || !scope.steps.every(nonempty)
    || typeof scope.otherSteps !== "boolean" || (scope.lane !== undefined && !nonempty(scope.lane))) {
    throw new LifecycleError("touches must name the flow, its steps and, if any, the lane");
  }
}

/** Preserve file order; malformed/torn lines are counted and reported, never hidden. */
export async function readLifecycle(
  root: string,
  onInvalidLine?: (detail: string) => void,
): Promise<{ rows: LifecycleRow[]; skipped: number }> {
  const path = join(await canonicalWorkspace(root), ".stratum", "learn", "lifecycle.jsonl");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { rows: [], skipped: 0 };
    throw error;
  }
  const rows: LifecycleRow[] = [];
  let skipped = 0;
  for (const [index, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      const row: unknown = JSON.parse(line);
      validateRow(row);
      rows.push(row);
    } catch {
      skipped++;
      onInvalidLine?.(`${path}:${index + 1}: invalid lifecycle row`);
    }
  }
  if (skipped > 0 && !onInvalidLine) console.warn(`learn lifecycle: skipped ${skipped} invalid line(s) in ${path}`);
  return { rows, skipped };
}

function foldLifecycle(rows: LifecycleRow[], clusterId: string): LessonLifecycle {
  const result: LessonLifecycle = {
    state: "active",
    watermarks: { "retire-candidate": undefined, "not-holding": undefined,
      "contract-changed": undefined, "recurred-after-retirement": undefined },
  };
  for (const row of rows) {
    // A proposal and its decision change no state and close no review.
    if (row.clusterId !== clusterId || row.kind === "propose" || row.kind === "decide") continue;
    if (row.kind !== "ack") {
      result.state = row.kind === "retire" ? "retired" : row.kind === "dismiss" ? "dismissed" : "active";
      result.since = row.at;
      delete result.fixRef;
      if (row.fixRef !== undefined) result.fixRef = row.fixRef;
    }
    for (const kind of row.kind === "ack" ? row.ackKinds ?? REVIEW_KINDS : REVIEW_KINDS) {
      const current = result.watermarks[kind];
      // A watermark never regresses: out-of-order rows keep the latest `at`
      // (ISO strings from toISOString() compare chronologically).
      if (current === undefined || row.at > current) result.watermarks[kind] = row.at;
    }
  }
  return result;
}

export async function lessonLifecycle(
  root: string, clusterId: string, onInvalidLine?: (detail: string) => void,
): Promise<LessonLifecycle> {
  return foldLifecycle((await readLifecycle(root, onInvalidLine)).rows, clusterId);
}

/** State validation and append are one transaction, including across CLI processes. */
export async function appendLifecycle(root: string, input: Omit<LifecycleRow, "at">, seen?: number): Promise<LifecycleRow> {
  root = await canonicalWorkspace(root);
  return withWorkspaceLock(root, async () => {
    const row: LifecycleRow = { ...input, at: new Date().toISOString() };
    validateRow(row);
    const { rows } = await readLifecycle(root);
    if (seen !== undefined && lifecycleVersion(rows, row.clusterId) !== seen) {
      throw new LifecycleConflict("this lesson has changed since it was read, nothing was written");
    }
    const { state } = foldLifecycle(rows, row.clusterId);
    checkProposalOrder(rows, row, state);
    if (((row.kind === "retire" || row.kind === "dismiss") && state !== "active")
      || (row.kind === "reactivate" && state === "active")) {
      throw new LifecycleError(`cannot ${row.kind} cluster ${row.clusterId} from ${state}`);
    }
    await appendJsonlUnderLock(root, "lifecycle.jsonl", [row]);
    return row;
  });
}

/** How many rows a lesson has: the version a write names (`seen`), so that it refuses a history that has grown since. */
export function lifecycleVersion(rows: readonly LifecycleRow[], clusterId: string): number {
  return rows.filter((row) => row.clusterId === clusterId).length;
}

function checkProposalOrder(rows: readonly LifecycleRow[], row: LifecycleRow, state: LessonLifecycle["state"]): void {
  if ((row.kind === "propose" || row.kind === "decide") && state !== "active") {
    throw new LifecycleError("this lesson is withdrawn: take it up again before proposing or deciding");
  }
  if (row.kind === "propose") {
    if (row.reviewOn! < localDay(new Date())) throw new LifecycleError("the review date must be today or later");
    return;
  }
  if (row.proposalId === undefined) return;
  const mine = rows.filter((r) => r.proposalId === row.proposalId && r.clusterId === row.clusterId);
  if (!mine.some((r) => r.kind === "propose")) throw new LifecycleError("no proposal of this lesson has that id");
  const decided = mine.find((r) => r.kind === "decide");
  if (row.kind === "decide" && decided) throw new LifecycleError("this proposal is already decided");
  if (row.kind === "ack" && decided?.decision !== "approved") throw new LifecycleError("only an approved proposal can be reviewed");
}

export interface ProposalInput { revisionId: string; reason: string; measure: string; reviewOn: string; lane?: string; by?: string }

/** The text and the steps are read from the staged revision, never taken from the caller. */
export async function proposeLesson(root: string, input: ProposalInput, seen?: number): Promise<LifecycleRow & { proposalId: string }> {
  root = await canonicalWorkspace(root);
  const { revisionId, lane, ...rest } = input;
  const candidate = (await readCandidates(join(root, ".stratum", "learn"))).find((row) => row.revisionId === revisionId);
  if (candidate?.rendered.guidance === undefined) throw new LifecycleError("this project has no lesson text with that id");
  const { flowName, stepIds } = candidate.scope;
  const proposalId = randomUUID();
  const row = await appendLifecycle(root, { ...rest, clusterId: candidate.clusterId, kind: "propose", proposalId, revisionId,
    text: candidate.rendered.guidance,
    touches: { flow: flowName, steps: stepIds, otherSteps: candidate.groupingKey === "step-agnostic", ...(lane !== undefined ? { lane } : {}) },
  }, seen);
  return { ...row, proposalId };
}

export async function decideProposal(
  root: string, input: { proposalId: string; decision: "approved" | "declined"; reason: string; by?: string }, seen?: number,
): Promise<LifecycleRow> {
  const proposal = (await readLifecycle(root)).rows.find((row) => row.kind === "propose" && row.proposalId === input.proposalId);
  if (!proposal) throw new LifecycleError("this project has no proposal with that id");
  return appendLifecycle(root, { ...input, clusterId: proposal.clusterId, kind: "decide" }, seen);
}

/** ISO strings from toISOString() compare chronologically (the engine's timestamp format). */
export function isSuppressed(lifecycle: LessonLifecycle, evidence: FailureRecord[]): boolean {
  return lifecycle.state !== "active" && lifecycle.since !== undefined
    && evidence.every((record) => record.at <= lifecycle.since!);
}

export function hasEvidenceAfterRetirement(lifecycle: LessonLifecycle, evidence: FailureRecord[]): boolean {
  return lifecycle.state !== "active" && lifecycle.since !== undefined
    && evidence.some((record) => record.at > lifecycle.since!);
}
