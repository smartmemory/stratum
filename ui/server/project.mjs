// Pure projection: a persisted run document (`~/.stratum/ts/flows/<id>.json`, type
// PersistedRun in ts/src/engine/state.ts:226-260) → the DataClient shapes in
// ui/src/data-client.ts. No IO here, so it is unit-tested directly.

import { basename } from "node:path";

const KINDS = ["do", "set", "gate", "fanout", "run", "evaluate"];

/** @param {any} run */
export function flowOf(run) {
  const flow = run?.spec?.flows?.[run.flowName];
  return flow && typeof flow === "object" && Array.isArray(flow.steps) ? flow : undefined;
}

/** Structural floor, same as query_gate.ts isProjectableRun. */
export function isRun(run) {
  return typeof run === "object" && run !== null
    && typeof run.id === "string" && typeof run.flowName === "string" && typeof run.status === "string"
    && typeof run.steps === "object" && run.steps !== null
    && typeof run.spec === "object" && run.spec !== null;
}

/** A file that calls itself a run and lacks what a run is shown by (its workflow, its steps). Other JSON in the folder is not ours. */
export const isDamagedRun = (run) => typeof run?.id === "string" && !isRun(run);

/**
 * Mirrors `projectStatus` (ts/src/cli/query_gate.ts). One difference: `killed` here does not
 * re-run the spec validator (the CLI refuses to call a malformed spec's fake gate a kill);
 * the gate inbox itself always comes from the CLI.
 */
export function displayStatus(run) {
  if (run.status === "completed") return "complete";
  if (run.status === "budget_exhausted") return "budget_exhausted";
  if (run.status === "failed" && killedAtGate(run)) return "killed";
  if (run.status === "cancelled") return "cancelled";
  if (run.status === "failed") return "failed";
  if (countWaitingGates(run) > 0) return "awaiting_gate";
  return "running";
}

function killedAtGate(run) {
  const reason = run.failure?.reason;
  return flowOf(run)?.steps.some((step) => {
    if (step?.gate !== undefined) return run.failure?.attempt === 0 && reason === `gate ${step.id} killed flow`;
    if (step?.run === undefined) return false;
    // A gate inside a sub workflow ends it as a failed attempt of the step that runs it.
    const inner = run.steps[step.id]?.sub?.steps;
    return flowOf({ spec: run.spec, flowName: step.run })?.steps.some((gate) =>
      gate?.gate !== undefined && inner?.[gate.id]?.status === "succeeded" && reason === `gate ${step.id}/${gate.id} killed flow`) ?? false;
  }) ?? false;
}

/** Gates a person can answer now, those inside a running sub workflow included (query_gate.ts waitingGates). A run that ended waits for nobody,
 * though the engine leaves the step as it was when the run was stopped (C9-G07-8). */
function countWaitingGates(run) {
  if (run.status !== "running") return 0;
  const waiting = (steps) => Object.values(steps ?? {}).filter((step) => step?.status === "waiting_gate").length;
  return waiting(run.steps) + Object.values(run.steps)
    .reduce((sum, step) => sum + (step?.status === "running" && step.sub ? waiting(step.sub.steps) : 0), 0);
}

/** The flow, step id and state a gate id stands for: `<parent step>/<gate>` is a gate inside a sub workflow. */
function locateGate(run, id) {
  const root = flowOf(run);
  const slash = id.indexOf("/");
  if (slash < 0) return { flow: root, stepId: id, state: run?.steps?.[id], rounds: run?.rounds ?? 0 };
  const parent = root?.steps.find((step) => step?.id === id.slice(0, slash));
  const sub = run?.steps?.[parent?.id]?.sub;
  const stepId = id.slice(slash + 1);
  return { flow: flowOf({ spec: run?.spec, flowName: parent?.run }), stepId, state: sub?.steps?.[stepId], rounds: sub?.rounds ?? 0 };
}

/** query_gate.ts currentStepId. */
function currentStepId(run, flow) {
  if (!flow || run.status !== "running") return null;
  for (const status of ["waiting_gate", "running", "ready", "pending"]) {
    const match = flow.steps.find((step) => run.steps[step.id]?.status === status);
    if (match) return match.id;
  }
  return null;
}

function spent(budget) {
  if (!budget || typeof budget !== "object") return {};
  const out = {};
  for (const key of ["dispatches", "usd", "tokens", "ms"]) if (typeof budget[key] === "number") out[key] = budget[key];
  return out;
}

/** Every finished attempt of a step, those of its parallel items included. */
const finishedAttempts = (state) => [state, ...(Array.isArray(state?.fanout?.items) ? state.fanout.items : [])]
  .flatMap((holder) => (Array.isArray(holder?.attempts) ? holder.attempts : []));

/** The bookings of real calls: the engine also writes receipts about itself (a step set back), which cost nothing. */
const callReceipts = (run) => (Array.isArray(run?.receipts) ? run.receipts : []).filter((receipt) => receipt?.source !== "engine" && typeof receipt?.amount === "object" && receipt.amount !== null);

/** The bookings of one step since it was last set back, so an earlier round's calls do not speak for this one. */
function stepReceipts(run, id) {
  const all = Array.isArray(run?.receipts) ? run.receipts : [];
  const from = all.findLastIndex((receipt) => receipt?.source === "engine" && Array.isArray(receipt.detail?.reset) && receipt.detail.reset.some((item) => item?.stepId === id));
  return callReceipts({ receipts: all.slice(from + 1) }).filter((receipt) => receipt.stepId === id);
}

/**
 * Which part of a step's cost somebody measured. The ledger keeps no zero, so "free" and "nobody said" look the same in
 * it. The receipts and attempts tell them apart: a call with a price (0 included) is measured, a finished call without
 * one is not. A step that started no call (a gate, a command) is neither.
 */
function costKnowledge(run, id, state) {
  const priced = (usage) => typeof usage?.usd === "number";
  const out = { measured: typeof state?.spent?.usd === "number", unmeasured: false };
  const receipts = stepReceipts(run, id);
  out.measured ||= receipts.some((receipt) => priced(receipt.amount));
  out.unmeasured ||= receipts.some((receipt) => !priced(receipt.amount));
  if (state?.spent?.dispatches > 0) {
    const attempts = finishedAttempts(state);
    out.measured ||= attempts.some((item) => priced(item?.usage));
    const booked = receipts.filter((receipt) => receipt.source !== "judged").length;
    out.unmeasured ||= booked > 0 ? booked < attempts.length : attempts.some((item) => !priced(item?.usage));
  }
  for (const [childId, child] of Object.entries(state?.sub?.steps ?? {})) {
    const inner = costKnowledge(run, `${id}/${childId}`, child);
    out.measured ||= inner.measured;
    out.unmeasured ||= inner.unmeasured;
  }
  return out;
}

/** The spend of a ledger with its cost told honestly: a measured 0 is there as 0, and `usdUnknown` says that (a part of) the cost was never measured. */
function spentWithCost(budget, { measured, unmeasured }) {
  const out = spent(budget);
  if (measured && out.usd === undefined) out.usd = 0;
  if (unmeasured) out.usdUnknown = true;
  return out;
}

function runCost(run) {
  const steps = Object.entries(run?.steps ?? {}).map(([id, state]) => costKnowledge(run, id, state));
  const priced = callReceipts(run).map((receipt) => typeof receipt.amount?.usd === "number");
  return {
    measured: typeof run?.flowSpent?.usd === "number" || priced.includes(true) || steps.some((step) => step.measured),
    unmeasured: priced.includes(false) || steps.some((step) => step.unmeasured),
  };
}

/**
 * A live run (running or awaiting a gate) with no run event for longer than this reads as stale in the UI.
 * Stratum persists no heartbeat (the MCP progress ping is a notification, never stored), so
 * the last run event is the only liveness signal on disk.
 */
export const STALE_AFTER_MS = 7 * 24 * 3600 * 1000;

/** A RUNNING run (never an awaiting-gate one) with no event for longer than this is expired by `expire.mjs`. */
export const EXPIRE_AFTER_MS = 30 * 24 * 3600 * 1000;

/**
 * Stored `run.input` fields that say what a run is for, best first (all strings authored by whoever planned the run:
 * `input.description` on build/compose runs, `input.goal` / `input.task` on gsd and bug_fix runs).
 */
const LABEL_FIELDS = ["description", "goal", "task", "intent", "note", "slice", "feature", "scope"];
const LABEL_MAX = 100;

/** A whole line that only gives a state: `**Status:** PLANNED`, or plain `Status: PLANNED` (one word, so a sentence stays). */
const STATUS_LINE = /^(?:[>*-]\s+)?(?:\*\*status(?::\*\*|\*\*\s*:).*|status\s*:\s*[\w-]+)$/i;

/** The real text of a document: no comments, no status lines, no heading marks. */
const realText = (value) => value.replace(/<!--[\s\S]*?(?:-->|$)/g, "\n").split("\n")
  .map((line) => line.trim().replace(/^#{1,6}\s+/, "")).filter((line) => !STATUS_LINE.test(line)).join(" ");

/** The one way text of a run gets into a row. What looks like a secret is hidden before the cut: half a key is no longer known as one. */
const clean = (value, max = LABEL_MAX) => {
  if (typeof value !== "string") return "";
  const text = hideInText(realText(value).replace(/\s+/g, " ").trim());
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/**
 * Line one of a run row, from the run's own stored data: the first `input` field of LABEL_FIELDS with real text, else
 * `input.featureCode`, else the first step id of the flow, else the flow name. Returns the text and where it came from.
 * @param {any} run
 */
export function runLabel(run) {
  const input = run.input && typeof run.input === "object" ? run.input : {};
  for (const field of LABEL_FIELDS) {
    const text = clean(input[field]);
    if (text) return { text, source: `input.${field}` };
  }
  const code = clean(input.featureCode);
  if (code) return { text: code, source: "input.featureCode" };
  const first = flowOf(run)?.steps[0]?.id;
  if (typeof first === "string" && first) return { text: first, source: "flow.steps[0].id" };
  return { text: run.flowName || run.id, source: "flowName" };
}

/** The `flow_cancelled` event `expire.mjs` writes (reason `expired: ...`): housekeeping, not run activity. */
const isExpiryCancel = (event) => event?.type === "flow_cancelled" && typeof event.detail?.reason === "string" && event.detail.reason.startsWith("expired:");

/**
 * The project a run belongs to, from its stored `workspaceRoot`: `{ project: { root, name } }`, or `{}` for an old run
 * that recorded none (never guessed). `root` is a path on this machine: the handler decides who may see it.
 * @param {any} run
 */
export function projectOf(run) {
  const root = run?.workspaceRoot;
  if (typeof root !== "string" || !root) return {};
  return { project: { root, name: basename(root) || root } };
}

/** The same answer with the project folder said by its name, in every text of it (a failure reason, a command, an input). */
export function withoutRoot(value, root, name) {
  if (name === root) return value;
  if (typeof value === "string") return value.replaceAll(root, name);
  if (Array.isArray(value)) return value.map((item) => withoutRoot(item, root, name));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutRoot(item, root, name)]));
}

/**
 * The list row of a run file that cannot be read, named by its file so a person can find it. It says nothing about what
 * the run did: no engine status, no counts.
 * @param {string} id the file name without `.json`
 */
export function unreadableRow(id) {
  return {
    id, label: "This run could not be read", featureCode: null, flowName: "", status: "unreadable", displayStatus: "unreadable",
    stepCount: 0, completedSteps: 0, currentStepId: null, round: 0, startedAt: null, updatedAt: null, lastEventAt: null,
    stale: false, spent: {}, waitingGates: 0,
  };
}

/**
 * The version of the workflow a run ran, as the engine stored it when it planned the run (`revisionDigest`). An old run
 * without one gets no field: it is never worked out afterwards.
 */
function workflowVersionOf(run) {
  return typeof run.revisionDigest === "string" && run.revisionDigest ? { workflowVersion: run.revisionDigest } : {};
}

export function summarize(run, now = Date.now()) {
  const flow = flowOf(run);
  const events = Array.isArray(run.events) ? run.events : [];
  const states = Object.values(run.steps);
  // Last run event, except an expiry cancel: expiring a dead run must not make it read as active in the last 7 d.
  const lastEventAt = (isExpiryCancel(events[events.length - 1]) ? events[events.length - 2] : events[events.length - 1])?.at ?? null;
  const lastEventMs = lastEventAt === null ? NaN : Date.parse(lastEventAt);
  const display = displayStatus(run);
  const live = display === "running" || display === "awaiting_gate";
  const stale = live && (Number.isNaN(lastEventMs) || now - lastEventMs > STALE_AFTER_MS);
  return {
    id: run.id,
    label: runLabel(run).text,
    featureCode: clean(run.input?.featureCode) || null,
    flowName: run.flowName || run.id,
    status: run.status,
    displayStatus: display,
    stepCount: flow?.steps.length ?? 0,
    completedSteps: states.filter((step) => step?.status === "succeeded" || step?.status === "skipped").length,
    currentStepId: currentStepId(run, flow),
    round: run.rounds ?? 0,
    startedAt: events[0]?.at ?? null,
    updatedAt: lastEventAt,
    lastEventAt,
    stale,
    spent: spentWithCost(run.flowSpent, runCost(run)),
    waitingGates: countWaitingGates(run),
    ...workflowVersionOf(run),
    ...projectOf(run),
  };
}

/**
 * Makes line one unique across a list: rows whose label repeats get the next distinguishing field appended, only as
 * far as needed: feature code, then start date, then start time, then the short id. Returns new rows (the input,
 * which the handler caches, is not touched).
 * @param {Array<ReturnType<typeof summarize>>} rows
 */
export function disambiguate(rows) {
  const steps = [
    (row) => (row.featureCode && !row.label.includes(row.featureCode) ? row.featureCode : ""),
    (row) => (row.startedAt ? row.startedAt.slice(0, 10) : ""),
    (row) => (row.startedAt ? row.startedAt.slice(11, 16) : ""),
    (row) => row.id.slice(0, 8),
    (row) => row.id,
  ];
  let out = rows.map((row) => ({ ...row }));
  for (const step of steps) {
    const seen = new Map();
    for (const row of out) seen.set(row.label, (seen.get(row.label) ?? 0) + 1);
    if ([...seen.values()].every((count) => count === 1)) break;
    out = out.map((row) => {
      if (seen.get(row.label) === 1) return row;
      const extra = step(row);
      return extra ? { ...row, label: `${row.label} · ${extra}` } : row;
    });
  }
  return out;
}

/**
 * Runs `expire.mjs` cancels: display status "running" only (an awaiting-gate run is never selected, the owner may
 * still answer it) and a last event more than EXPIRE_AFTER_MS ago. A running run with no dated event is skipped.
 * @param {any[]} runs persisted run documents
 * @returns {Array<{ id: string, lastEventAt: string, reason: string }>}
 */
export function expiryCandidates(runs, now = Date.now(), afterMs = EXPIRE_AFTER_MS) {
  if (!Number.isFinite(afterMs) || afterMs <= 0) throw new RangeError(`expiryCandidates: afterMs must be a finite number above 0 (got ${afterMs})`);
  const out = [];
  for (const run of runs) {
    if (displayStatus(run) !== "running") continue;
    const events = Array.isArray(run.events) ? run.events : [];
    const at = events[events.length - 1]?.at;
    const ms = typeof at === "string" ? Date.parse(at) : NaN;
    if (Number.isNaN(ms) || now - ms <= afterMs) continue;
    out.push({ id: run.id, lastEventAt: at, reason: `expired: no event since ${at.slice(0, 10)}` });
  }
  return out;
}

function failure(value) {
  return value && typeof value === "object" && typeof value.reason === "string"
    ? { attempt: Number(value.attempt) || 0, reason: value.reason }
    : undefined;
}

function attempt(record) {
  const out = { attempt: record?.attempt ?? 0, at: record?.at ?? "" };
  if (record?.result !== undefined) out.result = record.result;
  const fail = failure(record?.failure);
  if (fail) out.failure = fail;
  if (record?.usage) out.usage = spent(record.usage);
  if (typeof record?.durationMs === "number") out.durationMs = record.durationMs;
  if (typeof record?.model === "string") out.model = record.model;
  if (typeof record?.effort === "string") out.effort = record.effort;
  const { planned, used } = record?.runner ?? {};
  if (planned && used && typeof planned === "object" && typeof used === "object") out.runner = { planned, used };
  return out;
}

/** A step of a run that ended cannot be at work or wait any more: it was "stopped" with the run. The engine keeps its last word. */
const shownStatus = (status, run) => (run !== undefined && run.status !== "running" && ["ready", "running", "waiting_gate"].includes(status) ? "stopped" : status);

/**
 * StepState → StepStateView: drops tokens, lessons, worktree/patch internals. With the run and the step's id the cost
 * also says what nobody measured.
 */
export function stepView(state, depth = 0, run = undefined, id = "") {
  const out = { status: shownStatus(state?.status, run) ?? "pending", attempts: Array.isArray(state?.attempts) ? state.attempts.map(attempt) : [] };
  if (typeof state?.epoch === "number") out.epoch = state.epoch;
  if (state?.output !== undefined) out.output = state.output;
  const fail = failure(state?.failure);
  if (fail) out.failure = fail;
  const routed = failure(state?.routed);
  if (routed) out.routed = routed;
  if (typeof state?.iterations === "number") out.iterations = state.iterations;
  if (state?.spent) out.spent = spentWithCost(state.spent, costKnowledge(run, id, state));
  if (Array.isArray(state?.fanout?.items)) {
    out.fanout = {
      items: state.fanout.items.map((item) => {
        const view = { index: item.index, status: shownStatus(item.status, run), attempts: Array.isArray(item.attempts) ? item.attempts.map(attempt) : [] };
        if (typeof item.stage === "number") view.stage = item.stage;
        if (item.output !== undefined) view.output = item.output;
        const itemFail = failure(item.failure);
        if (itemFail) view.failure = itemFail;
        return view;
      }),
    };
  }
  if (depth === 0 && state?.sub && typeof state.sub.steps === "object" && state.sub.steps !== null) {
    out.sub = { steps: Object.fromEntries(Object.entries(state.sub.steps).map(([childId, sub]) => [childId, stepView(sub, 1, run, `${id}/${childId}`)])) };
    if (typeof state.sub.rounds === "number") out.sub.rounds = state.sub.rounds;
  }
  return out;
}

const HIDDEN = "[hidden]";
const SECRET_NAME = /(?:^|[_-])(?:password|passwd|secret|token|api[_-]?key)$/i;
const SECRET_NAME_CAMEL = /[a-z](?:Password|Secret|Token|ApiKey)$/;

/** `${step.output...}` or `${input...}`: names where a value comes from, is none itself. The page draws its arrows from these. */
const REFERENCE = /(\$\{[a-z][a-z0-9_-]*[.[][^}\s]*\})/;
/** All of a value hidden but the references in it. */
const hidden = (value) => value.split(REFERENCE).map((part, index) => (index % 2 === 1 ? part : part && HIDDEN)).join("");

/** The shapes `distill/detector.ts` redact knows, with a least length where plain words look alike ("sk-learn", "bearer of"). */
function hideInText(text) {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, HIDDEN)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16})\b/g, HIDDEN)
    .replace(/\bBearer\s+([^\s"']{16,})/gi, (_, value) => `Bearer ${hidden(value)}`)
    .replace(/((?:password|passwd|secret|token|api[_-]?key)\s*["']?\s*[:=]\s*["']?)((?:\$\{[^}\s]*\}|[^\s"',;}])+)/gi, (_, name, value) => name + hidden(value));
}

/**
 * A copy of what a run recorded, with what looks like a password or key hidden: this is what a screen shows. Best effort by
 * shape and by field name. The run file and `stratum_audit` keep the value, since the steps behind work with it.
 */
export function hideSecrets(value, name = "") {
  if (typeof value === "string") return value !== "" && (SECRET_NAME.test(name) || SECRET_NAME_CAMEL.test(name)) ? hidden(value) : hideInText(value);
  if (Array.isArray(value)) return value.map((entry) => hideSecrets(entry, name));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, hideSecrets(entry, key)]));
  return value;
}

export function stepKind(step) {
  return KINDS.find((kind) => step?.[kind] !== undefined) ?? "do";
}

export function detail(run) {
  const flow = flowOf(run);
  const out = {
    ...summarize(run),
    steps: (flow?.steps ?? []).map((step) => ({ ...step, kind: stepKind(step) })),
    stepStates: Object.fromEntries(Object.entries(run.steps).map(([id, state]) => [id, stepView(state, 0, run, id)])),
    events: (Array.isArray(run.events) ? run.events : []).map((event) => {
      const view = { at: event.at, type: event.type };
      if (event.stepId !== undefined) view.stepId = event.stepId;
      if (event.detail !== undefined) view.detail = event.detail;
      if (event.by !== undefined) view.by = event.by;
      if (event.delivery !== undefined) view.delivery = event.delivery;
      return view;
    }),
    maxRounds: typeof flow?.max_rounds === "number" ? flow.max_rounds : null,
  };
  if (run.input !== undefined) out.input = run.input;
  if (run.output !== undefined) out.output = run.output;
  const fail = failure(run.failure);
  if (fail) out.failure = fail;
  for (const key of ["steps", "stepStates", "events", "input", "output", "failure"]) if (out[key] !== undefined) out[key] = hideSecrets(out[key]);
  if (!flow) out.specError = `spec has no flow named '${run.flowName}' with a steps list`;
  return out;
}

/**
 * `stratum query gates` row (query_gate.ts:168-191) + the run file → PendingGate.
 * `run` may be undefined when the file vanished between the two reads.
 */
export function pendingGate(row, run) {
  const gate = locateGate(run, row.step_id);
  const events = Array.isArray(run?.events) ? run.events : [];
  const waiting = [...events].reverse().find((event) => event.type === "gate_waiting" && event.stepId === row.step_id);
  return {
    runId: row.flow_id,
    flowName: row.flow_name,
    stepId: row.step_id,
    gateToken: typeof row.gate_token === "string" ? row.gate_token : null,
    onApprove: row.on_approve ?? null,
    onRevise: row.on_revise ?? null,
    onKill: row.on_kill ?? null,
    round: gate.rounds,
    maxRounds: typeof gate.flow?.max_rounds === "number" ? gate.flow.max_rounds : null,
    reviseEndsRun: reviseEndsRun(row, gate),
    waitingSince: waiting?.at ?? null,
    ...projectOf(run),
  };
}

/** Mirrors the revise preflight in `engine.ts` gateResolve. */
function reviseEndsRun(row, { flow, stepId, state, rounds }) {
  if (!row.on_revise || !flow) return true;
  const flowLimit = flow.max_rounds;
  if (typeof flowLimit !== "number" || rounds + 1 > flowLimit) return true;
  const gateLimit = flow.steps.find((step) => step?.id === stepId)?.gate?.max_rounds;
  const gateRounds = state?.iterations ?? 0;
  return typeof gateLimit === "number" && gateRounds + 1 > gateLimit;
}

/**
 * `stratum gate` result → GateResolution. exit 0 = ok JSON, exit 2 = conflict JSON,
 * anything else = `{error: {code, message}}` or unparseable. A message can carry the failure text of the run: secrets hidden.
 */
export function gateResolution(code, stdout) {
  let body;
  try { body = JSON.parse(stdout); } catch { body = undefined; }
  if (code === 0 && body?.ok === true) {
    return { ok: true, runId: body.flow_id, stepId: body.step_id, outcome: body.outcome, result: body.result };
  }
  if (code === 2 && body?.conflict) return { ok: false, kind: "conflict", code: "CONFLICT", message: hideInText(String(body.detail ?? "conflict")) };
  if (body?.error) return { ok: false, kind: "error", code: String(body.error.code ?? "ERROR"), message: hideInText(String(body.error.message ?? "")) };
  return { ok: false, kind: "error", code: code === 2 ? "USAGE" : "UNKNOWN", message: `stratum gate exited ${code}` };
}
