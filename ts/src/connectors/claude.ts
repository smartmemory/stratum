import { catalog } from "../config/models.js";
import { assertRecordsOutside, protectedClaudeWork, type ProtectedWork } from "./protected-work.js";
import { assertClaudeSandboxStarts } from "./sandbox-preflight.js";
import { composeReceipt } from "./compose-receipt.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { query as sdkQuery, type SpawnOptions as ClaudeSpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { ConnectorEvent, ConnectorEventHandler, ConnectorResult } from "./base.js";
import { finiteNonnegative, SMARTMEMORY_SCRUB_VARS } from "./base.js";
import type { RunnerObservation } from "./runner-facts.js";

import { linkAbort, processTermination, requireProcessGroups } from "./cancellation.js";

interface QueryParams {
  /** Text, or for a protected run a stream that gives the text once the settings are checked. */
  prompt: string | AsyncIterable<unknown>;
  options?: Record<string, unknown>;
}

/** Deliberately structural: agent-sdk and its zod@4 peer types stop at this boundary. */
export type QueryFunction = (params: QueryParams) => AsyncIterable<unknown>;

export interface ClaudeConnectorOptions {
  /** Fresh conversation identity. Cannot be combined with SDK resume/continue. */
  sessionId?: string;
  /** Spend-attribution label. Blank labels are rejected before dispatch. */
  indexLabel?: string;
  /** Stratum background-run identity, distinct from the SDK session UUID. */
  runId?: string;
  model?: string;
  cwd?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  thinking?: Record<string, unknown>;
  effort?: string;
  /** Run with none of the host's Claude setup and no tools: no settings files (so no
   *  CLAUDE.md, rules, hooks, output style, plugins or permission rules), no MCP server,
   *  `systemPrompt` in place of the Claude Code preset, and every tool call denied.
   *  Measured without it (COMP-PIPE-EDIT-CHAT-PANE-1 M1): a 1.6K-token zero-tool prompt
   *  reached the model as 113-141K tokens, because `allowedTools: []` empties only the
   *  built-in tool list. Foreground only; `allowedTools`, when given, must be empty. */
  isolated?: boolean;
  /** Plain system prompt for an isolated run. Required with `isolated`, refused without it. */
  systemPrompt?: string;
  signal?: AbortSignal;
  /** Opt in to POSIX process-group ownership. Set ONLY by the cancellation
   * contract (an MCP `cancellationId`). `signal` alone must not imply it: MCP
   * always supplies a request-scoped `extra.signal`, so gating on the signal
   * made every MCP Claude dispatch demand process groups — and fail before
   * spawn on Windows. */
  ownProcessGroup?: boolean;
  cancellationGraceMs?: number;
  /** Group-leader pid of each cancellable child, reported as it spawns. Invoked only when
   *  ownProcessGroup is true — without a process group there is nothing a cross-process
   *  cancel could signal. Called synchronously; never awaited, so the connector never blocks
   *  the spawn path on registry I/O (S02-1). */
  onSpawn?: (pid: number) => void;
  env?: NodeJS.ProcessEnv;
  /** What Claude itself says at the start: its model, its tools and where its key came from. */
  onInit?: (seen: RunnerObservation) => void;
  /** SDK-boundary test seam. */
  query?: QueryFunction;
  onEvent?: ConnectorEventHandler;
}

const defaultQuery: QueryFunction = (params) => sdkQuery(params as Parameters<typeof sdkQuery>[0]);
const SENSITIVE_ENV_VARS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CLAUDE_API_KEY", "CLAUDECODE", ...SMARTMEMORY_SCRUB_VARS] as const;

/** An isolated run drops every inherited launcher variable in these families. Claude Code reads
 *  host setup from them past the SDK options: plugin dirs (`CLAUDE_CODE_PLUGIN_DIRS`, measured
 *  2026-11-02: init listed an inherited inline plugin) and a background parent's permission
 *  rules and addDirs (`CLAUDE_CODE_SESSION_KIND=bg` + `CLAUDE_BG_SESSION_PERMISSION_RULES`).
 *  A denylist of names misses the next channel, so the family goes and an allowlist stays. */
const ISOLATION_DROP_PREFIXES = ["CLAUDE_CODE_", "CLAUDE_BG_", "CLAUDE_SESSION_"] as const;

/** Names in the dropped families an isolated run still needs: seat login (OAuth), the entrypoint
 *  tag the SDK itself sets, and TLS/client-cert settings a proxied host cannot connect without. */
export const ISOLATION_KEEP_ENV_VARS: ReadonlySet<string> = new Set([
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_OAUTH_CLIENT_ID",
  "CLAUDE_CODE_CERT_STORE",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
]);

/** Delete from `env` every host-setup variable an isolated run must not inherit. */
export function scrubIsolationEnv(env: Record<string, string | undefined>): void {
  for (const key of Object.keys(env)) {
    if (ISOLATION_DROP_PREFIXES.some((p) => key.startsWith(p)) && !ISOLATION_KEEP_ENV_VARS.has(key)) delete env[key];
  }
}

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where each Claude session leaves its index file. */
function claudeIndexDir(env: NodeJS.ProcessEnv): string {
  return env.DETACH_CLAUDE_INDEX_DIR || join(env.HOME || homedir(), ".claude", "session-state", "detach-claude");
}

export function assertClaudeIndexOutside(work: ProtectedWork, env: NodeJS.ProcessEnv): void {
  assertRecordsOutside(work, claudeIndexDir(env), "the session index of Claude (DETACH_CLAUDE_INDEX_DIR)");
}

/** Single validator for caller-supplied session identity, shared by every entry point
 *  (foreground run, runAgent, background start) so each refuses before any work starts. */
export function validateClaudeSessionIdentity(sessionId: unknown, indexLabel: unknown): void {
  if (sessionId != null && (typeof sessionId !== "string" || !SESSION_UUID.test(sessionId))) {
    throw new TypeError("Claude sessionId must be a UUID");
  }
  if (indexLabel != null && (typeof indexLabel !== "string" || !indexLabel.trim())) {
    throw new TypeError("Claude indexLabel must be a non-empty label");
  }
}

/** Single validator for the isolation pair, shared by the connector and runAgent so a bad
 *  combination is refused before any work starts and never silently degrades to a run
 *  that loads the host's setup. */
export function validateClaudeIsolation(options: { isolated?: unknown; systemPrompt?: unknown; allowedTools?: unknown }): void {
  if (options.isolated !== undefined && typeof options.isolated !== "boolean") {
    throw new TypeError("Claude isolated must be a boolean");
  }
  if (options.isolated !== true) {
    if (options.systemPrompt !== undefined) {
      throw new TypeError("Claude systemPrompt is only accepted with isolated: true; a non-isolated run keeps the Claude Code preset");
    }
    return;
  }
  if (typeof options.systemPrompt !== "string" || !options.systemPrompt.trim()) {
    throw new TypeError("an isolated Claude run needs a non-empty systemPrompt");
  }
  if (options.allowedTools !== undefined && (!Array.isArray(options.allowedTools) || options.allowedTools.length > 0)) {
    throw new TypeError("an isolated Claude run has no tools; omit allowedTools or pass []");
  }
}

/** SDK options that replace the host-loading defaults for an isolated run. Exported so the
 *  test can pin the exact set. */
export function isolatedSdkOptions(systemPrompt: string): Record<string, unknown> {
  return {
    // [] = no user, project or local settings: no CLAUDE.md, rules, hooks, output style,
    // enabled plugins, MCP servers or allow rules (sdk.d.ts `settingSources`).
    settingSources: [],
    // Only `mcpServers` counts, and it is empty: no .mcp.json, user, plugin or claude.ai server.
    strictMcpConfig: true,
    mcpServers: {},
    systemPrompt,
    hooks: {},
    plugins: [],
    skills: [],
    // No built-in tool is offered (and so no ToolSearch), and anything the model still tries
    // is denied without a prompt: with no settings loaded there is no allow rule to match.
    tools: [],
    permissionMode: "dontAsk",
    permissionPrompts: "none",
  };
}

export class ClaudeConnector {
  private readonly options: ClaudeConnectorOptions;
  private readonly query: QueryFunction;
  private readonly onEvent: ConnectorEventHandler | undefined;

  constructor(options: ClaudeConnectorOptions = {}) {
    this.options = options;
    this.query = options.query ?? defaultQuery;
    this.onEvent = options.onEvent;
  }

  async run(prompt: string): Promise<ConnectorResult> {
    this.options.signal?.throwIfAborted();
    validateClaudeSessionIdentity(this.options.sessionId, this.options.indexLabel);
    validateClaudeIsolation(this.options);
    const sessionId = this.options.sessionId ?? randomUUID();
    const indexLabel = this.options.indexLabel ?? `stratum-claude-${sessionId.slice(0, 8)}`;
    const controller = new AbortController();
    const unlink = linkAbort(this.options.signal, controller);
    const ownProcessGroup = this.options.ownProcessGroup === true;
    if (ownProcessGroup) requireProcessGroups();
    const children: Array<ReturnType<typeof processTermination>> = [];
    let stderr = "";
    const requestedModel = this.options.model ?? process.env.CLAUDE_MODEL ?? catalog.claude.default.model;
    let resolvedModel = requestedModel;
    const effort = this.options.effort;
    let dispatchedEffort: { effort?: string } = {};
    let durationMs = 0;
    let inputTokens = 0;
    let cacheRead = 0;
    let cacheCreation = 0;
    let outputTokens = 0;
    let costUsd: number | undefined;
    const terminate = (): void => {
      for (const child of children) void child.terminate();
    };
    controller.signal.addEventListener("abort", terminate, { once: true });
    try {
      const env = { ...(this.options.env ?? process.env) };
      for (const key of SENSITIVE_ENV_VARS) delete env[key];
      if (this.options.isolated === true) scrubIsolationEnv(env);
      const protection = protectedClaudeWork(this.options.cwd ?? process.cwd(), env);
      if (protection !== undefined) assertClaudeIndexOutside(protection.work, env);
      if (protection !== undefined && this.options.query === undefined) {
        await assertClaudeSandboxStarts({ work: protection.work, env, signal: controller.signal });
      }
      const sdkOptions: Record<string, unknown> = {
        ...protection?.options,
        sessionId,
        cwd: this.options.cwd ?? process.cwd(),
        model: requestedModel,
        permissionMode: "acceptEdits",
        env,
        abortController: controller,
        // Own the SDK process group so cancellation also stops shell/tool children.
        // A protected Claude is started here too: left to itself, the SDK lets it live for two
        // more seconds after an abort, and a tool whose refusal got lost could still run.
        ...(ownProcessGroup || protection !== undefined ? { spawnClaudeCodeProcess: (options: ClaudeSpawnOptions) => {
          controller.signal.throwIfAborted();
          const child = spawn(options.command, options.args, {
            cwd: options.cwd, env: options.env, detached: ownProcessGroup && process.platform !== "win32",
            stdio: ["pipe", "pipe", "pipe"],
          });
          if (ownProcessGroup && child.pid !== undefined) this.options.onSpawn?.(child.pid);
          const termination = processTermination(child, ownProcessGroup, this.options.cancellationGraceMs);
          child.stderr.setEncoding("utf8");
          child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-16_384); });
          const sdkAbort = (): void => { void termination.terminate(); };
          options.signal.addEventListener("abort", sdkAbort, { once: true });
          void termination.close.then(() => options.signal.removeEventListener("abort", sdkAbort));
          children.push(termination);
          if (options.signal.aborted) sdkAbort();
          // The SDK receives a process handle whose kill requests enter the same
          // graceful teardown path; the actual ChildProcess.kill is never replaced.
          // The requested signal is the one sent first — the grace path still owns
          // escalation to SIGKILL, so a caller's SIGINT/SIGKILL is not downgraded.
          // stderr is not part of the SDK's SpawnedProcess contract but costs
          // nothing to surface and is what the connector itself reads.
          return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr,
            get killed() { return child.killed; },
            get exitCode() { return child.exitCode; }, pid: child.pid,
            kill: (signal?: NodeJS.Signals) => { void termination.terminate(signal); return true; },
            on: child.on.bind(child), once: child.once.bind(child), off: child.off.bind(child) };
        } } : {}),
      };
      if (this.options.isolated === true) {
        Object.assign(sdkOptions, isolatedSdkOptions(this.options.systemPrompt!));
        if (this.options.disallowedTools !== undefined) sdkOptions.disallowedTools = this.options.disallowedTools;
      } else if (this.options.allowedTools !== undefined) {
        // MCP schema deferral requires ToolSearch; without it every schema is inlined on the
        // post-connect turn (measured 2026-09-16).
        const toolSearchDisallowed = this.options.disallowedTools?.includes("ToolSearch") === true;
        sdkOptions.tools = toolSearchDisallowed
          ? this.options.allowedTools.filter(tool => tool !== "ToolSearch")
          : this.options.allowedTools.includes("ToolSearch")
            ? this.options.allowedTools
            : [...this.options.allowedTools, "ToolSearch"];
        if (this.options.disallowedTools !== undefined) sdkOptions.disallowedTools = this.options.disallowedTools;
      } else {
        sdkOptions.tools = { type: "preset", preset: "claude_code" };
        if (this.options.disallowedTools !== undefined) sdkOptions.disallowedTools = this.options.disallowedTools;
      }
      if (effort !== undefined) sdkOptions.effort = effort;
      if (this.options.thinking !== undefined) sdkOptions.thinking = this.options.thinking;

      let finalText: string | undefined;
      let assistantText = "";
      await this.emit({
        kind: "agent_started",
        metadata: { agent: "claude", model: requestedModel, prompt_chars: prompt.length, session_id: sessionId },
      });
      // Index failure is never fatal: path resolution, mkdir, record build and write all sit
      // under one guard. Match costlib.detach_claude_index_dir(): an empty override uses the
      // default. Read the supplied environment exclusively when present, as for SDK dispatch.
      let indexPath = "unresolved";
      try {
        const indexDir = claudeIndexDir(env);
        indexPath = join(indexDir, `${sessionId}.json`);
        await mkdir(indexDir, { recursive: true });
        await writeFile(indexPath, JSON.stringify({
          session_id: sessionId, label: indexLabel, started: localTimestamp(new Date()),
          cwd: sdkOptions.cwd, model: requestedModel, source: "stratum",
          ...(this.options.runId !== undefined ? { run_id: this.options.runId } : {}),
        }), { encoding: "utf8", mode: 0o600 });
      } catch (error) {
        // Non-fatal diagnostics use a stderr log, never an assistant relay message.
        console.error(`WARNING stratum: Claude session index write failed at ${indexPath}: ${error instanceof Error ? error.message : String(error)}; spend-attribution label "${indexLabel}" was lost`);
      }
      // Report only the effort handed to the SDK, including when query throws.
      dispatchedEffort = effort !== undefined ? { effort } : {};
      const session = protection === undefined ? this.query({ prompt, options: sdkOptions })
        : protection.start(this.query, { prompt, options: sdkOptions });
      for await (const raw of session) {
        if (!isRecord(raw)) continue;
        if (raw.type === "system" && raw.subtype === "init") {
          if (typeof raw.model === "string") resolvedModel = raw.model;
          this.options.onInit?.({
            ...(typeof raw.model === "string" ? { model: raw.model } : {}),
            ...(Array.isArray(raw.tools) ? { tools: raw.tools } : {}),
            ...(typeof raw.apiKeySource === "string" ? { keySource: raw.apiKeySource } : {}),
          });
        }
        if (raw.type === "assistant" && isRecord(raw.message) && Array.isArray(raw.message.content)) {
          for (const block of raw.message.content) {
            if (!isRecord(block)) continue;
            if (block.type === "text" && typeof block.text === "string" && block.text) {
              assistantText += block.text;
              await this.emit({ kind: "agent_relay", metadata: { text: block.text, role: "assistant" } });
            } else if (block.type === "tool_use" && typeof block.name === "string") {
              const input = "input" in block ? block.input : {};
              await this.emit({
                kind: "tool_use_summary",
                metadata: {
                  tool: block.name,
                  summary: shortInputSummary(input),
                  ok: true,
                  duration_ms: 0,
                  input: cappedToolInput(input),
                  ...(typeof block.id === "string" ? { tool_use_id: block.id } : {}),
                },
              });
            }
          }
        }
        if (raw.type === "user" && isRecord(raw.message) && Array.isArray(raw.message.content)) {
          for (const block of raw.message.content) {
            if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
            const output = toolResultText(block.content);
            await this.emit({
              kind: "tool_result",
              metadata: {
                tool_use_id: block.tool_use_id,
                ok: block.is_error !== true,
                output: composeReceipt(output) ?? capText(output),
              },
            });
          }
        }
        if (raw.type !== "result") continue;
        durationMs = finiteNonnegative(raw.duration_ms);
        if (typeof raw.result === "string") finalText = raw.result;
        costUsd = typeof raw.total_cost_usd === "number" && Number.isFinite(raw.total_cost_usd) && raw.total_cost_usd >= 0
          ? raw.total_cost_usd : undefined;
        if (isRecord(raw.usage)) {
          inputTokens = finiteNonnegative(raw.usage.input_tokens);
          outputTokens = finiteNonnegative(raw.usage.output_tokens);
          cacheRead = finiteNonnegative(raw.usage.cache_read_input_tokens);
          cacheCreation = finiteNonnegative(raw.usage.cache_creation_input_tokens);
          // `usd_source` is stated, never inferred by the consumer from whether cost_usd
          // is present. Only a validated provider cost is reported, including zero.
          await this.emit({
            kind: "step_usage",
            metadata: {
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              ...(costUsd !== undefined ? { cost_usd: costUsd, usd_source: "reported" } : {}),
              cache_creation_input_tokens: cacheCreation,
              cache_read_input_tokens: cacheRead,
              model: requestedModel,
              ...dispatchedEffort,
            },
          });
        }
        if (raw.subtype !== "success" || raw.is_error === true) {
          const errors = Array.isArray(raw.errors) ? raw.errors.filter((value): value is string => typeof value === "string") : [];
          const message = errors.join("; ")
            || (typeof raw.result === "string" && raw.result.length > 0 ? raw.result : `claude query failed: ${String(raw.subtype)}`);
          throw new Error(message);
        }
      }
      controller.signal.throwIfAborted();
      protection?.verify();
      return {
        text: finalText ?? assistantText,
        // total_cost_usd is the SDK's own price for the call — provider-reported.
        // Preserve explicit zero with provenance; absent/invalid cost stays unknown.
        usage: { ...(costUsd !== undefined ? { usd: costUsd } : {}), tokens: inputTokens + outputTokens, ms: durationMs },
        // The Budget-shaped usage above necessarily drops the split; carry it
        // beside so receipts and downstream accounting keep input vs output
        // (STRAT-USAGE-SPLIT — before this, input_tokens read 0 everywhere).
        split: {
          input: inputTokens,
          output: outputTokens,
          ...(cacheRead > 0 ? { cacheRead } : {}),
          ...(cacheCreation > 0 ? { cacheCreation } : {}),
        },
        ...(costUsd !== undefined ? { usdSource: "reported" as const } : {}),
        telemetry: { durationMs, model: resolvedModel, ...dispatchedEffort },
      };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      Object.assign(failure, {
        telemetry: { durationMs, model: resolvedModel, ...dispatchedEffort },
        usage: { tokens: inputTokens + outputTokens, ms: durationMs, ...(costUsd !== undefined ? { usd: costUsd } : {}) },
        split: { input: inputTokens, output: outputTokens, cacheRead, cacheCreation },
        ...(costUsd !== undefined ? { usdSource: "reported" } : {}),
      });
      // Finish stderr collection and child teardown before returning a diagnostic.
      if (controller.signal.aborted) { terminate(); await Promise.all(children.map(child => child.finish())); }
      if (stderr) Object.assign(failure, { stderr, cause: failure.cause ?? new Error(stderr.trim()) });
      throw failure;
    } finally {
      unlink();
      controller.signal.removeEventListener("abort", terminate);
      // Do not acknowledge cancellation while any owned process is still open.
      if (controller.signal.aborted) {
        terminate();
        await Promise.all(children.map(child => child.finish()));
      }
    }
  }

  private async emit(event: ConnectorEvent): Promise<void> {
    await this.onEvent?.(event);
  }
}

function localTimestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TOOL_DETAIL_CAP = 2_048;

function shortInputSummary(input: unknown, limit = 80): string {
  if (isRecord(input)) {
    const values = Object.values(input);
    if (values.length === 1 && typeof values[0] === "string") return truncate(values[0], limit);
  }
  return truncate(safeStringify(input), limit);
}

function cappedToolInput(input: unknown): unknown {
  const normalized = input ?? {};
  const serialized = safeStringify(normalized);
  return serialized.length <= TOOL_DETAIL_CAP ? normalized : capText(serialized);
}

function toolResultText(content: unknown): string {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((item) => isRecord(item) && typeof item.text === "string" ? item.text : safeStringify(item)).join("\n");
  }
  return String(content);
}

function capText(value: string, limit = TOOL_DETAIL_CAP): string {
  if (value.length <= limit) return value;
  const keep = Math.max(0, limit - `…[truncated ${value.length} chars]`.length);
  return `${value.slice(0, keep)}…[truncated ${value.length - keep} chars]`;
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 3)}...`;
}

function safeStringify(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
