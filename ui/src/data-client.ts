/**
 * DataClient: the ONE seam between @smartmemory/stratum-ui components and wherever run data lives.
 *
 * Components never fetch. They read this interface from <DataClientProvider> and call its
 * async methods. Two implementations exist / are planned:
 *   - the standalone shell (`ui/shell/http-client.ts`) talks to `ui/server/` over HTTP;
 *   - Compose (COMPOSE-STRAT-TAB-1) supplies its own, over its `/api/stratum/*` router.
 *
 * Shapes mirror the engine's persisted run (`ts/src/engine/state.ts` PersistedRun,
 * StepState, AuditEvent) trimmed to what a viewer needs: receipts, checkpoints, carry,
 * lessons and parallel-task internals are dropped server-side. Status words are the
 * engine's own (`state.ts:8-9`); `displayStatus` is the `stratum query flows` projection
 * (`ts/src/cli/query_gate.ts` projectStatus), so a Compose client wrapping the CLI and the
 * standalone server reading files agree on what "killed" or "awaiting_gate" means.
 *
 * Contract version: bump CONTRACT_VERSION on any breaking change to these types.
 */

export const CONTRACT_VERSION = 1 as const;

/** Engine step status (`state.ts:8`), and `stopped`: the run ended before this step did. */
export type StepStatus = "pending" | "ready" | "running" | "waiting_gate" | "succeeded" | "failed" | "skipped" | "stopped";
/** Engine run status (`state.ts:9`). */
export type RunStatus = "running" | "completed" | "failed" | "budget_exhausted" | "cancelled";
/** `stratum query flows` projection (`query_gate.ts` projectStatus). */
export type DisplayStatus = "complete" | "running" | "awaiting_gate" | "failed" | "budget_exhausted" | "killed" | "cancelled" | "unreadable";

/**
 * The project a run belongs to, from the folder the engine stored with it. `root` is that folder on the server's machine,
 * sent only by a host that may show it; `name` is the folder's own name. Absent when the run recorded none.
 */
export interface ProjectRef {
  root?: string;
  name: string;
}
/** The six step kinds (`ir/schema.ts:91-96`, exactly one per step). */
export type StepKind = "do" | "set" | "gate" | "fanout" | "run" | "evaluate";

/** Engine budget ledger (`engine/ledger.ts` Budget). Every field optional on old runs. */
export interface Spent {
  dispatches?: number;
  /** Measured dollars. 0 = measured and free. Absent = no call was priced. */
  usd?: number;
  /** A call was made whose price nobody measured: `usd` is then a part of the cost, or absent. */
  usdUnknown?: boolean;
  tokens?: number;
  ms?: number;
}

export interface FailureInfo {
  attempt: number;
  reason: string;
}

/** One row of the runs list. */
export interface RunSummary {
  id: string;
  /** Line one of the row: what the run is for, from its stored input (`runLabel` in server/project.mjs), made unique across the list. */
  label: string;
  /** `input.featureCode` when the run carries one. */
  featureCode: string | null;
  flowName: string;
  /** `unreadable`: the run's file cannot be read. `id` is then the file's name, and the other fields are empty. */
  status: RunStatus | "unreadable";
  displayStatus: DisplayStatus;
  stepCount: number;
  /** succeeded + skipped, as `stratum query flows` counts them. */
  completedSteps: number;
  currentStepId: string | null;
  round: number;
  /** First event's `at` (the `planned` event); null when the run has no events. */
  startedAt: string | null;
  /** Last event's `at`. */
  updatedAt: string | null;
  /** Same value as `updatedAt`; the time of the last run event (Stratum stores no heartbeat). */
  lastEventAt: string | null;
  /** Running or awaiting a gate, with no run event for more than 7 d (or no events at all). */
  stale: boolean;
  spent: Spent;
  /** Steps waiting on a gate right now. */
  waitingGates: number;
  project?: ProjectRef;
  /** True when the host already shows the project in its own words (in `flowName`): the screens then leave it out. */
  projectShown?: boolean;
  /** The version of the workflow this run ran, as the engine stored it (`revisionDigest`). Absent on a run that recorded none. */
  workflowVersion?: string;
}

/**
 * One step as authored in the spec (`ir/schema.ts` Step), passed through unmodified apart
 * from the derived `kind`. Kept loose on purpose: the UI reads `id`, `after`, `when`,
 * `on_fail`, `gate`, `fanout` and string leaves for `${step.output}` edges, and shows the
 * rest as JSON.
 */
export interface StepSpec {
  id: string;
  kind: StepKind;
  after?: string[] | null;
  when?: unknown;
  on_fail?: string | null;
  gate?: { on_approve?: string | null; on_revise?: string | null; on_kill?: string | null } & Record<string, unknown>;
  fanout?: { over?: unknown; steps?: Array<Record<string, unknown>> } & Record<string, unknown>;
  [key: string]: unknown;
}

/** One fact about a runner (`connectors/runner-facts.ts`): a value and who set it, or "unknown" and why. */
export type RunnerFact =
  | { value: string | string[]; without?: string[]; default?: string; from: { layer: string; source: string } }
  | { value: "unknown"; reason: string };
export type RunnerFacts = Record<"runner" | "account" | "protocol" | "model" | "effort" | "tools" | "access" | "network" | "approval", RunnerFact> & { lookedUpAt: string };

export interface AttemptView {
  attempt: number;
  at: string;
  result?: unknown;
  failure?: FailureInfo;
  usage?: Spent;
  durationMs?: number;
  model?: string;
  effort?: string;
  /** What was planned right before the start and what was really used. Missing: nobody recorded it. */
  runner?: { planned: RunnerFacts; used: RunnerFacts };
}

export interface FanoutItemView {
  index: number;
  status: "pending" | "ready" | "running" | "succeeded" | "failed" | "skipped";
  stage?: number;
  attempts: AttemptView[];
  output?: unknown;
  failure?: FailureInfo;
}

/** Engine StepState (`state.ts:177-200`) minus tokens, lessons and fanout internals. */
export interface StepStateView {
  status: StepStatus;
  attempts: AttemptView[];
  epoch?: number;
  output?: unknown;
  failure?: FailureInfo;
  routed?: FailureInfo;
  iterations?: number;
  spent?: Spent;
  fanout?: { items: FanoutItemView[] };
  /** Sub-flow (`run:` step) step states, same shape, one level deep. */
  sub?: { steps: Record<string, StepStateView>; rounds?: number };
}

/** Who asked the engine for something, as far as they said so. A part that is missing was not named by anybody. */
export interface RunCaller {
  via: "mcp" | "cli" | "engine";
  name?: string;
  version?: string;
  session?: string;
  connection?: string;
}

/** Engine AuditEvent (`state.ts:203-210`). `type` is open: the engine adds kinds over time. */
export interface RunEvent {
  at: string;
  type: string;
  stepId?: string;
  detail?: unknown;
  /** Whose call led to the entry. Missing on older runs: nobody recorded it. */
  by?: RunCaller;
  /** The same short mark on the entry that handed a step out and on the answer to it. */
  delivery?: string;
}

export interface RunDetail extends RunSummary {
  /** Steps of the run's own flow, in spec order. */
  steps: StepSpec[];
  /** Live state per step id. A step missing here has not been planned yet (render as pending). */
  stepStates: Record<string, StepStateView>;
  events: RunEvent[];
  /**
   * The flow's `max_rounds` (total revise budget). null means the flow declares none, and then
   * the engine treats ANY revise as exhausting the rounds and fails the run (`engine.ts` gateResolve).
   */
  maxRounds: number | null;
  input?: unknown;
  output?: unknown;
  failure?: FailureInfo;
  /** Set when the run file exists but its spec could not be read as a flow. */
  specError?: string;
}

/** One gate awaiting a decision (`stratum query gates`, `query_gate.ts:168-191`). */
export interface PendingGate {
  runId: string;
  flowName: string;
  stepId: string;
  /**
   * The waiting round's token. The CLI REQUIRES it at resolve time and never re-reads it
   * (`query_gate.ts` parseGate, "S1"), so a stale round is refused instead of silently
   * approving a newer one. Echo it back in ResolveGateRequest unchanged.
   */
  gateToken: string | null;
  onApprove: string | null;
  onRevise: string | null;
  onKill: string | null;
  /** Revisions used so far in this run (`run.rounds`). */
  round: number;
  /** Flow `max_rounds`; null = none declared (a revise then fails the run). */
  maxRounds: number | null;
  /**
   * True when a revise right now would end the run instead of re-running `onRevise`: no
   * route, no flow max_rounds, the flow budget spent, or the gate's own max_rounds spent
   * (`engine.ts` gateResolve preflight). The UI warns before sending it.
   */
  reviseEndsRun: boolean;
  /** `at` of the latest `gate_waiting` event for this step, if any. */
  waitingSince: string | null;
  project?: ProjectRef;
}

export type GateAction = "approve" | "reject" | "revise";

export interface ResolveGateRequest {
  runId: string;
  stepId: string;
  action: GateAction;
  /** Required for revise by the UI; the v1 CLI accepts and drops it (`query_gate.ts` gateCommand). */
  note?: string;
  /** From PendingGate.gateToken. */
  gateToken: string;
}

export type GateResolution =
  | { ok: true; runId: string; stepId: string; outcome: "approve" | "kill" | "revise"; result: string }
  /** `conflict`: the run finished or the gate moved on (CLI exit 2). `error`: anything else. */
  | { ok: false; kind: "conflict" | "error"; code: string; message: string };

export interface DataClient {
  /** All runs, newest first. A run whose file cannot be read is a row too (`displayStatus: "unreadable"`). */
  listRuns(): Promise<RunSummary[]>;
  /** One run, or null when no such run exists. */
  getRun(runId: string): Promise<RunDetail | null>;
  /** Every gate currently awaiting a decision, across runs. */
  listGates(): Promise<PendingGate[]>;
  /** Approve, reject (kill) or revise one waiting gate. Never throws for a refusal; returns ok:false. */
  resolveGate(request: ResolveGateRequest): Promise<GateResolution>;
  /**
   * OPTIONAL live updates for one run. `cb` gets the run's full detail whenever its file
   * changes (and once right after subscribing, so a write between `getRun` and `subscribe`
   * is not lost); `null` means the run file is gone. Returns an unsubscribe function.
   * A host whose client has no `subscribe` (Compose's may not) gets screens that poll instead.
   */
  subscribe?(runId: string, cb: (run: RunDetail | null) => void): () => void;
  /**
   * Builder (STRAT-UI-BUILDER-1): the engine's own `validateSpec()` (`ts/src/ir/validate.ts:348`)
   * on a whole document, in the `stratum_validate` shape. Optional: a host without it shows
   * validation as unavailable.
   */
  validateSpec?(spec: unknown): Promise<SpecValidation>;
  /**
   * Builder: a DRY `stratum_plan` (`engine.plan`, `ts/src/mcp/server.ts:305-312`) in a throwaway
   * state dir with agent dispatch refused. Never starts or saves a run. Optional.
   */
  planFlow?(spec: unknown, input: unknown): Promise<PlanResult>;
  /**
   * Builder (COMP-SUBAPP-STRAT-AUTHOR-1): the specs the host can reopen, by name. The host
   * decides where they live (Compose: `<workspace>/pipelines/<name>.stratum.yaml`) and lists
   * only files its builder wrote. Optional: a host without it offers no Open.
   */
  listSpecs?(): Promise<SavedSpecSummary[]>;
  /**
   * Builder (STRAT-UI-LINKS-1): the spec a run was planned from (the run file's `spec`), so a run can be
   * opened in the builder. Read-only; null when no such run. Optional: a host without it offers no "edit this flow".
   */
  getRunSpec?(runId: string): Promise<unknown | null>;
  /** Builder: one saved spec as the document `onChange` produced, or null when no such name. Optional. */
  readSpec?(name: string): Promise<unknown | null>;
  /**
   * Builder: save a spec under `name`. The host validates it with the engine first and
   * never overwrites a file its builder did not write. Never throws for a refusal; returns
   * ok:false with the host's reason (bad name, not ours, invalid spec). Optional: a host
   * without it shows no Save.
   */
  saveSpec?(name: string, spec: unknown): Promise<SaveSpecResult>;
}

/** One reopenable spec (`listSpecs`). `updatedAt` is ISO-8601. */
export interface SavedSpecSummary {
  name: string;
  updatedAt: string;
}

/**
 * `saveSpec` outcome. `code` is the host's refusal: `BAD_NAME`, `NOT_BUILDER_FILE` (an existing
 * file the builder did not write), `INVALID` (engine validation failed, `errors` set), or another.
 */
export type SaveSpecResult =
  | { ok: true; name: string; created: boolean }
  | { ok: false; code: string; message: string; errors?: SpecValidationError[] };

/** One engine validation error (`ir/validate.ts` ValidationError); `path` is like `flows.<flow>.steps[<i>].gate.on_approve`. */
export interface SpecValidationError {
  code: string;
  path: string;
  message: string;
}

/** `stratum_validate` response shape (`ts/src/mcp/server.ts:300-303`). */
export type SpecValidation = { status: "valid" } | { status: "invalid"; errors: SpecValidationError[] };

/** Dry plan outcome: the engine's first plan response, a spec/input validation refusal, or another error. */
export type PlanResult =
  | { status: "planned"; response: unknown }
  | { status: "invalid"; errors: SpecValidationError[] }
  | { status: "error"; message: string };

/**
 * COMP-SUBAPP-HOST-1: what a host app mounting these screens passes to `<DataClientProvider host>` (Compose's
 * `contracts/subapp-host.schema.json`). Every field is optional; with no host the screens show everything.
 * `RunsList` narrows to `selection.featureCode`.
 */
export interface SubappHost {
  selection?: { featureCode?: string; lane?: string; unit?: string };
  auth?: { mode?: string; credentials?: "data-client" };
  attention?: (source: string, rows: unknown[]) => void;
}
