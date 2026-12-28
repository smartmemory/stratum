import { catalog } from "../config/models.js";
import { randomBytes } from "node:crypto";
import { usdFromTokens } from "../judge/pricing.js";
import { spawn, type ChildProcess } from "node:child_process";
import { constants, createReadStream, existsSync } from "node:fs";
import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { AgentType, CodexSandboxMode, ConnectorTelemetry, ConnectorSplit, ConnectorUsage } from "./base.js";
import { AGENT_TYPES, describeAgentTypes, finiteNonnegative, modelIdentity } from "./base.js";
import { assertDevinSandboxAllowed, devinModelIdentity, resolveDevinModel } from "./devin-model.js";
import { fullAccessAuthorization, isSandboxEscalated } from "../config/index.js";
import type { CodexApprovalPolicy, SandboxPolicy, SandboxPolicyAudit, SandboxPolicyKey } from "../config/types.js";
import { assertClaudeIndexOutside, validateClaudeSessionIdentity, type ClaudeConnectorOptions } from "./claude.js";
import { applyHeadlessShellEnv, assertCodexSandboxAllowed, codexCommand, codexErrorMessage, resolveCodexModel, withSandboxPreamble } from "./codex.js";
import { procStartTime, processGroupId, processIdentity, processIdentityMatches } from "./proc_identity.js";
import { normalizePeerLabel, peerName, resolveSessionsDir, resolveSockDir, shouldRegister, sweepDeadStratumPeers, type PeerRecordFile } from "./peer-registry.js";
import { createWorkerPeerLifecycle } from "./peer-worker-lifecycle.js";
import { launchCodexAppServerDriver } from "./codex-appserver-launch.js";
import { spawnPeerSidecar } from "./peer-sidecar.js";
import { assertProtectedRun, assertRecordsOutside, PROTECTED_ROOTS_ENV, protectedCodexArgs, readWriteProtection, withWriteProtection, type ProtectedWork, type WriteProtection } from "./protected-work.js";
import { assertClaudeSandboxStarts, assertCodexSandboxStarts } from "./sandbox-preflight.js";

import { cancellationGraceMs, processTermination } from "./cancellation.js";

// ── Claude background worker registry ────────────────────────────────────────
// Keyed by runId. Entry absent means "not running" (terminal). Deletion is the
// terminal signal (D10) — no isAlive field needed (saves unbounded memory growth).
interface ClaudeBgEntry {
  worker: Worker;
  peerLifecycle: ReturnType<typeof createWorkerPeerLifecycle>;
  // D9: set before worker.terminate() — suppresses exit/error-handler sentinel write.
  cancelling: boolean;
  // D13: per-run finalization lock. First synchronous caller (error fires before exit)
  // sets this promise; subsequent callers chain on the same promise with their
  // doFinalize discarded. Atomic at JS event-loop level (no await between null-check
  // and set). Registry deletion happens in .finally() after doFinalize settles.
  finalizationClaim: Promise<void> | null;
}
const claudeWorkerRegistry = new Map<string, ClaudeBgEntry>();

// Single serialization point for all terminal writes on a claude bg run.
// Only the first caller's doFinalize() executes; subsequent callers get the
// same promise. Registry deletion always happens via .finally().
function claimFinalization(
  entry: ClaudeBgEntry,
  runId: string,
  doFinalize: () => Promise<void>,
): Promise<void> {
  if (entry.finalizationClaim !== null) {
    return entry.finalizationClaim; // already claimed — another path owns the terminal record
  }
  entry.finalizationClaim = doFinalize()
    .catch(() => { /* best-effort — I/O failure must not block registry deletion */ })
    .finally(() => { claudeWorkerRegistry.delete(runId); entry.peerLifecycle.markFinalized(); });
  return entry.finalizationClaim;
}
// ─────────────────────────────────────────────────────────────────────────────

export const T2F5_DONE_SENTINEL = "__t2f5_done__";
export const T2F5_SHELL_WRAPPER =
  '"$@" > "$T2F5_OUT" 2> "$T2F5_ERR" < "$T2F5_IN"; rc=$?; ' +
  'printf \'{"__t2f5_done__":%d}\\n\' "$rc" >> "$T2F5_OUT"; ' +
  'exit "$rc"';
const RUN_ID = /^[0-9a-f]{12}$/;
const TEXT_CAP = 20_000;
// Bounds a single unterminated JSONL line so a runaway writer cannot grow the
// poller's memory without limit; oversized lines are dropped like malformed ones.
const MAX_LINE_BYTES = 5_000_000;

interface BackgroundRunMetaBase {
  peerLabel?: string;
  runId: string;
  model: string;
  cwd: string;
  sandboxMode: CodexSandboxMode;
  promptChars: number;
  createdAt: string;
  streamPath: string;
  stderrPath: string;
}

export interface CodexRunMeta extends BackgroundRunMetaBase {
  agent: "codex";
  childPid: number;
  procStartTime?: string;
  /** The injected process-boundary seam may be an opaque lifecycle fixture,
   * not a Codex JSONL producer. Absence preserves the strict production default. */
  outputContract?: "opaque";
  sandboxAudit?: SandboxPolicyAudit;
}

export interface ClaudeRunMeta extends BackgroundRunMetaBase {
  agent: "claude";
  allowedTools?: string[];
  disallowedTools?: string[];
}

/** Durable supervisor identity and policy for devin background runs (D8). */
export interface DevinRunMeta extends BackgroundRunMetaBase {
  agent: "devin";
  childPid: number;
  procStartTime?: string;
  outputContract?: "opaque";
  sandboxAudit?: SandboxPolicyAudit;
  writeProtection?: WriteProtection;
}

export type BackgroundRunMeta = CodexRunMeta | ClaudeRunMeta | DevinRunMeta;

export interface StartBackgroundRunOptions {
  sessionId?: string;
  indexLabel?: string;
  peerLabel?: string;
  workerTestReleasePath?: string;
  /** Devin identity/meta persistence seams for failure-path tests. */
  devinProcStartTime?: typeof procStartTime;
  devinWriteMeta?: typeof atomicWriteJson;
  /** Devin inactivity threshold seam. 0 disables the watchdog. */
  devinStallMs?: number;
  agent: AgentType;
  prompt: string;
  cwd: string;
  model?: string;
  thinking?: Record<string, unknown>;
  effort?: string;
  sandboxMode?: CodexSandboxMode;
  networkAccess?: boolean;
  writableRoots?: readonly string[];
  approvalPolicy?: CodexApprovalPolicy;
  sandboxAudit?: SandboxPolicyAudit;
  registryRoot?: string;
  sessionsDir?: string;
  sockDir?: string;
  lingerMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Final-agent-argv process-boundary seam used by tests. Injected commands are
   * opaque lifecycle fixtures; structured errors and nonzero exits still fail,
   * but only the real Codex command is required to emit an agent message. */
  command?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
}

export interface RegistryOptions { registryRoot?: string }

type BackgroundPeer = { name: string; registered: boolean; pid?: number; sock?: string };

export type BackgroundPollResult =
  | { status: "not_found"; runId: string }
  | { status: "running"; runId: string; peer?: BackgroundPeer; textTail: string; eventsSeen: number; streamPath: string; sandboxAudit?: SandboxPolicyAudit; writeProtection?: WriteProtection }
  | { status: "complete"; runId: string; peer?: BackgroundPeer; text: string; usage: ConnectorUsage; split?: ConnectorSplit; usdSource?: "reported" | "estimated"; exitCode: 0; telemetry: ConnectorTelemetry; sandboxAudit?: SandboxPolicyAudit; writeProtection?: WriteProtection }
  | { status: "error"; runId: string; peer?: BackgroundPeer; reason?: string; exitCode?: number; textTail: string; stderrTail: string; eventsSeen?: number; streamPath?: string; telemetry?: ConnectorTelemetry; sandboxAudit?: SandboxPolicyAudit; writeProtection?: WriteProtection };

export function agentRunsRoot(): string {
  return join(homedir(), ".stratum", "ts", "agent_runs");
}

export function resolveCodexBackgroundStrategy(options: Pick<StartBackgroundRunOptions, "env" | "command" | "approvalPolicy">): "exec" | "app-server" {
  if (options.command !== undefined) return "exec";
  const value = (options.env ?? process.env).STRATUM_CODEX_BG_STRATEGY ?? "exec";
  if (value !== "exec" && value !== "app-server") {
    throw new Error(`Invalid STRATUM_CODEX_BG_STRATEGY ${JSON.stringify(value)}; expected exec or app-server`);
  }
  if (value === "app-server" && options.approvalPolicy === "on-failure") {
    throw new Error("STRATUM_CODEX_BG_STRATEGY=app-server does not support approvalPolicy=on-failure");
  }
  return value;
}

export async function startBackgroundRun(options: StartBackgroundRunOptions): Promise<{
  status: "bg_started"; runId: string; pid?: number; streamPath: string; peerName?: string; writeProtection?: WriteProtection;
}> {
  const normalizedLabel = normalizePeerLabel(options.peerLabel);
  if (normalizedLabel !== undefined) options = { ...options, peerLabel: normalizedLabel };
  // D11: explicit runtime validation — TypeScript casts at the MCP boundary do not
  // protect callers that bypass the MCP surface. The agent set derives from
  // AGENT_TYPES (D1), kept independent of runner.ts's identical set.
  const VALID_AGENTS = new Set<string>(AGENT_TYPES);
  const VALID_SANDBOX_MODES = new Set(["read-only", "workspace-write", "danger-full-access"]);
  if (!VALID_AGENTS.has(options.agent)) {
    throw new Error(`Unknown agent ${JSON.stringify(options.agent)}; must be one of ${describeAgentTypes()}`);
  }
  if (options.sandboxMode !== undefined && !VALID_SANDBOX_MODES.has(options.sandboxMode)) {
    throw new Error(
      `Unknown sandboxMode ${JSON.stringify(options.sandboxMode)}; must be "read-only", "workspace-write", or "danger-full-access"`,
    );
  }
  // Before any run folder or process exists, for every agent type.
  const protection = assertProtectedRun({ agent: options.agent, cwd: options.cwd, env: options.env ?? process.env,
    sandboxMode: options.sandboxMode, writableRoots: options.writableRoots,
    appServer: options.agent === "codex" && resolveCodexBackgroundStrategy(options) === "app-server" });
  if (protection !== undefined) {
    if (options.command !== undefined) {
      throw new Error(`${PROTECTED_ROOTS_ENV} is set, so a command given in place of the agent was not started: nothing keeps it out of those folders.`);
    }
    assertRecordsOutside(protection, options.registryRoot ?? agentRunsRoot(), "the records of this run");
    if (options.agent === "claude") assertClaudeIndexOutside(protection, options.env ?? process.env);
    await assertSandboxStarts(options, protection);
  }
  switch (options.agent) {
    case "claude":
      return startClaudeBackgroundRun(options);
    case "devin":
      return startDevinBackgroundRun(options);
    case "codex":
      break;
    default: {
      const exhaustive: never = options.agent;
      throw new Error(`Unknown agent ${JSON.stringify(exhaustive)}; must be one of ${describeAgentTypes()}`);
    }
  }

  const strategy = resolveCodexBackgroundStrategy(options);
  // Codex path (D6: workspace-write is now allowed — guard removed)
  const sandboxMode = options.sandboxMode ?? "read-only";
  const sandboxPolicy: SandboxPolicy = {
    filesystemMode: sandboxMode,
    networkAccess: options.networkAccess ?? false,
    writableRoots: options.writableRoots ?? [],
    approvalPolicy: options.approvalPolicy ?? "never",
  };
  const sandboxAudit = options.sandboxAudit ?? (isSandboxEscalated(sandboxPolicy)
    ? backgroundSandboxAudit(sandboxPolicy, options)
    : undefined);
  assertCodexSandboxAllowed(sandboxMode, options.env ?? process.env);
  const model = resolveCodexModel(options.model, options.effort);
  const registryRoot = options.registryRoot ?? agentRunsRoot();
  const { runId, runDir } = await newRunDir(registryRoot);
  const streamPath = join(runDir, "stream.jsonl");
  const stderrPath = `${streamPath}.err`;
  const inputPath = `${streamPath}.in`;
  // Prompts and agent output are private to the invoking user (0600/0700).
  await Promise.all([
    writeFile(streamPath, "", { encoding: "utf8", mode: 0o600 }),
    writeFile(stderrPath, "", { encoding: "utf8", mode: 0o600 }),
    writeFile(inputPath, withSandboxPreamble(options.prompt, sandboxMode), { encoding: "utf8", mode: 0o600 }),
  ]);
  const command = options.command ?? protectedCodexArgs(codexCommand(model, options.cwd, sandboxMode, {
    networkAccess: sandboxPolicy.networkAccess,
    writableRoots: sandboxPolicy.writableRoots,
    approvalPolicy: sandboxPolicy.approvalPolicy,
  }), protection, options.env ?? process.env);
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    T2F5_OUT: streamPath,
    T2F5_ERR: stderrPath,
    T2F5_IN: inputPath,
  };
  delete env.ANTHROPIC_API_KEY;
  delete env.CLAUDE_API_KEY;
  delete env.CLAUDECODE;
  // A caller-supplied env is authoritative; the headless-shell default is
  // only layered onto the ambient process.env fallback.
  if (options.env === undefined) applyHeadlessShellEnv(env);
  // Stamped before spawn: durationMs is measured from here to the sentinel
  // write, so identity-lookup latency never deflates it.
  const createdAt = new Date().toISOString();
  const launch = strategy === "app-server" ? await launchCodexAppServerDriver({
    runId, model, cwd: options.cwd, prompt: withSandboxPreamble(options.prompt, sandboxMode),
    // Keep the Stratum policy intact; the driver encodes sandbox/config at thread/start.
    policy: sandboxPolicy, streamPath,
    peer: { name: peerName(model, runId, { agent: "codex", label: options.peerLabel }),
      sessionsDir: options.sessionsDir ?? resolveSessionsDir(env), sockDir: options.sockDir ?? resolveSockDir(env),
      lingerMs: options.lingerMs ?? Number(env.STRATUM_PEER_LINGER_MS ?? 15000),
      firstLineDeadlineMs: Number(env.STRATUM_PEER_FIRST_LINE_MS ?? 30000) },
  }, env) : undefined;
  const child = launch?.child ?? spawn("sh", ["-c", T2F5_SHELL_WRAPPER, "sh", ...command], {
    cwd: options.cwd,
    env,
    detached: true,
    stdio: "ignore",
  });
  if (!launch) await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("durable wrapper did not expose a pid");
  const startTime = await procStartTime(pid);
  const meta: CodexRunMeta = {
    runId,
    agent: "codex",
    model,
    cwd: options.cwd,
    sandboxMode,
    ...(options.peerLabel !== undefined ? {peerLabel: options.peerLabel} : {}),
    promptChars: options.prompt.length,
    createdAt,
    childPid: pid,
    ...(startTime ? { procStartTime: startTime } : {}),
    ...(options.command !== undefined ? { outputContract: "opaque" as const } : {}),
    ...(sandboxAudit !== undefined ? { sandboxAudit } : {}),
    streamPath,
    stderrPath,
  };
  try {
    await atomicWriteJson(join(runDir, "meta.json"), meta);
  } catch (error) {
    // No metadata means the caller cannot discover or cancel this detached run.
    // Kill the whole process group and wait for the wrapper to exit before rejecting.
    await killDetachedProcessGroup(child, pid);
    throw error;
  }
  if (launch) {
    const name = await launch.release();
    return { status: "bg_started", runId, pid, streamPath, ...(name ? { peerName: name } : {}) };
  }
  child.unref();
  const name = await registerExecPeer(options, "codex", model, runId, runDir, streamPath, pid, startTime, env);
  return { status: "bg_started", runId, pid, streamPath, ...(name ? { peerName: name } : {}) };
}

async function assertSandboxStarts(options: StartBackgroundRunOptions, work: ProtectedWork): Promise<void> {
  const env = options.env ?? process.env;
  if (options.agent === "claude") await assertClaudeSandboxStarts({ work, env });
  // Devin's own start fails by itself when the system refuses its sandbox (sandbox-exec).
  else if (options.agent === "codex") {
    await assertCodexSandboxStarts({ work, env, onlyFromPath: true, sandboxMode: options.sandboxMode ?? "read-only", networkAccess: options.networkAccess ?? false });
  }
}

async function registerExecPeer(options: StartBackgroundRunOptions, agent: "codex" | "devin",
  model: string, runId: string, runDir: string, streamPath: string, pid: number,
  startTime: string | undefined, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  // Peer discovery is best effort and never enters the fatal metadata-write path.
  // cancelBackgroundRun intentionally stays unchanged: this shadow owns its own group.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const registration = async (): Promise<string | undefined> => {
      const name = peerName(model, runId, {agent, label: options.peerLabel});
      const sessionsDir = options.sessionsDir ?? resolveSessionsDir(env);
      const sockDir = options.sockDir ?? resolveSockDir(env);
      const gate = await shouldRegister(sessionsDir, env);
      if (timedOut) return;
      if (!gate.ok) {
        console.error("stratum peer registration skipped:", gate.reason);
        return;
      }
      await sweepDeadStratumPeers(sessionsDir, sockDir).catch(() => 0);
      if (timedOut) return;
      await spawnPeerSidecar({runDir, streamPath, childPid: pid,
        ...(startTime ? {childProcStartTime: startTime} : {}), name, cwd: options.cwd, sessionsDir, sockDir,
        lingerMs: options.lingerMs ?? Number(env.STRATUM_PEER_LINGER_MS ?? 15000),
        firstLineDeadlineMs: Number(env.STRATUM_PEER_FIRST_LINE_MS ?? 30000)});
      return timedOut ? undefined : name;
    };
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => {
        timedOut = true;
        console.error("stratum peer registration skipped: timeout");
        resolve(undefined);
      }, 2000);
    });
    const name = await Promise.race([registration(), timeout]);
    return name;
  } catch (error) { console.error("stratum peer registration failed:", error); }
  finally { if (timer !== undefined) clearTimeout(timer); }
  return undefined;
}

async function startDevinBackgroundRun(options: StartBackgroundRunOptions): Promise<{
  status: "bg_started"; runId: string; pid?: number; streamPath: string; peerName?: string; writeProtection?: WriteProtection;
}> {
  if (options.networkAccess === false) {
    throw new Error("devin cannot run without network; networkAccess:false is not enforceable for devin");
  }
  if (options.approvalPolicy !== undefined) {
    throw new Error("Codex approvalPolicy is not supported by devin");
  }
  assertDevinSandboxAllowed(options.sandboxMode ?? "read-only", options.env ?? process.env);
  const model = resolveDevinModel(options.model, options.effort);
  const sandboxMode = options.sandboxMode ?? "read-only";
  // Keep other agents independent of devin's optional transport modules.
  const { assertDevinPlatform } = await import("./devin-sandbox.js");
  assertDevinPlatform(sandboxMode, process.platform);
  if (options.command !== undefined) throw new Error("command is not supported for devin");
  const { prepareDevinRun, directDevinSandboxAudit } = await import("./devin.js");
  const sandboxAudit = options.sandboxAudit ?? directDevinSandboxAudit({
    filesystemMode: sandboxMode, networkAccess: true,
    writableRoots: options.writableRoots ?? [], approvalPolicy: "never",
  }, options);
  const graceMs = cancellationGraceMs(options.env ?? process.env);
  const { resolveDevinStallMs, resolveDevinMaxRunMs } = await import("./devin-watchdog.js");
  const stallMs = resolveDevinStallMs(options.env ?? process.env, options.devinStallMs);
  const maxRunMs = resolveDevinMaxRunMs(options.env ?? process.env);
  const { runId, layout, argv, env, framedPromptChars, writeProtection } = await prepareDevinRun({
    root: options.registryRoot ?? agentRunsRoot(), prompt: options.prompt, cwd: options.cwd,
    model, sandboxMode, writableRoots: options.writableRoots ?? [],
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  let child: ChildProcess | undefined;
  let termination: ReturnType<typeof processTermination> | undefined;
  let pid: number;
  let startTime: string;
  const createdAt = new Date().toISOString();
  try {
    const stdout = await open(layout.stdoutPath, "w", 0o600);
    let spawned: Promise<void>;
    try {
      const stderr = await open(layout.stderrPath, "w", 0o600);
      try {
        child = spawn(layout.wrapperPath, argv, { cwd: options.cwd, env, detached: true,
          stdio: ["ignore", stdout.fd, stderr.fd] });
        // Attach lifecycle listeners before even fd-close awaits.
        termination = processTermination(child, true, graceMs);
        spawned = new Promise<void>((resolve, reject) => {
          child!.once("spawn", resolve);
          child!.once("error", reject);
        });
        void spawned.catch(() => {});
      } finally { await stderr.close(); }
    } finally { await stdout.close(); }
    await spawned;
    const capturedPid = child.pid;
    const capturedStart = capturedPid === undefined ? undefined
      : await (options.devinProcStartTime ?? procStartTime)(capturedPid);
    if (capturedPid === undefined || capturedStart === undefined) {
      throw new Error(`devin wrapper identity could not be captured: ${(await tailText(layout.stderrPath)).trim() || "no process start time"}`);
    }
    pid = capturedPid;
    startTime = capturedStart;
    const meta: DevinRunMeta = {
      runId, agent: "devin", model, cwd: options.cwd, sandboxMode,
      promptChars: framedPromptChars, createdAt, childPid: pid, procStartTime: startTime,
      ...(options.peerLabel === undefined ? {} : { peerLabel: options.peerLabel }),
      sandboxAudit, ...(writeProtection === undefined ? {} : { writeProtection }),
      streamPath: layout.streamPath, stderrPath: layout.stderrPath,
    };
    await (options.devinWriteMeta ?? atomicWriteJson)(layout.metaPath, meta);
    // A monitor is needed even with both timers off, to discard ACP on completion.
    const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
    const watchdogErr = await open(join(layout.runDir, "watchdog.err"), "w", 0o600);
    try {
      const watchdog = spawn(process.execPath, [fileURLToPath(new URL(`./devin-watchdog.${extension}`, import.meta.url)),
        layout.runDir, runId, options.registryRoot ?? agentRunsRoot(), String(stallMs), String(maxRunMs)],
      { cwd: options.cwd, env, detached: true, stdio: ["ignore", "ignore", watchdogErr.fd] });
      await new Promise<void>((resolve, reject) => { watchdog.once("spawn", resolve); watchdog.once("error", reject); });
      watchdog.unref();
    } finally { await watchdogErr.close(); }

  } catch (error) {
    // A live wrapper may have copied credentials; teardown and leave sweeping to
    // the existing owner. Before spawn succeeds there is no copy to preserve.
    const cleanupErrors: unknown[] = [];
    try { if (termination) await termination.terminate(); }
    catch (cleanupError) { cleanupErrors.push(cleanupError); }
    try { if (child?.pid === undefined) await rm(layout.runDir, { recursive: true, force: true }); }
    catch (cleanupError) { cleanupErrors.push(cleanupError); }
    // The wrapper may have run for a moment, so a failed start says what a finished one says.
    throw withWriteProtection(cleanupErrors.length === 0 ? error : new AggregateError([error, ...cleanupErrors],
      `Devin startup failed: ${error instanceof Error ? error.message : String(error)}; cleanup also failed`), writeProtection);
  }
  child.unref();
  const name = await registerExecPeer(options, "devin", model, runId, layout.runDir,
    layout.streamPath, pid, startTime, env);
  return { status: "bg_started", runId, pid, streamPath: layout.streamPath,
    ...(name ? { peerName: name } : {}), ...(writeProtection === undefined ? {} : { writeProtection }) };
}

// WorkerInput is the data passed to claude-bg-worker via workerData.
interface WorkerInput {
  testReleasePath?: string;
  prompt: string;
  connectorOptions: ClaudeConnectorOptions;
  streamPath: string;
  // stderrPath: worker writes caught errors here (design.md:648 — "stream errors written to stderr,
  // never crash worker"). appendFileSync is used synchronously to avoid timing issues in the catch block.
  stderrPath: string;
}

async function startClaudeBackgroundRun(options: StartBackgroundRunOptions): Promise<{
  status: "bg_started"; runId: string; streamPath: string; peerName?: string;
}> {
  // D8: reject read-only for claude bg — claude.ts:43 hardcodes permissionMode:"acceptEdits"
  // with no SDK enforcement path for sandboxMode:"read-only". Explicit rejection prevents
  // a false read-only guarantee. Callers should omit sandboxMode or pass "workspace-write".
  if (options.sandboxMode === "read-only") {
    throw new Error(
      "claude background runs with sandboxMode='read-only' are not supported in v1. " +
      "Claude's permissionMode cannot be safely enforced via the SDK without a mapped " +
      "tool restriction list. Omit sandboxMode or pass 'workspace-write' explicitly.",
    );
  }
  if (options.sandboxMode === "danger-full-access") {
    throw new Error("sandboxMode='danger-full-access' is Codex-only; Claude does not enforce Codex sandbox modes");
  }
  // Same typed refusal as the foreground path, before any run directory or worker exists.
  validateClaudeSessionIdentity(options.sessionId, options.indexLabel);
  const registryRoot = options.registryRoot ?? agentRunsRoot();
  const { runId, runDir } = await newRunDir(registryRoot);
  const streamPath = join(runDir, "stream.jsonl");
  const stderrPath = `${streamPath}.err`;
  const inputPath = `${streamPath}.in`;
  await Promise.all([
    writeFile(streamPath, "", { encoding: "utf8", mode: 0o600 }),
    writeFile(stderrPath, "", { encoding: "utf8", mode: 0o600 }),
    writeFile(inputPath, options.prompt, { encoding: "utf8", mode: 0o600 }),
  ]);
  const model = options.model ?? process.env.CLAUDE_MODEL ?? catalog.claude.default.model;
  // D4: default sandboxMode for claude bg = workspace-write (the primary use case)
  const sandboxMode = options.sandboxMode ?? "workspace-write";
  const workerInput: WorkerInput = {
    ...(options.workerTestReleasePath !== undefined ? {testReleasePath: options.workerTestReleasePath} : {}),
    prompt: options.prompt,
    connectorOptions: {
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      indexLabel: options.indexLabel ?? `stratum-${options.peerLabel !== undefined ? peerName(model, runId, { agent: "claude", label: options.peerLabel }) : runId}`,
      runId,
      model,
      ...(options.thinking !== undefined ? { thinking: options.thinking } : {}),
      ...(options.effort !== undefined ? { effort: options.effort } : {}),
      cwd: options.cwd,
      ...(options.allowedTools !== undefined ? { allowedTools: options.allowedTools } : {}),
      ...(options.disallowedTools !== undefined ? { disallowedTools: options.disallowedTools } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    },
    streamPath,
    stderrPath,
  };
  const source = new URL("./claude-bg-worker.ts", import.meta.url);
  const fromSource = existsSync(source);
  const worker = new Worker(fromSource ? source : new URL("./claude-bg-worker.js", import.meta.url), {
    workerData: workerInput,
    execArgv: fromSource ? ["--import", fileURLToPath(new URL("./claude-bg-worker-hooks.mjs", import.meta.url))] : [],
  });
  const entry: ClaudeBgEntry = { worker, cancelling: false, finalizationClaim: null, peerLifecycle: createWorkerPeerLifecycle() };
  claudeWorkerRegistry.set(runId, entry);

  // D9 + D13: exit handler — guarded by cancelling flag AND claimFinalization lock.
  // 'error' fires before 'exit' on worker exceptions, so the error handler atomically
  // claims the finalizationClaim first; the exit handler then sees it non-null and
  // discards its own doFinalize. This prevents duplicate sentinel writes.
  worker.once("exit", () => {
    entry.peerLifecycle.markExited();
    if (entry.cancelling) return; // cancel path owns finalization
    void claimFinalization(entry, runId, () => writeSentinelIfAbsent(streamPath, 1));
  });

  // D9 + D13: error handler — absorbs uncaught worker exceptions. Without this listener
  // Node.js emits an unhandledRejection and crashes the MCP process. Fires before 'exit'
  // on worker exceptions so the null-check + set in claimFinalization is atomic — the
  // exit handler that follows will see finalizationClaim !== null and discard its work.
  worker.on("error", (err: Error) => {
    if (entry.cancelling) return; // cancel path owns finalization
    const errorLine = JSON.stringify({ type: "error", message: err.message.slice(0, 2000) }) + "\n";
    const sentinelLine = JSON.stringify({ [T2F5_DONE_SENTINEL]: 1 }) + "\n";
    // The WORKER writes its own rc=0 sentinel outside the parent's claim. A late
    // stream/close error after a successful commit must not flip completion to rc=1
    // (scanStream takes the LAST sentinel), so rescan inside the claim and defer to
    // any terminal record the worker already committed (D13 exactly-once invariant).
    void claimFinalization(entry, runId, async () => {
      const scan = await scanStream(streamPath);
      if (scan.exitCode !== undefined) return; // worker's terminal record is authoritative
      await appendExistingStream(streamPath, errorLine + sentinelLine);
    });
  });

  const meta: ClaudeRunMeta = {
    runId,
    agent: "claude",
    model,
    cwd: options.cwd,
    sandboxMode,
    ...(options.peerLabel !== undefined ? {peerLabel: options.peerLabel} : {}),
    promptChars: options.prompt.length,
    createdAt: new Date().toISOString(),
    streamPath,
    stderrPath,
    ...(options.allowedTools !== undefined ? { allowedTools: options.allowedTools } : {}),
    ...(options.disallowedTools !== undefined ? { disallowedTools: options.disallowedTools } : {}),
  };
  try {
    await atomicWriteJson(join(runDir, "meta.json"), meta);
  } catch (error) {
    // Without meta.json the caller gets no runId handle — a still-running
    // workspace-write worker would be uncontrollable. Kill it before rethrowing.
    entry.peerLifecycle.abandon();
    entry.cancelling = true; // suppress exit/error finalizers for this dead run
    await worker.terminate().catch(() => { /* already dead */ });
    claudeWorkerRegistry.delete(runId);
    throw error;
  }
  let abandoned = false;
  let timer: NodeJS.Timeout | undefined;
  const abandon = () => { abandoned = true; entry.peerLifecycle.abandon(); };
  try {
    const registration = async () => {
      const env = options.env ?? process.env;
      const sessionsDir = options.sessionsDir ?? resolveSessionsDir(env);
      const sockDir = options.sockDir ?? resolveSockDir(env);
      const gate = await shouldRegister(sessionsDir, env);
      if (abandoned || !gate.ok) return;
      await sweepDeadStratumPeers(sessionsDir, sockDir).catch(() => 0);
      if (abandoned) return;
      const name = peerName(model, runId, {agent:"claude", label:options.peerLabel});
      const handle = await spawnPeerSidecar({ownerKind:"claude-worker", runId, runDir, streamPath,
        name, cwd:options.cwd, sessionsDir, sockDir,
        lingerMs:options.lingerMs ?? Number(env.STRATUM_PEER_LINGER_MS ?? 15000),
        firstLineDeadlineMs:Number(env.STRATUM_PEER_FIRST_LINE_MS ?? 30000)});
      if (handle) entry.peerLifecycle.attach(handle);
      return !abandoned && handle ? name : undefined;
    };
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => { abandon(); resolve(undefined); }, 2000);
    });
    const name = await Promise.race([registration(), timeout]);
    if (name) return {status:"bg_started", runId, streamPath, peerName:name};
  } catch (error) { console.error("stratum peer registration failed:", error); }
  finally { clearTimeout(timer); }
  abandon();
  return { status: "bg_started", runId, streamPath };
}

type LoadedRun = NonNullable<Awaited<ReturnType<typeof loadMeta>>>;

/** Every answer about a recorded run, and every failure to give one, says whether the run went without protection. */
async function answerAbout<T extends object>(loaded: LoadedRun, answer: () => Promise<T>): Promise<T & { writeProtection?: WriteProtection }> {
  const writeProtection = loaded.meta.agent === "devin" ? readWriteProtection(loaded.meta.writeProtection) : undefined;
  try {
    const said = await answer();
    return writeProtection === undefined ? said : { ...said, writeProtection };
  } catch (error) { throw withWriteProtection(error, writeProtection); }
}

export async function pollBackgroundRun(runId: string, options: RegistryOptions = {}): Promise<BackgroundPollResult> {
  const loaded = await loadMeta(runId, options.registryRoot ?? agentRunsRoot());
  return loaded ? answerAbout(loaded, () => pollLoadedRun(runId, loaded)) : { status: "not_found", runId };
}

async function pollLoadedRun(runId: string, loaded: LoadedRun): Promise<BackgroundPollResult> {
  const { streamPath, stderrPath } = loaded;
  const sandboxAudit = loaded.meta.agent !== "claude" ? loaded.meta.sandboxAudit : undefined;
  const auditFields = sandboxAudit === undefined ? {} : { sandboxAudit };
  let peer: BackgroundPeer | undefined;
  {
    let label: string | undefined;
    try { label = normalizePeerLabel(loaded.meta.peerLabel); } catch { /* optional old metadata */ }
    peer = {name: peerName(loaded.meta.model, runId, {agent:loaded.meta.agent, label}), registered: false};
    try {
      const peerPath = join(dirname(streamPath), "peer.json");
      const handle = await open(peerPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      let file: Partial<PeerRecordFile> | null;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 65536) throw new Error("unsafe peer metadata");
        file = JSON.parse(await handle.readFile("utf8"));
      } finally { await handle.close(); }
      if (file && typeof file.name === "string" && typeof file.pid === "number" && Number.isSafeInteger(file.pid)
        && file.pid > 0 && typeof file.sock === "string" && typeof file.registeredAt === "string") {
        peer = {name: file.name, registered: true, pid: file.pid, sock: file.sock};
      }
    } catch { /* Missing or malformed discovery metadata cannot affect the durable run. */ }
  }
  const peerFields = peer ? {peer} : {};
  if (loaded.meta.agent === "devin") {
    const { devinTerminalVerdict } = await import("./devin.js");
    const textTail = await tailText(loaded.narrationPath!);
    let rc = await readDevinExitRc(loaded.exitRcPath!);
    if (rc === undefined) {
      if (await processIdentityMatches(loaded.meta.childPid, loaded.meta.procStartTime)) {
        return { status: "running", runId, ...peerFields, ...auditFields,
          textTail, eventsSeen: 0, streamPath };
      }
      // The wrapper may have committed exit.rc during the identity lookup.
      rc = await readDevinExitRc(loaded.exitRcPath!);
    }
    const stderrTail = await tailText(stderrPath);
    // Only confirmed completion/death permits cleanup. An unavailable identity
    // probe must leave a live monitor's progress signal in place.
    if (rc !== undefined || await processIdentity(loaded.meta.childPid, loaded.meta.procStartTime ?? "") === "dead") {
      await rm(join(dirname(loaded.exportPath!), "wire.log"), { force: true }).catch(() => {});
    }
    if (rc === undefined) {
      let reason = "child_died_without_sentinel";
      try { reason = await readFile(join(dirname(streamPath), "stall.txt"), "utf8"); } catch { /* no watchdog verdict */ }
      return { status: "error", runId, ...peerFields, ...auditFields,
        reason, textTail, stderrTail, eventsSeen: 0, streamPath };
    }
    const durationMs = Math.max(0, (await stat(loaded.exitRcPath!)).mtimeMs - Date.parse(loaded.meta.createdAt));
    const telemetry = { durationMs, ...devinModelIdentity(loaded.meta.model) };
    try {
      const { text, metrics, usd, usdSource } = await devinTerminalVerdict({ rc,
        exportPath: loaded.exportPath!, stderrTail, model: loaded.meta.model });
      return { status: "complete", runId, ...peerFields, ...auditFields, text, exitCode: 0,
        usage: { tokens: metrics.prompt + metrics.completion, ms: durationMs, usd },
        split: { input: metrics.prompt, output: metrics.completion,
          ...(metrics.cached > 0 ? { cacheRead: metrics.cached } : {}) }, usdSource, telemetry };
    } catch (error) {
      return { status: "error", runId, ...peerFields, ...auditFields, exitCode: rc,
        reason: error instanceof Error ? error.message : String(error), textTail, stderrTail, telemetry };
    }
  }
  let scan = await scanStream(streamPath, loaded.meta);
  let text = capText(scan.text, streamPath);

  if (loaded.meta.agent === "claude") {
    // D10: liveness via in-memory registry (entry present = running; deleted = terminal).
    // Registry deletion always happens AFTER sentinel write so poll never misses a sentinel.
    if (scan.exitCode === undefined) {
      if (claudeWorkerRegistry.has(runId)) {
        return { status: "running", runId, ...peerFields, textTail: text, eventsSeen: scan.eventsSeen, streamPath };
      }
      // TOCTOU: `scan` was taken before the registry check. If the worker wrote its
      // sentinel and deleted its registry entry in that window, the stale scan lacks
      // exitCode while the registry now reports gone. Rescan before declaring death so
      // we never surface a terminal status without the sentinel's exitCode (#24).
      scan = await scanStream(streamPath, loaded.meta);
      text = capText(scan.text, streamPath);
      if (scan.exitCode === undefined) {
        // Not in registry and still no sentinel: worker died unexpectedly (MCP server
        // restarted or process was killed externally). Surface as an error boundary.
        return {
          status: "error", runId, ...peerFields, reason: "child_died_without_sentinel", textTail: text,
          stderrTail: await tailText(stderrPath), eventsSeen: scan.eventsSeen, streamPath,
        };
      }
    }
    const telemetry = await terminalTelemetry(loaded.meta, streamPath);
    if (scan.exitCode === 0 && scan.error === undefined) {
      return { status: "complete", runId, ...peerFields, text, usage: scan.usage, split: scan.split, ...(scan.usdSource !== undefined ? { usdSource: scan.usdSource } : {}), exitCode: 0, telemetry };
    }
    return {
      status: "error", runId, ...peerFields, exitCode: scan.exitCode, textTail: text,
      stderrTail: await tailText(stderrPath), ...(scan.error ? { reason: scan.error } : {}), telemetry,
    };
  }

  // Codex path:
  if (scan.exitCode === undefined) {
    if (await processIdentityMatches(loaded.meta.childPid, loaded.meta.procStartTime)) {
      return { status: "running", runId, ...peerFields, ...auditFields, textTail: text, eventsSeen: scan.eventsSeen, streamPath };
    }
    // TOCTOU: `scan` predates the process-identity check. The wrapper appends its exit-code
    // sentinel and then exits, so between the stale scan and the child going away the sentinel
    // may have landed. Rescan before declaring death so a terminal status always carries its
    // exitCode (#24 — intermittent error-status-without-exitCode on slow CI).
    scan = await scanStream(streamPath, loaded.meta);
    text = capText(scan.text, streamPath);
    if (scan.exitCode === undefined) {
      return {
        status: "error", runId, ...peerFields, ...auditFields, reason: "child_died_without_sentinel", textTail: text,
        stderrTail: await tailText(stderrPath), eventsSeen: scan.eventsSeen, streamPath,
      };
    }
  }
  const telemetry = await terminalTelemetry(loaded.meta, streamPath);
  const stderrTail = await tailText(stderrPath);
  const terminalError = scan.error ?? codexErrorMessage(stderrTail)
    ?? (text.length === 0 && loaded.meta.outputContract !== "opaque"
      ? "codex completed without agent output"
      : undefined);
  if (scan.exitCode === 0 && terminalError === undefined) {
    return { status: "complete", runId, ...peerFields, ...auditFields, text, usage: scan.usage, split: scan.split, ...(scan.usdSource !== undefined ? { usdSource: scan.usdSource } : {}), exitCode: 0, telemetry };
  }
  return {
    status: "error", runId, ...peerFields, ...auditFields, exitCode: scan.exitCode, textTail: text,
    stderrTail, ...(terminalError ? { reason: terminalError } : {}), telemetry,
  };
}

export async function cancelBackgroundRun(runId: string, options: RegistryOptions = {}): Promise<Record<string, unknown>> {
  const loaded = await loadMeta(runId, options.registryRoot ?? agentRunsRoot());
  return loaded ? answerAbout(loaded, () => cancelLoadedRun(runId, loaded)) : { status: "not_found", runId };
}

async function cancelLoadedRun(runId: string, loaded: LoadedRun): Promise<Record<string, unknown>> {
  if (loaded.meta.agent === "claude") {
    // Initial scan: if sentinel already present, run already terminal.
    const scan = await scanStream(loaded.streamPath);
    if (scan.exitCode !== undefined) {
      return { status: scan.exitCode === 0 && !scan.error ? "already_complete" : "already_error", runId };
    }
    const entry = claudeWorkerRegistry.get(runId);
    if (!entry) return { status: "not_found", runId }; // server restart — no worker to kill

    // D9: claim before terminate so the exit handler's sentinel write is suppressed.
    entry.cancelling = true;
    // Death-confirmed: worker.terminate() returns a Promise that resolves when the thread
    // is truly dead — equivalent to SIGTERM + await for a process.
    await entry.worker.terminate();

    // D11: rescan after terminate. The worker can commit its own rc=0 sentinel BETWEEN
    // the initial scan above and the terminate() call (race: scan→worker writes→cancel
    // terminates). Setting cancelling=true suppresses the exit handler, but does not
    // undo a sentinel the worker already appended. Rescanning after death-confirmed
    // terminate is the authoritative check.
    const rescan = await scanStream(loaded.streamPath);
    if (rescan.exitCode !== undefined) {
      // Worker won the race. D13: route through claimFinalization() with a no-op doFinalize
      // so registry deletion happens via the shared lock, guarding a concurrent second cancel.
      void claimFinalization(entry, runId, () => Promise.resolve());
      return { status: rescan.exitCode === 0 && !rescan.error ? "already_complete" : "already_error", runId };
    }

    // D14: before claiming rc=130 finalization, check whether an error/exit handler already
    // claimed it before cancelling=true was set. Interleaving: worker throws → 'error' handler
    // fires with cancelling=false → claims finalizationClaim (appendFile in-flight) → cancel
    // starts → initial scan sees no sentinel (appendFile pending) → sets cancelling=true →
    // terminate (worker dead) → rescan (still no sentinel) → reaches here.
    // finalizationClaim is now non-null (error handler set it). Calling claimFinalization(rc=130)
    // would return the error handler's promise with OUR doFinalize discarded — we'd return
    // 'cancelled' while the committed sentinel is rc=1. Fix: if joined, await, rescan, return
    // the actual outcome. Return 'cancelled' ONLY when we own the rc=130 record.
    if (entry.finalizationClaim !== null) {
      // Joined a pre-existing claim — await its I/O, then report the actual terminal outcome.
      await entry.finalizationClaim;
      const finalScan = await scanStream(loaded.streamPath);
      if (finalScan.exitCode === 0 && !finalScan.error) {
        return { status: "already_complete", runId };
      }
      return { status: "already_error", runId };
    }
    // We own the terminal record. D13: claimFinalization() prevents a concurrent second cancel
    // from writing a second rc=130 sentinel (null-check + set is atomic at JS event-loop level).
    // D10: sentinel written inside doFinalize before .finally() deletes the registry entry.
    await claimFinalization(entry, runId, () => writeSentinelIfAbsent(loaded.streamPath, 130));
    return { status: "cancelled", runId };
  }

  if (loaded.meta.agent === "devin") {
    const { devinTerminalVerdict } = await import("./devin.js");
    const rc = await readDevinExitRc(loaded.exitRcPath!);
    if (rc !== undefined) {
      try {
        await devinTerminalVerdict({ rc, exportPath: loaded.exportPath!,
          stderrTail: await tailText(loaded.stderrPath), model: loaded.meta.model });
        return { status: "already_complete", runId };
      } catch { return { status: "already_error", runId }; }
    }
  } else {
    const scan = await scanStream(loaded.streamPath);
    if (scan.exitCode !== undefined) return { status: scan.exitCode === 0 && !scan.error ? "already_complete" : "already_error", runId };
  }
  // Shared identity-checked SIGTERM sequence; devin's wrapper owns terminal writes.
  const { childPid: pid, procStartTime: expected } = loaded.meta;
  if (!await processIdentityMatches(pid, expected)) return { status: "already_error", runId };
  if (await processGroupId(pid) !== pid) return { status: "already_error", runId };
  // Verify the start-time identity a second time immediately before the only signal.
  if (!await processIdentityMatches(pid, expected)) return { status: "already_error", runId };
  try { process.kill(-pid, "SIGTERM"); } catch { return { status: "already_error", runId }; }
  return { status: "cancelled", runId };
}

export async function newRunDir(root: string): Promise<{ runId: string; runDir: string }> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  while (true) {
    const runId = randomBytes(6).toString("hex");
    const runDir = join(root, runId);
    try { await mkdir(runDir, { mode: 0o700 }); return { runId, runDir }; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

async function killDetachedProcessGroup(child: ChildProcess, pid: number): Promise<void> {
  const exited = child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already dead */ }
  }
  await exited;
}

async function loadMeta(runId: string, root: string): Promise<{ meta: BackgroundRunMeta; streamPath: string; stderrPath: string; narrationPath?: string; exitRcPath?: string; exportPath?: string } | undefined> {
  if (!RUN_ID.test(runId)) return undefined;
  try {
    const runDir = join(root, runId);
    const raw: unknown = JSON.parse(await readFile(join(runDir, "meta.json"), "utf8"));
    if (!isRecord(raw) || raw.runId !== runId
      || typeof raw.agent !== "string" || !(AGENT_TYPES as readonly string[]).includes(raw.agent)) return undefined;
    if ((raw.agent === "codex" || raw.agent === "devin") && typeof raw.childPid !== "number") return undefined;
    if (typeof raw.model !== "string") return undefined;
    // Read paths are derived from the validated run directory, never from the
    // serialized record — a substituted meta.json cannot redirect poll reads.
    if (raw.agent === "devin") {
      const { devinRunLayout } = await import("./devin-wrapper.js");
      const layout = devinRunLayout(runDir);
      return { meta: raw as unknown as DevinRunMeta, streamPath: layout.streamPath,
        stderrPath: layout.stderrPath, narrationPath: layout.stdoutPath,
        exitRcPath: layout.exitRcPath, exportPath: layout.exportPath };
    }
    const streamPath = join(runDir, "stream.jsonl");
    return { meta: raw as unknown as BackgroundRunMeta, streamPath, stderrPath: `${streamPath}.err` };
  } catch {
    return undefined;
  }
}

async function readDevinExitRc(path: string): Promise<number | undefined> {
  try {
    const value = (await readFile(path, "utf8")).trim();
    return /^\d+$/.test(value) ? Number(value) : undefined;
  } catch { return undefined; }
}

async function scanStream(path: string, meta?: Pick<BackgroundRunMeta, "agent" | "model">): Promise<{
  text: string; usage: ConnectorUsage; split: ConnectorSplit; usdSource?: "reported" | "estimated"; exitCode?: number; error?: string; eventsSeen: number;
}> {
  let text = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheRead = 0;
  let cacheCreation = 0;
  // Claude bg worker writes the SDK's cumulative total_cost_usd on turn.completed;
  // codex streams carry no price. Last value wins (it is cumulative).
  let costUsd = 0;
  let exitCode: number | undefined;
  let error: string | undefined;
  let eventsSeen = 0;
  for await (const record of completeJsonLines(path)) {
    eventsSeen += 1;
    if (Object.hasOwn(record, T2F5_DONE_SENTINEL)) {
      const value = Number(record[T2F5_DONE_SENTINEL]);
      exitCode = Number.isFinite(value) ? Math.trunc(value) : 1;
      continue;
    }
    if (error === undefined) error = codexErrorMessage(record);
    if (record.type === "item.completed" && isRecord(record.item) && record.item.type === "agent_message" && typeof record.item.text === "string") {
      text = (text + record.item.text).slice(-2 * TEXT_CAP);
    }
    if (record.type === "turn.completed" && isRecord(record.usage)) {
      // Keep input raw, including cached tokens, as in the foreground Codex connector.
      inputTokens += finiteNonnegative(record.usage.input_tokens);
      outputTokens += finiteNonnegative(record.usage.output_tokens);
      cacheRead += finiteNonnegative(record.usage.cache_read_input_tokens ?? record.usage.cached_input_tokens);
      cacheCreation += finiteNonnegative(record.usage.cache_creation_input_tokens ?? record.usage.cache_write_input_tokens);
      if (typeof record.usage.total_cost_usd === "number") costUsd = finiteNonnegative(record.usage.total_cost_usd);
    }
  }
  const estimated = costUsd <= 0 && meta?.agent === "codex"
    ? usdFromTokens(meta.model, { inputTokens, cachedInputTokens: cacheRead, outputTokens })
    : 0;
  const usd = costUsd > 0 ? costUsd : estimated > 0 ? estimated : undefined;
  return {
    text,
    usage: { ...(usd !== undefined ? { usd } : {}), tokens: inputTokens + outputTokens },
    split: {
      input: inputTokens,
      output: outputTokens,
      ...(cacheRead > 0 ? { cacheRead } : {}),
      ...(cacheCreation > 0 ? { cacheCreation } : {}),
    },
    ...(usd !== undefined ? { usdSource: costUsd > 0 ? "reported" as const : "estimated" as const } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(error ? { error } : {}),
    eventsSeen,
  };
}

// Writes a sentinel to the stream only if none is present yet.
// Used by exit/error handlers. Cancel path calls this via claimFinalization().
async function writeSentinelIfAbsent(streamPath: string, exitCode: number): Promise<void> {
  const scan = await scanStream(streamPath);
  if (scan.exitCode !== undefined) return; // already has a sentinel
  const line = JSON.stringify({ [T2F5_DONE_SENTINEL]: exitCode }) + "\n";
  await appendExistingStream(streamPath, line);
}

// Terminal artifacts may be removed as soon as the caller sees the sentinel,
// before the worker exit handler runs. Never resurrect a deleted stream during
// fallback finalization. O_APPEND retains atomic append semantics against workers.
async function appendExistingStream(path: string, text: string): Promise<void> {
  let handle;
  try { handle = await open(path, constants.O_WRONLY | constants.O_APPEND); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  try { await handle.writeFile(text, "utf8"); }
  finally { await handle.close(); }
}

async function* completeJsonLines(path: string): AsyncGenerator<Record<string, unknown>> {
  let stream;
  try { stream = createReadStream(path); } catch { return; }
  let buffer = Buffer.alloc(0);
  let discardingOversizedLine = false;
  try {
    for await (const chunk of stream) {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      let newline = buffer.indexOf(10);
      while (newline >= 0) {
        const line = discardingOversizedLine ? "" : buffer.subarray(0, newline).toString("utf8").trim();
        discardingOversizedLine = false;
        buffer = buffer.subarray(newline + 1);
        if (line) {
          try {
            const value: unknown = JSON.parse(line);
            if (isRecord(value)) yield value;
          } catch { /* malformed complete lines are ignored like the Python reader */ }
        }
        newline = buffer.indexOf(10);
      }
      if (buffer.length > MAX_LINE_BYTES) {
        // Drop the oversized pending line (treated as malformed) so a writer
        // that never emits a newline cannot grow this buffer unboundedly.
        discardingOversizedLine = true;
        buffer = Buffer.alloc(0);
      }
    }
  } catch (readError) {
    if ((readError as NodeJS.ErrnoException).code !== "ENOENT") throw readError;
  }
  // A trailing partial line belongs to a live writer and is intentionally ignored.
}

function capText(text: string, streamPath: string, cap = TEXT_CAP): string {
  if (text.length <= cap) return text;
  const prefix = `[truncated, full stream at ${streamPath}]\n`;
  const keep = Math.max(0, cap - prefix.length);
  return keep === 0 ? prefix.slice(0, cap) : prefix + text.slice(-keep);
}

async function tailText(path: string): Promise<string> {
  // Bounded read: only the final window of the file is ever brought into
  // memory, so an arbitrarily large stderr file cannot exhaust the poller.
  const window = 2 * TEXT_CAP;
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return "";
  }
  try {
    const size = (await handle.stat()).size;
    const position = Math.max(0, size - window);
    const length = size - position;
    if (length === 0) return "";
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, position);
    return capText(buffer.toString("utf8").trim(), path);
  } catch {
    return "";
  } finally {
    await handle.close();
  }
}

async function terminalTelemetry(meta: BackgroundRunMeta, streamPath: string): Promise<ConnectorTelemetry> {
  // The sentinel line is the stream's last write, so its mtime marks the end
  // of the run; createdAt marks the start. Both fall back to 0 if unreadable.
  let durationMs = 0;
  try {
    const endedAt = (await stat(streamPath)).mtimeMs;
    const startedAt = Date.parse(meta.createdAt);
    if (Number.isFinite(startedAt)) durationMs = Math.max(0, Math.round(endedAt - startedAt));
  } catch { /* stream vanished between scan and stat — keep durationMs 0 */ }
  return { durationMs, ...modelIdentity(meta.model) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function backgroundSandboxAudit(policy: SandboxPolicy, options: StartBackgroundRunOptions): SandboxPolicyAudit {
  const provenance = Object.fromEntries(([
    "filesystemMode", "networkAccess", "writableRoots", "approvalPolicy",
  ] as const satisfies readonly SandboxPolicyKey[]).map((key) => {
    const explicit = key === "filesystemMode" ? options.sandboxMode !== undefined : options[key] !== undefined;
    return [key, Object.freeze({
      layer: explicit ? "dispatch" as const : "default" as const,
      source: explicit ? "startBackgroundRun options" : "built-in defaults",
    })];
  })) as unknown as SandboxPolicyAudit["provenance"];
  const authorization = policy.filesystemMode === "danger-full-access"
    ? fullAccessAuthorization(options.env ?? process.env)
    : undefined;
  return Object.freeze({
    policy: Object.freeze({ ...policy, writableRoots: Object.freeze([...policy.writableRoots]) }),
    provenance: Object.freeze(provenance),
    ...(authorization !== undefined ? { fullAccessAuthorization: authorization } : {}),
  });
}

// Export registry for testing (internal use only)
export { claudeWorkerRegistry };
