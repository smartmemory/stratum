import { resolveCodexModel } from "../connectors/codex.js";
import { resolveDevinModel } from "../connectors/devin-model.js";
import { distillTool } from "../distill/runner.js";
import { normalizePeerLabel } from "../connectors/peer-registry.js";
import { linkAbort, teardownDeadline } from "../connectors/cancellation.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { PACKAGE_VERSION as SERVER_VERSION } from "../package-version.js";
import { stat } from "node:fs/promises";
import { cancelBackgroundRun, pollBackgroundRun, runAgent } from "../connectors/index.js";
import { createForegroundRun, killAndReapGroup, leaveForegroundRun, recordForegroundGroup, settleForegroundRun } from "../connectors/foreground_registry.js";
import { procStartTime } from "../connectors/proc_identity.js";
import { assertProtectedRun, readWriteProtection, type WriteProtection } from "../connectors/protected-work.js";
import { AGENT_TYPES, describeAgentTypes } from "../connectors/base.js";
import type { AgentType, CodexSandboxMode, ConnectorEventHandler } from "../connectors/base.js";
import type { CodexApprovalPolicy } from "../config/types.js";
import { CheckpointOperationError, InputValidationError, SpecValidationError, StratumEngine, type AuditTrail, type BgFlowPollResponse, type CommandLeft, type EngineResponse, type FlowPollResponse } from "../engine/engine.js";
import { mcpCaller } from "../engine/caller.js";
import type { Caller } from "../engine/state.js";
import { cancelFlow, EMPTY_AGENTS } from "../engine/flow_cancel.js";
import type { AgentCancelSummary } from "../connectors/foreground_registry.js";
import { createEvaluator } from "../eval/expr.js";
import { createEvaluateRunner } from "../engine/evaluate.js";
import { validateSpec } from "../ir/validate.js";
import { evaluateJudgedViaCodex } from "../judge/codex_judged.js";
import { createFixtureJudge } from "../judge/fixture_judged.js";
import { evaluateJudged } from "../judge/judged.js";
import type { GuardJudge } from "../guard/transition.js";
import type { PolicyBundle } from "../policy/types.js";
import { compileSpeckit, SpeckitCompileError } from "../speckit/compiler.js";
import { assertEvent, assertShape, assertToolRequest, assertToolResponse, mcpSurface, validateShape, type OneOfShape, type Shape } from "./contracts.js";

export interface McpDependencies {
  engine?: Pick<StratumEngine, "plan" | "stepDone" | "usageReport" | "commit" | "revert" | "resume" | "retryPreview" | "audit" | "gateResolve" | "flowPoll" | "flowRunBg" | "flowBgPoll" | "flowCancelBg" | "flowCancel" | "admitFlowAgent">;
  runAgent?: typeof runAgent;
  pollBackgroundRun?: typeof pollBackgroundRun;
  cancelBackgroundRun?: typeof cancelBackgroundRun;
  /** Isolated-test seam for LLM-tier guard predicates. */
  guardJudge?: GuardJudge | null;
  /**
   * Interval between notifications/progress heartbeats while a tool call
   * executes, for requests that carry a progressToken. Keeps clients using
   * resetTimeoutOnProgress alive through agent runs longer than one timeout
   * window (python-server parity: ctx.report_progress).
   */
  heartbeatMs?: number;
  cancellationTimeoutMs?: number;
  /** Root of the foreground agent registry (R1-9). Without it every test would write to the
   *  developer's real `~/.stratum` and two dispatchers could not be isolated from each other. */
  foregroundRegistryRoot?: string;
  /** State root for the DEFAULT engine only (R2-8): it names where `admitFlowAgent` reads the
   *  run record. An injected engine already carries its own root. */
  flowStateRoot?: string;
}

export type ToolName =
  | "stratum_distill"
  | "stratum_validate" | "stratum_compile_speckit" | "stratum_plan" | "stratum_step_done" | "stratum_usage_report" | "stratum_resume" | "stratum_retry_preview" | "stratum_audit"
  | "stratum_commit" | "stratum_revert"
  | "stratum_gate_resolve" | "stratum_flow_poll" | "stratum_flow_run_bg" | "stratum_flow_bg_poll" | "stratum_flow_cancel_bg" | "stratum_flow_cancel"
  | "stratum_agent_run" | "stratum_agent_poll" | "stratum_cancel_agent_run"
  | "stratum_guard_register" | "stratum_guard_transition" | "stratum_guard_override" | "stratum_guard_migrate" | "stratum_guard_upgrade" | "stratum_guard_apply_upgrade" | "stratum_guard_history";

interface ToolCallContext { onAgentEvent?: ConnectorEventHandler; signal?: AbortSignal }

export interface ToolDispatcher {
  call(tool: ToolName, request: Record<string, unknown>, context?: ToolCallContext): Promise<Record<string, unknown>>;
}

/**
 * Judged-ensure backend: explicit via STRATUM_JUDGE_BACKEND, otherwise keyed
 * to the environment — the OpenAI-API judge can never succeed without
 * OPENAI_API_KEY, so a keyless host routes through the codex connector
 * (OAuth), matching the Python judge kernel. Tests can explicitly select the
 * guarded fixture backend; unknown values fail loudly.
 */
export function judgeBackend(env: NodeJS.ProcessEnv = process.env): "openai" | "codex" | "fixture" {
  const explicit = env.STRATUM_JUDGE_BACKEND;
  if (explicit === "openai" || explicit === "codex") return explicit;
  if (explicit === "fixture") {
    if (env.NODE_ENV !== "test") throw new Error('STRATUM_JUDGE_BACKEND="fixture" is only allowed when NODE_ENV="test"');
    return explicit;
  }
  if (explicit !== undefined) throw new Error(`STRATUM_JUDGE_BACKEND must be "openai", "codex", or "fixture", got ${JSON.stringify(explicit)}`);
  return env.OPENAI_API_KEY ? "openai" : "codex";
}

function defaultEngine(stateRoot?: string, caller?: () => Caller | undefined): StratumEngine {
  const backend = judgeBackend();
  const judge = backend === "openai"
    ? (predicate: Parameters<typeof evaluateJudged>[0], context: Parameters<typeof evaluateJudged>[1]) => evaluateJudged(predicate, context)
    : backend === "codex"
      ? (predicate: Parameters<typeof evaluateJudged>[0], context: Parameters<typeof evaluateJudged>[1], options?: { workspaceRoot?: string }) =>
        evaluateJudgedViaCodex(predicate, context, options?.workspaceRoot !== undefined ? { cwd: options.workspaceRoot } : {})
      : createFixtureJudge();
  const resolvedRoot = stateRoot ?? process.env.STRATUM_STATE_ROOT;
  return new StratumEngine({
    ...(resolvedRoot ? { stateRoot: resolvedRoot } : {}),
    evaluator: createEvaluator(),
    judge,
    judgeNeedsProject: backend === "codex",
    evaluateRunner: createEvaluateRunner(),
    caller: caller ?? (() => mcpCaller(undefined)),
  });
}

/** Every structured MCP error goes through the registry: an envelope the
 * contract does not declare (or whose payload drifts from the declaration)
 * fails here rather than reaching a client as an undeclared shape. */
async function registryError(envelope: string, errorCode: ErrorCode, message: string, data: Record<string, unknown>): Promise<McpError> {
  const declaration = (await mcpSurface()).errors[envelope];
  if (!declaration) throw new Error(`MCP error registry is missing ${envelope}`);
  assertShape(data, declaration.data, `errors.${envelope}.data`);
  return new McpError(errorCode, message, data);
}

/** Rejects a request field before the contract check can run — the cancellation
 * bookkeeping below must be in place before any awaited contract I/O, so these
 * few fields are validated by hand and reported in the declared shape. */
/** The admission refusals from `engine.admitFlowAgent` (R3-7), mapped onto their declared
 *  envelopes. Both the pre-spawn and the post-stamp check report through here, so a refusal
 *  reaches the client as a contract error rather than a generic provider failure.
 *
 *  `status` is optional because the engine's admission error carries no status field: the run
 *  may be terminal, cancelled, missing or unreadable, and fabricating a value here would be
 *  exactly the hardcoded status R1-5 forbids. */
async function admissionError(error: unknown, runId: string): Promise<McpError> {
  if (isStepAtWork(error)) return stepAtWorkError(error);
  const code = (error as { code?: unknown } | undefined)?.code;
  const envelope = code === "FLOW_ADMISSION_FAILED" ? "flow_admission_failed" : "flow_not_running";
  const detail = error instanceof Error ? error.message : String(error);
  return registryError(envelope, ErrorCode.InvalidRequest, detail, { code: envelope, runId });
}

type StepAtWork = Error & { code: "STEP_AT_WORK"; runId: string; stepId?: string; pid: number };

function isStepAtWork(error: unknown): error is StepAtWork {
  return error instanceof Error && "code" in error && error.code === "STEP_AT_WORK";
}

/** The engine's one refusal to start a step beside its earlier agent or command, whichever tool handed it out. */
function stepAtWorkError({ message, code, runId, stepId, pid }: StepAtWork): Promise<McpError> {
  return registryError("step_at_work", ErrorCode.InvalidRequest, message, { code, runId, ...(stepId !== undefined ? { stepId } : {}), pid });
}

const withFact = (writeProtection: WriteProtection | undefined) => writeProtection === undefined ? {} : { writeProtection };

/** Known before the run ends, for a cancel that gives up waiting for it. A run that is not
 *  going to start is refused by its own check, with the reason. */
function expectedProtection({ agent, cwd }: Record<string, unknown>): WriteProtection | undefined {
  if (agent !== "devin" || typeof cwd !== "string") return undefined;
  try { return assertProtectedRun({ agent, cwd, env: process.env })?.writeProtection; } catch { return undefined; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inputValidationError(path: string, message: string): Promise<McpError> {
  return registryError("input_validation_failed", ErrorCode.InvalidParams, message, {
    code: "input_validation_failed",
    errors: [{ code: "input_validation_failed", path, message }],
  });
}

export function createToolDispatcher(dependencies: McpDependencies = {}): ToolDispatcher {
  const engine = dependencies.engine ?? defaultEngine(dependencies.flowStateRoot);
  const registryOptions = { ...(dependencies.foregroundRegistryRoot !== undefined ? { registryRoot: dependencies.foregroundRegistryRoot } : {}) };
  // Captured once per dispatcher: `serverProcStartTime` is what lets a sweeping canceller tell
  // a departed server from a recycled pid (R3-6). A failure to read it leaves the field absent,
  // and an entry without it is simply never eligible for the dead-owner exception.
  const selfStartTime: Promise<string | undefined> = procStartTime(process.pid).catch(() => undefined);
  const agentRun = dependencies.runAgent ?? runAgent;
  const agentPoll = dependencies.pollBackgroundRun ?? pollBackgroundRun;
  const agentCancel = dependencies.cancelBackgroundRun ?? cancelBackgroundRun;
  // Register before contract I/O: an immediate cancellation cannot overtake startup.
  // UUIDs cannot collide with durable background IDs.
  const foreground = new Map<string, { controller: AbortController; settled: Promise<void>; writeProtection: WriteProtection | undefined }>();
  // Keyed by cancellationId, holding the flow run id. It exists only so the same-process fast
  // path can select controllers by flow; the durable registry remains the authority.
  const foregroundFlows = new Map<string, string>();
  const completed = new Map<string, { outcome: "already_complete" | "already_error" | "cancelled" | Error; writeProtection: WriteProtection | undefined }>();
  /** What a cancel says about a foreground run that is over. */
  const cancelAnswer = (runId: string, status?: "cancelled"): Record<string, unknown> => {
    const ended = completed.get(runId);
    if (ended?.outcome instanceof Error) throw ended.outcome;
    return { status: status ?? ended?.outcome, runId, ...withFact(ended?.writeProtection) };
  };
  return {
    async call(tool, request, context = {}) {
      // This request has one required string field. Check that exact shape before
      // acting synchronously, otherwise contract loading can let startup overtake
      // an already-received cancellation. Full contract validation still follows.
      if (tool === "stratum_cancel_agent_run" && typeof request.runId === "string"
        && Object.keys(request).length === 1) {
        foreground.get(request.runId)?.controller.abort(new Error("Foreground agent run cancelled"));
      }
      let cancellationId: string | undefined;
      let registryId: string | undefined;
      let flowRunId: string | undefined;
      // Serialises the per-run meta.json read-modify-write: two spawns cannot interleave.
      let registryWrites: Promise<void> = Promise.resolve();
      // The FIRST registry failure, kept so the tool reports the real cause. Aborting the
      // controller makes the connector reject too, and that downstream "cancelled" would
      // otherwise reach the client instead of the refusal that caused it.
      let registryFailure: unknown;
      let controller: AbortController | undefined;
      let settle: (() => void) | undefined;
      let unlink: (() => void) | undefined;
      let succeeded = false;
      let teardownFailure: Error | undefined;
      // Set once the run, or the failure of the run, said that nothing protected the project.
      let writeProtection: WriteProtection | undefined;
      try {
        const agent = request.agent;
        if (tool === "stratum_agent_run"
          && (typeof agent !== "string" || !(AGENT_TYPES as readonly string[]).includes(agent))) {
          throw await inputValidationError("agent", `Unknown agent ${JSON.stringify(agent)}; expected ${describeAgentTypes()}`);
        }
        if (tool === "stratum_agent_run") {
          // Model/effort are validated at the MCP boundary for every
          // sandbox-capable agent (D6: same three layers codex has).
          const validAgent = agent as AgentType;
          switch (validAgent) {
            case "codex":
            case "devin": {
              const resolveModel = validAgent === "codex" ? resolveCodexModel : resolveDevinModel;
              try { resolveModel(optionalString(request, "model"), optionalString(request, "effort")); }
              catch (error) {
                throw await inputValidationError("model", error instanceof Error ? error.message : String(error));
              }
              break;
            }
            case "claude":
              break;
            default: {
              const exhaustive: never = validAgent;
              throw new Error(`Unknown agent ${JSON.stringify(exhaustive)}; expected ${describeAgentTypes()}`);
            }
          }
        }
        if (tool === "stratum_agent_run" && request.peerLabel !== undefined) {
          if (request.background !== true) throw await inputValidationError("peerLabel", "peerLabel is background-only");
          try { normalizePeerLabel(request.peerLabel); }
          catch (error) { throw await inputValidationError("peerLabel", String(error)); }
        }
        if (tool === "stratum_agent_run" && request.flow !== undefined && request.cancellationId === undefined) {
          // Hand-validated here for the same reason the cancellationId checks are: the
          // bookkeeping must be in place before any awaited contract I/O. The SHAPE of `flow`
          // is still validated by assertToolRequest.
          throw await inputValidationError("flow", "flow requires a cancellationId: without a process group there is nothing to cancel");
        }
        if (tool === "stratum_agent_run" && request.cancellationId !== undefined) {
          if (typeof request.cancellationId !== "string"
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.cancellationId)) {
            throw await inputValidationError("cancellationId", "cancellationId must be a UUID");
          }
          cancellationId = request.cancellationId;
          if (request.background === true) throw await inputValidationError("background", "cancellationId is only supported for foreground runs");
          if (foreground.has(cancellationId) || completed.has(cancellationId)) throw await inputValidationError("cancellationId", "cancellationId has already been used");
          controller = new AbortController();
          const settled = new Promise<void>((resolve) => { settle = resolve; });
          foreground.set(cancellationId, { controller, settled, writeProtection: expectedProtection(request) });
          unlink = linkAbort(context.signal, controller);
          if (isRecord(request.flow)) {
            const flow = {
              runId: string(request.flow, "runId"),
              ...(typeof request.flow.stepId === "string" ? { stepId: request.flow.stepId } : {}),
              ...(typeof request.flow.itemIndex === "number" ? { itemIndex: request.flow.itemIndex } : {}),
            };
            flowRunId = flow.runId;
            foregroundFlows.set(cancellationId, flow.runId);
            const serverStartTime = await selfStartTime;
            // Throws on failure — a run whose record could not be written is an agent nobody
            // can cancel, the same hazard background.ts:191-196 refuses to accept.
            registryId = await createForegroundRun({
              foreground: true,
              state: "starting",
              agent: agent as AgentType,
              cancellationId,
              serverPid: process.pid,
              ...(serverStartTime !== undefined ? { serverProcStartTime: serverStartTime } : {}),
              flow,
              cwd: string(request, "cwd"),
              ...(typeof request.model === "string" ? { model: request.model } : {}),
              createdAt: new Date().toISOString(),
              groups: [],
            }, registryOptions);
            // R1-3 check 1: the flow may have been cancelled while this request was in
            // flight. Refuse BEFORE spawning anything.
            try {
              await engine.admitFlowAgent(flow.runId, { ...registryOptions, step: { ...(flow.stepId !== undefined ? { stepId: flow.stepId } : {}), ...(flow.itemIndex !== undefined ? { itemIndex: flow.itemIndex } : {}) } });
            } catch (error) {
              await settleForegroundRun(registryId, registryOptions).catch(() => undefined);
              throw await admissionError(error, flow.runId);
            }
          }
        }
        await assertToolRequest(tool, request);
        let response: Record<string, unknown>;
        switch (tool) {
        case "stratum_distill": {
          response = await distillTool(request);
          break;
        }
        case "stratum_compile_speckit": {
          const tasksDir = string(request, "tasks_dir");
          const flowName = optionalString(request, "flow_name") ?? "tasks";
          try {
            if (!(await stat(tasksDir)).isDirectory()) {
              response = { status: "error", error_type: "directory_not_found", message: `tasks_dir '${tasksDir}' is not a directory` };
              break;
            }
          } catch {
            response = { status: "error", error_type: "directory_not_found", message: `tasks_dir '${tasksDir}' is not a directory` };
            break;
          }
          try {
            const compiled = await compileSpeckit(tasksDir, flowName);
            response = { status: "ok", yaml: compiled.yaml, flow_name: compiled.flowName, steps: compiled.steps };
          } catch (error) {
            response = speckitErrorEnvelope(error);
          }
          break;
        }
        case "stratum_validate": {
          const validation = validateSpec(request.spec);
          response = validation.ok ? { status: "valid" } : { status: "invalid", errors: validation.errors };
          break;
        }
        case "stratum_plan": {
          const policyStepSelector = optionalString(request, "policy_step_selector");
          response = await engine.plan(request.spec, request.input, {
            ...option(request, "workspaceRoot"),
            // An empty home is kept too: it is a home that cannot be used, not a run without one.
            ...(typeof request.learnHome === "string" ? { learnHome: request.learnHome } : {}),
            ...(request.policy_bundle !== undefined ? { policyBundle: record(request, "policy_bundle") as unknown as PolicyBundle } : {}),
            ...(policyStepSelector !== undefined ? { policyStepSelector } : {}),
          });
          break;
        }
        case "stratum_step_done": response = await engine.stepDone(string(request, "runId"), string(request, "stepId"), record(request, "result"), string(request, "dispatchToken")); break;
        case "stratum_usage_report": response = await engine.usageReport(string(request, "runId"), record(request, "receipt")); break;
        case "stratum_commit": response = { ...await engine.commit(string(request, "flow_id"), string(request, "label")) }; break;
        case "stratum_revert": response = await engine.revert(string(request, "flow_id"), string(request, "label")); break;
        case "stratum_resume": response = await engine.resume(string(request, "runId"), registryOptions); break;
        case "stratum_retry_preview": response = {
          ...await engine.retryPreview({
            ...(typeof request.runId === "string" ? { runId: request.runId } : {}),
            spec: request.spec, input: request.input, ...option(request, "workspaceRoot"),
            ...(request.startOver === true ? { startOver: true } : {}),
          }, registryOptions),
        }; break;
        case "stratum_audit": response = auditResponse(await engine.audit(string(request, "runId"))); break;
        case "stratum_gate_resolve": response = await engine.gateResolve(string(request, "runId"), string(request, "stepId"), string(request, "decision") as "approve" | "revise" | "kill", string(request, "gateToken"), optionalString(request, "user_id"), optionalString(request, "note")); break;
        case "stratum_flow_poll": response = flowPollResponse(await engine.flowPoll(string(request, "runId"), optionalNumber(request, "cursor"))); break;
        case "stratum_flow_run_bg": response = await engine.flowRunBg(request.spec, request.input, option(request, "workspaceRoot")); break;
        case "stratum_flow_bg_poll": response = bgFlowPollResponse(await engine.flowBgPoll(string(request, "runId"), optionalNumber(request, "cursor"))); break;
        case "stratum_flow_cancel_bg": response = await engine.flowCancelBg(string(request, "runId")); break;
        case "stratum_flow_cancel": {
          // R1-4: the dispatcher orchestrates NOTHING. It supplies the one capability the CLI
          // cannot have — aborting controllers this process holds — and cancelFlow runs it in
          // the right place. Any phase written here instead would be a phase `stratum flow
          // cancel` silently lacks.
          const ack = await cancelFlow(engine, string(request, "runId"), {
            // R2-5: abort, then AWAIT each run's own `settled` promise — the one the finally
            // resolves. Aborting only starts teardown; returning before it finishes makes the
            // reap pass race the teardown this call began.
            abortLocal: async (flowRunId, remainingMs) => {
              const settling: Promise<void>[] = [];
              for (const [id, entry] of foreground) {
                if (foregroundFlows.get(id) !== flowRunId) continue;
                entry.controller.abort(new Error("Flow cancelled"));
                settling.push(entry.settled);
              }
              if (settling.length === 0) return;
              // R3-5: the budget is what cancelFlow has left, not a fresh 15s of its own.
              await teardownDeadline(Promise.all(settling).then(() => undefined), remainingMs,
                "Foreground connector teardown did not settle");
            },
            ...(dependencies.cancellationTimeoutMs !== undefined ? { timeoutMs: dependencies.cancellationTimeoutMs } : {}),
            ...(dependencies.foregroundRegistryRoot !== undefined ? { registryRoot: dependencies.foregroundRegistryRoot } : {}),
          });
          // `settledByThisCall` is engine-internal bookkeeping and is not on the wire; the
          // default-deny response check would reject it.
          const { settledByThisCall: _settledByThisCall, ...wire } = ack;
          response = { ...wire };
          break;
        }
        case "stratum_agent_run": {
          const model = optionalString(request, "model");
          const sandboxMode = optionalString(request, "sandboxMode");
          const approvalPolicy = optionalString(request, "approvalPolicy");
          // assertToolRequest (line 72) has already validated allowedTools/disallowedTools
          // element types via {"$array":"string"} in the contract — optionalArray() is safe.
          // Check Array.isArray() first to distinguish "not provided" from "provided as []".
          const allowedTools = Array.isArray(request.allowedTools)
            ? optionalArray(request, "allowedTools")
            : undefined;
          const disallowedTools = Array.isArray(request.disallowedTools)
            ? optionalArray(request, "disallowedTools")
            : undefined;
          const executed = await agentRun({
            agent: agent as AgentType,
            ...(cancellationId !== undefined ? { ownProcessGroup: true } : {}),
            ...(registryId !== undefined ? {
              onSpawn: (pid: number) => {
                // R2-6: attach the rejection handler to THIS link immediately. A promise
                // chained but not observed until the finally would let the successful agent
                // result be returned first, and the caller would never learn the group was
                // unrecorded — an uncancellable orphan reported as success.
                registryWrites = registryWrites.then(async () => {
                  const recorded = await recordForegroundGroup(registryId!, pid, registryOptions);
                  // The registry omits positively exited children (no procStartTime) and
                  // throws for a live or opaque pid without identity. An omitted child has
                  // nothing left to kill — but the admission check below still applies: a
                  // fast agent on a flow cancelled meanwhile must not report success.
                  // R1-3 check 2: the cancel may have swept between the pre-spawn check and
                  // this pid landing. If so this group is ours to kill, right now.
                  try {
                    await engine.admitFlowAgent(flowRunId!);
                  } catch (error) {
                    // R3-8: the recorded identity is REQUIRED to signal a group. It was just
                    // written above, so pass it explicitly rather than re-reading the file.
                    if (recorded.procStartTime !== undefined) {
                      await killAndReapGroup(pid, { startTime: recorded.procStartTime });
                    }
                    throw await admissionError(error, flowRunId!);
                  }
                }).catch(async (error: unknown) => {
                  // Any failure in this link — write, start-time capture, or the cancel check
                  // — kills the child and fails the call. It aborts the controller too, so the
                  // agent run itself unwinds rather than completing into a rejected chain.
                  // With no recorded identity there is no group kill at all (invariant 15b);
                  // the controller is then the only honest handle on the child.
                  registryFailure ??= error;
                  controller?.abort(error instanceof Error ? error : new Error(String(error)));
                  await killAndReapGroup(pid, registryOptions).catch(() => undefined);
                  await leaveForegroundRun(registryId!, registryOptions).catch(() => undefined);
                  throw error;
                });
                // Mark the rejection observed without consuming it: the awaits below still see
                // a rejected promise, but Node does not report it as unhandled in the window
                // before they run.
                void registryWrites.catch(() => undefined);
              },
            } : {}),
            ...(request.peerLabel !== undefined ? {peerLabel: normalizePeerLabel(request.peerLabel)!} : {}),
            prompt: string(request, "prompt"),
            cwd: string(request, "cwd"),
            // Presence-based forwarding, NOT truthiness: sandboxMode:"" must reach
            // runner/background discriminant validation and be rejected there — a
            // truthy check silently drops it and the run falls back to the default
            // (workspace-write for claude bg), bypassing the caller's intent.
            ...(model !== undefined ? { model } : {}),
            ...(sandboxMode !== undefined ? { sandboxMode: sandboxMode as CodexSandboxMode } : {}),
            ...(typeof request.networkAccess === "boolean" ? { networkAccess: request.networkAccess } : {}),
            ...(Array.isArray(request.writableRoots) ? { writableRoots: optionalArray(request, "writableRoots") } : {}),
            ...(approvalPolicy !== undefined ? { approvalPolicy: approvalPolicy as CodexApprovalPolicy } : {}),
            ...(typeof request.background === "boolean" ? { background: request.background } : {}),
            ...(allowedTools !== undefined ? { allowedTools } : {}),
            ...(disallowedTools !== undefined ? { disallowedTools } : {}),
            ...(context.onAgentEvent !== undefined ? { onEvent: context.onAgentEvent } : {}),
            ...((controller?.signal ?? context.signal) !== undefined ? { signal: (controller?.signal ?? context.signal)! } : {}),
            ...(request.thinking !== undefined ? { thinking: record(request, "thinking") } : {}),
            ...(request.effort !== undefined ? { effort: string(request, "effort") } : {}),
            // Presence-based, like sandboxMode: isolated:false or an empty systemPrompt must
            // reach validateClaudeIsolation and be judged there, not be dropped here.
            ...(request.isolated !== undefined ? { isolated: request.isolated as boolean } : {}),
            ...(request.systemPrompt !== undefined ? { systemPrompt: string(request, "systemPrompt") } : {}),
          });
          writeProtection = readWriteProtection((executed as { writeProtection?: unknown }).writeProtection);
          unlink?.(); // Provider finished; a late disconnect cannot cancel a completed run.
          // R3-8: the registry must be durable BEFORE this run counts as successful. A
          // rejection here propagates as the tool's error, which is the honest outcome: the
          // agent ran, but nobody could have cancelled it.
          await registryWrites;
          succeeded = true;
          response = "status" in executed ? { ...executed } : { status: "complete", ...executed };
          if (response.status === "bg_started") {
            const poll = `stratum_agent_poll(${JSON.stringify({ runId: response.runId })})`;
            response.completionInstructions = typeof response.peerName === "string"
              ? `Completion is not automatically reported. In Claude Code, immediately call SendMessage(${JSON.stringify({ to: response.peerName, notify_when_idle: true })}); omit the message field entirely (no empty string or placeholder text). If text is sent to an exec-strategy run, Claude Code may report it refused; the subscription still stands, so wait for the idle notice. Then call ${poll} to retrieve the report. If subscription fails or SendMessage is unavailable, poll until complete or error. Registration may still be starting; a running poll can be followed by another subscription attempt. The peer remains available for only 15 seconds after completion by default.`
              : `No completion notification is registered. Call ${poll} and keep polling while status is running; retrieve the report on complete or handle error/not_found. Do not wait for an automatic completion message.`;
          }
          break;
        }
        case "stratum_agent_poll": response = await agentPoll(string(request, "runId")); break;
        case "stratum_cancel_agent_run": {
          const runId = string(request, "runId");
          const running = foreground.get(runId);
          if (running) {
            writeProtection = running.writeProtection;
            running.controller.abort(new Error("Foreground agent run cancelled"));
            // Acknowledge only after the connector has finished teardown.
            await teardownDeadline(running.settled, dependencies.cancellationTimeoutMs ?? Number(process.env.STRATUM_CANCEL_TIMEOUT_MS ?? 15000), "Foreground connector teardown did not settle");
            response = cancelAnswer(runId, "cancelled");
          } else if (completed.has(runId)) response = cancelAnswer(runId);
          else response = await agentCancel(runId);
          break;
        }
        case "stratum_guard_register": {
          const { registerGuard } = await import("../guard/transition.js");
          response = await registerGuard(string(request, "resource_id"), record(request, "graph") as Record<string, string[]>, record(request, "edge_predicates") as Record<string, Array<Record<string, unknown>>>, string(request, "initial"), optionalArray(request, "terminal"), optionalRecord(request, "stakes"), optionalString(request, "workspace_root") ?? null, request.policy_bundle !== undefined ? record(request, "policy_bundle") as unknown as PolicyBundle : undefined);
          break;
        }
        case "stratum_guard_transition": {
          const { guardTransition } = await import("../guard/transition.js");
          const runId = optionalString(request, "run_id");
          response = await guardTransition(string(request, "resource_id"), string(request, "from_state"), string(request, "to_state"), {
            artifacts: record(request, "artifacts") as Record<string, string>, modifiedFiles: optionalArray(request, "modified_files"), idempotencyKey: optionalString(request, "idempotency_key") ?? null, resolvedBy: optionalString(request, "resolved_by") ?? "agent",
            ...(runId !== undefined ? { runId } : {}),
            ...(dependencies.guardJudge !== undefined ? { judge: dependencies.guardJudge } : {}),
          });
          break;
        }
        case "stratum_guard_override": {
          const { guardOverride } = await import("../guard/transition.js");
          response = await guardOverride(string(request, "resource_id"), string(request, "from_state"), string(request, "to_state"), string(request, "authorization"), string(request, "rationale"), optionalString(request, "resolved_by") ?? "human", optionalString(request, "user_id"), optionalString(request, "run_id"));
          break;
        }
        case "stratum_guard_migrate": {
          const { guardMigrate } = await import("../guard/transition.js");
          response = await guardMigrate(string(request, "resource_id"), record(request, "new_graph") as Record<string, string[]>, record(request, "new_edge_predicates") as Record<string, Array<Record<string, unknown>>>, string(request, "authorization"), string(request, "rationale"), optionalArray(request, "new_terminal"), optionalRecord(request, "new_stakes"));
          break;
        }
        case "stratum_guard_upgrade": {
          const { guardUpgrade } = await import("../guard/transition.js");
          response = await guardUpgrade(string(request, "resource_id"), record(request, "new_graph") as Record<string, string[]>, record(request, "new_edge_predicates") as Record<string, Array<Record<string, unknown>>>, string(request, "rationale"), optionalArray(request, "new_terminal"), optionalRecord(request, "new_stakes"));
          break;
        }
        case "stratum_guard_apply_upgrade": {
          const { guardApplyUpgrade } = await import("../guard/transition.js");
          response = await guardApplyUpgrade(string(request, "resource_id"), string(request, "descriptor_id"));
          break;
        }
        case "stratum_guard_history": {
          const { guardHistory } = await import("../guard/transition.js");
          response = guardHistory(string(request, "resource_id"));
          break;
        }
      }
        if ((tool === "stratum_audit" || tool === "stratum_flow_poll" || tool === "stratum_flow_bg_poll") && Array.isArray(response.events)) {
          for (const event of response.events) await assertEvent(event);
        }
        await assertToolResponse(tool, response);
        succeeded = true;
        return response;
      } catch (error) {
        writeProtection = readWriteProtection((error as { writeProtection?: unknown } | null)?.writeProtection) ?? writeProtection;
        if (error instanceof Error && "code" in error
          && ["CANCELLATION_TEARDOWN_TIMEOUT", "CANCELLATION_UNCONFIRMED"].includes(String(error.code))) {
          teardownFailure = error;
        }
        if (error instanceof SpecValidationError) {
          const code = tool === "stratum_flow_run_bg"
            && error.errors.some((entry) => entry.code === "consumer_dispatch_bg_unsupported")
            ? "consumer_dispatch_bg_unsupported" : error instanceof InputValidationError ? "input_validation_failed" : "spec_validation_failed";
          throw await registryError(code, ErrorCode.InvalidParams, error.message, { code, errors: error.errors });
        }
        if (isStepAtWork(error)) throw await stepAtWorkError(error);
        if ((tool === "stratum_commit" || tool === "stratum_revert") && error instanceof CheckpointOperationError) {
          const response = checkpointErrorEnvelope(error);
          await assertToolResponse(tool, response);
          return response;
        }
        if (tool === "stratum_flow_cancel" && error instanceof Error && "code" in error
          && ["CANCELLATION_TEARDOWN_TIMEOUT", "CANCELLATION_UNCONFIRMED"].includes(String(error.code))) {
          const failure = error as Error & { status?: string; flowSettled?: boolean; reason?: string; holderPid?: number; commands?: CommandLeft[]; agents?: AgentCancelSummary };
          // R1-5: report the ENGINE'S status and the flow-side fact separately. A hardcoded
          // "cancelled" here would claim a terminal state the run may not have — and a
          // consumer that reads the code as "the cancel failed" will retry into a settled run.
          throw await registryError("flow_cancel_unacknowledged", ErrorCode.InternalError, error.message, {
            code: String(error.code),
            runId: string(request, "runId"),
            status: failure.status ?? "running",
            flowSettled: failure.flowSettled ?? false,
            ...(failure.reason !== undefined ? { reason: failure.reason } : {}),
            ...(failure.holderPid !== undefined ? { holderPid: failure.holderPid } : {}),
            ...(failure.commands !== undefined ? { commands: failure.commands } : {}),
            // F8: the ONE summary literal, shared with cancelFlow. A hand-written copy here
            // drifted from the contract the moment `gone` and `unreaped` were added, and the
            // shape check below then rejected the very envelope this branch exists to send.
            agents: failure.agents ?? { ...EMPTY_AGENTS },
          });
        }
        // A registry refusal is the cause; the connector's abort is its consequence (R3-8).
        if (registryFailure !== undefined && writeProtection === undefined) throw registryFailure;
        const cause = registryFailure ?? error;
        if (tool === "stratum_agent_run" || tool === "stratum_cancel_agent_run") {
          // An McpError already carries a declared code and payload — rewrapping it
          // as agent_run_failed would replace a precise contract error (a rejected
          // request field, an undeclared response) with a generic provider failure.
          if (cause instanceof McpError) {
            if (isRecord(cause.data)) Object.assign(cause.data, withFact(writeProtection));
            throw cause;
          }
          const failure = cause as Error & { code?: string; usage?: unknown; split?: unknown; usdSource?: unknown; stderr?: string };
          // The envelope is always agent_run_failed; `code` names the specific
          // connector failure (CANCELLATION_TEARDOWN_TIMEOUT and friends) when it has one.
          const data = { code: failure.code ?? "agent_run_failed", ...Object.fromEntries(
            ["usage", "split", "usdSource", "stderr", "telemetry", "sandboxAudit"].filter(key => key in Object(failure)).map(key => [key, (failure as unknown as Record<string, unknown>)[key]])), ...withFact(writeProtection) };
          throw await registryError("agent_run_failed", ErrorCode.InternalError, failure.message ?? String(cause), data);
        }
        // A poll that broke says nothing about the end of the run, so it gets no agent_run_failed.
        if (tool === "stratum_agent_poll" && writeProtection !== undefined) throw Object.assign(error as Error, { data: { writeProtection } });
        if (!tool.startsWith("stratum_guard_")) throw error;
        const response = guardErrorEnvelope(error);
        await assertToolResponse(tool, response);
        return response;
      } finally {
        unlink?.();
        if (registryId !== undefined) {
          // Not swallowed (R1-3, R2-6): a rejected group write already aborted the controller
          // and killed its child in its own handler, and the try body awaits this chain before
          // returning success — so reaching here means either success or an error already on
          // its way to the client. Ordered BEFORE settle?.() so a cancel awaiting
          // `running.settled` cannot observe an unsettled record after the acknowledgement.
          await registryWrites.catch(() => undefined);
          // The one place a swallow is right: the run is over, and a failure to stamp costs
          // only a stale entry, which the sweep reports as unreachable once the pid is gone.
          // An agent that could not be stopped keeps its entry open as long as it lives.
          await (teardownFailure ?? registryFailure ? leaveForegroundRun : settleForegroundRun)(registryId, registryOptions).catch(() => undefined);
        }
        if (cancellationId !== undefined && controller) {
          completed.set(cancellationId, { writeProtection, outcome: teardownFailure ?? (succeeded ? "already_complete" : controller.signal.aborted ? "cancelled" : "already_error") });
          foreground.delete(cancellationId);
          foregroundFlows.delete(cancellationId);
          if (completed.size > 1024) completed.delete(completed.keys().next().value!);
          settle?.();
        }
      }
    },
  };
}

export async function createMcpServer(dependencies: McpDependencies = {}): Promise<Server> {
  const dispatcher = createToolDispatcher(dependencies);
  const surface = await mcpSurface();
  const server = new Server({ name: "stratum-mcp", version: SERVER_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(surface.tools).map(([name, definition]) => ({
      name,
      description: definition.description ?? `Stratum ${name.slice("stratum_".length)}`,
      inputSchema: withNotes(jsonSchema(definition.request), definition.request_notes),
    })),
  }));
  const heartbeatMs = dependencies.heartbeatMs ?? 15_000;
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const progressToken = request.params._meta?.progressToken;
    let progressSeq = 0;
    const sendProgress = async (message?: string): Promise<void> => {
      if (progressToken === undefined) return;
      progressSeq += 1;
      try {
        await extra.sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress: progressSeq, ...(message !== undefined ? { message } : {}) },
        });
      } catch { /* transport gone — the call itself will surface the failure */ }
    };
    let heartbeat: NodeJS.Timeout | undefined;
    if (progressToken !== undefined) {
      heartbeat = setInterval(() => {
        void sendProgress();
      }, heartbeatMs);
      heartbeat.unref?.();
    }
    try {
      let context: ToolCallContext = { signal: extra.signal };
      if (request.params.name === "stratum_agent_run" && progressToken !== undefined) {
        // No flow_id: an agent run has no flow, and a server-invented UUID cannot
        // match any consumer's correlation id — compose dropped EVERY agent event
        // as "misrouted" while it was stamped (2026-08-30 census). Progress
        // notifications are already scoped to this call by progressToken; the
        // consumer stamps its own correlation id on an absent flow_id.
        let eventSeq = 0;
        context = {
          signal: extra.signal,
          onAgentEvent: async (event) => {
            const message = JSON.stringify({
              // 0.2.8: flow_id is OPTIONAL on `_agent_run` envelopes (call-local).
              schema_version: "0.2.8",
              step_id: "_agent_run",
              seq: eventSeq,
              ts: new Date().toISOString(),
              kind: event.kind,
              // Agent connector events are call-local; stamp the same step
              // identity in usage metadata required by the BuildStreamEvent contract.
              metadata: event.kind === "step_usage"
                ? { ...event.metadata, stepId: "_agent_run" }
                : event.metadata,
              reply_required: false,
            });
            eventSeq += 1;
            await sendProgress(message);
          },
        };
      }
      const payload = await dispatcher.call(request.params.name as ToolName, request.params.arguments ?? {}, context);
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
    } finally {
      if (heartbeat !== undefined) clearInterval(heartbeat);
    }
  });
  return server;
}

export async function serveStdio(): Promise<void> {
  // The client says its name when it connects, after the engine is built: ask for it at every call.
  let server: Server | undefined;
  const engine = defaultEngine(undefined, () => mcpCaller(server?.getClientVersion()));
  await engine.rehydrateBgFlows();
  server = await createMcpServer({ engine });
  await server.connect(new StdioServerTransport());
}

function auditResponse(audit: AuditTrail): Record<string, unknown> {
  return { status: audit.status, runId: audit.runId, events: audit.events, steps: audit.steps, flowSpent: audit.flowSpent, ...(audit.output !== undefined ? { output: audit.output } : {}), ...(audit.carry !== undefined ? { carry: audit.carry } : {}), ...(audit.learn_inline !== undefined ? { learn_inline: audit.learn_inline } : {}), ...(audit.commands !== undefined ? { commands: audit.commands } : {}) };
}

function flowPollResponse(response: FlowPollResponse): Record<string, unknown> { return { ...response }; }
function bgFlowPollResponse(response: BgFlowPollResponse): Record<string, unknown> {
  const gateStepId = response.bg.pendingGates[0];
  return { ...response, bg: { ...response.bg, ...(gateStepId !== undefined ? { gateStepId } : {}) } };
}
function option(request: Record<string, unknown>, key: string): { workspaceRoot?: string } { const value = optionalString(request, key); return value ? { workspaceRoot: value } : {}; }
function string(request: Record<string, unknown>, key: string): string { const value = request[key]; if (typeof value !== "string") throw new Error(`${key} must be a string`); return value; }
function optionalString(request: Record<string, unknown>, key: string): string | undefined { const value = request[key]; return typeof value === "string" ? value : undefined; }
function optionalNumber(request: Record<string, unknown>, key: string): number | undefined { const value = request[key]; return typeof value === "number" ? value : undefined; }
function record(request: Record<string, unknown>, key: string): Record<string, unknown> { const value = request[key]; if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${key} must be an object`); return value as Record<string, unknown>; }
function optionalArray(request: Record<string, unknown>, key: string): string[] { const value = request[key]; return Array.isArray(value) ? value as string[] : []; }
function optionalRecord(request: Record<string, unknown>, key: string): Record<string, string> { const value = request[key]; return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, string> : {}; }
function speckitErrorEnvelope(error: unknown): { status: "error"; error_type: string; message: string } {
  if (error instanceof SpeckitCompileError) return { status: "error", error_type: error.kind, message: error.message };
  return { status: "error", error_type: "compile_error", message: error instanceof Error ? error.message : String(error) };
}
function guardErrorEnvelope(error: unknown): { status: "error"; error_type: string; message: string } {
  if (typeof error === "object" && error !== null && "errorType" in error && typeof error.errorType === "string" && "message" in error && typeof error.message === "string") {
    return { status: "error", error_type: error.errorType, message: error.message };
  }
  if (error instanceof Error) return { status: "error", error_type: error.name || "unexpected_error", message: error.message };
  return { status: "error", error_type: "unexpected_error", message: String(error) };
}

function checkpointErrorEnvelope(error: CheckpointOperationError): { status: "error"; error_type: string; message: string; available?: string[] } {
  return {
    status: "error",
    error_type: error.errorType,
    message: error.message,
    ...(error.available !== undefined ? { available: [...error.available] } : {}),
  };
}

function jsonSchema(shape: Record<string, unknown>): Record<string, unknown> {
  validateShape(shape, "schema");
  return schemaForValidated(shape);
}
function withNotes(schema: Record<string, unknown>, notes: Record<string, string> = {}): Record<string, unknown> {
  const properties = { ...(schema.properties as Record<string, Record<string, unknown>>) };
  for (const [field, description] of Object.entries(notes)) properties[field] = { ...properties[field], description };
  return { ...schema, properties };
}
export function schemaFor(shape: unknown): Record<string, unknown> {
  validateShape(shape, "schema");
  return schemaForValidated(shape);
}
function schemaForValidated(shape: Shape): Record<string, unknown> {
  if (typeof shape === "string") {
    if (shape === "any") return {};
    if (shape === "array") return { type: "array" };
    if (shape === "object") return { type: "object" };
    if (shape === "null") return { type: "null" };
    if (shape.includes("|")) return { anyOf: shape.split("|").map((alternative) => schemaForValidated(alternative)) };
    return { type: shape };
  }
  if ("$array" in shape) return { type: "array", items: schemaForValidated(shape.$array) };
  if ("$oneOf" in shape) {
    return { oneOf: (shape as OneOfShape).$oneOf.map((variant) => schemaForValidated(variant)) };
  }

  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [rawKey, child] of Object.entries(shape)) {
    const optional = rawKey.endsWith("?");
    const key = optional ? rawKey.slice(0, -1) : rawKey;
    properties[key] = schemaForValidated(child);
    if (!optional) required.push(key);
  }
  return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false };
}
