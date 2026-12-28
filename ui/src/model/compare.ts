import type { RunDetail, StepSpec, StepStateView, StepStatus } from "../data-client";

export interface CompareSide {
  /** Missing: this run's workflow has no such step. */
  step?: StepSpec;
  state?: StepStateView;
  status?: StepStatus;
}

/** How a step differs: only one run has it, it ended another way, both failed for other reasons, or the result reads differently. */
export type Difference = "missing" | "status" | "reason" | "result";

export interface CompareRow {
  id: string;
  left: CompareSide;
  right: CompareSide;
  difference: Difference | null;
}

/** The same text for the same value, whatever order its fields were written in. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "";
}

function side(run: RunDetail, id: string): CompareSide {
  const step = run.steps.find((candidate) => candidate.id === id);
  if (!step) return {};
  const state = run.stepStates[id];
  return { step, status: state?.status ?? "pending", ...(state ? { state } : {}) };
}

function difference(left: CompareSide, right: CompareSide): Difference | null {
  if (!left.step || !right.step) return "missing";
  if (left.status !== right.status) return "status";
  if (left.status === "failed" && left.state?.failure?.reason !== right.state?.failure?.reason) return "reason";
  return canonical(left.state?.output) === canonical(right.state?.output) ? null : "result";
}

/** Steps of both runs in the order of the left one. A step only the right one has stands after the step it follows there. */
export function compareRuns(left: RunDetail, right: RunDetail): CompareRow[] {
  const ids = left.steps.map((step) => step.id);
  right.steps.forEach((step, index) => {
    if (ids.includes(step.id)) return;
    const before = right.steps[index - 1]?.id;
    ids.splice(before === undefined ? 0 : ids.indexOf(before) + 1, 0, step.id);
  });
  return ids.map((id) => {
    const l = side(left, id);
    const r = side(right, id);
    return { id, left: l, right: r, difference: difference(l, r) };
  });
}

export const firstDifference = (rows: CompareRow[]): CompareRow | undefined => rows.find((row) => row.difference !== null);
/** Where the two runs first went another way, not only worded a result differently. */
export const firstTurn = (rows: CompareRow[]): CompareRow | undefined => rows.find((row) => row.difference === "status" || row.difference === "missing");
