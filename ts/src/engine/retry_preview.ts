import { expressionReferences } from "../eval/expr.js";
import type { Flow, Specification, Step } from "../ir/schema.js";
import { dependencyIds, resetClosure } from "../ir/validate.js";
import type { EvaluatorContext } from "./engine.js";
import type { PersistedRun, RunStatus, StepState } from "./state.js";

/**
 * What a retry of a run would do, worked out without doing it.
 *
 * There are two ways and no third. An OPEN run with the same plan, input and folder can go on: `resume` hands out
 * the unfinished steps and leaves the passed ones alone. Every other run is over for the engine (`resume` answers a
 * failed or stopped run with its ending), so a retry plans a new run and everything in it runs again.
 *
 * This module only reads. The caller compares `digest` right before it acts: a different one means the run, the plan
 * or the input moved on and the person saw something else.
 */
export type StepKind = "do" | "set" | "gate" | "fanout" | "run" | "evaluate";
export interface PreviewStep {
  /** `parent/child` inside a sub workflow. */
  stepId: string;
  kind: StepKind;
  /** A split step: its parts, and how many of them passed. */
  items?: { total: number; kept: number };
}
/** Runs only if that happens: a step failed for good, a person rejected, or a condition holds. */
export type ConditionalStep = PreviewStep & { onlyIf: "failure" | "rejected" | "condition" };
/** off = the plan switches it off; skipped / failed = already settled that way; blocked = waits on a failed step. */
export type IdleStep = PreviewStep & { reason: "off" | "skipped" | "failed" | "blocked" };
export interface PreviewJoin { stepId: string; has: string[]; needs: string[]; without: string[] }

export type RestartReason =
  | "run_missing" | "run_unreadable" | "run_completed" | "run_failed" | "run_budget_exhausted" | "run_cancelled"
  | "run_busy" | "start_over" | "plan_changed" | "input_changed" | "folder_changed";

export interface RetryPreview {
  status: "continue" | "restart";
  /** Why the run cannot go on. Absent for `continue`. */
  reason?: RestartReason;
  /** `known: false`: the old run could not be read, so its results are unknown, not empty. */
  previousRun: { known: boolean; runId?: string; status?: RunStatus };
  runAgain: PreviewStep[];
  conditional: ConditionalStep[];
  notRun: IdleStep[];
  kept: PreviewStep[];
  /** Steps whose recorded result no longer counts. */
  invalidated: PreviewStep[];
  joins: PreviewJoin[];
  /** Kept steps that run again after all if a person sends the work back at that gate. */
  reopens: Array<{ stepId: string; steps: string[] }>;
  digest: string;
}

export interface PreviewInputs {
  spec: Specification;
  input: unknown;
  workspaceRoot?: string;
  runId?: string;
  /** The caller will not go on with an open run, for a reason of its own. */
  startOver?: boolean;
  run: PersistedRun | "missing" | "unreadable";
  /** Something of the old attempt still works on it. */
  busy: boolean;
  evaluate: (expression: string, context: EvaluatorContext) => unknown;
  digest: (value: unknown) => string;
}

type Verdict = { kind: "runs" } | { kind: "conditional"; onlyIf: ConditionalStep["onlyIf"] } | { kind: "idle"; reason: IdleStep["reason"] } | { kind: "kept" };
type Steps = Record<string, StepState>;

// 1. Entry point

export function computeRetryPreview(request: PreviewInputs): RetryPreview {
  const { run, spec } = request;
  const known = typeof run !== "string";
  const reason = restartReason(request);
  const goesOn = reason === undefined && known;
  const lists = emptyLists();
  walk(lists, spec, spec.flows.entry, goesOn ? run.steps : undefined, goesOn ? run.input : request.input, request);
  if (known && !goesOn) lists.invalidated.push(...recordedResults(run));
  const body = {
    status: goesOn ? "continue" as const : "restart" as const,
    ...(reason !== undefined ? { reason } : {}),
    previousRun: known
      ? { known: true, runId: run.id, status: run.status }
      : { known: false, ...(request.runId !== undefined ? { runId: request.runId } : {}) },
    ...lists,
  };
  return {
    ...body,
    digest: request.digest(plain({
      body, spec, input: request.input ?? null, folder: request.workspaceRoot ?? null,
      state: known ? { stopping: run.cancelRequested === true, steps: settledState(run.steps) } : run,
    })),
  };
}

// 2. Can the run go on?

function restartReason({ run, spec, input, workspaceRoot, busy, startOver, digest }: PreviewInputs): RestartReason | undefined {
  if (run === "missing") return "run_missing";
  if (run === "unreadable") return "run_unreadable";
  if (run.status !== "running") return busy ? "run_busy" : `run_${run.status}`;
  if (run.cancelRequested === true) return "run_cancelled";
  if (busy) return "run_busy";
  if (startOver === true) return "start_over";
  if (digest(run.spec) !== digest(spec)) return "plan_changed";
  if (digest(run.input) !== digest(input)) return "input_changed";
  return run.workspaceRoot === workspaceRoot ? undefined : "folder_changed";
}

// 3. The steps of one flow, sub workflows at work included

type Lists = Pick<RetryPreview, "runAgain" | "conditional" | "notRun" | "kept" | "invalidated" | "joins" | "reopens">;
const emptyLists = (): Lists => ({ runAgain: [], conditional: [], notRun: [], kept: [], invalidated: [], joins: [], reopens: [] });

function walk(lists: Lists, spec: Specification, flowName: string, steps: Steps | undefined, input: unknown, request: PreviewInputs, prefix = ""): void {
  const flow = spec.flows[flowName];
  if (flow === undefined || typeof flow === "string") throw new Error("flow missing after validation");
  const verdicts = judge(flow, steps, input, request);
  for (const step of flow.steps) {
    const verdict = verdicts.get(step.id)!;
    const state = steps?.[step.id];
    const entry = describe(step, state, prefix);
    if (verdict.kind === "kept") lists.kept.push(entry);
    else if (verdict.kind === "idle") lists.notRun.push({ ...entry, reason: verdict.reason });
    else {
      if (verdict.kind === "runs") lists.runAgain.push(entry);
      else lists.conditional.push({ ...entry, onlyIf: verdict.onlyIf });
      const join = joinOf(flow, step, verdicts, prefix);
      if (join !== undefined) lists.joins.push(join);
      const reopened = step.gate?.on_revise ? [...resetClosure(flow, step.gate.on_revise)].filter((id) => verdicts.get(id)?.kind === "kept") : [];
      if (reopened.length > 0) lists.reopens.push({ stepId: prefix + step.id, steps: reopened.map((id) => prefix + id) });
      if (step.run !== undefined && state?.status === "running" && state.sub !== undefined) {
        walk(lists, spec, step.run, state.sub.steps, state.sub.input, request, `${prefix}${step.id}/`);
      }
    }
  }
}

function describe(step: Step, state: StepState | undefined, prefix: string): PreviewStep {
  const items = state?.fanout?.items;
  return {
    stepId: prefix + step.id,
    kind: (["do", "set", "gate", "fanout", "run", "evaluate"] as const).find((key) => step[key] !== undefined)!,
    ...(items !== undefined && state!.status !== "succeeded"
      ? { items: { total: items.length, kept: items.filter(({ status }) => status === "succeeded").length } } : {}),
  };
}

/** The same questions `advanceScopeLoop` asks a step, in the same order, answered as far as they can be known now. */
function judge(flow: Flow, steps: Steps | undefined, input: unknown, request: PreviewInputs): Map<string, Verdict> {
  const verdicts = new Map<string, Verdict>();
  const verdictOf = (step: Step): Verdict => {
    const known = verdicts.get(step.id);
    if (known !== undefined) return known;
    const verdict = settled(steps?.[step.id]) ?? routed(step) ?? blocked(step) ?? condition(step) ?? { kind: "runs" };
    verdicts.set(step.id, verdict);
    return verdict;
  };
  const byId = (id: string): Step | undefined => flow.steps.find((step) => step.id === id);

  /** A step that something routes to starts only from there. Approval is the ordinary way on. */
  const routed = (step: Step): Verdict | undefined => {
    if (steps?.[step.id]?.routed !== undefined) return undefined;
    const ways: Verdict[] = [];
    let targeted = false;
    for (const router of flow.steps) {
      const onlyIf = router.gate?.on_approve === step.id ? undefined
        : router.gate?.on_kill === step.id ? "rejected" as const : router.on_fail === step.id ? "failure" as const : null;
      if (onlyIf === null) continue;
      targeted = true;
      const from = verdictOf(router);
      if (from.kind !== "runs" && from.kind !== "conditional") continue;   // settled or off: it routes nowhere any more
      ways.push(onlyIf === undefined ? from : { kind: "conditional", onlyIf });
    }
    if (!targeted) return undefined;
    if (ways.some(({ kind }) => kind === "runs")) return undefined;
    return ways[0] ?? { kind: "idle", reason: "off" };
  };
  const blocked = (step: Step): Verdict | undefined => [...dependencyIds(step)].map(byId).some((dependency) => {
    const verdict = dependency === undefined ? undefined : verdictOf(dependency);
    return verdict?.kind === "idle" && (verdict.reason === "failed" || verdict.reason === "blocked");
  }) ? { kind: "idle", reason: "blocked" } : undefined;
  const condition = (step: Step): Verdict | undefined => {
    if (step.when === undefined) return undefined;
    const read = expressionReferences(step.when);
    const open = !read.ok || read.references.some(({ root, path }) =>
      root !== "input" && (root !== "result" || steps?.[String(path[0])]?.status !== "succeeded"));
    if (open) return { kind: "conditional", onlyIf: "condition" };
    try {
      return request.evaluate(step.when, { input, steps: outputsOf(steps) }) === true ? undefined : { kind: "idle", reason: "off" };
    } catch {
      return { kind: "conditional", onlyIf: "condition" };   // the run will say why; the preview does not guess
    }
  };
  for (const step of flow.steps) verdictOf(step);
  return verdicts;
}

function settled(state: StepState | undefined): Verdict | undefined {
  switch (state?.status) {
    case "succeeded": return { kind: "kept" };
    case "skipped": return { kind: "idle", reason: "skipped" };
    case "failed": return { kind: "idle", reason: "failed" };
    default: return undefined;
  }
}

// 4. Joins: a step that more than one line of work leads into

function joinOf(flow: Flow, step: Step, verdicts: Map<string, Verdict>, prefix: string): PreviewJoin | undefined {
  const all = [...dependencyIds(step)].filter((id) => verdicts.has(id));
  const direct = all.filter((id) => !all.some((other) => other !== id && ancestors(flow, other).has(id)));
  if (direct.length < 2) return undefined;
  const named = (wanted: (verdict: Verdict) => boolean): string[] => direct.filter((id) => wanted(verdicts.get(id)!)).map((id) => prefix + id);
  return {
    stepId: prefix + step.id,
    has: named(({ kind }) => kind === "kept"),
    needs: named(({ kind }) => kind === "runs" || kind === "conditional"),
    without: named(({ kind }) => kind === "idle"),
  };
}

/** Everything that comes before a step: what it depends on and the gate that lets it start. */
function ancestors(flow: Flow, id: string): Set<string> {
  const found = new Set<string>();
  const queue = [id];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const step = flow.steps.find((candidate) => candidate.id === current);
    if (step === undefined) continue;
    const before = [...dependencyIds(step), ...flow.steps.filter(({ gate }) => gate?.on_approve === current).map((gate) => gate.id)];
    for (const next of before) if (!found.has(next)) { found.add(next); queue.push(next); }
  }
  return found;
}

// 5. What the old run recorded

function recordedResults(run: PersistedRun): PreviewStep[] {
  const flow = (run.spec as Specification).flows[run.flowName] as Flow | undefined;
  const collect = (from: Flow | undefined, steps: Steps, prefix: string): PreviewStep[] => (from?.steps ?? []).flatMap((step) => {
    const state = steps[step.id];
    if (state === undefined) return [];
    if (state.status === "succeeded") return step.gate !== undefined ? [] : [describe(step, state, prefix)];
    if (state.fanout?.items.some(({ status }) => status === "succeeded")) return [describe(step, state, prefix)];
    return step.run !== undefined && state.sub !== undefined
      ? collect((run.spec as Specification).flows[step.run] as Flow | undefined, state.sub.steps, `${prefix}${step.id}/`) : [];
  });
  return collect(flow, run.steps, "");
}

const outputsOf = (steps: Steps | undefined): Record<string, unknown> =>
  Object.fromEntries(Object.entries(steps ?? {}).flatMap(([id, state]) => state.output === undefined ? [] : [[id, state.output]]));

/** The part of the step records a retry depends on. Issuance tokens and lesson pins change without the work changing. */
function settledState(steps: Steps): unknown {
  return Object.fromEntries(Object.entries(steps).map(([id, state]) => [id, {
    status: state.status, epoch: state.epoch ?? 0, attempts: state.attempts.length, output: state.output, routed: state.routed,
    items: state.fanout?.items.map(({ status, stage, attempts, output }) => ({ status, stage, attempts: attempts.length, output })),
    sub: state.sub === undefined ? undefined : { input: state.sub.input, steps: settledState(state.sub.steps) },
  }]));
}

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
